import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))("playwright");
const [base, root, serverPid] = process.argv.slice(2);
const cases = JSON.parse(await readFile(join(root, "cases.json"), "utf8"));
const profiles = [
  { name: "slow-4g", width: 390, height: 844, rtt: 150, down: 200_000, up: 93_750, cpu: 4 },
  { name: "broadband", width: 1280, height: 820, rtt: 25, down: 5_000_000, up: 1_250_000, cpu: 1 },
];
const actions = ["overview", "search", "district", "district-detail"];
const repetitions = 3;
const results = [];
const failures = [];
const ticksPerSecond = Number(process.env.TOLMAP_CLK_TCK);
assert(ticksPerSecond > 0);
const round = value => Math.round(value * 10) / 10;
const report = (kind, data) => console.log(JSON.stringify({ kind, ...data }));
const safeHeaders = headers => Object.fromEntries(Object.entries(headers)
  .map(([name, value]) => [name.toLowerCase(), value])
  .filter(([name]) => ["cache-control", "etag", "content-encoding", "content-length", "vary"].includes(name)));

function reportUrl(href) {
  const url = new URL(href);
  const q = url.searchParams.get("q");
  // Keep search URLs comparable without publishing the pinned source path.
  if (q != null) url.searchParams.set("q", `sha256:${createHash("sha256").update(q).digest("hex")}`);
  return url.pathname + url.search;
}

async function processSample() {
  const [stat, status] = await Promise.all([
    readFile(`/proc/${serverPid}/stat`, "utf8"),
    readFile(`/proc/${serverPid}/status`, "utf8"),
  ]);
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  return {
    cpuMs: 1000 * (Number(fields[11]) + Number(fields[12])) / ticksPerSecond,
    rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)[1]),
    hwmKiB: Number(/^VmHWM:\s+(\d+)/m.exec(status)[1]),
  };
}

async function timed(action) {
  const start = await processSample();
  const before = performance.now();
  const samples = [start];
  let done = false;
  const sampler = (async () => {
    while (!done) {
      await delay(25);
      if (!done) samples.push(await processSample());
    }
  })();
  try {
    const data = await action();
    const timeMs = round(performance.now() - before);
    const end = await processSample();
    return {
      timeMs, ...data, serverCpuMs: end.cpuMs - start.cpuMs,
      serverStartRssKiB: start.rssKiB, serverEndRssKiB: end.rssKiB,
      serverSamplePeakRssKiB: Math.max(end.rssKiB, ...samples.map(s => s.rssKiB)),
      serverLifetimeHwmKiB: end.hwmKiB,
    };
  } finally {
    done = true;
    await sampler;
  }
}

function observe(cdp) {
  const rows = new Map();
  let stage = "setup";
  let last = performance.now();
  cdp.on("Network.requestWillBeSent", ({ requestId, request, type, wallTime, redirectResponse }) => {
    const url = new URL(request.url);
    const local = url.origin === base;
    const path = url.pathname;
    const mapArtifact = /^\/api\/maps\/(?:snapshot|personal)\/[^/]+$/.test(path);
    const queryKind = path.endsWith("/query") ? url.searchParams.get("kind") : null;
    const route = queryKind ?? (mapArtifact ? "whole-map" : path.startsWith("/api/") ? "other-api" : "asset");
    rows.set(requestId, { stage, route, local, type, href: request.url, wallTime: wallTime * 1000,
      method: request.method, redirect: !!redirectResponse, dataBytes: 0 });
    last = performance.now();
  });
  cdp.on("Network.requestServedFromCache", ({ requestId }) => {
    const row = rows.get(requestId);
    if (row) row.cached = true;
  });
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { status: response.status, disk: response.fromDiskCache,
      headers: safeHeaders(response.headers) });
  });
  cdp.on("Network.responseReceivedExtraInfo", ({ requestId, statusCode, headers }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { networkStatus: statusCode, networkHeaders: safeHeaders(headers) });
  });
  cdp.on("Network.dataReceived", ({ requestId, encodedDataLength }) => {
    const row = rows.get(requestId);
    if (row) row.dataBytes += encodedDataLength;
  });
  cdp.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { wire: encodedDataLength, finished: performance.now() });
    last = performance.now();
  });
  cdp.on("Network.loadingFailed", ({ requestId, errorText, canceled }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { error: errorText, canceled, finished: performance.now() });
    last = performance.now();
  });
  return {
    phase(next) { stage = next; last = performance.now(); },
    started(route) { return [...rows.values()].filter(row => row.route === route).length; },
    async settle() {
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        if (performance.now() - last >= 350 && [...rows.values()].every(row => row.finished != null)) return;
        await delay(40);
      }
    },
    async counts(page, action) {
      const all = [...rows.values()];
      assert(all.every(row => (row.local || row.error === "net::ERR_BLOCKED_BY_CLIENT") && row.method === "GET" && !row.redirect),
        "browser issued an unexpected request");
      const phases = action === "district" ? ["district", "landmark-file"] : [action];
      const measured = all.filter(row => phases.includes(row.stage));
      const requiredRoute = action === "district" || action === "district-detail" ? "district" : action;
      const required = measured.filter(row => row.route === requiredRoute && row.status === 200 && row.finished != null && !row.error);
      assert(required.length, "action did not finish its real query");
      assert(!measured.some(row => row.route === "whole-map"), "action fetched the full map");
      if (action === "overview") assert(!measured.some(row => row.route === "search" || row.route === "district"),
        "opening overview fetched search or district data");
      const timings = await page.evaluate(() => [
        ...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource"),
      ].map(entry => ({
        href: entry.name, start: performance.timeOrigin + entry.startTime,
        encodedBodyBytes: entry.encodedBodySize, decodedBodyBytes: entry.decodedBodySize,
      })));
      const transfers = measured.filter(row => row.local).map(row => {
        const candidates = timings.filter(timing => timing.href === row.href)
          .sort((a, b) => Math.abs(a.start - row.wallTime) - Math.abs(b.start - row.wallTime));
        const timing = row.status && row.finished != null && !row.error ? candidates[0] : undefined;
        if (timing) timings.splice(timings.indexOf(timing), 1);
        const cache = row.error ? (row.canceled || row.error === "net::ERR_ABORTED" ? "cancelled" : "failed")
          : row.finished == null ? "pending" : row.networkStatus === 304 ? "revalidated"
          : row.disk ? "disk-cache" : row.cached ? "memory-cache" : "network";
        return {
          phase: row.stage, route: row.route, url: reportUrl(row.href), cache, status: row.status ?? null,
          networkStatus: row.networkStatus ?? null, headers: row.headers ?? {},
          networkHeaders: row.networkHeaders ?? {},
          wireBytes: row.wire ?? null, encodedBodyBytes: timing?.encodedBodyBytes ?? null,
          decodedBodyBytes: timing?.decodedBodyBytes ?? null,
        };
      });
      assert(transfers.some(row => row.route === requiredRoute && row.decodedBodyBytes > 0),
        "query body sizes were missing");
      const byRoute = {};
      for (const row of measured) {
        const counts = byRoute[row.route] ??= { completed: 0, cancelled: 0, otherFailures: 0,
          pending: 0, wireBytes: 0, partialBodyBytes: 0, cacheHits: 0 };
        if (row.error) {
          if (row.canceled || row.error === "net::ERR_ABORTED") counts.cancelled++;
          else counts.otherFailures++;
          counts.partialBodyBytes += row.dataBytes;
        } else if (row.finished == null) counts.pending++;
        else {
          counts.completed++;
          counts.wireBytes += row.wire;
          if (row.cached || row.disk) counts.cacheHits++;
        }
      }
      return {
        byRoute,
        transfers,
        wireBytes: transfers.filter(row => row.phase === action).reduce((sum, row) => sum + (row.wireBytes ?? 0), 0),
        cancellations: all.filter(row => row.canceled || row.error === "net::ERR_ABORTED")
          .map(row => ({ phase: row.stage, route: row.route, responseStatus: row.status ?? null })),
      };
    },
  };
}

async function withBrowser(profile, disk, run) {
  const phone = profile.width === 390;
  const context = await chromium.launchPersistentContext(disk, {
    viewport: { width: profile.width, height: profile.height }, isMobile: phone, hasTouch: phone,
    colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block",
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  try {
    const page = context.pages()[0];
    page.setDefaultTimeout(35_000);
    await page.addInitScript(() => {
      const startup = { firstMs: null, bootSeen: false, gapFrames: 0 };
      window.tolmapStartupMeasurement = startup;
      const frame = now => {
        if (document.querySelector("svg.map-svg path.hit[data-k^='d:']")) return;
        const progress = document.querySelector("[data-map-progress]");
        if (progress?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && progress.textContent.trim()) {
          startup.firstMs ??= now;
          startup.bootSeen ||= progress.getAttribute("data-map-progress") === "boot";
        } else if (startup.firstMs != null) {
          startup.gapFrames++;
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    const errors = [];
    page.on("pageerror", error => errors.push(error.name));
    const cdp = await context.newCDPSession(page);
    const trace = observe(cdp);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
    await cdp.send("Network.setBypassServiceWorker", { bypass: true });
    await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: profile.rtt, downloadThroughput: profile.down,
      uploadThroughput: profile.up, connectionType: phone ? "cellular4g" : "ethernet",
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
    const { product } = await cdp.send("Browser.getVersion");
    const result = await run(page, trace, phone);
    assert.deepEqual(errors, [], "viewer raised a JavaScript error");
    return { ...result, chromium: product };
  } finally {
    await context.close();
  }
}

async function hitTargets(page, names) {
  const handle = await page.waitForFunction(names => {
    const map = document.querySelector("svg.map-svg");
    if (!map || !document.fonts || document.fonts.status !== "loaded") return null;
    const found = {};
    for (const label of map.querySelectorAll("text[data-k^='d:']")) {
      const key = label.getAttribute("data-k");
      if (!label.textContent.includes(names[key.slice(2)] ?? "\u0000")) continue;
      const rect = label.getBoundingClientRect();
      for (const dy of [0.5, 0.3, 0.7]) {
        for (const dx of [0.5, 0.3, 0.7]) {
          const x = rect.x + rect.width * dx;
          const y = rect.y + rect.height * dy;
          if (document.elementFromPoint(x, y)?.closest("[data-k]")?.getAttribute("data-k") === key) {
            found[key.slice(2)] = { x, y };
          }
        }
      }
    }
    return Object.keys(found).length ? found : null;
  }, names);
  return handle.jsonValue();
}

const visit = (page, info) => page.goto(`${base}/snapshot/${info.snapshot}`, { waitUntil: "commit" });
const button = (locator, phone) => phone ? locator.tap() : locator.click();
async function disposable(fn) {
  const disk = await mkdtemp(join(root, "browser-"));
  try { return await fn(disk); }
  finally { await rm(disk, { recursive: true, force: true }); }
}

async function commonDistrict(info) {
  const all = [];
  for (const profile of profiles) {
    const result = await disposable(disk => withBrowser(profile, disk, async page => {
      await visit(page, info);
      return { hits: await hitTargets(page, info.districts) };
    }));
    all.push(result.hits);
  }
  const target = Object.keys(all[0]).find(id => all[1][id] && info.landmarks[id]?.length);
  assert(target != null, "no common named and hittable landmark district");
  return target;
}

async function exercise(page, trace, phone, action, info, target) {
  if (action !== "overview") {
    await visit(page, info);
    await hitTargets(page, { [target]: info.districts[target] });
    await trace.settle();
  }
  if (action === "overview") {
    trace.phase(action);
    return timed(async () => {
      await visit(page, info);
      await hitTargets(page, { [target]: info.districts[target] });
      const startup = await page.evaluate(() => ({
        ...window.tolmapStartupMeasurement,
        firstPaintMs: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null,
      }));
      assert.equal(startup.gapFrames, 0, "startup progress disappeared before the map painted");
      if (phone) assert(startup.bootSeen && startup.firstMs != null && startup.firstPaintMs != null,
        "the initial HTML did not show loading progress before the map");
      return { progressMs: startup.firstMs == null ? null : round(Math.max(startup.firstMs, startup.firstPaintMs ?? 0)) };
    });
  }
  if (action === "search") {
    const open = page.locator(phone ? "[data-open-search]" : "[data-open-desktop-search]");
    const card = page.locator('[data-sheet-card="file"]');
    trace.phase(action);
    return timed(async () => {
      const begin = performance.now();
      await button(open, phone);
      await page.getByRole("combobox").fill(info.path);
      const slash = info.path.lastIndexOf("/");
      const basename = info.path.slice(slash + 1);
      const directory = slash < 0 ? "(repo root)" : info.path.slice(0, slash + 1);
      const exact = page.getByRole("option").filter({ hasText: basename }).filter({
        has: page.locator("[data-search-detail]").filter({ hasText: directory }),
      }).first();
      await exact.waitFor({ state: "visible" });
      assert(await exact.isEnabled(), "exact test result was disabled");
      const actionableMs = round(performance.now() - begin);
      const opened = performance.now();
      await button(exact, phone);
      await card.locator("[data-file-test]").waitFor({ state: "visible" });
      assert((await card.innerText()).includes(info.path), "picked result opened the wrong file");
      return { actionableMs, fullFileMs: round(performance.now() - opened) };
    });
  }
  const { x, y } = (await hitTargets(page, { [target]: info.districts[target] }))[target];
  const beforeDetail = trace.started("district");
  trace.phase("district");
  const card = page.locator('[data-sheet-card="district"]');
  const row = card.getByRole("list", { name: "Landmarks", exact: true })
    .getByRole("button", { name: info.landmarks[target][0], exact: true });
  const usable = await timed(async () => {
    if (phone) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    await card.waitFor({ state: "visible" });
    assert((await card.innerText()).includes(info.districts[target]), "map tap selected the wrong district");
    if (phone) await button(card.getByRole("button", { name: "Details", exact: true }), phone);
    await row.waitFor({ state: "visible" });
    if (phone) await row.tap({ trial: true });
    else await row.click({ trial: true });
    return {};
  });
  await trace.settle();
  assert.equal(trace.started("district"), beforeDetail, "an overview district tap requested full detail");
  if (action === "district-detail") {
    trace.phase(action);
    return timed(async () => {
      await button(card.locator("[data-district-files-toggle]"), phone);
      await card.locator("[data-district-key-file]").first().waitFor({ state: "visible" });
      return {};
    });
  }
  trace.phase("landmark-file");
  const fullFile = await timed(async () => {
    await button(row, phone);
    const file = page.locator('[data-sheet-card="file"]');
    await file.locator("[data-link-counts]").waitFor({ state: "visible" });
    await file.getByText(info.landmarks[target][0], { exact: true }).first().waitFor({ state: "visible" });
    return {};
  });
  return { ...usable, fullFileMs: fullFile.timeMs };
}

report("protocol", { profiles, repetitions, bytes: "Wire from CDP loadingFinished. Encoded and decoded body sizes from same-origin Resource Timing. Partial encoded bytes from CDP dataReceived." });
const idle = await timed(async () => { await delay(750); return {}; });
report("server-idle", idle);

for (const info of cases) {
  let target;
  try { target = await commonDistrict(info); }
  catch (error) {
    failures.push({ map: info.name, step: "common hittable district", type: error.name });
    continue;
  }
  report("fixture", { map: info.name, files: info.mappedFiles, tests: info.mappedTests, district: Number(target) });
  for (const profile of profiles) for (const action of actions) for (let repetition = 1; repetition <= repetitions; repetition++) {
    await disposable(async disk => {
      let coldUrls;
      for (const cache of ["cold", "warm"]) {
        const id = { map: info.name, profile: profile.name, cache, action, repetition };
        try {
          const row = await withBrowser(profile, disk, async (page, trace, phone) => {
            const measurements = await exercise(page, trace, phone, action, info, target);
            await trace.settle();
            return { ...id, ...measurements, ...await trace.counts(page, action) };
          });
          const queryUrls = [...new Set(row.transfers.filter(transfer =>
            ["overview", "search", "district"].includes(transfer.route) && transfer.status === 200 && transfer.decodedBodyBytes > 0,
          ).map(transfer => transfer.url))].sort();
          if (cache === "cold") coldUrls = queryUrls;
          else assert.deepEqual(queryUrls, coldUrls, "cold and warm actions resolved different query URLs");
          results.push(row);
          report("sample", row);
        } catch (error) {
          // Playwright exception text can contain third-party paths or DOM.
          const failure = { ...id, type: error.name, reason: error instanceof assert.AssertionError ? error.message.split("\n")[0] : "UI outcome or readiness timed out" };
          failures.push(failure);
          report("failed-sample", failure);
          if (cache === "cold") break;
        }
      }
    });
  }
}

const quantile = (values, p) => values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? null;
const header = "| Map | Profile | Cache | Action | n | p50 / p75 ms | p75 progress ms | p75 to search result ms | p75 click to full file ms | p75 wire bytes | p75 server CPU ms | peak RSS KiB | Cancelled query / other |";
const lines = [header, "|" + "---|".repeat(13)];
const budgets = [];
for (const info of cases) for (const profile of profiles) for (const cache of ["cold", "warm"]) for (const action of actions) {
  const rows = results.filter(row => row.map === info.name && row.profile === profile.name && row.cache === cache && row.action === action);
  const cancelled = rows.flatMap(row => row.cancellations);
  const queryCancels = cancelled.filter(row => actions.includes(row.route)).length;
  const p75 = key => quantile(rows.flatMap(row => row[key] == null ? [] : [row[key]]), 0.75) ?? "—";
  if (profile.width === 390 && rows.length) {
    const label = `${info.name} ${cache}`;
    if (action === "overview") {
      if (p75("progressMs") > 1000) budgets.push(`${label}: progress ${p75("progressMs")} ms exceeds 1,000 ms`);
      const target = cache === "cold" ? 4000 : 1500;
      budgets.push(`${label}: first view ${p75("timeMs")} ms (target around ${target} ms)`);
    }
    if (action === "district" && p75("timeMs") > 3000) budgets.push(`${label}: usable district ${p75("timeMs")} ms exceeds 3,000 ms`);
    if (action === "search") budgets.push(`${label}: search result ${p75("actionableMs")} ms (target around 350 ms)`);
  }
  lines.push(`| ${info.name} | ${profile.name} | ${cache} | ${action} | ${rows.length} | ${quantile(rows.map(r => r.timeMs), 0.5)} / ${p75("timeMs")} | ${p75("progressMs")} | ${p75("actionableMs")} | ${p75("fullFileMs")} | ${p75("wireBytes")} | ${p75("serverCpuMs")} | ${quantile(rows.map(r => r.serverSamplePeakRssKiB), 1)} | ${queryCancels} / ${cancelled.length - queryCancels} |`);
}
const summary = [`Validated samples: ${results.length}/${cases.length * profiles.length * actions.length * repetitions * 2}. Failures: ${failures.length}.`, "", ...lines, "", ...budgets.map(line => `- ${line}`), ""].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
assert.equal(failures.length, 0, `${failures.length} measurement attempts failed`);
assert(!budgets.some(line => line.includes(" exceeds ")), "a required phone latency budget was exceeded");

import assert from "node:assert/strict";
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
const actions = ["overview", "search", "district"];
const repetitions = 3;
const results = [];
const failures = [];
const ticksPerSecond = Number(process.env.TOLMAP_CLK_TCK);
assert(ticksPerSecond > 0);
const round = value => Math.round(value * 10) / 10;
const report = (kind, data) => console.log(JSON.stringify({ kind, ...data }));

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
  cdp.on("Network.requestWillBeSent", ({ requestId, request, type, redirectResponse }) => {
    const url = new URL(request.url);
    const local = url.origin === base;
    const path = url.pathname;
    const mapArtifact = /^\/api\/maps\/(?:snapshot|personal)\/[^/]+$/.test(path);
    const queryKind = path.endsWith("/query") ? url.searchParams.get("kind") : null;
    const route = queryKind ?? (mapArtifact ? "whole-map" : path.startsWith("/api/") ? "other-api" : "asset");
    rows.set(requestId, { stage, route, local, type, method: request.method, redirect: !!redirectResponse,
      dataBytes: 0, started: performance.now() });
    last = performance.now();
  });
  cdp.on("Network.requestServedFromCache", ({ requestId }) => {
    const row = rows.get(requestId);
    if (row) row.cached = true;
  });
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { status: response.status, disk: response.fromDiskCache });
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
    async settle() {
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        if (performance.now() - last >= 350 && [...rows.values()].every(row => row.finished != null)) return;
        await delay(40);
      }
    },
    counts(action) {
      const all = [...rows.values()];
      assert(all.every(row => (row.local || row.error === "net::ERR_BLOCKED_BY_CLIENT") && row.method === "GET" && !row.redirect),
        "browser issued an unexpected request");
      const measured = all.filter(row => row.stage === action);
      const required = measured.filter(row => row.route === action);
      assert(required.some(row => row.status === 200 && row.wire > 0 && !row.error),
        "action did not finish its real query transfer");
      assert(!measured.some(row => row.route === "whole-map"), "action fetched the full map");
      if (action === "overview") assert(!measured.some(row => row.route === "search" || row.route === "district"),
        "opening overview fetched search or district data");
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
        wireBytes: Object.values(byRoute).reduce((sum, row) => sum + row.wireBytes, 0),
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
      return {};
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
      await button(exact, phone);
      await card.locator("[data-file-test]").waitFor({ state: "visible" });
      assert((await card.innerText()).includes(info.path), "picked result opened the wrong file");
      return { actionableMs };
    });
  }
  const { x, y } = (await hitTargets(page, { [target]: info.districts[target] }))[target];
  trace.phase(action);
  return timed(async () => {
    if (phone) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    const card = page.locator('[data-sheet-card="district"]');
    await card.waitFor({ state: "visible" });
    assert((await card.innerText()).includes(info.districts[target]), "map tap selected the wrong district");
    if (phone) await button(card.getByRole("button", { name: "Details", exact: true }), phone);
    const row = card.getByRole("list", { name: "Landmarks", exact: true })
      .getByRole("button", { name: info.landmarks[target][0], exact: true });
    await row.waitFor({ state: "visible" });
    assert(await row.isEnabled(), "landmark could not be selected");
    return {};
  });
}

report("protocol", { profiles, repetitions, bytes: "CDP loadingFinished encodedDataLength; partialBodyBytes from dataReceived for cancellations" });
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
      for (const cache of ["cold", "warm"]) {
        const id = { map: info.name, profile: profile.name, cache, action, repetition };
        try {
          const row = await withBrowser(profile, disk, async (page, trace, phone) => {
            const measurements = await exercise(page, trace, phone, action, info, target);
            await trace.settle();
            return { ...id, ...measurements, ...trace.counts(action) };
          });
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
const header = "| Map | Profile | Cache | Action | n | p50 / p75 ms | p75 to search result ms | p75 wire bytes | p75 server CPU ms | peak RSS KiB | Cancelled query / other |";
const lines = [header, "|" + "---|".repeat(11)];
for (const info of cases) for (const profile of profiles) for (const cache of ["cold", "warm"]) for (const action of actions) {
  const rows = results.filter(row => row.map === info.name && row.profile === profile.name && row.cache === cache && row.action === action);
  const cancelled = rows.flatMap(row => row.cancellations);
  const queryCancels = cancelled.filter(row => actions.includes(row.route)).length;
  lines.push(`| ${info.name} | ${profile.name} | ${cache} | ${action} | ${rows.length} | ${quantile(rows.map(r => r.timeMs), 0.5)} / ${quantile(rows.map(r => r.timeMs), 0.75)} | ${quantile(rows.flatMap(r => r.actionableMs == null ? [] : [r.actionableMs]), 0.75) ?? "—"} | ${quantile(rows.map(r => r.wireBytes), 0.75)} | ${quantile(rows.map(r => r.serverCpuMs), 0.75)} | ${quantile(rows.map(r => r.serverSamplePeakRssKiB), 1)} | ${queryCancels} / ${cancelled.length - queryCancels} |`);
}
const summary = [`Validated samples: ${results.length}/${cases.length * profiles.length * actions.length * repetitions * 2}. Failures: ${failures.length}.`, "", ...lines, ""].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
assert.equal(failures.length, 0, `${failures.length} measurement attempts failed`);

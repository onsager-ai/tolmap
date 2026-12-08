import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { appendFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { get } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { brotliDecompressSync, gunzipSync } from "node:zlib";

const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))("playwright");
const [base, root, serverPid, mainBase, mode] = process.argv.slice(2);
assert(["latency", "parity", "perf"].includes(mode), "expected latency, parity or perf mode");
// GNU timeout sends TERM first. Exiting runs Playwright's synchronous
// process-tree cleanup before timeout can send KILL.
process.once("SIGTERM", () => process.exit(124));
const cases = JSON.parse(await readFile(join(root, "cases.json"), "utf8"));
const profiles = [
  { name: "slow-4g", width: 390, height: 844, rtt: 150, down: 200_000, up: 93_750, cpu: 4 },
  { name: "broadband", width: 1280, height: 820, rtt: 25, down: 5_000_000, up: 1_250_000, cpu: 1 },
];
const actions = ["overview", "search", "district", "district-detail"];
const repetitions = 3;
const target = "0";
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
    totals() {
      const phases = {};
      for (const row of rows.values()) {
        if (!row.local) continue;
        const phase = phases[row.stage] ??= { requests: 0, completed: 0, wireBytes: 0, partialBodyBytes: 0 };
        phase.requests++;
        if (row.wire != null) {
          phase.completed++;
          phase.wireBytes += row.wire;
        } else {
          phase.partialBodyBytes += row.dataBytes;
        }
      }
      return phases;
    },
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

class DeadlineExceeded extends Error {}

function within(ms, task) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceeded(`deadline exceeded after ${ms} ms`)), ms);
  });
  return Promise.race([deadline, Promise.resolve().then(task)]).finally(() => clearTimeout(timer));
}

function abortBrowserPhase(error, visit) {
  // Playwright kills outstanding browser processes on Node exit.
  writeSync(2, JSON.stringify({ kind: "failed-browser", ...visit, ...failureDetails(error) }) + "\n");
  process.exit(1);
}

async function withBrowser(profile, disk, run, {
  origin = "candidate", progress, throttle = true, perf = false, deadlineMs = 75_000,
} = {}) {
  const phone = profile.width === 390;
  let context;
  let browserCdp = null;
  let stage;
  const step = next => {
    stage = next;
    progress?.(stage);
  };
  const visit = async () => {
    step("launch Chromium");
    context = await chromium.launchPersistentContext(disk, {
      timeout: 30_000,
      viewport: { width: profile.width, height: profile.height }, isMobile: phone, hasTouch: phone,
      colorScheme: "light", reducedMotion: perf ? "no-preference" : "reduce", serviceWorkers: "block",
      args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    step("configure Chromium");
    const page = context.pages()[0];
    page.setDefaultTimeout(35_000);
    await page.addInitScript(perf ? installPerfRecorder : () => {
      const startup = { firstMs: null, bootSeen: false, gapFrames: 0 };
      window.tolmapStartupMeasurement = startup;
      const frame = now => {
        if (document.querySelector("svg.map-svg path.hit[data-k^='d:']")) return;
        const progress = [...document.querySelectorAll("[data-map-progress]")].find(el =>
          el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.textContent.trim());
        if (progress) {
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
    if (throttle) {
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false, latency: profile.rtt, downloadThroughput: profile.down,
        uploadThroughput: profile.up, connectionType: phone ? "cellular4g" : "ethernet",
      });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
    }
    const { product } = await cdp.send("Browser.getVersion");
    if (perf) {
      browserCdp = (await context.browser()?.newBrowserCDPSession().catch(() => null)) ?? null;
    }
    step("exercise viewer");
    const result = await run(page, trace, phone, step, cdp, browserCdp);
    assert.deepEqual(errors, [], "viewer raised a JavaScript error");
    return { ...result, chromium: product };
  };
  try {
    return await within(deadlineMs, visit);
  } catch (error) {
    error.visit = { origin, stage };
    if (!context && error instanceof DeadlineExceeded) abortBrowserPhase(error, { profile: profile.name });
    throw error;
  } finally {
    if (context) {
      step("close Chromium");
      try {
        await within(5_000, async () => {
          await browserCdp?.detach().catch(() => {});
          await context.close();
        });
      } catch (error) {
        // Abort this phase if the browser could leak into subsequent samples.
        abortBrowserPhase(error, { origin, stage, profile: profile.name });
      }
    }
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

async function checkCommonDistrict(info) {
  const all = [];
  for (const profile of profiles) {
    const result = await disposable(disk => withBrowser(profile, disk, async page => {
      await visit(page, info);
      return { hits: await hitTargets(page, info.districts) };
    }));
    all.push(result.hits);
  }
  // Both earlier full-detail baselines used district 0 on these exact pins.
  assert(all.every(hits => hits[target]) && info.landmarks[target]?.length,
    "baseline district 0 is not hittable on both profiles");
}

async function mapEncoding(info, target) {
  const url = `${base}/api/maps/snapshot/${info.snapshot}/query?kind=district&district=${target}`;
  let digest;
  for (const coding of ["identity", "br", "gzip"]) {
    const measurement = await timed(async () => {
      const { headers, body } = await new Promise((resolve, reject) => {
        get(url, { signal: AbortSignal.timeout(15_000), headers: { "accept-encoding": coding } }, response => {
          const chunks = [];
          response.on("data", chunk => chunks.push(chunk));
          response.on("error", reject);
          response.on("end", () => resolve({ headers: response.headers, body: Buffer.concat(chunks), status: response.statusCode }));
        }).on("error", reject);
      }).then(response => {
        assert.equal(response.status, 200, "district encoding probe did not return a saved piece");
        return response;
      });
      assert.equal(headers["content-encoding"], coding === "identity" ? undefined : coding);
      assert.match(headers.vary ?? "", /(?:^|, *)accept-encoding(?:,|$)/i);
      assert.equal(headers["cache-control"], "private, max-age=3600, immutable");
      return { body, headers };
    });
    const { body, headers, ...metrics } = measurement;
    const decoded = coding === "br" ? brotliDecompressSync(body) : coding === "gzip" ? gunzipSync(body) : body;
    const contentDigest = createHash("sha256").update(decoded).digest("hex");
    if (coding === "identity") digest = contentDigest;
    else assert(contentDigest === digest, "encoding changed the district payload");
    const fields = coding === "identity"
      ? Object.fromEntries(Object.entries(JSON.parse(decoded).data)
          .map(([field, value]) => [field, Buffer.byteLength(JSON.stringify(value))]))
      : undefined;
    report("encoding", { map: info.name, coding, headers: safeHeaders(headers), encodedBytes: body.length,
      decodedBytes: decoded.length, fieldBytes: fields, ...metrics });
  }
}

const fileGeometry = 'svg.map-svg [data-k^="f:"], svg.map-svg [data-footprint-batch]';
const geometryModes = [
  ["churn", "?layer=c"],
  ["complexity", "?layer=x"],
  ["package", "?layer=p"],
  ["folder", null],
  ["compare", "?compare=true"],
];

async function geometryAndSelection(page, phone, origin, info, mode, query, step) {
  step("navigate to saved view");
  await page.goto(`${origin}/snapshot/${info.snapshot}${query}`, { waitUntil: "commit" });
  step("await decoded whole-map transfer");
  // Check completed transfers in the viewer. The first response with OK
  // headers can still be canceled, leaving Playwright's finished() pending.
  const wholeUrl = `${origin}/api/maps/snapshot/${info.snapshot}`;
  const transfer = await page.waitForFunction(url =>
    performance.getEntriesByName(url, "resource")
      .find(entry => entry.responseStatus === 200 && entry.decodedBodySize > 0)?.decodedBodySize,
    wholeUrl);
  const wholeMapBytes = await transfer.jsonValue();
  const geometry = page.locator(fileGeometry);
  step("await file geometry");
  await geometry.first().waitFor({ state: "attached" });
  step("read geometry and coloring");
  const rows = await geometry.evaluateAll(elements => elements.map(el => [
    el.tagName, ...["data-k", "data-footprint-batch", "d", "cx", "cy", "r",
      "x", "y", "width", "height", "fill", "fill-opacity"].map(attr => el.getAttribute(attr)),
  ]));
  const signature = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  const colorCount = new Set(rows.map(row => row.at(-2))).size;
  assert(rows.length > 0 && colorCount > 1, "file geometry or coloring was absent");
  if (mode === "churn") {
    step("find a hittable file footprint");
    const point = await page.evaluate(() => {
      // Probe the unobscured viewport at a fixed cost regardless of file count.
      const divisions = 12;
      for (let row = 0; row < divisions; row++) {
        const y = Math.round(100 + (innerHeight - 340) * (row + 0.5) / divisions);
        for (let col = 0; col < divisions; col++) {
          const x = Math.round(20 + (innerWidth - 40) * (col + 0.5) / divisions);
          const hit = document.elementFromPoint(x, y)?.closest("[data-k]");
          if (hit?.matches('svg.map-svg [data-footprint-cell][data-k^="f:"]')) {
            const { left, top, width, height } = hit.getBoundingClientRect();
            return { x, y, key: hit.getAttribute("data-k"), district: hit.getAttribute("data-footprint-district"),
              path: hit.querySelector("title")?.textContent.split("\n")[0], bounds: [left, top, width, height] };
          }
        }
      }
      return null;
    });
    assert(point?.path && point.district != null, "no identifiable rendered file footprint could be tapped");
    const tap = ({ x, y }) => phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    step("tap footprint and await district card");
    await tap(point);
    const firstTapFinished = performance.now();
    await page.locator('[data-sheet-card="district"]').waitFor({ state: "visible" });
    const district = new URL(page.url()).searchParams;
    assert(district.get("d") === point.district && !district.has("file"),
      "first footprint tap did not select the footprint's district");

    step("recheck the same footprint after district selection");
    // gestures.ts treats nearby touch taps within 300 ms as zoom. The
    // district card can appear within that window, so give the first tap
    // time to expire before testing the next single tap.
    if (phone) await delay(350);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const { second, originalHit, bounds } = await page.evaluate(({ x, y, key }) => {
      const cell = document.querySelector(`svg.map-svg [data-footprint-cell][data-k="${key}"]`);
      const isCell = (el) => cell != null && el?.closest("[data-k]") === cell;
      const original = document.elementFromPoint(x, y);
      const originalHit = isCell(original) ? "same footprint"
        : original?.closest("[data-phone-sheet]") ? "phone sheet"
        : original?.closest("svg.map-svg") ? "other map geometry" : "outside map";
      if (!cell) return { second: null, originalHit, bounds: null };
      const { left, top, right, bottom, width, height } = cell.getBoundingClientRect();
      const bounds = [left, top, width, height];
      if (isCell(original)) return { second: { x, y }, originalHit, bounds };
      // Selecting the district can move the camera or paint labels over the
      // first point. Look only within the original file's visible bounds.
      const fractions = [0.5, 0.25, 0.75, 0.1, 0.9];
      const x0 = Math.max(0, left);
      const y0 = Math.max(0, top);
      const w = Math.min(innerWidth, right) - x0;
      const h = Math.min(innerHeight, bottom) - y0;
      if (w > 0 && h > 0) {
        for (const dy of fractions) for (const dx of fractions) {
          const x = Math.round(x0 + dx * w);
          const y = Math.round(y0 + dy * h);
          if (isCell(document.elementFromPoint(x, y))) return { second: { x, y }, originalHit, bounds };
        }
      }
      return { second: null, originalHit, bounds };
    }, point);
    step(`verified footprint hit after ${round(performance.now() - firstTapFinished)} ms; original hit: ${originalHit}; bounds changed: ${point.bounds.some((value, i) => value !== bounds?.[i])}; second point found: ${!!second}`);
    assert(second, "the same file footprint had no verified tap point after district selection");

    step("tap footprint again and await exact file selection");
    await tap(second);
    await page.waitForURL(url => url.searchParams.get("file") === point.path);
    step("await the selected file card and link counts");
    const card = page.locator('[data-sheet-card="file"]');
    await card.locator("[data-link-counts]").waitFor({ state: "visible" });
    await card.getByText(point.path, { exact: true }).first().waitFor({ state: "visible" });
    return { signature, rows: rows.length, colorCount, wholeMapBytes, selected: createHash("sha256").update(point.path).digest("hex") };
  }
  return { signature, rows: rows.length, colorCount, wholeMapBytes };
}

async function detailRecovery(page, phone, info, target, file, step) {
  step("hold first detail request");
  let fail;
  const release = new Promise(resolve => { fail = resolve; });
  let requests = 0;
  await page.route(url => url.pathname.endsWith("/query") &&
    url.searchParams.get("kind") === "district" && url.searchParams.get("district") === target, async route => {
    if (++requests !== 1) return route.continue();
    await release;
    await route.fulfill({ status: 503, json: { error: "test_unavailable" } });
  });
  try {
    step("open district card");
    await visit(page, info);
    const { x, y } = (await hitTargets(page, { [target]: info.districts[target] }))[target];
    if (phone) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    const district = page.locator('[data-sheet-card="district"]');
    if (phone) await button(district.getByRole("button", { name: "Details", exact: true }), phone);
    const path = info.landmarks[target][0];
    const landmark = district.getByRole("button", { name: path, exact: true });
    step("open detail and verify pending state");
    await button(file ? landmark : district.locator("[data-district-files-toggle]"), phone);
    const card = file ? page.locator('[data-sheet-card="file"]') : district;
    const note = card.locator("[data-detail-status]");
    await note.and(card.locator('[data-detail-status="pending"]')).waitFor({ state: "visible" });
    if (file) await card.getByText(path, { exact: true }).first().waitFor({ state: "visible" });
    else await landmark.waitFor({ state: "visible" });
    step("return 503 and verify failed state");
    fail();
    await note.and(card.locator('[data-detail-status="failed"]')).waitFor({ state: "visible" });
    if (file) await card.getByText(path, { exact: true }).first().waitFor({ state: "visible" });
    else await landmark.waitFor({ state: "visible" });
    step("retry and verify loaded detail");
    await button(note.getByRole("button", { name: "Retry", exact: true }), phone);
    await card.locator(file ? "[data-link-counts]" : "[data-district-key-file]").first().waitFor({ state: "visible" });
    assert(requests >= 2, "retry did not issue a new request");
  } finally {
    fail();
  }
}

function failureDetails(error) {
  // Playwright exception text can contain third-party paths or DOM.
  const safeMessage = error instanceof assert.AssertionError || error instanceof DeadlineExceeded;
  return { ...error.visit, type: error.constructor.name,
    reason: safeMessage ? error.message.split("\n")[0] : "viewer or request did not complete" };
}

async function verify(map, check, action) {
  try {
    report(check.kind, { map, ...check.meta, ...await action() });
  } catch (error) {
    const failure = { map, check: check.kind, ...check.meta, ...failureDetails(error) };
    failures.push(failure);
    report("failed-sample", failure);
  }
}

async function checkPersonalViewer(info, target) {
  await verify(info.name, { kind: "encoded-payload", meta: {} }, () => mapEncoding(info, target));
  for (const profile of profiles) {
    const visit = (check, origin, run) => disposable(disk => withBrowser(profile, disk, run, {
      origin,
      // These checks compare geometry and interaction at each viewport.
      throttle: false,
      progress: stage => report("parity-step", { map: info.name, check: check.kind, ...check.meta, origin, stage }),
    }));
    for (const [mode, suffix] of geometryModes) {
      const query = suffix ?? `?dir=${encodeURIComponent(info.path.split("/").slice(0, -1).join("/"))}`;
      const check = { kind: "geometry", meta: { profile: profile.name, mode } };
      const visitMode = (origin, url) => visit(check, origin, (page, _trace, phone, step) =>
        geometryAndSelection(page, phone, url, info, mode, query, step));
      await verify(info.name, check, async () => {
        const baseline = await visitMode("main", mainBase);
        const candidate = await visitMode("candidate", base);
        assert.deepEqual(candidate, baseline, "personal view geometry and selection differ from main");
        return candidate;
      });
    }
    for (const file of [false, true]) {
      const check = { kind: "detail-recovery", meta: { profile: profile.name, file } };
      await verify(info.name, check, () => visit(check, "candidate", (page, _trace, phone, step) =>
        detailRecovery(page, phone, info, target, file, step)));
    }
  }
}

async function exercise(page, trace, phone, action, info, target, step) {
  if (action !== "overview") {
    step("open overview for action");
    await visit(page, info);
    await hitTargets(page, { [target]: info.districts[target] });
    await trace.settle();
  }
  if (action === "overview") {
    step("render overview and verify startup progress");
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
        "the HTML map loader was not visible before the first map frame");
      return { progressMs: startup.firstMs == null ? null : round(Math.max(startup.firstMs, startup.firstPaintMs ?? 0)) };
    });
  }
  if (action === "search") {
    step("search for the exact test file");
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
      step("select the exact test file");
      await button(exact, phone);
      await card.and(page.locator("[data-file-test]")).waitFor({ state: "visible" });
      assert((await card.innerText()).includes(info.path), "picked result opened the wrong file");
      return { actionableMs, fullFileMs: round(performance.now() - opened) };
    });
  }
  step("open district and verify usable landmark");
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
    step("expand district detail");
    trace.phase(action);
    return timed(async () => {
      await button(card.locator("[data-district-files-toggle]"), phone);
      await card.locator("[data-district-key-file]").first().waitFor({ state: "visible" });
      return {};
    });
  }
  step("open landmark file");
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

async function measureLatency() {
  report("protocol", { profiles, repetitions, bytes: "Wire from CDP loadingFinished. Encoded and decoded body sizes from same-origin Resource Timing. Partial encoded bytes from CDP dataReceived." });
  const idle = await timed(async () => { await delay(750); return {}; });
  report("server-idle", idle);

  for (const info of cases) {
    try { await checkCommonDistrict(info); }
    catch (error) {
      const failure = { map: info.name, check: "common hittable district", ...failureDetails(error) };
      failures.push(failure);
      report("failed-sample", failure);
      continue;
    }
    report("fixture", { map: info.name, files: info.mappedFiles, tests: info.mappedTests, district: Number(target) });
    for (const profile of profiles) for (const action of actions) for (let repetition = 1; repetition <= repetitions; repetition++) {
      await disposable(async disk => {
        let coldUrls;
        for (const cache of ["cold", "warm"]) {
          const id = { map: info.name, profile: profile.name, cache, action, repetition };
          try {
            const row = await withBrowser(profile, disk, async (page, trace, phone, step) => {
              const measurements = await exercise(page, trace, phone, action, info, target, step);
              step("settle and capture query traffic");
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
            const failure = { ...id, ...failureDetails(error) };
            failures.push(failure);
            report("failed-sample", failure);
            if (cache === "cold") break;
          }
        }
      });
    }
  }
}

const perfProfiles = [
  { name: "desktop", width: 1440, height: 900, cpu: 1, overviewMs: 3000, fps: 50 },
  { name: "phone", width: 390, height: 844, cpu: 4, overviewMs: 5000, fps: 30 },
];
const footprints = "svg.map-svg [data-footprint-district]";
const MB = 1_000_000;

function installPerfRecorder() {
  const tasks = [];
  const record = entries => tasks.push(...entries.map(({ startTime, duration }) => ({ startTime, duration })));
  const observer = new PerformanceObserver(list => record(list.getEntries()));
  observer.observe({ type: "longtask", buffered: true });
  const perf = window.tolmapPerf = {
    gesture: null,
    longTasks() {
      record(observer.takeRecords());
      return tasks;
    },
  };
  function frame(now) {
    const g = perf.gesture;
    if (g) {
      const previewing = document.querySelector(".map-layer.previewing, svg.map-svg.previewing") != null;
      if (previewing) {
        if (!g.previewSeen) g.lastFrame = now;
        else if (g.lastFrame != null && g.settledMs == null) g.intervals.push(now - g.lastFrame);
        g.lastFrame = now;
        g.previewSeen = true;
        g.settledMs = null;
        g.detailMs = null;
      } else if (g.previewSeen) {
        if (g.lastFrame != null && g.settledMs == null) g.intervals.push(now - g.lastFrame);
        g.lastFrame = now;
        g.settledMs ??= now;
        if (g.watchDetail && g.detailMs == null) {
          const footprint = document.querySelector("svg.map-svg [data-footprint-district]");
          if (footprint) {
            g.detailMs = performance.now();
            g.detailDistrict = Number(footprint.getAttribute("data-footprint-district"));
          }
        }
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

async function startPerfGesture(page, watchDetail = false) {
  return page.evaluate(watchDetail => {
    window.tolmapPerf.gesture = { intervals: [], watchDetail };
    return performance.now();
  }, watchDetail);
}

async function endPerfGesture(page) {
  const settled = await page.waitForFunction(() => window.tolmapPerf.gesture.settledMs);
  await settled.dispose();
  return page.evaluate(() => {
    const { settledMs, intervals } = window.tolmapPerf.gesture;
    return { settledMs, intervals };
  });
}

async function procText(pid, file) {
  try {
    return await readFile(`/proc/${pid}/${file}`, "utf8");
  } catch (error) {
    if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
    return "";
  }
}

async function rendererPids(disk) {
  if (process.platform !== "linux") return [];
  // The per-thread children lists missed Playwright's Chromium processes on CI.
  const pids = (await readdir("/proc")).filter(pid => /^\d+$/.test(pid));
  const processes = await Promise.all(pids.map(pid => Promise.all([
    procText(pid, "cmdline"), procText(pid, "status"),
  ])));
  const childrenByPpid = new Map();
  const argvByPid = new Map();
  const matchingPids = [];
  for (const [i, pid] of pids.entries()) {
    const [cmdline, status] = processes[i];
    const ppid = /^PPid:\s+(\d+)/m.exec(status)?.[1];
    if (ppid !== undefined) {
      if (!childrenByPpid.has(ppid)) childrenByPpid.set(ppid, []);
      childrenByPpid.get(ppid).push(pid);
    }
    const argv = cmdline.split(/[\0 ]+/).filter(Boolean);
    argvByPid.set(pid, argv);
    if (argv.includes(`--user-data-dir=${disk}`) ||
        argv.some((arg, i) => arg === "--user-data-dir" && argv[i + 1] === disk)) {
      matchingPids.push(pid);
    }
  }

  const browserPids = matchingPids.filter(pid => !argvByPid.get(pid).some(arg => arg.startsWith("--type=")));
  const pending = browserPids.length ? browserPids : matchingPids;
  const seen = new Set();
  const renderers = [];
  while (pending.length) {
    const pid = pending.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (argvByPid.get(pid).includes("--type=renderer")) renderers.push(pid);
    pending.push(...(childrenByPpid.get(pid) ?? []));
  }
  return renderers;
}

async function perfMemory(page, cdp, disk, collect = false, browserCdp = null) {
  if (collect) await cdp.send("HeapProfiler.collectGarbage");
  const { metrics } = await cdp.send("Performance.getMetrics");
  const heapBytes = metrics.find(({ name }) => name === "JSHeapUsedSize")?.value;
  assert(Number.isFinite(heapBytes) && heapBytes > 0, "CDP did not report JSHeapUsedSize");
  const { nodes: domNodes } = await cdp.send("Memory.getDOMCounters");
  const svgNodes = await page.locator("svg.map-svg *").count();
  let pids = [];
  if (browserCdp) {
    try {
      const { processInfo = [] } = await browserCdp.send("SystemInfo.getProcessInfo");
      pids = processInfo
        .filter(proc => proc.type === "renderer" && Number.isInteger(proc.id) && proc.id > 0)
        .map(proc => String(proc.id));
    } catch {
      // Use /proc when browser-level process information is unavailable.
    }
  }
  if (!pids.length) pids = await rendererPids(disk);
  const statuses = await Promise.all(pids.map(pid => procText(pid, "status")));
  const maxKiB = key => {
    const values = statuses.flatMap(status => {
      const match = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(status);
      return match ? [Number(match[1])] : [];
    });
    return values.length ? Math.max(...values) : null;
  };
  return { heapBytes, domNodes, svgNodes, rendererRssKiB: maxKiB("VmRSS"), rendererHwmKiB: maxKiB("VmHWM") };
}

async function panPerf(page, cdp, phone, { x, y }, width) {
  const distance = x < width / 2 ? 64 : -64;
  const pointer = (type, x) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }],
  });
  if (phone) await pointer("touchStart", x);
  else await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    const next = x + distance * i / 12;
    if (phone) await pointer("touchMove", next);
    else await page.mouse.move(next, y);
    await delay(25);
  }
  if (phone) await pointer("touchEnd");
  else await page.mouse.up();
}

async function perfOverview(page) {
  await page.locator("svg.map-svg path.hit[data-k^='d:']").first().waitFor({ state: "visible" });
  await page.locator(fileGeometry).first().waitFor({ state: "detached" });
}

async function perfVisit(page, trace, phone, step, cdp, browserCdp, info, profile, disk) {
  page.setDefaultTimeout(12_000);
  await cdp.send("Performance.enable");
  await cdp.send("HeapProfiler.enable");
  if (phone) await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
  const windows = [];
  const gestures = {};
  const memory = {};
  const finishWindow = async (name, start) => {
    await trace.settle();
    windows.push([name, start, await page.evaluate(() => performance.now())]);
  };

  step("render a usable overview");
  trace.phase("overview");
  const start = performance.now();
  await visit(page, info);
  // Reuse the baseline district and verify its hit target with fonts loaded.
  const anchor = (await hitTargets(page, { [target]: info.districts[target] }))[target];
  await perfOverview(page);
  const overviewMs = performance.now() - start;
  await finishWindow("overview", 0);
  memory.overview = await perfMemory(page, cdp, disk, false, browserCdp);

  step("zoom in and wait for settled footprints");
  trace.phase("zoom-in");
  await page.mouse.move(anchor.x, anchor.y);
  const zoomStart = await startPerfGesture(page, true);
  // Real wheel input on both viewports, as in check-view-stability.mjs.
  // Keep the target under the pointer and get past the detail fetch gate.
  for (let i = 0; i < 11; i++) {
    await page.mouse.wheel(0, -160);
    await delay(25);
  }
  gestures.zoomIn = await endPerfGesture(page);
  const detail = await page.waitForFunction(() => {
    const { detailMs, settledMs, detailDistrict } = window.tolmapPerf.gesture;
    return detailMs != null && { delayMs: detailMs - settledMs, district: detailDistrict };
  });
  const detailRender = await detail.jsonValue();
  await detail.dispose();
  await finishWindow("zoom-in", zoomStart);
  memory.zoomed = await perfMemory(page, cdp, disk, false, browserCdp);

  step("pan the detailed map");
  trace.phase("pan");
  const panStart = await startPerfGesture(page);
  await panPerf(page, cdp, phone, anchor, profile.width);
  gestures.pan = await endPerfGesture(page);
  await finishWindow("pan", panStart);
  await page.locator(footprints).first().waitFor({ state: "attached" });
  memory.panned = await perfMemory(page, cdp, disk, false, browserCdp);
  memory.zoomedCollected = await perfMemory(page, cdp, disk, true, browserCdp);

  step("zoom out to the fitted overview");
  trace.phase("zoom-out");
  const fit = page.getByRole("button", { name: "Fit map", exact: true });
  const zoomOutStart = await startPerfGesture(page);
  await button(fit, phone);
  gestures.zoomOut = await endPerfGesture(page);
  await perfOverview(page);
  await finishWindow("zoom-out", zoomOutStart);
  const longTasks = await page.evaluate(windows => {
    const tasks = window.tolmapPerf.longTasks();
    return Object.fromEntries(windows.map(([name, start, end]) => {
      const durations = tasks.filter(task => task.startTime >= start && task.startTime <= end).map(task => task.duration);
      return [name, { count: durations.length, maxMs: Math.max(0, ...durations) }];
    }));
  }, windows);
  memory.returned = await perfMemory(page, cdp, disk, false, browserCdp);
  memory.returnedCollected = await perfMemory(page, cdp, disk, true, browserCdp);

  const cycles = [];
  const card = page.locator('[data-sheet-card="district"]');
  const rows = page.locator("[data-district-index-row]");
  // The index lists large districts first and stays usable even when fewer
  // than five district labels fit on the phone's map.
  const districts = await rows.evaluateAll((rows, names) => rows
    .map(row => row.getAttribute("data-district-index-row"))
    .filter(id => Object.hasOwn(names, id)).slice(0, 5), info.districts);
  assert.equal(new Set(districts).size, 5, "expected five distinct districts in the overview index");
  for (const [index, district] of districts.entries()) {
    step(`open and close district ${index + 1} of 5`);
    trace.phase(`cycle-${index + 1}`);
    if (phone) await button(page.locator("[data-sheet-grabber]"), phone);
    const row = page.locator(`[data-district-index-row="${district}"]`);
    await button(phone ? row.getByRole("button").first() : row, phone);
    await page.waitForURL(url => url.searchParams.get("d") === district);
    await card.waitFor({ state: "visible" });
    if (phone) await button(card.getByRole("button", { name: "Details", exact: true }), phone);
    const files = card.locator("[data-district-files-toggle]");
    // Desktop remembers the expanded disclosure across district cards.
    if (await files.getAttribute("aria-expanded") === "false") await button(files, phone);
    await card.locator("[data-district-key-file]").first().waitFor({ state: "visible" });
    const opened = await perfMemory(page, cdp, disk, false, browserCdp);
    await button(phone ? card.getByRole("button", { name: "Clear selection", exact: true })
      : page.getByRole("button", { name: "Back one card", exact: true }), phone);
    await page.waitForURL(url => !url.searchParams.has("d"));
    await card.waitFor({ state: "hidden" });
    await startPerfGesture(page);
    await button(fit, phone);
    await endPerfGesture(page);
    await page.evaluate(() => { window.tolmapPerf.gesture = null; });
    await perfOverview(page);
    await trace.settle();
    const closed = await perfMemory(page, cdp, disk, true, browserCdp);
    cycles.push({ district: Number(district), opened, closed });
  }
  return { overviewMs, detailRender, gestures, longTasks, memory, cycles, network: trace.totals() };
}

function frameSummary(intervals) {
  const total = intervals.reduce((sum, ms) => sum + ms, 0);
  const histogram = { le16_7: 0, le33_4: 0, le50: 0, le100: 0, gt100: 0 };
  for (const ms of intervals) {
    if (ms <= 16.7) histogram.le16_7++;
    else if (ms <= 33.4) histogram.le33_4++;
    else if (ms <= 50) histogram.le50++;
    else if (ms <= 100) histogram.le100++;
    else histogram.gt100++;
  }
  return { frames: intervals.length, fps: total ? intervals.length * 1000 / total : 0,
    over50Share: total ? (histogram.le100 + histogram.gt100) / intervals.length : null, histogram };
}

function maxSample(samples, key) {
  const values = samples.map(sample => sample[key]).filter(value => value != null);
  return values.length ? Math.max(...values) : null;
}

async function measurePerf() {
  // T3 Code is the incident pin even though Magpie has slightly more mapped files.
  const info = cases.find(({ name }) => name === "t3code") ?? [...cases].sort((a, b) => b.mappedFiles - a.mappedFiles)[0];
  assert(info, "no prepared map case for the perf gate");
  const inputs = JSON.parse(await readFile(join(root, "inputs.json"), "utf8"));
  const commit = inputs.find(({ name }) => name === info.name)?.commit;
  assert(commit, "perf fixture has no recorded source pin");
  const rows = [];
  for (const profile of perfProfiles) {
    const id = { map: info.name, commit, files: info.mappedFiles, profile: profile.name,
      viewport: { width: profile.width, height: profile.height }, cpuThrottle: profile.cpu };
    const failures = [];
    try {
      const { gestures, cycles, memory, longTasks, ...metrics } = await disposable(disk =>
        withBrowser(profile, disk, (page, trace, phone, step, cdp, browserCdp) =>
          perfVisit(page, trace, phone, step, cdp, browserCdp, info, profile, disk),
          { throttle: false, perf: true, deadlineMs: 180_000 }));
      const frames = Object.fromEntries(Object.entries(gestures).map(([name, { intervals }]) => [name, frameSummary(intervals)]));
      const peakLongTaskMs = Math.max(...Object.values(longTasks).map(({ maxMs }) => maxMs));
      const samples = [...Object.values(memory), ...cycles.flatMap(({ opened, closed }) => [opened, closed])];
      const peakHeapBytes = maxSample(samples, "heapBytes");
      const peakRendererRssKiB = maxSample(samples, "rendererRssKiB");
      const peakRendererHwmKiB = maxSample(samples, "rendererHwmKiB");
      const check = (pass, label, actual, budget) => {
        if (!pass) failures.push(`${label} was ${actual}; expected ${budget}`);
      };
      check(metrics.overviewMs < profile.overviewMs, "cold usable overview (ms)", round(metrics.overviewMs), `< ${profile.overviewMs}`);
      for (const [name, { fps, over50Share }] of Object.entries(frames)) {
        check(fps >= profile.fps, `${name} (fps)`, round(fps), `>= ${profile.fps}`);
        check(over50Share != null && over50Share < 0.05, `${name} frames >50 ms (%)`,
          over50Share == null ? "no frames" : round(over50Share * 100), "< 5");
      }
      check(peakLongTaskMs <= 200, "longest main-thread task (ms)", peakLongTaskMs, "<= 200");
      check(metrics.detailRender.delayMs <= 1000, "settle to file footprints (ms)", round(metrics.detailRender.delayMs), "<= 1000");
      if (profile.name === "phone") {
        check(peakHeapBytes < 300 * MB, "peak sampled JS heap (MB)", round(peakHeapBytes / MB), "< 300");
        const rssPeak = peakRendererHwmKiB ?? peakRendererRssKiB;
        if (process.platform === "linux" && (rssPeak == null || rssPeak <= 0)) {
          failures.push("phone renderer RSS unavailable on Linux — renderer PID discovery failed");
        } else if (rssPeak != null) {
          check(rssPeak * 1024 < 300 * MB, "peak renderer RSS (MB)", round(rssPeak * 1024 / MB), "< 300");
        }
      }
      check(memory.returnedCollected.heapBytes < memory.zoomedCollected.heapBytes, "post-GC overview heap (bytes)",
        memory.returnedCollected.heapBytes, `< post-GC zoomed heap (${memory.zoomedCollected.heapBytes})`);

      const closed = cycles.map(({ closed }) => closed);
      const growth = {};
      for (const [key, limit, noise] of [["heapBytes", 10 * MB, 256 * 1024], ["domNodes", 50, 0], ["svgNodes", 50, 0]]) {
        const samples = closed.map(sample => sample[key]);
        const delta = Math.max(...samples) - memory.returnedCollected[key];
        const monotonic = samples.slice(1).every((value, i) => value - samples[i] > noise);
        growth[key] = { delta, monotonic };
        check(delta <= limit, `closed district ${key} growth`, delta, `<= ${limit}`);
        if (monotonic) failures.push(`closed district ${key} grew at every cycle: ${samples.join(", ")}`);
      }
      rows.push({ ...id, ...metrics, frames, cycles, memory, longTasks, peakLongTaskMs, peakHeapBytes, peakRendererRssKiB,
        peakRendererHwmKiB, growth, failures });
    } catch (error) {
      const failure = failureDetails(error);
      failures.push(`${failure.stage ?? "run benchmark"}: ${failure.reason}`);
      rows.push({ ...id, failures });
    }
    report("perf", rows.at(-1));
  }
  return rows;
}

async function summarizePerf(rows) {
  const format = value => value == null ? "unavailable" : round(value);
  const frameValues = (row, fn) => Object.values(row.frames).map(frame => format(fn(frame))).join(" / ");
  const rendererPeak = row => {
    const rssKiB = row.peakRendererHwmKiB ?? row.peakRendererRssKiB;
    return format(rssKiB == null ? null : rssKiB * 1024 / MB);
  };
  const networkTotal = (row, key) => Object.values(row.network).reduce((sum, phase) => sum + phase[key], 0);
  const metrics = [
    ["Cold usable overview (ms)", row => round(row.overviewMs)],
    ["FPS (in / pan / out)", row => frameValues(row, frame => frame.fps)],
    ["Frames >50 ms (%)", row => frameValues(row, frame => frame.over50Share == null ? null : frame.over50Share * 100)],
    ["Longest main-thread task (ms)", row => row.peakLongTaskMs],
    ["Settle to file footprints (ms)", row => round(row.detailRender.delayMs)],
    ["Peak sampled JS heap (MB)", row => round(row.peakHeapBytes / MB)],
    ["Peak renderer RSS (MB)", rendererPeak],
    ["Post-GC heap, zoomed → overview (MB)", row =>
      `${round(row.memory.zoomedCollected.heapBytes / MB)} → ${round(row.memory.returnedCollected.heapBytes / MB)}`],
    ["Closed growth (heap MB / DOM / SVG)", row =>
      `${round(row.growth.heapBytes.delta / MB)} / ${row.growth.domNodes.delta} / ${row.growth.svgNodes.delta}`],
    ["Same-origin requests", row => networkTotal(row, "requests")],
    ["Same-origin completed wire bytes", row => networkTotal(row, "wireBytes")],
  ];
  const lines = [
    `### Exact-pin viewer performance · ${rows[0].map} @ \`${rows[0].commit}\``,
    "",
    "| Metric | Desktop | Phone |",
    "|---|---:|---:|",
    ...metrics.map(([label, value]) => `| ${label} | ${rows.map(row => row.frames ? value(row) : "—").join(" | ")} |`),
  ];
  const violations = rows.flatMap(row => row.failures.map(failure => `${row.profile}: ${failure}`));
  if (violations.length) lines.push("", ...violations.map(violation => `- ${violation}`));
  const summary = lines.join("\n") + "\n";
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, "\n" + summary);
  assert.equal(violations.length, 0, `viewer perf gate failed\n${violations.join("\n")}`);
}

if (mode === "parity") {
  report("parity-protocol", { viewports: profiles.map(({ name, width, height }) => ({ name, width, height })),
    throttled: false, visitDeadlineMs: 75_000 });
  for (const info of cases) await checkPersonalViewer(info, target);
  const summary = `Saved-view parity, detail recovery and encoding failures: ${failures.length}.\n`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, "\n" + summary);
  assert.equal(failures.length, 0, "saved-view and response verification failed");
} else if (mode === "perf") {
  await summarizePerf(await measurePerf());
} else {
  await measureLatency();
  await summarizeLatency();
}

async function summarizeLatency() {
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
      if (action === "district-detail" && cache === "cold") {
        const mainMedian = { magpie: 5778.8, t3code: 8777.2 }[info.name];
        const median = quantile(rows.map(row => row.timeMs), 0.5);
        budgets.push(`${label}: full district detail median ${median} ms (prior median ${mainMedian} ms)`);
      }
      if (action === "search") budgets.push(`${label}: search result ${p75("actionableMs")} ms (target around 350 ms)`);
    }
    lines.push(`| ${info.name} | ${profile.name} | ${cache} | ${action} | ${rows.length} | ${quantile(rows.map(r => r.timeMs), 0.5)} / ${p75("timeMs")} | ${p75("progressMs")} | ${p75("actionableMs")} | ${p75("fullFileMs")} | ${p75("wireBytes")} | ${p75("serverCpuMs")} | ${quantile(rows.map(r => r.serverSamplePeakRssKiB), 1)} | ${queryCancels} / ${cancelled.length - queryCancels} |`);
  }
  const summary = [`Validated samples: ${results.length}/${cases.length * profiles.length * actions.length * repetitions * 2}. Failures: ${failures.length}.`, "", ...lines, "", ...budgets.map(line => `- ${line}`), ""].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  assert.equal(failures.length, 0, `${failures.length} measurement attempts failed`);
  assert.equal(results.length, cases.length * profiles.length * actions.length * repetitions * 2,
    "latency run did not collect every planned sample");
  assert(!budgets.some(line => line.includes(" exceeds ")), "a required phone latency budget was exceeded");
}

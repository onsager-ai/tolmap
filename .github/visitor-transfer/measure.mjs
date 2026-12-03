import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { chromium } = require("playwright");
const [base, release] = process.argv.slice(2);
const profiles = [
  { name: "slow-4g", width: 390, height: 844, rtt: 150, down: 200_000, up: 93_750, cpu: 4 },
  { name: "broadband", width: 1280, height: 820, rtt: 25, down: 5_000_000, up: 1_250_000, cpu: 1 },
];
const cases = [
  { slug: "yetone/magpie", name: "magpie" },
  { slug: "pingdotgg/t3code", name: "t3code" },
];
const repetitions = 3;
const round = (value) => Math.round(value * 10) / 10;
const report = (kind, data) => console.log(JSON.stringify({ kind, ...data }));

function collect(cdp) {
  const rows = new Map();
  const failures = [];
  let stage = "startup";
  let last = performance.now();
  cdp.on("Network.requestWillBeSent", ({ requestId, request, timestamp, type }) => {
    const url = new URL(request.url);
    if (url.origin !== base || request.method !== "GET") failures.push("unexpected request");
    rows.set(requestId, { stage, path: url.pathname, start: timestamp, type, request });
    last = performance.now();
  });
  cdp.on("Network.requestWillBeSentExtraInfo", ({ requestId, headers }) => {
    const row = rows.get(requestId);
    if (row) row.requestHeaders = headers;
  });
  cdp.on("Network.requestServedFromCache", ({ requestId }) => {
    const row = rows.get(requestId);
    if (row) row.cached = true;
  });
  cdp.on("Network.responseReceived", ({ requestId, response, timestamp }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { response, responseAt: timestamp });
  });
  cdp.on("Network.responseReceivedExtraInfo", ({ requestId, statusCode, headersText }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { statusCode, headersText });
  });
  cdp.on("Network.loadingFinished", ({ requestId, timestamp, encodedDataLength }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { end: timestamp, encodedDataLength });
    last = performance.now();
  });
  cdp.on("Network.dataReceived", ({ requestId, dataLength }) => {
    const row = rows.get(requestId);
    if (row) row.decodedFromCDP = (row.decodedFromCDP ?? 0) + dataLength;
  });
  cdp.on("Network.loadingFailed", ({ requestId, errorText }) => {
    const row = rows.get(requestId);
    if (row) failures.push(`${row.path}: ${errorText}`);
  });

  return {
    phase: (next) => { stage = next; last = performance.now(); },
    async settle(quiet = 650) {
      const deadline = performance.now() + 20_000;
      while (performance.now() - last < quiet || [...rows.values()].some((row) => row.end == null)) {
        assert.deepEqual(failures, []);
        assert(performance.now() < deadline, "request settling timed out");
        await delay(40);
      }
      assert.deepEqual(failures, []);
    },
    snapshot() {
      const first = [...rows.values()][0].start;
      return [...rows.values()].map((row) => {
        assert(row.response && row.end != null, row.path);
        const headers = Object.fromEntries(Object.entries(row.response.headers)
          .map(([name, value]) => [name.toLowerCase(), value]));
        const status = row.statusCode ?? row.response.status;
        const cache = status === 304 ? "revalidated" : row.response.fromDiskCache ? "disk"
          : row.cached ? "memory" : "network";
        const sentBody = cache === "network" ? Number(headers["content-length"]) : 0;
        assert(Number.isInteger(sentBody) && sentBody >= 0, row.path);
        return {
          stage: row.stage, path: row.path, type: row.type, status, cache,
          encoding: headers["content-encoding"] ?? "identity",
          cacheControl: headers["cache-control"], protocol: row.response.protocol,
          wire: row.encodedDataLength, sentBody,
          decodedFromCDP: row.decodedFromCDP ?? null,
          rawHeaders: row.headersText == null ? null : Buffer.byteLength(row.headersText),
          startMs: round((row.start - first) * 1000),
          responseMs: round((row.responseAt - first) * 1000),
          endMs: round((row.end - first) * 1000),
          ...(row.requestHeaders ? {
            conditional: Object.keys(row.requestHeaders).some((key) => /^if-(none-match|modified-since)$/i.test(key)),
          } : {}),
        };
      });
    },
  };
}

async function withBrowser(profile, disk, action) {
  const phone = profile.width === 390;
  const context = await chromium.launchPersistentContext(disk, {
    viewport: { width: profile.width, height: profile.height },
    isMobile: phone, hasTouch: phone, colorScheme: "light", reducedMotion: "reduce",
    serviceWorkers: "block",
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  try {
    const page = context.pages()[0];
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const cdp = await context.newCDPSession(page);
    const trace = collect(cdp);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
    await cdp.send("Network.setBypassServiceWorker", { bypass: true });
    // Playwright route interception disables HTTP cache. Block off-origin
    // requests at Chromium's network layer and keep the HTTP cache enabled.
    await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: profile.rtt, downloadThroughput: profile.down,
      uploadThroughput: profile.up, connectionType: phone ? "cellular4g" : "ethernet",
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
    const { product } = await cdp.send("Browser.getVersion");
    const result = await action(page, trace, cdp, product);
    assert.deepEqual(errors, []);
    return result;
  } finally {
    await context.close();
  }
}

async function inProfile(run) {
  const disk = await mkdtemp(join(release, "visitor-profile-"));
  try {
    return await run(disk);
  } finally {
    await rm(disk, { recursive: true, force: true });
  }
}

async function validate(profile) {
  await inProfile(async (disk) => {
    for (const revisit of [false, true]) {
      await withBrowser(profile, disk, async (page, trace, cdp, version) => {
        await page.goto(base + "/__measure/timing-small");
        const metrics = await page.evaluate(async (revisit) => {
          const time = async (path) => {
            const response = await fetch("/__measure/" + path);
            const body = await response.arrayBuffer();
            const timing = performance.getEntriesByName(response.url).at(-1);
            return { bytes: body.byteLength, waitMs: timing.responseStart - timing.requestStart,
              totalMs: timing.responseEnd - timing.startTime, transfer: timing.transferSize };
          };
          const small = await time("timing-small");
          const large = await time("timing-large");
          const disk = await time("cache");
          const conditional = await time("revalidate");
          return { revisit, small, large, disk, conditional };
        }, revisit);
        await trace.settle();
        const rows = trace.snapshot();
        const cache = rows.find((row) => row.path === "/__measure/cache");
        const revalidate = rows.find((row) => row.path === "/__measure/revalidate");
        report("probe", { profile: profile.name, ...metrics, httpCache: cache, validator: revalidate });
        assert.equal(cache.cache, revisit ? "disk" : "network");
        assert.equal(cache.wire === 0, revisit);
        assert.equal(revalidate.status, revisit ? 304 : 200);
        assert(revalidate.wire > 0);
        assert.equal(revalidate.sentBody === 0, revisit);
        // Chromium can apply simulated latency before requestStart. Use the
        // full small fetch and subtract it from the large fetch for throughput.
        const latencyMs = metrics.small.totalMs;
        assert(latencyMs >= profile.rtt * 0.75 && latencyMs < profile.rtt + 180);
        const expectedMs = 1000 * (metrics.large.bytes - metrics.small.bytes) / profile.down;
        const deliveryMs = metrics.large.totalMs - latencyMs;
        assert(deliveryMs >= expectedMs * 0.65 && deliveryMs < expectedMs * 2 + 100);
        const cpuProbe = () => page.evaluate(() => {
          const before = performance.now();
          let value = 1;
          for (let i = 0; i < 12_000_000; i++) value = Math.imul(value + i, 1664525);
          return { runMs: performance.now() - before, value };
        });
        // Compare the same warmed function on this renderer at 1x and the
        // configured CPU rate. CDP slows the renderer, not the whole runner.
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
        await cpuProbe();
        const baseline = await cpuProbe();
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
        const throttled = await cpuProbe();
        assert.equal(baseline.value, throttled.value);
        if (profile.cpu > 1) assert(throttled.runMs > baseline.runMs * 2);
        report("control", { profile: profile.name, chromium: version, ...metrics, deliveryMs,
          cpu: { baselineMs: baseline.runMs, throttledMs: throttled.runMs },
          httpCache: cache, validator: revalidate });
      });
    }
  });
}

async function ready(page, slug, info) {
  await page.goto(`${base}/${slug}/`, { waitUntil: "commit" });
  const search = page.getByRole("searchbox", { name: "Find a file" });
  await search.waitFor({ timeout: 35_000 });
  assert(await search.isEnabled());
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.getByRole("article").count(), 0);
  const svg = page.locator("svg.map-svg");
  await svg.waitFor({ state: "visible" });
  await svg.locator("text[data-k^='d:']").first().waitFor({ state: "visible" });
  const readyMs = await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const bounds = document.querySelector("svg.map-svg").getBoundingClientRect();
    if (!(bounds.top < innerHeight && bounds.bottom > 0)) throw Error("Map outside initial viewport");
    return performance.now();
  });
  assert.equal(await page.locator(".curated-test-total").innerText(),
    `${info.mapped_tests.toLocaleString("en-US")} test files mapped`);
  return readyMs;
}

// Use the same named district on both viewports. Choose the lowest district ID
// hit-testable on both initial overviews, preferring the release's landmarks.
async function hits(page, info) {
  return page.evaluate((keys) => {
    const byKey = {};
    for (const label of document.querySelectorAll("svg.map-svg text[data-k^='d:']")) {
      const key = label.getAttribute("data-k");
      if (!keys.includes(key) || byKey[key] || !label.textContent.trim()) continue;
      const rect = label.getBoundingClientRect();
      for (const dy of [0.5, 0.3, 0.7]) {
        for (const dx of [0.5, 0.3, 0.7]) {
          const x = rect.x + rect.width * dx;
          const y = rect.y + rect.height * dy;
          if (document.elementFromPoint(x, y)?.closest("[data-k]") === label) {
            byKey[key] = { name: label.textContent, x, y };
          }
        }
      }
    }
    return byKey;
  }, info.landmarks.map(({ district }) => district));
}

async function target(slug, info) {
  const candidates = [];
  for (const profile of profiles) {
    candidates.push(await inProfile((disk) => withBrowser(profile, disk, async (page, trace) => {
      await ready(page, slug, info);
      await trace.settle();
      return hits(page, info);
    })));
  }
  // A desktop count subtitle can share a district ID. Require matching names
  // on both viewports so the selected label is the actual district title.
  const keys = Object.keys(candidates[0]).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
  const key = keys.find((id) => candidates[0][id].name === candidates[1][id]?.name);
  assert(key, "No shared, visible landmark district");
  return { key, name: candidates[0][key].name };
}

function stagedRequests(rows, timings) {
  const byPath = new Map(timings.map((timing) => [timing.path, timing]));
  assert(timings.every((timing) => rows.some((row) => row.path === timing.path)));
  return rows.map((row) => {
    const timing = byPath.get(row.path);
    assert.equal(row.protocol, "http/1.1");
    assert.equal(row.cacheControl, "no-store, max-age=0");
    assert.equal(row.cache, "network");
    assert.equal(row.status, 200);
    assert(!row.conditional, row.path);
    if (timing) assert.equal(row.sentBody, timing.encoded, row.path);
    assert(row.wire >= row.sentBody, row.path);
    const decoded = timing?.decoded ?? row.decodedFromCDP;
    assert(decoded != null, row.path);
    return { ...row, decoded, resourceTimingWire: timing?.wire ?? null,
      wireOverhead: row.wire - row.sentBody };
  });
}

async function visit(page, trace, profile, slug, info, districtTarget, action) {
  const startMs = await ready(page, slug, info);
  await trace.settle();
  const startup = trace.snapshot();
  const overview = startup.filter((row) => row.path.includes("/chunks/"));
  assert.equal(overview.length, info.overview_parts);
  assert(overview.every((row) => /\/map-\d+\.part$/.test(row.path)));
  assert.equal(await page.evaluate(() => innerWidth), profile.width);
  const phone = profile.width === 390;
  const press = (locator) => phone ? locator.tap() : locator.click();
  const now = () => page.evaluate(() => performance.now());
  trace.phase(action);

  let begin, lookup, card;
  if (action === "district") {
    const hit = (await hits(page, info))[districtTarget.key];
    assert.equal(hit?.name, districtTarget.name);
    begin = await now();
    if (phone) await page.touchscreen.tap(hit.x, hit.y);
    else await page.mouse.click(hit.x, hit.y);
    card = page.getByRole("article", { name: "District details" });
    await card.getByRole("heading", { name: districtTarget.name, exact: true }).waitFor();
    await card.getByRole("button", { name: "Zoom to district", exact: true }).waitFor();
  } else {
    const search = page.getByRole("searchbox", { name: "Find a file" });
    await search.scrollIntoViewIfNeeded();
    begin = await now();
    await press(search);
    const entry = await now();
    await page.keyboard.insertText(info.test_file);
    const match = page.getByRole("list", { name: "Matching files" })
      .getByRole("button", { name: `${info.test_file} Test`, exact: true });
    await match.getByText("Test", { exact: true }).waitFor();
    lookup = (await now()) - entry;
    await press(match);
    card = page.getByRole("article", { name: "File details" });
    await card.getByRole("heading", { name: info.test_file, exact: true }).waitFor();
    await card.getByText("Test file", { exact: true }).waitFor();
  }
  // Measure when the full card's required text/controls are rendered. Reveal
  // the normal below-map panel on a phone as a separate measured boundary.
  const cardMs = (await now()) - begin;
  await card.getByRole("heading").scrollIntoViewIfNeeded();
  const visibleMs = (await now()) - begin;
  await trace.settle(900);
  assert.equal(await page.getByRole("button", { name: "Retry loading district symbols" }).count(), 0);
  const timings = await page.evaluate(() => [
    ...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource"),
  ].sort((a, b) => a.startTime - b.startTime).map((item) => ({
    path: new URL(item.name).pathname, encoded: item.encodedBodySize,
    decoded: item.decodedBodySize, wire: item.transferSize,
  })));
  // Several browser-initiated resources can share a timestamp. Match the
  // unique URLs instead of relying on equal ordering across the two APIs.
  const rows = trace.snapshot();
  assert.equal(new Set(rows.map(({ path }) => path)).size, rows.length);
  const requests = stagedRequests(rows, timings);
  return { readyMs: round(startMs), cardMs: round(cardMs), visibleMs: round(visibleMs),
    ...(lookup == null ? {} : { lookupMs: round(lookup) }), requests };
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
};
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);

function totals(samples, stage) {
  const batches = samples.map(({ requests }) => requests.filter((row) => row.stage === stage));
  return Object.fromEntries(["requests", "wire", "sentBody", "decoded", "wireOverhead"].map((key) => [
    key, median(batches.map((rows) => key === "requests" ? rows.length : sum(rows, key))),
  ]));
}

report("setup", { profiles, repetitions, server: "loopback HTTP/1.1, gzip level 6, identity WOFF2",
  releaseCache: "no-store, max-age=0" });
for (const profile of profiles) await validate(profile);
for (const { slug, name } of cases) {
  const info = JSON.parse(await readFile(join(release, `${name}-navigation.json`), "utf8"));
  const district = await target(slug, info);
  report("target", { slug, district, test: info.test_file, testDistrict: info.test_district });
  for (const profile of profiles) {
    const histories = {
      cold: { district: [], search: [] },
      "warm-revisit": { district: [], search: [] },
    };
    for (let sample = 1; sample <= repetitions; sample++) {
      for (const action of ["district", "search"]) {
        await inProfile(async (disk) => {
          for (const [history, flows] of Object.entries(histories)) {
            // The recorded cold run also primes this flow's disk profile.
            // Closing the entire browser between runs clears renderer state,
            // in-memory HTTP cache and connections for the revisit.
            const sampleId = { slug, profile: profile.name, history, sample, action };
            report("start", sampleId);
            const result = await withBrowser(profile, disk,
              (page, trace) => visit(page, trace, profile, slug, info, district, action));
            flows[action].push(result);
            report("sample", { ...sampleId, ...result });
          }
        });
      }
    }
    for (const [history, flows] of Object.entries(histories)) {
      const starts = [...flows.district, ...flows.search];
      report("summary", { slug, profile: profile.name, history,
        startup: { readyMs: median(starts.map((row) => row.readyMs)), ...totals(starts, "startup") },
        district: { cardMs: median(flows.district.map((row) => row.cardMs)),
          visibleMs: median(flows.district.map((row) => row.visibleMs)), ...totals(flows.district, "district") },
        search: { cardMs: median(flows.search.map((row) => row.cardMs)),
          visibleMs: median(flows.search.map((row) => row.visibleMs)),
          lookupMs: median(flows.search.map((row) => row.lookupMs)), ...totals(flows.search, "search") },
      });
    }
  }
}

import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))("playwright");
const [base, root, serverPid] = process.argv.slice(2);
const [info] = JSON.parse(await readFile(join(root, "cases.json"), "utf8"));
assert(info.name === "t3code" && info.mappedFiles === 7899 && info.mappedTests === 2525);
const target = "0";
assert(info.districts[target] && info.landmarks[target]?.length);
const profile = { width: 390, height: 844, rtt: 150, down: 200_000, up: 93_750, cpu: 4 };
const ticksPerSecond = Number(process.env.TOLMAP_CLK_TCK);
assert(ticksPerSecond > 0);
const round = value => Math.round(value * 10) / 10;
const epoch = () => performance.timeOrigin + performance.now();
const { brotliCompressSync, constants } = await import("node:zlib");
const { summarizeTrace } = await import("./summarize.mjs");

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

async function timed(trace, action) {
  const start = await processSample();
  const before = trace.point("action start");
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
    const timeMs = round(trace.point("UI assertion complete") - before);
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

function header(headers, name) {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1] ?? null;
}

function observe(cdp, page) {
  const rows = new Map();
  const extras = new Map();
  const points = {};
  let stage = "setup";
  let last = performance.now();
  cdp.on("Network.requestWillBeSent", ({ requestId, request, timestamp, wallTime, type, redirectResponse, initiator, frameId }) => {
    const url = new URL(request.url);
    const local = url.origin === base;
    const path = url.pathname;
    const mapArtifact = /^\/api\/maps\/(?:snapshot|personal)\/[^/]+$/.test(path);
    const queryKind = path.endsWith("/query") ? url.searchParams.get("kind") : null;
    const route = queryKind ?? (mapArtifact ? "whole-map" : path.startsWith("/api/") ? "other-api" :
      type === "Document" ? "document" : "asset");
    rows.set(requestId, {
      requestId, stage, route, local, type, method: request.method, redirect: !!redirectResponse,
      url: request.url, frameId, timestamp, wallTime, initiator: initiator.type,
      scriptInitiator: initiator.stack?.callFrames?.[0]?.url.startsWith(base + "/assets/") ?? false,
      encodedChunks: 0, decodedChunks: 0, chunks: 0,
    });
    last = performance.now();
  });
  cdp.on("Network.requestWillBeSentExtraInfo", ({ requestId, headers }) => extras.set(requestId, headers));
  cdp.on("Network.requestServedFromCache", ({ requestId }) => {
    const row = rows.get(requestId);
    if (row) row.cached = true;
  });
  cdp.on("Network.responseReceived", ({ requestId, timestamp, response }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, {
      status: response.status, disk: response.fromDiskCache, serviceWorker: response.fromServiceWorker,
      responseTimestamp: timestamp, timing: response.timing, headers: response.headers,
    });
  });
  cdp.on("Network.dataReceived", ({ requestId, timestamp, dataLength, encodedDataLength }) => {
    const row = rows.get(requestId);
    if (row) {
      row.firstData ??= timestamp;
      row.lastData = timestamp;
      row.decodedChunks += dataLength;
      row.encodedChunks += encodedDataLength;
      row.chunks++;
    }
  });
  cdp.on("Network.loadingFinished", ({ requestId, timestamp, encodedDataLength }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { wire: encodedDataLength, finished: timestamp });
    last = performance.now();
  });
  cdp.on("Network.loadingFailed", ({ requestId, timestamp, errorText, canceled }) => {
    const row = rows.get(requestId);
    if (row) Object.assign(row, { error: errorText, canceled, finished: timestamp });
    last = performance.now();
  });
  return {
    phase(next) { stage = next; last = performance.now(); },
    point(name) {
      points[name] = epoch();
      return points[name];
    },
    async settle() {
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        if (performance.now() - last >= 350 && [...rows.values()].every(row => row.finished != null)) return;
        await delay(40);
      }
    },
    async reduce(action, traceEvents) {
      const all = [...rows.values()];
      assert(all.every(row => (row.local || row.error === "net::ERR_BLOCKED_BY_CLIENT") && row.method === "GET" && !row.redirect),
        "unexpected browser request");
      const measured = all.filter(row => row.stage === action && row.local);
      const required = measured.filter(row => row.route === action);
      assert(required.length === 1 && required[0].status === 200 && required[0].wire > 0 && !required[0].error,
        "real query transfer did not finish");
      assert(measured.every(row => row.finished != null && !row.error && row.route !== "whole-map"),
        "browser request failed, did not finish, or fetched a full map");
      assert(action !== "overview" || !measured.some(row => row.route === "district"),
        "overview fetched district data");
      const document = all.find(row => row.type === "Document" && row.local);
      const offset = document.wallTime * 1000 - document.timestamp * 1000;
      const start = points["action start"];
      const toRelative = cdpTime => cdpTime == null ? null : round(cdpTime * 1000 + offset - start);
      const server = new Map((await readFile(join(root, "server.log"), "utf8"))
        .split("\n").filter(line => line.startsWith("tolmap-trace\t")).map(line => {
          const [, id, route, status, arrival, headers, first, last, bytes, drop] = line.split("\t");
          return [id, {
            route, status: Number(status), arrivalMs: round(Number(arrival) - start),
            serviceToHeadersMs: Number(headers), firstBodyMs: Number(first),
            lastBodyMs: Number(last), bodyBytes: Number(bytes), bodyDropMs: Number(drop),
          }];
        }));
      const perf = await page.evaluate(() => [...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")]
        .map(entry => ({
          url: entry.name, encodedBody: entry.encodedBodySize, decodedBody: entry.decodedBodySize,
          transfer: entry.transferSize,
        })));
      const perfByUrl = new Map(perf.map(entry => [entry.url, entry]));
      const requests = measured.map(row => {
        const requestId = header(row.headers, "x-tolmap-trace");
        const serverRow = server.get(requestId);
        assert(serverRow && serverRow.status === row.status, "server log/request join failed");
        const browserResource = perfByUrl.get(row.url);
        const requestHeaders = extras.get(row.requestId) ?? {};
        const rawUrl = new URL(row.url);
        return {
          requestId: Number(requestId), route: row.route === "asset" ? row.type : row.route,
          initiator: row.initiator, scriptInitiator: row.scriptInitiator,
          status: row.status, cached: !!(row.cached || row.disk), serviceWorker: !!row.serviceWorker,
          startMs: toRelative(row.timestamp), headersMs: toRelative(row.responseTimestamp),
          receiveHeadersStartMs: row.timing?.receiveHeadersStart >= 0
            ? toRelative(row.timing.requestTime + row.timing.receiveHeadersStart / 1000) : null,
          firstBodyMs: toRelative(row.firstData), lastBodyMs: toRelative(row.lastData),
          endMs: toRelative(row.finished), chunks: row.chunks, wireBytes: row.wire,
          encodedBodyBytes: serverRow.bodyBytes, cdpEncodedBodyBytes: row.encodedChunks,
          cdpDecodedBodyBytes: row.decodedChunks, resourceTimingEncoded: browserResource?.encodedBody ?? null,
          resourceTimingDecoded: browserResource?.decodedBody ?? null,
          resourceTimingTransfer: browserResource?.transfer ?? null,
          cacheControl: header(row.headers, "cache-control"), etagPresent: header(row.headers, "etag") !== null,
          vary: header(row.headers, "vary"), contentEncoding: header(row.headers, "content-encoding"),
          acceptEncoding: header(requestHeaders, "accept-encoding"), requestCacheControl: header(requestHeaders, "cache-control"),
          conditionalRequest: ["if-none-match", "if-modified-since"].some(name => header(requestHeaders, name) !== null),
          snapshotHeaderMatches: header(row.headers, "x-tolmap-snapshot") === info.snapshot,
          snapshotScopedUrl: rawUrl.pathname === `/api/maps/snapshot/${info.snapshot}/query`,
          districtIdMatches: rawUrl.searchParams.get("district") === target,
          queryKeys: row.route === action ? [...rawUrl.searchParams.keys()].sort() : [],
          server: serverRow,
        };
      });
      const payloads = [];
      for (const [requestId, row] of rows) {
        if (!row.local || row.stage !== action || row.status !== 200 || row.wire <= 0) continue;
        try {
          const result = await cdp.send("Network.getResponseBody", { requestId });
          const body = Buffer.from(result.body, result.base64Encoded ? "base64" : "utf8");
          payloads.push({
            requestId: Number(header(row.headers, "x-tolmap-trace")),
            decodedBytes: body.length,
            brotliQ4Bytes: brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }).length,
            brotliQ6Bytes: brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } }).length,
          });
        } catch {
          payloads.push({ requestId: Number(header(row.headers, "x-tolmap-trace")), offlineSizing: "CDP body unavailable" });
        }
      }
      const steps = Object.fromEntries(Object.entries(points).map(([name, time]) => [name, round(time - start)]));
      const trace = summarizeTrace(traceEvents, {
        frameId: document.frameId,
        startUs: (start - offset) * 1000,
        endUs: (points["UI assertion complete"] - offset) * 1000,
        requests, steps,
      });
      const offsets = all.filter(row => row.local).map(row => (row.wallTime - row.timestamp) * 1000);
      return { requests, steps, payloads, trace, clockOffsetSpreadMs: round(Math.max(...offsets) - Math.min(...offsets)), blockedExternal: all.filter(row => !row.local).length };
    },
  };
}

async function capture(cdp, action) {
  const completed = new Promise(resolve => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.start", {
    transferMode: "ReturnAsStream",
    traceConfig: {
      recordMode: "recordUntilFull",
      includedCategories: [
        "toplevel", "devtools.timeline", "blink.user_timing", "v8", "v8.execute",
        "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.frame",
        "disabled-by-default-v8.compile", "disabled-by-default-v8.cpu_profiler",
        "cc", "benchmark",
      ],
    },
  });
  const result = await action();
  await cdp.send("Tracing.end");
  const { stream, dataLossOccurred } = await completed;
  assert(stream && !dataLossOccurred, "browser trace was truncated");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { data, base64Encoded, eof } = await cdp.send("IO.read", { handle: stream, size: 1_048_576 });
      const chunk = Buffer.from(data, base64Encoded ? "base64" : "utf8");
      size += chunk.length;
      assert(size <= 64 * 1024 * 1024, "trace exceeds private runner memory bound");
      chunks.push(chunk);
      if (eof) break;
    }
  } finally {
    await cdp.send("IO.close", { handle: stream });
  }
  return { result, events: JSON.parse(Buffer.concat(chunks).toString("utf8")).traceEvents };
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
    const trace = observe(cdp, page);
    await cdp.send("Network.enable", { maxTotalBufferSize: 32 * 1024 * 1024, maxResourceBufferSize: 16 * 1024 * 1024 });
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
    await cdp.send("Network.setBypassServiceWorker", { bypass: true });
    await cdp.send("Network.setBlockedURLs", { urls: ["https://*"] });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: profile.rtt, downloadThroughput: profile.down,
      uploadThroughput: profile.up, connectionType: phone ? "cellular4g" : "ethernet",
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
    const { product } = await cdp.send("Browser.getVersion");
    const result = await run(page, trace, phone, cdp);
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

async function exercise(page, trace, phone, cdp, action) {
  let point;
  if (action === "district") {
    await visit(page, info);
    await hitTargets(page, { [target]: info.districts[target] });
    await trace.settle();
    point = (await hitTargets(page, { [target]: info.districts[target] }))[target];
  }
  trace.phase(action);
  const { result, events } = await capture(cdp, () => timed(trace, async () => {
    if (action === "overview") {
      await visit(page, info);
      trace.point("navigation committed");
      await hitTargets(page, { [target]: info.districts[target] });
      return {};
    }
    await page.touchscreen.tap(point.x, point.y);
    trace.point("map tap dispatch acknowledged");
    const card = page.locator('[data-sheet-card="district"]');
    await card.waitFor({ state: "visible" });
    trace.point("district card visible");
    assert((await card.innerText()).includes(info.districts[target]), "map tap selected the wrong district");
    trace.point("before Details tap");
    await button(card.getByRole("button", { name: "Details", exact: true }), phone);
    trace.point("Details tap acknowledged");
    const row = card.getByRole("list", { name: "Landmarks", exact: true })
      .getByRole("button", { name: info.landmarks[target][0], exact: true });
    await row.waitFor({ state: "visible" });
    trace.point("landmark visible");
    assert(await row.isEnabled(), "landmark could not be selected");
    return {};
  }));
  await trace.settle();
  return { action, ...result, ...await trace.reduce(action, events) };
}

try {
  const actions = [];
  for (const action of ["overview", "district"]) {
    actions.push(await disposable(disk => withBrowser(profile, disk,
      (page, trace, phone, cdp) => exercise(page, trace, phone, cdp, action))));
  }
  const [overview, district] = actions;
  const districtRequest = district.requests.find(row => row.route === "district");
  assert(districtRequest.snapshotScopedUrl && districtRequest.districtIdMatches, "district query did not use the pinned snapshot and target");
  const output = JSON.stringify({
    protocol: { map: info.name, district: Number(target), profile, tracing: "one trace per separate cold profile",
      cacheDisabled: false, bypassServiceWorker: true },
    overview, district,
  }, null, 2) + "\n";
  await writeFile(join(root, "timing.json"), output, { mode: 0o600 });
  console.log(output);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `Two validated cold slow-4G actions on pinned T3 Code. Overview ${overview.timeMs} ms, district ${district.timeMs} ms. See the sanitized timing artifact.\n`);
  }
} catch (error) {
  // Playwright errors can contain private DOM and corpus paths.
  console.error(error instanceof assert.AssertionError ? error.message : `Diagnostic failed (${error.name})`);
  process.exitCode = 1;
}

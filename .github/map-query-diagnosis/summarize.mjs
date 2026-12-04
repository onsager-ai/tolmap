const ms = us => Math.round(us / 100) / 10;
const parseName = /^(?:V8[.:].*)?(?:ParseJson|ParseJSON|JsonParse|JSONParse)$/i;
const compileName = /^(?:V8[.:].*(?:Compile|Parse|Deserialize)|v8[.:]compile|CompileScript|CacheScript|ParseScript)/i;
const styleNames = new Set(["UpdateLayoutTree", "RecalculateStyles", "ScheduleStyleRecalculation"]);
const layoutNames = new Set(["Layout", "InvalidateLayout", "UpdateLayerTree"]);
const paintNames = new Set(["Paint", "PrePaint", "PaintImage", "CompositeLayers", "Layerize", "Commit"]);
const frameNames = new Set(["BeginFrame", "BeginMainThreadFrame", "DrawFrame", "FramePresented",
  "SwapBuffers", "ActivateLayerTree", "RequestMainThreadFrame", "RasterTask", "SubmitCompositorFrame"]);

function category(event) {
  const { name, args } = event;
  if (parseName.test(name)) return "JSON parse";
  if (compileName.test(name)) return "script compilation and parsing";
  if (name === "ParseHTML") return "HTML parse";
  if (styleNames.has(name)) return "style";
  if (layoutNames.has(name)) return "layout";
  if (paintNames.has(name)) return "paint and commit";
  if (name === "RasterTask") return "raster";
  if (/^(?:MinorGC|MajorGC|V8.GC)/.test(name)) return "garbage collection";
  if (["EvaluateScript", "FunctionCall", "RunMicrotasks", "v8.run", "V8.Execute"].includes(name)) {
    const url = args?.data?.url ?? "";
    if (url.includes("__playwright")) return "Playwright JavaScript";
    if (url.includes("/assets/")) return "viewer bundle JavaScript";
    return "JavaScript without source attribution";
  }
  if (name === "EventDispatch") return "event dispatch";
  if (["RunTask", "ThreadControllerImpl::RunTask", "TaskGraphRunner::RunTask"].includes(name)) return "other main-thread task";
  return null;
}

function completeEvents(events) {
  const open = new Map();
  const result = [];
  for (const event of events) {
    if (event.ph === "X" && event.dur > 0) result.push(event);
    else if (event.ph === "B") {
      const key = `${event.pid}:${event.tid}`;
      const stack = open.get(key) ?? [];
      stack.push(event);
      open.set(key, stack);
    } else if (event.ph === "E") {
      const begin = open.get(`${event.pid}:${event.tid}`)?.pop();
      if (begin && event.ts > begin.ts) result.push({ ...begin, dur: event.ts - begin.ts });
    }
  }
  return result;
}

function profileSamples(events, main, startUs, endUs) {
  const profiles = new Map();
  for (const event of events) {
    if (event.pid !== main.pid || event.tid !== main.tid ||
        !["Profile", "ProfileChunk"].includes(event.name)) continue;
    const key = JSON.stringify(event.id ?? event.id2 ?? null);
    const data = event.args?.data ?? {};
    const profile = profiles.get(key) ?? { nodes: new Map(), chunks: [], start: event.ts };
    profiles.set(key, profile);
    if (event.name === "Profile") profile.start = data.startTime ?? event.ts;
    for (const node of data.cpuProfile?.nodes ?? []) profile.nodes.set(node.id, node);
    if (data.cpuProfile?.samples && data.timeDeltas) profile.chunks.push({
      timestamp: event.ts, ids: data.cpuProfile.samples, deltas: data.timeDeltas,
    });
  }
  const totals = {};
  for (const { nodes, chunks, start } of profiles.values()) {
    let time = start;
    for (const { ids, deltas } of chunks.sort((a, b) => a.timestamp - b.timestamp)) {
      for (let i = 0; i < ids.length; i++) {
        time += deltas[i] ?? 0;
        if (time < startUs || time > endUs) continue;
        const frame = nodes.get(ids[i])?.callFrame;
        if (!frame) continue;
        const label = frame.functionName === "(idle)" ? "idle" :
          /(?:JSON[ .]|JsonP|JSONP).*pars|JSON\.parse/i.test(frame.functionName) ? "JSON parse sample" :
          frame.url?.includes("/assets/") ? "viewer bundle leaf" :
          frame.url?.includes("__playwright") ? "Playwright leaf" :
          frame.functionName === "(program)" ? "native or browser program" : "other leaf";
        totals[label] = (totals[label] ?? 0) + 1;
      }
    }
  }
  return totals;
}

export function summarizeTrace(events, { frameId, startUs, endUs, requests, steps }) {
  const active = events.filter(event => event.ts < endUs && event.ts + (event.dur ?? 0) >= startUs);
  const rendererThreads = events.filter(event => event.name === "thread_name" && event.args?.name === "CrRendererMain");
  const frameEvents = active.filter(event => event.name === "ResourceSendRequest" && event.args?.data?.frame === frameId);
  const rank = thread => {
    const onThread = event => event.pid === thread.pid && event.tid === thread.tid;
    return frameEvents.some(onThread) ? 1e12 : active.filter(onThread).length;
  };
  const main = rendererThreads.sort((a, b) => rank(b) - rank(a))[0];
  if (!main) throw new Error("trace contains no Chromium renderer main thread");

  const complete = completeEvents(events).filter(event => event.ts < endUs && event.ts + event.dur > startUs);
  const timeline = [];
  const totals = {};
  const inclusive = {};
  const offMain = {};
  const mainEvents = [];
  for (const event of complete) {
    const label = category(event);
    if (!label) continue;
    const from = Math.max(startUs, event.ts);
    const to = Math.min(endUs, event.ts + event.dur);
    if (event.pid !== main.pid || event.tid !== main.tid) {
      if (event.pid === main.pid && ["raster", "script compilation and parsing"].includes(label)) {
        offMain[label] = (offMain[label] ?? 0) + to - from;
      }
      continue;
    }
    inclusive[label] = (inclusive[label] ?? 0) + to - from;
    mainEvents.push({ from, to, label, duration: event.dur, order: mainEvents.length });
  }
  const marks = [...new Set([startUs, endUs, ...mainEvents.flatMap(({ from, to }) => [from, to])])]
    .sort((a, b) => a - b);
  const sorted = mainEvents.sort((a, b) => a.from - b.from || a.order - b.order);
  const live = new Set();
  let next = 0;
  for (let i = 0; i + 1 < marks.length; i++) {
    const from = marks[i];
    const to = marks[i + 1];
    while (next < sorted.length && sorted[next].from <= from) live.add(sorted[next++]);
    let leaf;
    for (const event of live) {
      if (event.to <= from) live.delete(event);
      else if (!leaf || event.duration < leaf.duration || (event.duration === leaf.duration && event.order > leaf.order)) leaf = event;
    }
    const label = leaf?.label ?? "no traced main-thread work";
    totals[label] = (totals[label] ?? 0) + to - from;
    timeline.push({ from, to, label });
  }

  const stopMs = (endUs - startUs) / 1000;
  const range = [0, stopMs];
  for (const request of requests) {
    range.push(request.startMs, request.headersMs, request.endMs);
  }
  range.push(...Object.values(steps));
  const splits = [...new Set(range.filter(value => value != null && value >= 0 && value <= stopMs))]
    .sort((a, b) => a - b);
  const format = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, ms(value)]));
  const segments = [];
  for (let i = 0; i + 1 < splits.length; i++) {
    const from = splits[i];
    const to = splits[i + 1];
    const at = (from + to) / 2;
    const activeRequests = requests.filter(request => request.startMs <= at && request.endMs > at)
      .map(request => `${request.requestId}:${request.headersMs > at ? "wait" : "body"}`);
    const work = {};
    for (const span of timeline) {
      const overlap = Math.min(span.to, startUs + to * 1000) - Math.max(span.from, startUs + from * 1000);
      if (overlap > 0) work[span.label] = (work[span.label] ?? 0) + overlap;
    }
    segments.push({ fromMs: ms(from * 1000), toMs: ms(to * 1000), activeRequests, mainExclusiveMs: format(work) });
  }
  const frames = {};
  for (const event of active) {
    if (!frameNames.has(event.name) || event.pid !== main.pid || ["E", "e"].includes(event.ph)) continue;
    const item = frames[event.name] ??= { count: 0, firstMs: ms(event.ts - startUs), lastMs: 0 };
    item.count++;
    item.lastMs = ms(event.ts - startUs);
  }
  return {
    rendererThreadSelectedByFrame: frameEvents.some(event => event.pid === main.pid && event.tid === main.tid),
    mainExclusiveMs: format(totals),
    mainInclusiveMs: format(inclusive),
    offMainRendererEventSumMs: format(offMain),
    frameEvents: frames,
    cpuProfileLeafSamples: profileSamples(events, main, startUs, endUs),
    segments,
  };
}

import assert from "node:assert/strict";
import type { MapDistrictDetail } from "../../bindings/MapDistrictDetail";
import type { MapFileDetail } from "../../bindings/MapFileDetail";
import type { LensTarget } from "../../bindings/LensTarget";
import type { DistrictSymbols, MapDocument, NodeRow } from "../src/types";
import { buildPiecePackageLayout } from "../src/map/packageLayout";
import { boundsOverlap, rankViewportDistricts, retainDistricts, viewportOverlap, viewportRequests, type Bounds, type DistrictViewport } from "../src/map/districtViewport";
import { buildFootprintIndex, hitTestFootprint, MAX_CELLS_PER_POLY, type FootprintIndex } from "../src/map/footprints";
import { buildAdj, buildPieceAdjacency } from "../src/map/graph";
import { districtColor, FI, LOC } from "../src/map/geometry";
import { MapRenderer, worldRingPath, type MapRenderState } from "../src/map/MapRenderer";
import { LabelCollisionGrid, type LabelBox } from "../src/map/labelCollisionGrid";
import { openMapInFrames } from "../src/map/openMapInFrames";
import type { RenderGate } from "../src/map/renderGate";
import { contoursBounds, decodeDistrictSymbols, externalReferences, fileCrossesSymbolGate, ringBounds, ringCentroid, type DecodedDistrictSymbols } from "../src/map/symbolCards";
import { ApiRequestError, getMapPiece, getServiceDistrictSymbols } from "../src/api/client";
import { getLoadProgress } from "../src/api/loadProgress";
import { terminateJsonWorker } from "../src/api/streaming";
import { isStreamingUpdate, StreamingRender } from "../src/map/streamingRender";
import { mergeDistrictSymbols, receiveDistrictSymbols } from "../src/data/symbolCardsMerge";
import { scheduleSymbolCards, symbolCardKey, type SymbolCardDepth, type SymbolCardFile } from "../src/data/symbolCardRequests";

function rectangle([left, top, right, bottom]: Bounds): Array<[number, number]> {
  return [[left, top], [right, top], [right, bottom], [left, bottom]];
}

const overlapFixtures: Bounds[] = [
  [0, 0, 4, 4], [1, 1, 2, 2], [3, 1, 5, 2], [5, 0, 6, 4],
  [4, 0, 6, 4], [4, 4, 6, 6], [2, 0, 2, 4], [0, 2, 4, 2], [2, 2, 2, 2],
];
for (const a of overlapFixtures) for (const b of overlapFixtures) {
  assert.equal(boundsOverlap(a, b), viewportOverlap(a, b) !== null, `overlap parity for ${a} and ${b}`);
}

for (const k of [0.125, 0.7, 1, 2, 2.3, 80]) {
  const threshold = (40 / k) ** 2;
  for (const area of [0, threshold * (1 - Number.EPSILON), threshold, threshold * (1 + Number.EPSILON)]) {
    assert.equal(fileCrossesSymbolGate(Math.sqrt(area), k, false), area > 0 && Math.sqrt(area) * k >= 40);
  }
}
assert.equal(fileCrossesSymbolGate(40, 1, false), true, "exactly 40 px passes the symbol gate");
assert.equal(fileCrossesSymbolGate(0, 1, true), true, "a selected footprint bypasses the size gate");

const base: MapDocument = {
  repo: "test/pieces", q: 0, lang: "typescript", names: { 0: "A", 1: "B" },
  districts: {
    0: { size: 3, class: "mainland", c: [5, 5], blob: [rectangle([0, 0, 10, 10])] },
    1: { size: 1, class: "mainland", c: [15, 5], blob: [rectangle([10, 0, 20, 10])] },
  },
  F: new Array(4), N: new Array(4), E: [], L: [], P: {}, S: {}, U: {}, roads: [],
};
const footprints = {
  ...base,
  P: {
    0: rectangle([0, 0, 0.00001, 0.00001]),
    1: rectangle([-100000, -100000, 100000, 100000]),
    2: rectangle([0.00001, 0, 0.00002, 0.00001]),
    3: rectangle([17, 17, 17.00001, 17.00001]),
  },
};
const index = buildFootprintIndex(footprints, [2, 1, 0]);
assert.deepEqual(index.large, [1]);
assert.ok(index.grid.size <= 2 * MAX_CELLS_PER_POLY);
assert.equal(index.boxes.has(3), false, "the index owns only its district's files");
assert.equal(hitTestFootprint(footprints, index, 0.000005, 0.000005), 0, "smallest file wins across the grid and large list");
assert.equal(hitTestFootprint(footprints, index, 1, 1), 1, "large footprints remain tappable");
assert.equal(hitTestFootprint(footprints, index, 0.000015, 0.000005, 0.001), 1, "a fringe hit never beats an exact hit");

assert.equal(worldRingPath(rectangle([-0.012345, 0.123456, 0.000655, 0.234567])),
  "M-0.012345 0.123456L0.000655 0.123456L0.000655 0.234567L-0.012345 0.234567Z",
  "world paths preserve narrow parcel edges at every zoom");

const reservedBoxes: LabelBox[] = [[-16, -8, 80, 16], [0, 640, 1600, 200], [0, 96, 320, 24]];
const labelBoxes: LabelBox[] = [
  [64, 0, 10, 4], [64.1, 0, 10, 4], [-10, -24, 8, 16], [1024, 639, 20, 5],
  [0, 630, 1600, 10], [1500, 624, 20, 14],
  ...Array.from({ length: 160 }, (_, i): LabelBox => [(i * 73) % 900, (i * 41) % 600, 20 + i % 100, 12]),
];
const referenceBoxes = [...reservedBoxes];
const labelGrid = new LabelCollisionGrid();
for (const box of reservedBoxes) labelGrid.add(box);
const scanAccepted: number[] = [];
const gridAccepted: number[] = [];
labelBoxes.forEach((box, i) => {
  const [x, y, w, h] = box;
  if (!referenceBoxes.some(([rx, ry, rw, rh]) => x + w >= rx && x <= rx + rw && y + h >= ry && y <= ry + rh)) {
    referenceBoxes.push(box);
    scanAccepted.push(i);
  }
  if (!labelGrid.overlaps(box)) {
    labelGrid.add(box);
    gridAccepted.push(i);
  }
});
assert.deepEqual(gridAccepted, scanAccepted, "the grid accepts the same labels in the same order as the scan");
assert.deepEqual(gridAccepted.filter(i => i < 6), [1, 5], "touching edges collide, including at cell boundaries");

const keyLimit = 0x80000 * 64;
const mixedBlockers: LabelBox[] = [
  [-128, -65, 64, 1], [0, 0, 64, 64], [200, 200, 8192, 12],
  [keyLimit - 8, 40, 16, 16], [15, -keyLimit - 8, 10, 8],
  [30, keyLimit - 1, 1, 1], [-keyLimit - 1, 80, 1, 1],
];
const mixedGrid = new LabelCollisionGrid();
for (const box of mixedBlockers) mixedGrid.add(box);
const mixedQueries: LabelBox[] = [
  [-64, -64, 0, 0], [-63, -64, 0, 0], [64, 64, 1, 1], [64.1, 64, 1, 1],
  [8192, 212, 10, 20], [8192, 213, 10, 20], [-500, -128, 9000, 1], [-500, -64, 9000, 1],
  [keyLimit, 48, 1, 1], [keyLimit - 1, 48, 0, 0], [keyLimit + 9, 48, 1, 1],
  [20, -keyLimit - 1, 1, 1], [20, -keyLimit, 1, 1], [20, -keyLimit + 1, 1, 1],
  [31, keyLimit, 1, 1], [-keyLimit, 81, 1, 1],
  ...Array.from({ length: 160 }, (_, i): LabelBox => [(i * 41) % 512 - 256, (i * 73) % 512 - 256, i % 80, i % 15]),
];
for (const [x, y, w, h] of mixedQueries) {
  const expected = mixedBlockers.some(([rx, ry, rw, rh]) => x + w >= rx && x <= rx + rw && y + h >= ry && y <= ry + rh);
  assert.equal(mixedGrid.overlaps([x, y, w, h]), expected, `grid matches the inclusive scan for ${[x, y, w, h]}`);
}

const candidates = [
  { id: 5, bounds: [7, 0, 12, 10] as const },
  { id: 2, bounds: [-4, 0, 3, 10] as const },
  { id: 3, bounds: [4, 4, 6, 6] as const },
  { id: 4, bounds: [7, 0, 12, 10] as const },
  { id: 6, bounds: [10.1, 0, 11, 10] as const },
  { id: 7, bounds: [0, 0, 10, 10] as const },
  { id: 8, bounds: [0, 0, 10, 10] as const },
].map(({ id, bounds }) => ({
  id, bounds, perFilePx: id === 7 ? 6.9 : 7,
  polygons: id === 8 ? [[[0, 0], [10, 0], [10, 1], [0, 1]] as Array<[number, number]>] : [rectangle(bounds)],
}));
const ordered = rankViewportDistricts(candidates, [0, 0, 10, 10], (id) => id === 3);
assert.deepEqual(ordered, [3, 2, 4, 5, 8], "centre, then actual clipped area, then numeric district ID");
const view: DistrictViewport = {
  visible: new Set([3, 2, 4, 5, 8]), protected: new Set([1]), candidates: ordered, centerDistrict: 3, overview: false, limit: 2,
};
assert.deepEqual([...viewportRequests(view, new Set(), new Set())], [3],
  "compact starts only the unloaded center district");
assert.deepEqual([...viewportRequests({ ...view, protected: new Set([3]) }, new Set(), new Set())], [3],
  "a protected center still gets a detail request when it is a candidate");
assert.deepEqual([...viewportRequests({ ...view, protected: new Set([3]) }, new Set([3]), new Set())], [3],
  "compact waits while the requested center district is in flight");
assert.deepEqual([...viewportRequests(view, new Set([9, 1, 2]), new Set())], [1, 3],
  "the new center supersedes off-center work while explicit requests stay");
assert.deepEqual([...viewportRequests(view, new Set([3]), new Set([3]))], [3, 2, 4],
  "after the center settles, compact resumes its two-piece budget");
assert.deepEqual([...viewportRequests({ ...view, limit: 3 }, new Set([3]), new Set([3]))], [3, 2, 4, 5]);
const sameCamera = new Set([9, 1, 2]);
assert.equal(viewportRequests({ ...view, candidates: null }, sameCamera, new Set([2])), sameCamera,
  "a result arriving at the same camera does not start another batch");
const selectedOverview = { ...view, protected: new Set([1]), candidates: null };
assert.deepEqual([...viewportRequests(selectedOverview, new Set(), new Set())], [],
  "a selected overview district does not start a detail request");
assert.deepEqual([...viewportRequests({ ...selectedOverview, candidates: [] }, new Set(), new Set())], [],
  "a selected overview district with no candidates does not start a detail request");
assert.deepEqual([...retainDistricts(new Set([1]), selectedOverview)], [1],
  "a selected overview district already requested stays pinned");
const districtIds = new Set([0, 1, 2, 3, 4, 5, 6, 7]);
assert.deepEqual([...retainDistricts(districtIds, view)], [1, 3], "compact retains the pinned and centre districts");
assert.deepEqual([...retainDistricts(districtIds, { ...view, protected: new Set(), candidates: null })], [2, 3],
  "the highest-priority visible neighbor keeps the spare slot even on a same-camera update");
assert.deepEqual([...retainDistricts(districtIds, { ...view, protected: new Set([0, 1]) })], [0, 1, 3],
  "explicit pins and the centre are kept even when they fill the viewport's budget");
assert.deepEqual([...retainDistricts(districtIds, { ...view, protected: new Set(), visible: new Set([3]) })], [7, 3],
  "the most recent offscreen district can fill the spare slot");
assert.deepEqual([...retainDistricts(districtIds, { ...view, limit: 3 })], [0, 1, 6, 7, 2, 3, 4, 5],
  "desktop keeps all visible districts");
assert.deepEqual([...retainDistricts(new Set([1, 2, 3]), { ...view, protected: new Set(), overview: true })], []);

const smallDesktop = { ...view, visible: new Set([0, 4, 7]), protected: new Set([1, 4, 99]), limit: 3 };
const smallDesktopIds = new Set([0, 1, 9, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14]);
assert.deepEqual([...retainDistricts(smallDesktopIds, smallDesktop)], [1, 5, 6, 8, 10, 11, 12, 13, 14, 0, 4, 7],
  "desktop with four protected pieces keeps a twelve-piece cap and evicts the oldest unpinned pieces");

const visibleDesktopIds = Array.from({ length: 15 }, (_, id) => id);
const largeDesktop = { ...view, visible: new Set(visibleDesktopIds), protected: new Set<number>(), limit: 3 };
const boundaryIds = [15, 16, 17, 18];
assert.deepEqual([...retainDistricts(new Set([...visibleDesktopIds, ...boundaryIds]), largeDesktop)],
  [...boundaryIds, ...visibleDesktopIds], "desktop keeps all four boundary districts warm after zooming in");
const offscreenIds = [...boundaryIds, 19, 20, 21, 22, 23, 24];
const largeDesktopIds = new Set([...visibleDesktopIds, ...offscreenIds]);
assert.deepEqual([...retainDistricts(largeDesktopIds, largeDesktop)], [...offscreenIds.slice(2), ...visibleDesktopIds],
  "desktop keeps fifteen visible districts and the eight most recent offscreen districts");
assert.deepEqual([...retainDistricts(largeDesktopIds, { ...largeDesktop, overview: true })], [],
  "returning to the overview releases the full desktop cache");
assert.deepEqual([...retainDistricts(largeDesktopIds, { ...largeDesktop, protected: new Set([1]), limit: 2 })], [1, 3],
  "compact retention still keeps only the pin and centre even with a full desktop cache");

const rootRings = [[1e11, 2e11, 1e11, -1e11, -2e11, 0], [1e11, 1e11, 1e10, 0]];
const remoteRings = [[7e11 + 1, 8e11, -1e11, 0]];
const headerRings = { 10: [[2e11, 3e11, 0, 1e11], [3e11, 3e11, 0, 1e11]] };
const moduleRings = { 0: [[3e11, 4e11, 1e11, 1e11], [-2e11, 7e11, 1e11, 1e11]] };
let ringReads = 0;
const raw: DistrictSymbols = {
  district: 0, files: [0], symbol_indices: [10, 11, 20, 30, 40],
  symbols: [
    [0, "Root", 0, 1, 20, -1, 20, false],
    [0, "child", 2, 2, 3, 10, 2, false],
    [1, "a", 1, 1, 1, -1, 1, false],
    [2, "b", 1, 1, 1, -1, 1, false],
    [3, "possible", 1, 1, 1, -1, 1, false],
  ],
  edges: [[11, 30, 2, 0], [10, 20, 2, 0], [11, 20, 1, 0], [10, 30, 1, 0], [10, 11, 9, 0], [11, 40, 7, 1], [40, 10, 1, 0], [10, 99, 1, 0]],
  kinds: ["call", "possible_implementation"], module_code_lines: {},
  get symbol_rings() { ringReads++; return [rootRings, null, remoteRings, null, null]; },
  get header_rings() { ringReads++; return headerRings; },
  get module_rings() { ringReads++; return moduleRings; },
};
const decoded = decodeDistrictSymbols(raw);
assert.equal(decodeDistrictSymbols(raw), decoded, "different readers reuse the decoded symbol document");
const refs = externalReferences(decoded, { ...base, F: ["root.ts", "a.ts", "b.ts", "possible.ts"] }, 0);
assert.deepEqual(refs.map(group => [group.from.global, group.targets]), [[10, [
  { key: "s:30", count: 3, label: "b.ts › b" },
  { key: "s:20", count: 3, label: "a.ts › a" },
  { key: "f:99", count: 1, label: "file 99" },
]]], "the previous edge scan's counts, exact-reference filter and tie order are preserved");
assert.equal(ringReads, 0, "symbol metadata and references need no geometry");
const rootContours = decoded.cardContours(0);
const remoteContours = decoded.cardContours(2);
assert.deepEqual(rootContours, [[[1, 2], [2, 1], [0, 1]], [[1, 1], [1.1, 1]]]);
assert.deepEqual(remoteContours, [[[7.00000000001, 8], [6.00000000001, 8]]]);
assert.deepEqual(decoded.headerContours(0), [[[2, 3], [2, 4]], [[3, 3], [3, 4]]]);
assert.deepEqual(decoded.moduleContours(0), [[[3, 4], [4, 5]], [[-2, 7], [-1, 8]]]);
assert.equal(decoded.cardContours(1), null);
decoded.retainContourFiles(new Set([0]));
assert.equal(decoded.cardContours(0), rootContours, "the next paint reuses geometry for retained files");
const reloadedContours = decoded.cardContours(2);
assert.notEqual(reloadedContours, remoteContours, "leaving the viewport drops decoded contours for that file");
assert.deepEqual(reloadedContours, remoteContours);

const rootGeometry = decoded.cardGeometry(0);
assert.deepEqual(rootGeometry, {
  bounds: ringBounds(rootContours![0]),
  centroid: ringCentroid(rootContours![0]),
  exteriorPath: "M1 2L2 1L0 1Z",
}, "card paths encode only the exterior at world precision");
const remoteGeometry = decoded.cardGeometry(2);
assert.equal(remoteGeometry?.exteriorPath, worldRingPath(remoteContours![0]), "paths preserve packed coordinate precision");
const headerPath = decoded.headerPath(0);
assert.equal(headerPath, "M2 3L2 4Z M3 3L3 4Z", "headers render all rings");
const moduleGeometry = decoded.moduleGeometry(0);
assert.deepEqual(moduleGeometry, {
  bounds: contoursBounds(decoded.moduleContours(0)!),
  exteriorPath: "M3 4L4 5Z",
}, "the module gate measures all rings while its path uses only the exterior");
assert.equal(decoded.cardGeometry(1), null);
assert.equal(decoded.headerPath(1), null);
assert.equal(decoded.moduleGeometry(1), null);
const cachedReads = ringReads;
assert.equal(decoded.cardGeometry(1), null);
assert.equal(decoded.headerPath(1), null);
assert.equal(decoded.moduleGeometry(1), null);
decoded.retainContourFiles(new Set([0]));
assert.equal(decoded.cardGeometry(0), rootGeometry);
assert.equal(decoded.headerPath(0), headerPath);
assert.equal(decoded.moduleGeometry(0), moduleGeometry);
assert.equal(ringReads, cachedReads, "cached geometry and cached misses skip the packed rings");
assert.notEqual(decoded.cardGeometry(2), remoteGeometry, "evicting file 1 releases its card geometry");
assert.equal(decoded.moduleGeometry(1), null);
assert.equal(ringReads, cachedReads + 2, "a dropped file's missing module is read again");
decoded.retainContourFiles(new Set([1]));
assert.notEqual(decoded.cardGeometry(0), rootGeometry);
assert.equal(decoded.headerPath(0), headerPath);
assert.notEqual(decoded.moduleGeometry(0), moduleGeometry);
assert.equal(ringReads, cachedReads + 5, "evicting file 0 reloads its card, header and module geometry");

const firstCard: DistrictSymbols = {
  ...raw, files: [0], symbols: raw.symbols.slice(0, 2), symbol_indices: [10, 11], edges: [],
  symbol_rings: [rootRings, null], module_code_lines: { 0: 12 },
};
const nextCard: DistrictSymbols = {
  ...firstCard, files: [1, 0], symbols: [raw.symbols[0], raw.symbols[2]], symbol_indices: [10, 20],
  symbol_rings: [rootRings, remoteRings], header_rings: { 20: remoteRings },
  module_rings: { 1: remoteRings }, module_code_lines: { 1: 5 },
};
const merged = mergeDistrictSymbols(firstCard, nextCard, false);
assert.deepEqual(merged.files, [0, 1]);
assert.deepEqual(merged.symbol_indices, [10, 11, 20]);
assert.deepEqual(merged.symbols, raw.symbols.slice(0, 3));
assert.deepEqual(merged.symbol_rings, [rootRings, null, remoteRings]);
assert.deepEqual(merged.module_code_lines, { 0: 12, 1: 5 });
assert.deepEqual(merged.module_rings, { ...moduleRings, 1: remoteRings });
assert.deepEqual(merged.header_rings, { ...headerRings, 20: remoteRings });
assert.equal(merged.kinds, firstCard.kinds);
assert.equal(mergeDistrictSymbols(raw, nextCard, false).edges, raw.edges);
assert.equal(mergeDistrictSymbols(firstCard, raw, true), raw);

const partial = receiveDistrictSymbols(undefined, firstCard, [0]);
const full = receiveDistrictSymbols(partial, raw, [0]);
assert.equal(full.hasFull, true, "edges identify a legacy full response");
assert.equal(full.doc, raw);
assert.equal(receiveDistrictSymbols(full, nextCard, [0, 1]), full, "late cards preserve the full district");
const outsideRequest = receiveDistrictSymbols(partial, nextCard, [1]);
assert.equal(outsideRequest.hasFull, true, "extra files identify a legacy full response");
assert.deepEqual(outsideRequest.fullFiles, new Set([0, 1]));
assert.equal(receiveDistrictSymbols(partial, firstCard).hasFull, true, "unfiltered requests load the full district");

const topCard: DistrictSymbols = { ...firstCard, symbols: [raw.symbols[0]], symbol_indices: [10],
  symbol_rings: [remoteRings], header_rings: undefined };
const top = receiveDistrictSymbols(undefined, topCard, [0], "top");
assert.deepEqual(top.topFiles, new Set([0]));
assert.equal(top.fullFiles.size, 0);
const upgraded = receiveDistrictSymbols(top, firstCard, [0], "full");
assert.equal(upgraded.hasFull, false);
assert.equal(upgraded.topFiles.size, 0);
assert.deepEqual(upgraded.fullFiles, new Set([0]));
assert.deepEqual(upgraded.doc.symbol_indices, [10, 11]);
assert.deepEqual(upgraded.doc.symbol_rings, [rootRings, null]);
assert.deepEqual(upgraded.doc.header_rings, headerRings);
const lateTop = receiveDistrictSymbols(upgraded, { ...topCard, module_code_lines: { 0: 1 } }, [0], "top");
assert.deepEqual(lateTop.doc, upgraded.doc, "late top cards cannot overwrite full rows or geometry");
const legacyDepth = receiveDistrictSymbols(undefined, { ...nextCard, symbols: [raw.symbols[0], raw.symbols[1], raw.symbols[2]],
  symbol_indices: [10, 11, 20], symbol_rings: [rootRings, null, remoteRings] }, [0, 1], "top");
assert.deepEqual(legacyDepth.fullFiles, new Set([0, 1]), "members and class headers identify legacy full files independently");

const cardFile = (file: number, distanceSquared = file, depth: SymbolCardDepth = "top"): SymbolCardFile => ({
  file, distanceSquared, depth,
});
const byFile = (...files: number[]) => files.map(file => cardFile(file));
const cardDemand = {
  districts: new Map([[1, byFile(7)], [0, byFile(0, 2, 3)], [2, byFile(9)]]),
  centerDistrict: 0, centerLoading: true, compact: false,
};
const entries = new Map([[0, partial]]);
const failures = new Map([[0, new Set([symbolCardKey(2, "top")])]]);
const centerBatch = scheduleSymbolCards(cardDemand, new Map(), entries, failures);
assert.deepEqual([...centerBatch], [[0, { files: [3], depth: "top" }]], "off-center requests wait for the center piece");
assert.deepEqual([...scheduleSymbolCards({
  ...cardDemand, centerLoading: true, districts: new Map([[1, byFile(7)]]),
}, new Map(), entries, failures)], [], "a missing center batch still holds its neighbors");
const readyDemand = { ...cardDemand, centerLoading: false };
assert.deepEqual([...scheduleSymbolCards({ ...readyDemand, compact: true }, centerBatch, entries, failures)],
  [[0, { files: [3], depth: "top" }]], "compact waits for its one active batch");
assert.deepEqual([...scheduleSymbolCards(readyDemand, new Map(), entries, failures)],
  [[0, { files: [3], depth: "top" }], [1, { files: [7], depth: "top" }]], "desktop starts two batches in center-first order");
const arrivedCard = receiveDistrictSymbols(partial, { ...firstCard, files: [3] }, [3]);
assert.deepEqual([...scheduleSymbolCards({
  ...readyDemand, compact: true, districts: new Map([[0, byFile(0, 2, 3, 4)], [1, byFile(7)]]),
}, new Map(), new Map([[0, arrivedCard]]), failures)], [[0, { files: [4], depth: "top" }]], "new files follow a settled batch");
assert.deepEqual(scheduleSymbolCards({
  ...readyDemand, districts: new Map([[0, [cardFile(0, 0, "full"), cardFile(2, 1, "full")]]]),
}, new Map(), new Map([[0, top]]), failures).get(0), { files: [0, 2], depth: "full" },
"closer zoom schedules full depth for both a loaded top card and a failed top request");

const largeBatch = Array.from({ length: 60 }, (_, i) => cardFile(i, Math.floor((59 - i) / 2)));
const closest = largeBatch.map(({ file }) => file).reverse().map((file, i) => i % 2 === 0 ? file - 1 : file + 1);
for (const [compact, cap] of [[true, 12], [false, 48]] as const) {
  const demand = { ...readyDemand, compact, districts: new Map([[0, largeBatch]]) };
  assert.deepEqual(scheduleSymbolCards(demand, new Map(), new Map(), new Map()).get(0),
    { files: closest.slice(0, cap), depth: "top" }, "each batch is capped and ordered by distance, then file ID");
}

const nativeFetch = globalThis.fetch;
const urls: URL[] = [];
try {
  globalThis.fetch = async input => {
    urls.push(new URL(String(input), "https://fixture.invalid"));
    return Response.json(firstCard);
  };
  await getServiceDistrictSymbols("test", "pieces", 0, "pinned", undefined, { files: [7, 1, 3, 7], view: "cards", depth: "top" });
  await getServiceDistrictSymbols("test", "pieces", 0, undefined, undefined, {
    files: Array.from({ length: 260 }, (_, i) => 259 - i), view: "cards",
  });
  await getServiceDistrictSymbols("test", "pieces", 0, undefined, undefined, { files: [] });
  assert.equal(urls[0].searchParams.get("district"), "0");
  assert.equal(urls[0].searchParams.get("commit"), "pinned");
  assert.equal(urls[0].searchParams.get("files"), "1,3,7");
  assert.equal(urls[0].searchParams.get("view"), "cards");
  assert.equal(urls[0].searchParams.get("depth"), "top");
  assert.equal(urls[1].searchParams.has("depth"), false, "full cards use the default server depth");
  assert.equal(urls[1].searchParams.get("files"), Array.from({ length: 256 }, (_, i) => i).join(","));
  assert.deepEqual([...urls[2].searchParams], [["district", "0"]]);
} finally {
  globalThis.fetch = nativeFetch;
}

const nativeWorker = globalThis.Worker;
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
const nativeMedia = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
const nativeWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const parseSizes: number[] = [];
let workersCreated = 0;
let workersTerminated = 0;
let abortParse: (() => void) | undefined;
let holdReply: ((reply: () => void) => void) | undefined;
class TestJsonWorker extends EventTarget {
  constructor() {
    super();
    workersCreated++;
  }
  postMessage({ id, text }: { id: number; text: string }) {
    parseSizes.push(text.length);
    const reply = () => this.dispatchEvent(new MessageEvent("message", { data: { id, ok: true, data: JSON.parse(text) } }));
    if (abortParse) abortParse();
    else if (holdReply) holdReply(reply);
    else reply();
  }
  terminate() {
    workersTerminated++;
  }
}
const workerTimers = new Map<number, { expires: number; callback: () => void }>();
let workerTime = 0;
let nextWorkerTimer = 0;
function advanceWorkerClock(ms: number) {
  workerTime += ms;
  for (const [id, timer] of workerTimers) {
    if (timer.expires > workerTime) continue;
    workerTimers.delete(id);
    timer.callback();
  }
}
try {
  globalThis.Worker = TestJsonWorker as unknown as typeof Worker;
  const viewport = { innerWidth: 390, innerHeight: 844 };
  Object.defineProperty(globalThis, "window", { value: viewport, configurable: true });
  Object.defineProperty(globalThis, "matchMedia", {
    value: (query: string) => ({ matches: query === "(max-width: 639px)" && viewport.innerWidth <= 639 }), configurable: true,
  });
  globalThis.setTimeout = ((callback: () => void, delay: number) => {
    workerTimers.set(++nextWorkerTimer, { expires: workerTime + delay, callback });
    return nextWorkerTimer;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => workerTimers.delete(id)) as unknown as typeof clearTimeout;
  let size = 478 * 1024;
  let receivedSignal: AbortSignal | null | undefined;
  globalThis.fetch = async (input, init) => {
    receivedSignal = init?.signal;
    const kind = new URL(String(input), "https://fixture.invalid").searchParams.get("kind");
    return Response.json({ kind, data: "x".repeat(size) }, { headers: {
      "x-tolmap-snapshot": "fixture",
      "x-tolmap-commit": "pinned",
      "x-tolmap-repository-id": "test-repo",
    } });
  };
  async function queueParse(district: number) {
    const posted = new Promise<() => void>(resolve => { holdReply = resolve; });
    const response = getMapPiece<"district">("snapshot/fixture", { kind: "district", district });
    const reply = await posted;
    return { response, reply };
  }
  const next = new AbortController();
  const overview = await getMapPiece<"overview">("test/pieces", { kind: "overview", commit: "pinned" }, next.signal);
  assert.equal(receivedSignal, next.signal);
  assert.equal(overview.snapshot, "fixture");
  assert.equal(overview.indexedCommit, "pinned");
  assert.equal(overview.repositoryId, "test-repo");
  assert.equal(getLoadProgress("map:test/pieces"), null, "completed queries clear progress");
  advanceWorkerClock(499);
  assert.equal(workersTerminated, 0, "the compact worker stays alive before 500 ms");
  const district = await queueParse(0);
  assert.equal(workersCreated, 1, "a new compact parse reuses the idle worker");
  assert.equal(workerTimers.size, 0, "starting a parse cancels the idle timer");
  advanceWorkerClock(1);
  assert.equal(workersTerminated, 0, "the previous deadline leaves the in-flight parse alone");
  district.reply();
  await district.response;
  holdReply = undefined;
  advanceWorkerClock(499);
  assert.equal(workersTerminated, 0, "the idle countdown starts when the compact parse finishes");
  advanceWorkerClock(1);
  assert.equal(workersTerminated, 1, "the compact worker exits after 500 ms idle");
  viewport.innerWidth = 1440;
  viewport.innerHeight = 900;
  await getMapPiece<"district">("snapshot/fixture", { kind: "district", district: 0 });
  size = 1160 * 1024;
  await getMapPiece<"district">("snapshot/fixture", { kind: "district", district: 0 });
  size = 350 * 1024;
  await getMapPiece<"district">("snapshot/fixture", { kind: "district", district: 1 });
  assert.equal(parseSizes.length, 3, "desktop parses 478 KiB district pieces inline and offloads 1160 KiB pieces");
  assert.equal(workersCreated, 2, "the next qualifying parse creates a worker");
  advanceWorkerClock(14_999);
  assert.equal(workersTerminated, 1, "the desktop worker stays alive before 15 seconds");
  advanceWorkerClock(1);
  assert.equal(workersTerminated, 2, "the desktop worker exits after 15 seconds idle");
  const abort = new AbortController();
  const reason = new DOMException("request cancelled", "AbortError");
  abortParse = () => abort.abort(reason);
  viewport.innerWidth = 844;
  viewport.innerHeight = 390;
  size = 1160 * 1024;
  await assert.rejects(getMapPiece<"district">("snapshot/fixture", { kind: "district", district: 2 }, abort.signal),
    error => error === reason);
  assert.equal(getLoadProgress("map-piece:snapshot/fixture:2"), null, "aborted parses clear progress");
  abortParse = undefined;
  advanceWorkerClock(499);
  assert.equal(workersTerminated, 2, "an aborted compact parse starts an idle countdown");
  advanceWorkerClock(1);
  assert.equal(workersTerminated, 3, "a short landscape viewport also uses 500 ms");
  await getMapPiece<"district">("snapshot/fixture", { kind: "district", district: 2 });
  terminateJsonWorker();
  assert.equal(workersTerminated, 4, "overview cleanup can release an idle worker immediately");
  assert.equal(workerTimers.size, 0, "immediate termination clears the idle timer");
  const first = await queueParse(2);
  terminateJsonWorker();
  const second = await queueParse(3);
  first.reply();
  await first.response;
  assert.equal(workersCreated - workersTerminated, 1, "overview release lets in-flight requests finish");
  second.reply();
  await second.response;
  holdReply = undefined;
  assert.equal(workersCreated - workersTerminated, 0, "the last reply honors an earlier overview release");
  assert.equal(workerTimers.size, 0);
  globalThis.fetch = async () => Response.json({ error: "unavailable" }, { status: 503 });
  await assert.rejects(getMapPiece<"overview">("test/pieces", { kind: "overview" }),
    error => error instanceof ApiRequestError && error.status === 503);
  assert.equal(parseSizes.length, 7, "error responses never enter the parser");
} finally {
  terminateJsonWorker();
  globalThis.Worker = nativeWorker;
  globalThis.fetch = nativeFetch;
  globalThis.setTimeout = nativeSetTimeout;
  globalThis.clearTimeout = nativeClearTimeout;
  if (nativeMedia) Object.defineProperty(globalThis, "matchMedia", nativeMedia);
  else Reflect.deleteProperty(globalThis, "matchMedia");
  if (nativeWindow) Object.defineProperty(globalThis, "window", nativeWindow);
  else Reflect.deleteProperty(globalThis, "window");
}

function file(district: number, x: number, path: string): MapFileDetail {
  const node: NodeRow = [district, x, 2, 12, 1, 1, 0, x, 0, 1, 1];
  return { node, path, code_lines: 12, is_test: false, parcel: rectangle([x, 1, x + 1, 3]), centroid: [x + 0.5, 2], neighbourhood: null, symbols: [] };
}

const a = file(0, 1, "src/a.ts");
const b = file(1, 12, "b.ts");
const pieceA: MapDistrictDetail = { district: 0, files: { 0: a }, edges: [], uses: {}, symbols: raw, neighbourhoods: {
  "0-0": { d: 0, label: "Source", size: 1, blob: [rectangle([0, 0, 4, 4])] },
} };
const pieceB: MapDistrictDetail = { district: 1, files: { 1: b }, edges: [[1, 0]], uses: {}, neighbourhoods: {}, symbols: null };

const onlyA = buildPiecePackageLayout(new Map([[0, pieceA]]), base.districts);
const bothPieces = buildPiecePackageLayout(new Map([[0, pieceA], [1, pieceB]]), base.districts);
assert.deepEqual(onlyA.districtPaths.get(0), [{ path: "src", count: 1, share: 100, other: false }]);
assert.equal(bothPieces.districtPaths.get(0), onlyA.districtPaths.get(0),
  "district cards reuse the same folder rows when another piece arrives");
assert.deepEqual(onlyA.folderLabels, [
  { district: 0, path: "src", x: 1, y: 2, worldSide: 10, longText: "src/", shortText: "src/" },
]);
assert.equal(bothPieces.folderLabels[0], onlyA.folderLabels[0],
  "folder labels reuse the same geometry when another piece arrives");

const outgoing = { ...pieceA, files: { 0: a, 1: b }, edges: [[0, 1], [1, 0], [0, 0]] as MapDistrictDetail["edges"] };
let edgeReads = 0;
const incoming = { ...pieceB, files: { 0: a, 1: b }, get edges(): MapDistrictDetail["edges"] {
  edgeReads++;
  return [[1, 0], [0, 1], [1, 1]];
} };
const pieceGraph = buildPieceAdjacency([outgoing, incoming]);
assert.equal(edgeReads, 0, "arriving pieces don't trigger a graph walk");
assert.deepEqual(pieceGraph.adj.get(0), [1, 0]);
assert.deepEqual(pieceGraph.radj.get(0), [1, 0], "duplicate edges across pieces preserve the first occurrence");
assert.deepEqual(pieceGraph.radj.get(1), [0, 1]);
const reducedGraph = buildPieceAdjacency([incoming]);
assert.deepEqual(reducedGraph.radj.get(0), [1], "evicted pieces contribute no edges");
assert.deepEqual(reducedGraph.adj.get(1), [0, 1]);
assert.equal(edgeReads, 1, "unchanged pieces reuse their adjacency across arrivals and evictions");
const replacedGraph = buildPieceAdjacency([{ ...pieceA, edges: [[0, 0]] }]);
assert.deepEqual(replacedGraph.adj.get(0), [0], "a different object for the same district is indexed independently");

function state(parts: MapDistrictDetail[]): MapRenderState {
  const doc = {
    ...base, F: new Array<string>(4), N: new Array<NodeRow>(4), P: {} as NonNullable<MapDocument["P"]>,
    E: parts.flatMap(part => part.edges), neighbourhoods: Object.assign({}, ...parts.map(part => part.neighbourhoods)),
  };
  const districtSymbols = new Map<number, DistrictSymbols>();
  for (const part of parts) {
    for (const [id, row] of Object.entries(part.files)) {
      doc.F[+id] = row.path;
      doc.N[+id] = row.node;
      if (row.parcel) doc.P[id] = row.parcel;
    }
    if (part.symbols) districtSymbols.set(part.district, part.symbols);
  }
  return {
    doc, districtSymbols, geo: "r", layer: "d", sel: null, selD: null, selSym: null, selHSym: null, route: null,
    pieces: { base, adjacency: buildAdj(doc), districts: new Map(parts.map(part => [part.district, part])), loaded: new Set(parts.map(part => part.district)), flows: [] },
    packageGrouping: { depth: 1, groups: [], filePackages: [], fileColors: [] },
    districtPaths: new Map(), folderFiles: null, folderOnlyIslands: false, folderLabels: [],
  };
}

const noop = () => {};
let reducedMotion = false;
let nextFrame = 0;
const frames = new Map<number, FrameRequestCallback>();
Object.defineProperties(globalThis, {
  matchMedia: { value: () => ({ matches: reducedMotion }), configurable: true },
  requestAnimationFrame: { value: (fn: FrameRequestCallback) => { frames.set(++nextFrame, fn); return nextFrame; }, configurable: true },
  cancelAnimationFrame: { value: (id: number) => frames.delete(id), configurable: true },
});
const beforeStreaming = state([pieceA]);
const afterStreaming = {
  ...beforeStreaming, doc: { ...beforeStreaming.doc }, pieces: state([pieceA, pieceB]).pieces,
  districtPaths: bothPieces.districtPaths, folderLabels: bothPieces.folderLabels,
};
assert.ok(isStreamingUpdate(beforeStreaming, afterStreaming), "derived folder data can change with pieces from the same overview");
assert.ok(!isStreamingUpdate(beforeStreaming, { ...afterStreaming, selD: 1 }), "a simultaneous selection commits synchronously");
assert.ok(!isStreamingUpdate(beforeStreaming, { ...afterStreaming, pieces: { ...afterStreaming.pieces!, base: { ...base } } }),
  "a replacement overview commits synchronously");

const streaming = new StreamingRender();
const streamed: string[] = [];
function runFrame(now = performance.now()) {
  assert.equal(frames.size, 1);
  const [id, callback] = [...frames][0];
  frames.delete(id);
  callback(now);
}

let openingDocument = "first";
const opening: string[] = [];
const open = () => openMapInFrames(
  () => openingDocument,
  doc => opening.push(`indexed ${doc}`),
  () => opening.push(`painted ${openingDocument}`),
  () => opening.push("onFirstPaint"),
);
let cancelOpen = open();
try {
  cancelOpen();
  assert.equal(frames.size, 0, "unmount cancels the first frame");

  cancelOpen = open();
  runFrame();
  assert.deepEqual(opening, ["indexed first"], "progress stays visible during indexing");
  cancelOpen();
  assert.equal(frames.size, 0, "unmount cancels the pending paint");

  cancelOpen = open();
  runFrame();
  runFrame();
  assert.deepEqual(opening.slice(-2), ["indexed first", "painted first"], "progress stays visible through the paint frame");
  cancelOpen();
  assert.equal(frames.size, 0, "unmount after paint cancels the pending onFirstPaint");

  opening.length = 0;
  cancelOpen = open();
  runFrame();
  openingDocument = "replacement";
  runFrame();
  assert.deepEqual(opening, ["indexed first", "indexed replacement"],
    "a document change discards the superseded paint and indexes the latest geometry");
  runFrame();
  assert.deepEqual(opening, ["indexed first", "indexed replacement", "painted replacement"]);
  runFrame();
  assert.deepEqual(opening.slice(-2), ["painted replacement", "onFirstPaint"], "onFirstPaint runs in the frame after paint");
  assert.equal(frames.size, 0, "the first-paint callback runs once");
} finally {
  cancelOpen();
}

let pendingStreamTimer: (() => void) | undefined;
const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, "performance")!;
let timestamp = 0;
try {
  Object.defineProperty(globalThis, "performance", { value: { now: () => timestamp }, configurable: true });
  globalThis.setTimeout = ((fn: () => void, delay: number) => {
    assert.equal(delay, 80, "streaming paints are spaced 80 ms apart");
    assert.equal(pendingStreamTimer, undefined, "arrivals share the same timer");
    pendingStreamTimer = fn;
    return 1;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = (() => { pendingStreamTimer = undefined; }) as typeof clearTimeout;
  streaming.schedule(() => streamed.push("first"));
  assert.equal(pendingStreamTimer, undefined, "the first arrival doesn't wait for a timer");
  runFrame();
  streaming.schedule(() => streamed.push("superseded"));
  timestamp = 40;
  streaming.schedule(() => streamed.push("latest"));
  assert.equal(frames.size, 0, "the burst waits for its single timer");
  const runTimer = pendingStreamTimer as (() => void) | undefined;
  assert.ok(runTimer);
  pendingStreamTimer = undefined;
  timestamp = 80;
  runTimer();
  runFrame();
  streaming.schedule(() => streamed.push("cancelled timer"));
  streaming.cancel();
  assert.equal(pendingStreamTimer, undefined);
  timestamp = 160;
  streaming.schedule(() => streamed.push("cancelled frame"));
  streaming.cancel();
  assert.equal(frames.size, 0);
  streaming.schedule(() => streamed.push("flush"));
  streaming.flush();
  assert.equal(frames.size, 0);
  streaming.schedule(() => streamed.push("settled"), true);
  assert.equal(pendingStreamTimer, undefined, "a settled gesture flushes its latest state on the next frame");
  runFrame();
  assert.deepEqual(streamed, ["first", "latest", "flush", "settled"]);
  streaming.schedule(() => streamed.push("cancelled prepared paint"), true, () => true);
  runFrame();
  streaming.cancel();
  assert.equal(frames.size, 0, "cancelling after preparation removes the paint frame");
} finally {
  streaming.cancel();
  globalThis.setTimeout = nativeSetTimeout;
  globalThis.clearTimeout = nativeClearTimeout;
  Object.defineProperty(globalThis, "performance", performanceDescriptor);
}

const reportedViewports: DistrictViewport[] = [];
const previewAttributes = new Map<string, string>();
const previewClasses = new Set<string>();
const fakeLayer = {
  style: { transform: "" },
  classList: { add: (name: string) => previewClasses.add(name), remove: (name: string) => previewClasses.delete(name) },
};
const fakeSvg = {
  firstChild: null as object | null,
  contains(node: object) { return this.firstChild === node; },
  isConnected: true,
  textContent: "",
  style: { transform: "" },
  ownerDocument: { documentElement: {
    setAttribute: (name: string, value: string) => previewAttributes.set(name, value),
    removeAttribute: (name: string) => previewAttributes.delete(name),
  } },
  addEventListener: noop, removeEventListener: noop,
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 400 }),
};
const svg = fakeSvg as unknown as SVGSVGElement;
const renderer = new MapRenderer(svg, {
  onSelectDistrict: noop, onSelectFile: noop, onSelectSymbol: noop, onSelectHierSymbol: noop,
  onClearSelection: noop, onSelectDirectory: noop, onPreviewDirectory: noop, onNeedSymbols: noop,
  onDistrictViewport: (view) => reportedViewports.push(view),
}, svg, fakeLayer as unknown as HTMLElement);
const caches = renderer as unknown as {
  state: MapRenderState;
  draw(): void;
  paintedSymbolDetail: {
    groups: readonly SVGGElement[];
    cardDistricts: readonly number[];
    redraw: (() => void) | null;
  } | null;
  reservedChromeBoxes: Array<[number, number, number, number]> | null;
  repaintWhenChromeSettles(animations: Animation[]): void;
  refreshDecodedSymbols(symbols: ReadonlyMap<number, DistrictSymbols>, filesNeedingCards: readonly number[]): void;
  reportDistrictViewport(view: Bounds, visible: ReadonlySet<number>, pinned: ReadonlySet<number>, zoom: number, noSelection: boolean, hasCards: boolean): void;
  wheel(event: WheelEvent): void;
  glide(k: number, tx: number, ty: number): void;
  wheelActive: boolean;
  renderGate: RenderGate<MapRenderState>;
  districtWorldBounds: Map<number, Bounds>;
  districtBlobPaths: Map<number, readonly string[]>;
  districtFiles: Map<number, number[]>;
  fileProminence: Map<number, number>;
  fileProminenceOrder: readonly number[];
  compareFileProminence: MapRenderer["compareFileProminence"];
  placeContentLabels: MapRenderer["placeContentLabels"];
  cardedFileBBox: Map<number, [number, number, number, number]>;
  repeatedBasenameGroups: ReadonlyMap<number, number>;
  anchor: MapRenderer["anchor"];
  footprintIndexes: Map<number, FootprintIndex>;
  footprintBatches: Map<number, ReturnType<MapRenderer["getFootprintBatches"]>>;
  filesForPaint: MapRenderer["filesForPaint"];
  fileFootprintBounds: Map<number, Bounds>;
  fileWorldPath: Map<number, string>;
  getFileWorldPath: MapRenderer["getFileWorldPath"];
  neighbourhoodGutters: Map<number, unknown>;
  drawNeighbourhoodGutters: MapRenderer["drawNeighbourhoodGutters"];
  syncDocumentPieces: MapRenderer["syncDocumentPieces"];
  indexPiece(doc: MapDocument, piece: MapDistrictDetail): unknown;
  holdRenders(): void;
  releaseRenders(): boolean;
  getFootprintBatches: MapRenderer["getFootprintBatches"];
  drawFootprintBatches: MapRenderer["drawFootprintBatches"];
  symDecodedByDistrict: Map<number, DecodedDistrictSymbols>;
  symLocalByGlobal: Map<number, { decoded: DecodedDistrictSymbols }>;
  symFullAsked: Set<number>;
  symFilesAsked: Map<number, SymbolCardDepth>;
  fitScale(): number;
  clearPreview(): void;
  detailLayer: SVGGElement | null;
  symbolCardOrder: number[];
  k: number;
  tx: number;
  ty: number;
  drawnK: number;
  drawnTx: number;
  drawnTy: number;
  loadedFilesByDistrict: Map<number, Set<number>>;
  outAdj: Map<number, number[]>;
  lensStepGeometry(target: LensTarget): { point: [number, number]; sides: number[]; pending: boolean };
  pendingLensStep: { target: LensTarget; hop: readonly LensTarget[]; camera: [number, number, number] } | null;
};
// Run render and cache synchronization without the SVG paint.
const painted: MapRenderState[] = [];
caches.draw = () => {
  painted.push(caches.state);
  caches.refreshDecodedSymbols(caches.state.districtSymbols, []);
};
const withA = state([pieceA]);
renderer.render(withA);
assert.deepEqual(caches.fileProminenceOrder, [0], "only the first loaded district contributes file IDs");
assert.equal(caches.districtBlobPaths.size, 0, "indexing the overview doesn't serialize its outlines");
assert.equal(caches.footprintBatches.size, 0, "indexing a district doesn't serialize its parcels");
assert.equal(caches.fileWorldPath.size, 0, "indexing a district doesn't serialize card-layer file outlines");
assert.equal(caches.neighbourhoodGutters.size, 0, "indexing a district doesn't serialize its gutters");
const batches = caches.getFootprintBatches(withA.doc, 0);
assert.equal(caches.getFootprintBatches(withA.doc, 0), batches, "parcel batches are cached after the first draw");
caches.state.pieces!.loaded.delete(0);
caches.reportDistrictViewport([0, 0, 8, 8], new Set([0]), new Set(), 1.3, true, true);
assert.deepEqual(reportedViewports.at(-1)?.candidates, [], "cards below the piece gate do not force a center piece request");
caches.state.pieces!.loaded.add(0);
caches.reportDistrictViewport([0, 0, 8, 8], new Set([0]), new Set(), 2, true, true);
assert.equal(reportedViewports.at(-1)?.centerDistrict, 0);
caches.reportDistrictViewport([6, 6, 24, 24], new Set([0, 1]), new Set(), 2, true, true);
assert.equal(reportedViewports.at(-1)?.centerDistrict, null, "bounds overlap alone cannot choose a center district");
const initialScale = caches.k;
caches.k = 2;
const compactView: Bounds = [0, 0, 15, 8];
const compactVisible = new Set([0, 1]);
caches.state.pieces!.loaded.delete(0);
caches.reportDistrictViewport(compactView, compactVisible, new Set(), 2, true, false);
const centerView = reportedViewports.at(-1)!;
assert.equal(centerView.limit, 2);
assert.deepEqual([...viewportRequests(centerView, new Set(), new Set())], [0], "only the center is requested first");
caches.state.pieces!.loaded.add(0);
caches.reportDistrictViewport(compactView, compactVisible, new Set(), 2, true, false);
assert.deepEqual(reportedViewports.at(-1)?.candidates, [1], "the same camera resumes neighboring pieces after center arrival");
caches.k = initialScale;
const fullLoad = renderer.loadDocument.bind(renderer);
let loads = 0;
renderer.loadDocument = (...args) => { loads++; fullLoad(...args); };
const bounds = caches.districtWorldBounds.get(0);
const files = caches.districtFiles.get(0);
const oldIndex = buildFootprintIndex(withA.doc, files);
caches.footprintIndexes.set(0, oldIndex);
caches.symFullAsked.add(2);
caches.symFullAsked.add(0);
caches.symFilesAsked.set(0, "top");

const arrived = state([pieceA, pieceB]);
assert.equal(caches.compareFileProminence(arrived.doc, 0, 1), -1,
  "an unindexed file uses the same score and tie-break as an indexed file");
const arrivedWithSymbols = { ...arrived, districtSymbols: new Map(arrived.districtSymbols) };
const indexedPieces: MapDistrictDetail[] = [];
const indexPiece = caches.indexPiece.bind(caches);
caches.indexPiece = (doc, piece) => {
  indexedPieces.push(piece);
  return indexPiece(doc, piece);
};
renderer.render(arrived, true);
assert.equal(indexedPieces.length, 0, "render(state, true) defers district indexing");
assert.equal(caches.districtFiles.has(1), false, "hit testing stays on the displayed geometry until paint");
caches.holdRenders();
assert.equal(frames.size, 0, "starting a gesture cancels the scheduled streaming paint");
assert.equal(caches.renderGate.latest, arrived);
assert.equal(painted.at(-1), withA);
assert.equal(caches.releaseRenders(), true);
assert.equal(painted.at(-1), withA, "settling queues the streaming work");
assert.equal(indexedPieces.length, 0, "settling also defers district indexing");
runFrame();
assert.equal(painted.at(-1), withA, "district preparation has its own frame");
assert.deepEqual(indexedPieces, [pieceB], "the first frame prepares the arriving district");
assert.equal(caches.districtFiles.has(1), false, "prepared indexes are not visible to hit tests");
assert.equal(caches.fileProminence.has(1), false, "prepared scores stay off the displayed state");
assert.deepEqual(caches.fileProminenceOrder, [0], "prepared files stay out of the displayed order");
renderer.render(arrivedWithSymbols, true);
runFrame();
assert.equal(painted.at(-1), arrivedWithSymbols, "the paint includes symbols that arrived after indexing");
assert.deepEqual(indexedPieces, [pieceB], "the paint reuses the prepared index");
caches.indexPiece = indexPiece;
assert.equal(loads, 0, "district arrivals do not reload the snapshot");
assert.equal(caches.districtWorldBounds.get(0), bounds);
assert.equal(caches.districtFiles.get(0), files);
assert.deepEqual(caches.fileProminenceOrder, [0, 1], "the arriving district joins the global order");
assert.equal(caches.footprintIndexes.get(0), oldIndex);
assert.equal(caches.symDecodedByDistrict.get(0), decoded);
assert.equal(caches.symFullAsked.has(2), true);
assert.deepEqual(caches.outAdj.get(1), [0]);

caches.symFullAsked.add(1);
caches.symFilesAsked.set(1, "full");
caches.symbolCardOrder = [0, 1];
caches.reportDistrictViewport([0, 0, 8, 8], new Set([0]), new Set(), 2.1, true, true);
assert.equal(caches.symFullAsked.has(1), false, "full symbol requests clear when their district leaves view");
assert.equal(caches.symFilesAsked.has(1), false, "off-viewport file card requests clear when a district leaves view");
assert.deepEqual(caches.symbolCardOrder, [0], "off-viewport districts leave the symbol-card priority order");

const lensTarget = { file: 0, path: "src/a.ts", district: 0, symbol: { name: "Root", kind: 0, start: 0, end: 1 } };
const both = caches.state;
const partialMissingFile: DistrictSymbols = { ...firstCard, files: [1] };
const partialLensState = { ...caches.state, districtSymbols: new Map([[0, partialMissingFile]]) };
caches.state = partialLensState;
const pendingStep = { target: lensTarget, hop: [], camera: [caches.k, caches.tx, caches.ty] as [number, number, number] };
caches.pendingLensStep = pendingStep;
assert.equal(caches.lensStepGeometry(lensTarget).pending, true, "partial district symbols keep missing lens files pending");
renderer.render(partialLensState);
assert.equal(caches.pendingLensStep, pendingStep, "pending lens steps wait for the target file card");
caches.pendingLensStep = null;
caches.state = both;
const neighborCard: DistrictSymbols = { ...nextCard, district: 1, files: [1], symbols: [raw.symbols[2]], symbol_indices: [20] };
renderer.render({ ...both, districtSymbols: new Map([[0, firstCard], [1, neighborCard]]) });
assert.equal(caches.symDecodedByDistrict.get(0)?.raw, firstCard);
renderer.render({ ...both, districtSymbols: new Map([[0, raw], [1, neighborCard]]) });
assert.equal(caches.symLocalByGlobal.get(20)?.decoded.raw, neighborCard, "a full upgrade keeps the neighboring symbol's owner");
renderer.render(both);
assert.equal(caches.symDecodedByDistrict.get(0), decoded, "full upgrades refresh the renderer's decoded reference edges");

const detailUpdates: MapRenderState[] = [];
const mountedDetail = {} as SVGGElement;
const mountedGroups = [{ parentNode: mountedDetail }, { parentNode: mountedDetail }] as unknown as SVGGElement[];
fakeSvg.firstChild = mountedDetail;
caches.detailLayer = mountedDetail;
caches.drawnK = caches.k;
caches.drawnTx = caches.tx;
caches.drawnTy = caches.ty;
caches.reservedChromeBoxes = [];
const redraw = () => {
  detailUpdates.push(caches.state);
  caches.refreshDecodedSymbols(caches.state.districtSymbols, [0]);
  caches.reservedChromeBoxes = [];
};
const paintedWithCards = { groups: mountedGroups, cardDistricts: [0], redraw };
caches.paintedSymbolDetail = paintedWithCards;
const paintsBeforeSymbols = painted.length;
const withNeighbor = { ...both, districtSymbols: new Map([[0, raw], [1, neighborCard]]) };
renderer.render(withNeighbor);
assert.equal(caches.state, withNeighbor, "unrelated arrivals still reach renderer state");
assert.equal(caches.symLocalByGlobal.get(20)?.decoded.raw, neighborCard);
assert.deepEqual(detailUpdates, [], "an unrelated district arrival leaves cards and labels in place");
const withVisibleUpgrade = { ...both, districtSymbols: new Map([[0, firstCard], [1, neighborCard]]) };
renderer.render(withVisibleUpgrade);
renderer.render({ ...withVisibleUpgrade, districtSymbols: new Map([[0, firstCard]]) });
assert.deepEqual(detailUpdates, [withVisibleUpgrade], "the card district refreshes detail and the next unrelated update skips it");
assert.equal(caches.symDecodedByDistrict.get(0)?.raw, firstCard);
assert.equal(painted.length, paintsBeforeSymbols, "symbol updates keep the mounted outlines and footprints");
assert.equal(fakeSvg.firstChild, mountedDetail);

caches.paintedSymbolDetail = { groups: mountedGroups, cardDistricts: [], redraw: null };
renderer.render(withNeighbor);
assert.equal(caches.state, withNeighbor);
assert.equal(painted.length, paintsBeforeSymbols, "a view without cards skips paint on a symbol-only update");
assert.equal(fakeSvg.firstChild, mountedDetail);
const selectedWithoutOwner = { ...both, selHSym: 20 };
renderer.render(selectedWithoutOwner);
const selectedWithOwner = { ...withNeighbor, selHSym: 20 };
renderer.render(selectedWithOwner);
assert.equal(painted.length, paintsBeforeSymbols + 2, "an arriving selected symbol redraws refs even without cards");
assert.equal(painted.at(-1), selectedWithOwner);

renderer.render(both);
caches.paintedSymbolDetail = { ...paintedWithCards, redraw: () => {
  assert.equal(caches.reservedChromeBoxes, null, "detail redraw receives invalidated chrome bounds");
  redraw();
} };
detailUpdates.length = 0;
const paintsBeforeChrome = painted.length;
renderer.invalidateChromeBounds();
renderer.render(both);
const symbolsWithNewChrome = { ...both, districtSymbols: new Map([[0, firstCard]]) };
renderer.invalidateChromeBounds();
renderer.render(symbolsWithNewChrome);
const animation = { finished: Promise.resolve() } as unknown as Animation;
caches.repaintWhenChromeSettles([animation]);
await Promise.allSettled([animation.finished]);
assert.deepEqual(detailUpdates, [both, symbolsWithNewChrome, symbolsWithNewChrome],
  "chrome changes, overlapping symbol arrivals and transition settling all redraw detail");
assert.equal(painted.length, paintsBeforeChrome, "a detail redraw leaves the existing geometry in place");
renderer.render({ ...symbolsWithNewChrome, sel: 0 });
assert.equal(painted.length, paintsBeforeChrome + 1, "a selection change still paints the full map");
caches.paintedSymbolDetail = null;
caches.detailLayer = null;
fakeSvg.firstChild = null;

assert.equal(caches.getFileWorldPath(both.doc, 0), worldRingPath(both.doc.P![0]));
assert.equal(caches.getFileWorldPath(both.doc, 1), worldRingPath(both.doc.P![1]));
renderer.render(state([pieceB]));
assert.equal(loads, 0, "district eviction does not reload the snapshot");
assert.equal(caches.footprintIndexes.has(0), false);
assert.equal(caches.footprintBatches.has(0), false);
assert.deepEqual([...caches.fileWorldPath.keys()], [1], "district eviction drops only its own card-layer outlines");
assert.equal(caches.symDecodedByDistrict.has(0), false);
assert.equal(caches.loadedFilesByDistrict.has(0), false);
assert.equal(caches.symFullAsked.has(0), false);
assert.equal(caches.symFilesAsked.has(0), false);
assert.equal(caches.districtFiles.has(0), false);
assert.deepEqual([...caches.fileProminence.keys()], [1], "eviction removes the departed district's scores");
assert.deepEqual(caches.fileProminenceOrder, [1], "eviction removes the departed district's file IDs from the order");

const nextSnapshot = state([pieceB]);
nextSnapshot.pieces = { ...nextSnapshot.pieces!, base: { ...base } };
renderer.render(nextSnapshot);
assert.equal(loads, 1, "a different overview reloads snapshot caches");
assert.equal(caches.fileWorldPath.size, 0, "a new snapshot clears the card-layer outlines");
assert.equal(caches.symFullAsked.has(2), false);

const wheelEvent = { preventDefault: noop, clientX: 150, clientY: 120, deltaY: -100 } as WheelEvent;
function queueRenderAfterWheel() {
  caches.wheel(wheelEvent);
  assert.equal(caches.wheelActive, true);
  assert.equal(caches.renderGate.held, true);
  const held = { ...caches.state, selD: 1 };
  renderer.render(held);
  assert.equal(caches.renderGate.latest, held);
  return held;
}

function assertResumed(expected: MapRenderState) {
  assert.equal(caches.wheelActive, false);
  assert.equal(caches.renderGate.held, false);
  assert.equal(frames.size, 0, "the interrupted wheel preview and any superseded glide were cancelled");
  assert.equal(painted.at(-1), expected);
  const next = { ...expected, selD: null };
  renderer.render(next);
  assert.equal(painted.at(-1), next, "the next ordinary render paints immediately");
}

const heldForGlide = queueRenderAfterWheel();
caches.glide(2, 10, 10);
assert.equal(caches.wheelActive, false);
assert.equal(caches.renderGate.held, true, "the animated glide owns the hold until its final frame");
assert.equal(frames.size, 1);
const [frameId, finishGlide] = [...frames][0];
frames.delete(frameId);
finishGlide(performance.now() + 1000);
assertResumed(heldForGlide);

reducedMotion = true;
const heldForReducedGlide = queueRenderAfterWheel();
caches.glide(2, 10, 10);
assertResumed(heldForReducedGlide);
reducedMotion = false;

const drawBeforeStreamingGlide = caches.draw;
caches.draw = () => {
  drawBeforeStreamingGlide();
  caches.clearPreview();
};
fakeSvg.firstChild = {};
try {
  Object.defineProperty(globalThis, "performance", { value: { now: () => 0 }, configurable: true });
  for (const reduce of [false, true]) {
    reducedMotion = reduce;
    const targetK = caches.k * 1.6;
    if (reduce) {
      caches.wheel(wheelEvent);
      runFrame();
    } else {
      caches.glide(targetK, 10, 10);
      runFrame(260);
    }
    assert.ok(fakeLayer.style.transform, "the old SVG is still shown through a camera preview");
    const beforeGlide = caches.state;
    const latestSymbols = { ...beforeGlide, districtSymbols: new Map([[0, raw]]) };
    renderer.render({ ...beforeGlide, districtSymbols: new Map([[0, firstCard]]) }, true);
    renderer.render(latestSymbols, true);
    assert.equal(caches.renderGate.latest, latestSymbols);
    assert.equal(caches.state, beforeGlide, "streaming arrivals wait for the final camera");
    const paintsBeforeSettle = painted.length;
    if (reduce) caches.glide(targetK, 10, 10);
    else runFrame(520);
    assert.equal(painted.length, paintsBeforeSettle + 1, "glide completion paints exactly once");
    assert.equal(painted.at(-1), latestSymbols, "the final camera paint includes the latest streaming state");
    assert.equal(caches.k, targetK);
    assert.equal(fakeLayer.style.transform, "", "the final camera replaces the prior preview");
    assert.equal(frames.size, 0, "no streaming paint waits for another frame");
  }
} finally {
  Object.defineProperty(globalThis, "performance", performanceDescriptor);
  reducedMotion = false;
  fakeSvg.firstChild = null;
  caches.draw = drawBeforeStreamingGlide;
}

const heldForFit = queueRenderAfterWheel();
renderer.fit(false);
assertResumed(heldForFit);

queueRenderAfterWheel();
caches.glide(2, 10, 10);
const replacement = { ...caches.state, selD: 0 };
renderer.fit(false, replacement);
assertResumed(replacement);

reportedViewports.length = 0;
const detailAttributes = new Map<string, string>();
const detail = {
  textContent: "detail",
  setAttribute: (name: string, value: string) => detailAttributes.set(name, value),
  removeAttribute: (name: string) => detailAttributes.delete(name),
};
caches.detailLayer = detail as unknown as SVGGElement;
caches.k = caches.fitScale() * 2;
caches.symFullAsked.add(0);
caches.symFilesAsked.set(0, "top");
try {
  globalThis.Worker = TestJsonWorker as unknown as typeof Worker;
  globalThis.fetch = async () => Response.json({ kind: "overview", data: "x".repeat(1100 * 1024) });
  await getMapPiece<"overview">("test/pieces", { kind: "overview" });
  assert.equal(workersCreated - workersTerminated, 1);
  renderer.fit(true, { ...caches.state, selD: null });
  assert.equal(workersCreated - workersTerminated, 0, "Fit Map releases the idle parser before its first frame");
} finally {
  terminateJsonWorker();
  globalThis.Worker = nativeWorker;
  globalThis.fetch = nativeFetch;
}
assert.equal(frames.size, 1, "overview fit still schedules the glide");
assert.equal(detailAttributes.get("display"), "none", "zoom-out hides detail before its first frame");
assert.equal(detail.textContent, "", "zoom-out releases detail before its first frame");
assert.equal(reportedViewports.at(-1)?.overview, true, "overview fit releases district demand before its first frame");
assert.equal(caches.symFullAsked.size, 0);
assert.equal(caches.symFilesAsked.size, 0);
assert.equal(caches.renderGate.held, true);
fakeSvg.firstChild = {};
const [overviewFrame, stepOverview] = [...frames][0];
frames.delete(overviewFrame);
stepOverview(performance.now() + 260);
assert.equal(frames.size, 1, "the intermediate glide frame schedules only the next animation frame");
assert.equal(detailAttributes.get("display"), "none");
assert.match(fakeLayer.style.transform, /^translate\(/);
assert.equal(fakeSvg.style.transform, "", "the SVG root stays untransformed");
assert.equal(previewClasses.has("previewing"), true);
assert.equal(previewAttributes.get("data-map-previewing"), "1");

const paintForTest = caches.draw;
caches.draw = () => {
  paintForTest();
  caches.clearPreview();
  caches.reportDistrictViewport([0, 0, 20, 10], new Set([0, 1]), new Set(), caches.k / caches.fitScale(), true, false);
};
const [finalFrame, finishOverview] = [...frames][0];
frames.delete(finalFrame);
finishOverview(performance.now() + 1000);
assert.equal(reportedViewports.at(-1)?.overview, true, "the settled paint releases overview district demand");
assert.equal(fakeLayer.style.transform, "");
assert.equal(previewAttributes.has("data-map-previewing"), false);
assert.equal(previewClasses.has("previewing"), false);
assert.equal(caches.symFullAsked.size, 0);
assert.equal(caches.symFilesAsked.size, 0);

reportedViewports.length = 0;
caches.k = caches.fitScale() * 2;
caches.symFullAsked.add(0);
caches.symFilesAsked.set(0, "top");
renderer.fit(true);
caches.wheel(wheelEvent);
assert.equal(detailAttributes.has("display"), false, "interrupting fit restores the hidden detail layer");
assert.deepEqual(reportedViewports.map(view => view.overview), [true, false],
  "interrupting the fit re-reports demand at the current camera");
assert.equal(caches.symFullAsked.size, 0, "interrupting an overview fit can request districts again");
assert.equal(caches.symFilesAsked.size, 0, "interrupting an overview fit can request file cards again");

const previousDocument = queueRenderAfterWheel();
caches.glide(2, 10, 10);
fakeSvg.textContent = "old map";
renderer.loadDocument(withA.doc, withA.pieces);
assert.deepEqual([...caches.fileProminence.keys()], [0], "loading another document clears the old scores");
assert.equal(caches.state, null, "the next fit must supply the new document's state");
assert.equal(fakeSvg.textContent, "", "old geometry is gone before the next fit");
assert.equal(frames.size, 0, "a document change cancels the old glide");
assert.equal(caches.renderGate.latest, null, "a document change discards the held render");
renderer.fit(false, withA);
assert.equal(painted.at(-1), withA);
assert.notEqual(painted.at(-1), previousDocument);

const labelFiles: MapDistrictDetail["files"] = {
  0: file(0, 40, "a/index.ts"),
  1: file(0, 100, "b/index.ts"),
  2: file(0, 160, "c/index.ts"),
  3: file(0, 100, "other.ts"),
  4: file(0, 220, "last.ts"),
  5: { ...file(0, 270, "missing.ts"), parcel: null },
  6: file(1, 320, "crowded.ts"),
  7: file(0, 2, "off.ts"),
  8: file(0, 9, "clipped.ts"),
  9: file(2, 380, "unconnected.ts"),
};
for (const [i, fanIn] of [5, 4, 3, 3, 1, 9, 9, 9, 9, 9].entries()) labelFiles[i].node[6] = fanIn;
labelFiles[3].node[3] = 62; // Same prominence as file 1 despite different fan-in and LOC.
const labelState = state([
  { ...pieceA, files: labelFiles, neighbourhoods: {}, symbols: null },
  { ...pieceB, files: { 6: labelFiles[6] }, edges: [] },
  { ...pieceB, district: 2, files: { 9: labelFiles[9] }, edges: [] },
]);
labelState.doc.districts = { ...base.districts, 2: { ...base.districts[1], class: "unconnected" } };
renderer.loadDocument(labelState.doc, labelState.pieces);
const labelIds = Object.keys(labelFiles).map(Number);
assert.deepEqual(caches.fileProminence, new Map(labelIds.map(i => [i, FI(labelState.doc, i) + LOC(labelState.doc, i) / 50])));
assert.equal(caches.compareFileProminence(labelState.doc, 1, 3), -2);
assert.equal(caches.compareFileProminence(labelState.doc, 3, 1), 2);
const labelOrder = caches.fileProminenceOrder;
assert.deepEqual(labelOrder, labelIds.slice().sort((a, b) => caches.compareFileProminence(labelState.doc, a, b)),
  "the global order matches the existing score and file ID tie-break across districts");
const visibleLabelFiles = caches.filesForPaint(labelState.doc, new Set([0]), new Set([6, 1]));
assert.deepEqual(visibleLabelFiles, [0, 1, 2, 3, 4, 5, 6, 7, 8], "visible district files and exceptions interleave in file order");
assert.equal(caches.filesForPaint(labelState.doc, new Set([0]), new Set([1, 6])), visibleLabelFiles,
  "equal district and exception membership reuses the draw order");
assert.deepEqual(caches.filesForPaint(labelState.doc, new Set([1, 0]), new Set([6])),
  [0, 1, 2, 3, 4, 5, 6, 7, 8], "indexed districts with interleaved file IDs keep a single global order");

Object.assign(caches, { state: labelState, k: 2, tx: 0, ty: 60, fitScale: () => 1, VW: 600, VH: 400, mapBoxW: 1280, mapBoxH: 720 });
renderer.render({ ...labelState, pieces: { ...labelState.pieces!, districts: new Map(labelState.pieces!.districts) } });
assert.equal(caches.fileProminenceOrder, labelOrder, "a piece sync with unchanged districts reuses the order");
const projectedFileLabels: number[] = [];
const anchor = caches.anchor;
caches.anchor = (i) => {
  projectedFileLabels.push(i);
  return anchor.call(caches, i);
};
const placedFileLabels: number[] = [];
const labelGroup = { appendChild: ({ attributes }: { attributes: Map<string, string> }) => {
  placedFileLabels.push(Number(attributes.get("data-file-label")));
} } as unknown as SVGGElement;
const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
const styleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
Object.defineProperty(globalThis, "document", { configurable: true, value: {
  documentElement: {},
  createElementNS: () => {
    const attributes = new Map<string, string>();
    return { attributes, setAttribute: attributes.set.bind(attributes) };
  },
} });
try {
  const placeLabels = (inView = new Set([...labelIds].reverse()), blockers: readonly LabelBox[] | LabelCollisionGrid = [[60, 40, 40, 20]]) => caches.placeContentLabels(
    labelGroup, blockers, new Set(), 2, [], true, true, new Set([0]), new Set(), i => inView.has(i), new Set(),
  );
  placeLabels();
  assert.deepEqual(placedFileLabels, [1, 4], "a collision leaves the basename available, a tie favors the lower file id, and later repeats are suppressed");
  placedFileLabels.length = 0;
  placeLabels(new Set(labelIds.filter(i => i !== 1)));
  assert.deepEqual(placedFileLabels, [3, 2, 4], "higher-ranked files outside the paint set do not block other labels");
  placedFileLabels.length = 0;
  projectedFileLabels.length = 0;
  caches.fitScale = () => 2 / 1.54;
  placeLabels();
  assert.deepEqual(placedFileLabels, [1], "only successful placements count against the budget");
  assert.deepEqual(projectedFileLabels, [7, 8, 0, 1], "the placement pass stops projecting files as soon as the budget fills");

  caches.fitScale = () => 1;
  placedFileLabels.length = 0;
  caches.cardedFileBBox.set(1, [190, 61, 210, 67]);
  placeLabels(new Set([1]));
  assert.deepEqual(placedFileLabels, [1], "a card around the anchor leaves room for the label above it");
  placedFileLabels.length = 0;
  caches.cardedFileBBox.set(1, [-1e8, -1e8, 1e8, 1e8]);
  caches.cardedFileBBox.set(4, [1000, 0, 1e8, 1e8]);
  const cardGrid = new LabelCollisionGrid();
  placeLabels(new Set([1, 4]), cardGrid);
  assert.deepEqual(placedFileLabels, [], "a viewport-sized card still blocks content after clipping");
  assert.equal(cardGrid.overlaps([200, 40, 30, 15]), true, "the grid reserves the label box even for another file");
  assert.equal(cardGrid.overlaps([200, 402, 1, 1]), false, "the blocker ends at the viewport margin");
  assert.equal(cardGrid.overlaps([1000, 0, 1, 1]), false, "fully offscreen cards are skipped");
  assert.deepEqual((cardGrid as unknown as { large: LabelBox[] }).large, [], "clipped cards stay in the grid even when covering more than 64 cells");
  caches.cardedFileBBox.clear();

  const parts = [...labelState.pieces!.districts.values()];
  const evicted = state(parts.slice(1));
  caches.syncDocumentPieces(evicted.doc, labelState.pieces, evicted.pieces!);
  assert.equal(caches.repeatedBasenameGroups.size, 0, "eviction removes the repeated basename entries");
  assert.deepEqual(caches.filesForPaint(evicted.doc, new Set([1, 0]), new Set([6])), [6],
    "eviction invalidates the paint order even when the visible districts stay the same");
  const replacement = state([{ ...parts[0], files: { 1: labelFiles[1], 2: labelFiles[2] } }, ...parts.slice(1)]);
  caches.syncDocumentPieces(replacement.doc, evicted.pieces, replacement.pieces!);
  caches.state = replacement;
  placeLabels(new Set([1, 2]));
  assert.deepEqual(placedFileLabels, [1, 2], "two files sharing a basename do not suppress each other after reload");
  placedFileLabels.length = 0;
  caches.syncDocumentPieces(labelState.doc, replacement.pieces, labelState.pieces!);
  caches.state = labelState;
  placeLabels(new Set([1, 2]));
  assert.deepEqual(placedFileLabels, [1], "reloading a third file restores basename suppression");

  renderer.loadDocument(labelState.doc);
  assert.deepEqual(caches.fileProminenceOrder, labelOrder, "full documents also index every file, including those without a parcel");
  caches.fitScale = () => 1;
  for (const geo of ["r", "p", "t"] as const) {
    caches.state = { ...labelState, pieces: undefined, geo };
    placedFileLabels.length = 0;
    placeLabels(new Set([5]));
    assert.deepEqual(placedFileLabels, [5], `a file without a parcel can be labelled in full-document mode ${geo}`);
  }

  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: () => ({ getPropertyValue: () => "#ffffff" }) });
  const batchState = state([{
    ...pieceA,
    symbols: null,
    files: Object.fromEntries([-4, 1, 2, 3, 20, 4, 5].map((x, i) => [i, file(0, x, `file${i}.ts`)])),
    neighbourhoods: {
      "0-0": { d: 0, size: 6, label: "A", blob: [rectangle([2, 1, 6, 3])] },
      "0-1": { d: 0, size: 1, label: "B", blob: [rectangle([1, 1, 2, 3])] },
    },
  }]);
  batchState.doc.file_neighbourhoods = ["0-0", "0-1", "0-0", "0-0", "0-0", "0-0", "0-0"];
  renderer.loadDocument(batchState.doc, batchState.pieces);
  caches.state = batchState;

  const drawBatches = (view: Bounds, alwaysDrawn: number[] = [], symbolGate: number[] = []) => {
    const paths: (string | undefined)[][] = [];
    const group = { appendChild: ({ attributes }: { attributes: Map<string, string> }) => {
      paths.push([attributes.get("data-footprint-batch"), attributes.get("d")]);
    } } as unknown as SVGGElement;
    caches.drawFootprintBatches(group, new Set([0]), view, new Set(alwaysDrawn), new Set(symbolGate), false, 2, 1, new Set());
    return paths;
  };
  const rings = (...ids: number[]) => ids.map(i => worldRingPath(batchState.doc.P![i])).join("");
  assert.deepEqual(drawBatches([30, 1, 31, 3]), [], "a disjoint district emits no paths");
  assert.equal(caches.footprintBatches.has(0), false, "a disjoint district skips batch construction");
  const cachedBatches = caches.getFootprintBatches(batchState.doc, 0);
  const offscreenShade = cachedBatches[1];
  const shadeParts = offscreenShade.parts;
  offscreenShade.parts = new Proxy(shadeParts, {
    get(target, key, receiver) {
      assert.notEqual(key, Symbol.iterator, "a culled shade or fully contained shade never walks its parts");
      return Reflect.get(target, key, receiver);
    },
  });
  assert.deepEqual(drawBatches([-4, 1, 21, 3]), cachedBatches.map(({ shade, path }) => [`0:${shade}`, path]),
    "contained shades emit their cached paths verbatim");
  assert.deepEqual(drawBatches([4.5, 1, 6, 3]), [["0:0", rings(5, 6)]], "a fully offscreen shade emits no path");
  offscreenShade.parts = shadeParts;
  const edgeView: Bounds = [1, 1, 5, 3];
  assert.deepEqual(drawBatches(edgeView), [["0:0", rings(2, 3, 5, 6)], ["0:1", rings(1)]],
    "partial batches keep intersecting rings and the first file's shade order even when that file is offscreen");
  assert.deepEqual(drawBatches(edgeView, [0], [3]), [["0:1", rings(1)], ["0:0", rings(2, 5, 6)]],
    "individual exclusions still set shade order while all remaining visible runs join cleanly");
  assert.deepEqual(drawBatches([-4, 1, 21, 3], [0], [3]), [["0:1", rings(1)], ["0:0", rings(2, 4, 5, 6)]],
    "containment bypasses viewport checks and still removes the individual files");
  caches.fileFootprintBounds.delete(4);
  assert.deepEqual(drawBatches(edgeView), [["0:0", rings(2, 3, 5, 6)], ["0:1", rings(1)]],
    "paint reads the cached part bounds even when the file lookup is unavailable");
  caches.footprintBatches.delete(0);
  assert.deepEqual(drawBatches(edgeView), [["0:0", rings(2, 3, 4, 5, 6)], ["0:1", rings(1)]],
    "a ring without bounds at cache construction is kept");

  class PaintNode {
    attributes = new Map<string, string>();
    children: PaintNode[] = [];
    parentNode: PaintNode | null = null;
    style = {};
    classes = new Set<string>();
    classList = {
      add: (name: string) => this.classes.add(name),
      remove: (name: string) => this.classes.delete(name),
    };
    isConnected = true;
    clearCount = 0;
    indexCount = 0;
    textContent = "";

    constructor(public tagName = "") {}

    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    cloneNode(deep = false): PaintNode {
      const copy = new PaintNode(this.tagName);
      copy.attributes = new Map(this.attributes);
      if (deep) for (const child of this.children) copy.appendChild(child.cloneNode(true));
      return copy;
    }
    appendChild(node: PaintNode) { node.parentNode = this; this.children.push(node); }
    replaceChildren() {
      this.clearCount++;
      for (const child of this.children) child.parentNode = null;
      this.children = [];
    }
    contains(node: PaintNode): boolean {
      return this === node || this.children.some(child => child.contains(node));
    }
    private descendantsMatching(matches: (node: PaintNode) => boolean): PaintNode[] {
      return this.children.flatMap(child => [
        ...(matches(child) ? [child] : []),
        ...child.descendantsMatching(matches),
      ]);
    }
    querySelectorAll(selector: string): PaintNode[] {
      if (selector === "[data-k]") {
        this.indexCount++;
        return this.descendantsMatching(node => node.attributes.has("data-k"));
      }
      if (selector === "path[data-k],rect[data-k],circle[data-k]:not([data-hub-ring])") {
        const matches = (node: PaintNode) => node.attributes.has("data-k") && (
          node.tagName === "path" || node.tagName === "rect" ||
          (node.tagName === "circle" && !node.attributes.has("data-hub-ring"))
        );
        return this.descendantsMatching(matches);
      }
      assert.fail(`unexpected selector: ${selector}`);
    }
  }
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElementNS: (_ns: string, tagName = "") => new PaintNode(tagName) },
  });

  {
    const near = rectangle([1, 1, 2, 2]);
    const far = rectangle([1, 7, 2, 8]);
    const edge = rectangle([3, 1, 5, 2]);
    const otherNeighbourhood = rectangle([1, 9, 2, 10]);
    const otherDistrict = rectangle([12, 1, 13, 2]);
    let ringReads = 0;
    const tracked = new Proxy(near, {
      get(target, prop, receiver) {
        ringReads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const gutterPieceA: MapDistrictDetail = {
      ...pieceA, neighbourhoods: {
        "0-0": { ...pieceA.neighbourhoods["0-0"], blob: [tracked, [], far, edge] },
        "0-1": { d: 0, label: "Far", size: 1, blob: [otherNeighbourhood] },
      },
    };
    const gutterPieceB: MapDistrictDetail = {
      ...pieceB, neighbourhoods: {
        "1-0": { d: 1, label: "Other", size: 1, blob: [otherDistrict] },
      },
    };
    const gutterState = state([gutterPieceA, gutterPieceB]);
    gutterState.doc.districts = { ...base.districts, 0: { ...base.districts[0], class: "island" } };
    renderer.loadDocument(gutterState.doc, gutterState.pieces);
    Object.assign(caches, { state: gutterState, k: 2 });
    const transform = "translate(5 10) scale(2)";
    const drawGutters = (view: Bounds, focused: number | null = null, world = transform) => {
      const group = new PaintNode("g");
      caches.drawNeighbourhoodGutters(group as unknown as SVGGElement, world, view, 0.75, 0.5,
        new Set(), focused, new Set([0, 1]));
      return group.children;
    };
    const path = (...rings: (typeof near)[]) => rings.map(worldRingPath).join("");
    const nearView: Bounds = [0, 0, 4, 3];
    assert.deepEqual(drawGutters([6, 0, 7, 10]), [], "disjoint gutter districts emit no SVG group");
    assert.deepEqual(drawGutters([0, 4, 4, 5]), [], "a view between blobs emits no paths");
    assert.deepEqual(drawGutters(nearView).flatMap(group => group.children.map(node => node.getAttribute("d"))),
      [path(near, edge), path(near, edge)], "unfocused gutters join visible subpaths across a gap");
    const cachedGutters = caches.neighbourhoodGutters.get(0) as { path: string };
    assert.equal(cachedGutters.path, path(near, far, edge, otherNeighbourhood));
    const [contained] = drawGutters([0, 0, 6, 10]);
    assert.deepEqual(contained.children.map(node => node.getAttribute("d")), [cachedGutters.path, cachedGutters.path],
      "a contained district emits its full cached path");
    assert.equal(contained.children[1].getAttribute("stroke-opacity"), String(0.3 * 0.5));
    const [allOverlap] = drawGutters([1.5, 0, 4, 10]);
    assert.deepEqual(allOverlap.children.map(node => node.getAttribute("d")), [cachedGutters.path, cachedGutters.path],
      "all blobs intersecting the view keep the full cached path");

    const [focused] = drawGutters(nearView, 0);
    const [halo, ink] = focused.children;
    assert.equal(focused.tagName, "g");
    assert.equal(focused.getAttribute("transform"), transform);
    assert.equal(focused.getAttribute("stroke-linejoin"), "round");
    assert.equal(focused.getAttribute("pointer-events"), "none");
    assert.equal(focused.children.length, 2, "focus culls the offscreen neighbourhood");
    assert.equal(halo.getAttribute("d"), path(near, edge));
    assert.equal(ink.getAttribute("d"), path(near, edge));
    assert.equal(halo.getAttribute("stroke-width"), String(3.2 / 2));
    assert.equal(halo.getAttribute("stroke-opacity"), String(0.9 * 0.5));
    assert.equal(ink.getAttribute("stroke-width"), String(0.7 / 2));
    assert.equal(ink.getAttribute("stroke-opacity"), String(0.35 * 0.5));
    assert.equal(ink.getAttribute("data-k"), "n:0-0");
    assert.equal(ink.getAttribute("pointer-events"), null, "the gutter inherits its pointer behavior");
    const mixed = drawGutters([0, 0, 14, 10], 0);
    assert.equal(mixed.length, 1, "focused and unfocused gutters share one world group");
    assert.deepEqual(mixed[0].children.map(node => node.getAttribute("data-k")), [null, "n:0-0", null, "n:0-1", null, null]);

    const cachedReads = ringReads;
    assert.ok(cachedReads > 0);
    const pannedTransform = "translate(-3 -12) scale(2)";
    const [panned] = drawGutters([0, 6, 4, 8], 0, pannedTransform);
    assert.equal(panned.getAttribute("transform"), pannedTransform);
    assert.deepEqual(panned.children.map(node => node.getAttribute("d")), [path(far), path(far)]);
    assert.equal(ringReads, cachedReads, "panning uses cached world paths and does not read ring coordinates");
    assert.equal(caches.neighbourhoodGutters.get(0), cachedGutters);

    const remaining = state([gutterPieceB]);
    const retainedGutters = caches.neighbourhoodGutters.get(1);
    caches.syncDocumentPieces(remaining.doc, gutterState.pieces, remaining.pieces!);
    assert.equal(caches.neighbourhoodGutters.has(0), false, "eviction drops the district's cached gutters");
    assert.ok(retainedGutters);
    assert.equal(caches.neighbourhoodGutters.get(1), retainedGutters);
  }

  const containment = renderer as unknown as {
    districtContains: MapRenderer["districtContains"];
  };
  const countRingReads = (ring: [number, number][], read: () => void) =>
    new Proxy(ring, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) read();
        return Reflect.get(target, key, receiver);
      },
    });
  {
    const concave: [number, number][] = [[0, 0], [8, 0], [8, 2], [2, 2], [2, 8], [0, 8]];
    const distant = rectangle([12, 4, 16, 8]);
    let leftReads = 0, rightReads = 0;
    const multi = state([]);
    multi.doc.districts = {
      0: { ...base.districts[0], blob: [
        countRingReads(concave, () => leftReads++),
        countRingReads(distant, () => rightReads++),
        rectangle([1, 1, 3, 3]),
      ] },
    };
    renderer.loadDocument(multi.doc, multi.pieces);
    caches.state = multi;
    const raycast = (ring: [number, number][], x: number, y: number) => {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    };
    assert.equal(containment.districtContains(0, 1, 4), true, "warm the ring bounds");
    leftReads = rightReads = 0;
    assert.equal(containment.districtContains(0, 13, 5), true);
    assert.equal(leftReads, 0, "a query in the distant ring skips the concave ring");
    assert.ok(rightReads > 0);
    leftReads = rightReads = 0;
    assert.equal(containment.districtContains(0, 10, 5), false);
    assert.equal(leftReads + rightReads, 0, "a query in the gap skips both rings");
    const rings = [concave, distant, rectangle([1, 1, 3, 3])];
    for (let x = -1; x <= 17; x += 0.5) for (let y = -1; y <= 9; y += 0.5) {
      assert.equal(containment.districtContains(0, x, y), rings.some(ring => raycast(ring, x, y)),
        `district parity at (${x}, ${y})`);
    }
    const edgeProbe = { x: 2, y: 4, radius: 1e-9, inside: false };
    assert.equal(containment.districtContains(0, edgeProbe.x, edgeProbe.y, edgeProbe), false);
    assert.equal(edgeProbe.radius, 0, "an edge result cannot be reused at a rounded coordinate across the edge");
    assert.equal(containment.districtContains(0, 2 - Number.EPSILON, 4), true);
    renderer.loadDocument(multi.doc, multi.pieces);
    caches.state = multi;
    rightReads = 0;
    assert.equal(containment.districtContains(0, 1, 4), true);
    assert.equal(rightReads, distant.length, "reloading discards cached bounds even for a ring that is skipped");
  }

  let labelRingReads = 0;
  const labelRing = countRingReads(rectangle([50, 20, 250, 220]), () => labelRingReads++);
  const districtState = state([{
    ...pieceA,
    files: { 0: { ...file(0, 150, "a.ts"), parcel: rectangle([142, 90, 198, 150]) } },
    neighbourhoods: {},
  }]);
  districtState.doc.districts = {
    0: { ...base.districts[0], c: [150, 135], blob: [labelRing] },
    1: { ...base.districts[1], c: [850, 135], blob: [rectangle([750, 20, 950, 220])] },
  };
  districtState.folderLabels = [
    { district: 0, path: "near", x: 150, y: 72, worldSide: 200, longText: "near/", shortText: "near/" },
    { district: 0, path: "far", x: 460, y: 320, worldSide: 200, longText: "far/", shortText: "far/" },
  ];
  renderer.loadDocument(districtState.doc, districtState.pieces);
  const layers = renderer as unknown as {
    paint(): void;
    paintedSymbolDetail: MapRenderer["paintedSymbolDetail"];
    desktopDistrictLabelSpot: MapRenderer["desktopDistrictLabelSpot"];
    placeDistrictLabels: MapRenderer["placeDistrictLabels"];
    drawSymbolCardsPass: MapRenderer["drawSymbolCardsPass"];
    footprint: MapRenderer["footprint"];
    updatePaintedSymbolDetail(): boolean;
    hoverKey: string | null;
    setHover(key: string | null): void;
    reapplyHover(): void;
    keyElements: ReadonlyMap<string, PaintNode[]>;
    keyElementsDirty: boolean;
    gSymRefs: PaintNode | null;
    renderSymbolRefs: MapRenderer["renderSymbolRefs"];
    symScreenAnchor: Map<number, [number, number]>;
    cardLabelBoxes: [number, number, number, number][];
    cardedFileBBox: Map<number, [number, number, number, number]>;
  };
  const root = Object.assign(new PaintNode(), { ownerDocument: { ...fakeSvg.ownerDocument, querySelectorAll: () => [] } });
  const previousHoverProfile = (caches as unknown as { HOVER: boolean }).HOVER;
  const originalSpot = layers.desktopDistrictLabelSpot;
  const originalCards = layers.drawSymbolCardsPass;
  try {
    Object.assign(caches, {
      svg: root, HOVER: true, state: districtState, k: 1, tx: 0, ty: 0, VW: 600, VH: 400,
      fitScale: () => 0.5, mapBoxW: 1280, mapBoxH: 720, reservedChromeBoxes: [],
    });
    const visited: number[] = [];
    layers.desktopDistrictLabelSpot = (d, ...args) => {
      visited.push(d);
      return originalSpot.call(layers, d, ...args);
    };
    const placeDistricts = (placed: [number, number, number, number][]) => {
      const group = new PaintNode();
      const grid = new LabelCollisionGrid();
      for (const box of placed) grid.add(box);
      layers.placeDistrictLabels(group as unknown as SVGGElement, new Set(), 1, new Set(), placed, true, true, [], grid);
      return group.children.map(node => [node.textContent, node.getAttribute("x"), node.getAttribute("y")]);
    };
    const beforeFirstLabel = labelRingReads;
    assert.deepEqual(placeDistricts([]), [["A", "150.0", "52.0"], ["3 files", "150.0", "68.0"]]);
    assert.ok(labelRingReads > beforeFirstLabel, "the first label placement tests its polygon");
    assert.deepEqual(visited, [0], "a disjoint district with an offscreen centroid never enters the search");
    const afterFirstLabel = labelRingReads;
    Object.assign(caches, { tx: 12.3, ty: -4.7 });
    assert.deepEqual(placeDistricts([]), [["A", "162.3", "47.3"], ["3 files", "162.3", "63.3"]]);
    Object.assign(caches, { tx: -17.1, ty: 5.6 });
    assert.deepEqual(placeDistricts([]), [["A", "132.9", "57.6"], ["3 files", "132.9", "73.6"]]);
    assert.equal(labelRingReads, afterFirstLabel, "only the first placement reads vertices across constant-scale pans");
    Object.assign(caches, { tx: 0, ty: 0 });
    const beforeCentroid = labelRingReads;
    assert.deepEqual(placeDistricts([[0, 0, 600, 100]]), [["A", "150.0", "135.0"], ["3 files", "150.0", "151.0"]],
      "a blocker touching the last upper row sends the name and subtitle to the centroid");
    assert.ok(labelRingReads > beforeCentroid, "the first placement leaves unvisited tiers cold");
    const afterCentroid = labelRingReads;
    Object.assign(caches, { tx: 12, ty: 4 });
    assert.deepEqual(placeDistricts([[0, 0, 600, 104]]), [["A", "162.0", "139.0"], ["3 files", "162.0", "155.0"]]);
    assert.equal(labelRingReads, afterCentroid, "the centroid reuses its tests after a pan");
    Object.assign(caches, { tx: 0, ty: 0 });

    const hitHeights: number[] = [];
    const pick = (hits: (x: number, y: number, w: number, h: number) => boolean) =>
      originalSpot.call(layers, 0, "A", 16, false, false, hits, true);
    assert.deepEqual(pick((_x, _y, _w, h) => { hitHeights.push(h); return false; }), { at: [150, 52], subtitle: true });
    assert.deepEqual(hitHeights, [20, 15], "a first-point hit stops at that name and subtitle");
    assert.deepEqual(pick((x, y, _w, h) => h === 15 && y === 53 && x > 120), { at: [120, 52], subtitle: true },
      "a later subtitle in the same tier beats the first name-only spot");
    assert.deepEqual(pick((_x, y, _w, h) => h === 15 && y < 120), { at: [150, 52], subtitle: false },
      "the first name-only spot wins over a later tier with subtitle room");

    const pickFine = () => {
      let remaining = 71; // The two coarse grids and the centroid.
      return pick(() => remaining-- > 0);
    };
    assert.deepEqual(pickFine(), { at: [150, 35], subtitle: true });
    const afterFine = labelRingReads;
    Object.assign(caches, { tx: 12, ty: 4 });
    assert.deepEqual(pickFine(), { at: [162, 39], subtitle: true });
    assert.equal(labelRingReads, afterFine, "fine-grid probes also survive a pan");
    Object.assign(caches, { k: 2, tx: 0, ty: 0 });
    assert.deepEqual(pick(() => false), { at: [300, 104], subtitle: true });
    assert.ok(labelRingReads > afterFine, "changing scale drops the previous label probes");
    const afterZoom = labelRingReads;
    caches.k = 1;
    caches.k = 2;
    assert.deepEqual(pick(() => false), { at: [300, 104], subtitle: true });
    assert.ok(labelRingReads > afterZoom, "returning to a scale without painting in between still drops its probes");
    caches.k = 1;
    assert.deepEqual(pick(() => false), { at: [150, 52], subtitle: true });
    Object.assign(caches, { svg, HOVER: false });
    renderer.loadDocument(districtState.doc, districtState.pieces);
    Object.assign(caches, { svg: root, HOVER: true, state: districtState });
    const afterReload = labelRingReads;
    assert.deepEqual(pick(() => false), { at: [150, 52], subtitle: true });
    assert.ok(labelRingReads > afterReload, "reloading recomputes label probes");

    let cardBoxes: typeof layers.cardLabelBoxes = [];
    let fileBoxes: typeof layers.cardedFileBBox = new Map();
    layers.drawSymbolCardsPass = (group, world) => {
      assert.equal(world, "translate(0 0) scale(1)", "paint and detail redraw pass the world transform to the cards");
      const card = new PaintNode("path");
      card.setAttribute("data-k", "hs:10");
      (group as unknown as PaintNode).appendChild(card);
      layers.cardLabelBoxes = cardBoxes.map(box => [...box]);
      layers.cardedFileBBox = new Map([...fileBoxes].map(([file, box]) => [file, [...box] as typeof box]));
    };
    layers.paint();
    assert.ok(layers.paintedSymbolDetail?.redraw, "the paint mounted a redrawable card layer");
    const [cards, districts, content, refs] = layers.paintedSymbolDetail.groups as unknown as PaintNode[];
    const [name, subtitle] = districts.children;
    assert.equal(name.textContent, "A");
    assert.equal(subtitle.textContent, "3 files");
    const folders = () => content.children.flatMap(node => node.getAttribute("data-folder-label") ?? []);
    assert.deepEqual(folders(), ["far"], "the district subtitle reserves space before the folder pass");
    const labelSnapshot = (group: PaintNode) => group.children.map(node => [node.textContent, [...node.attributes]]);
    const fullPaintLabels = [labelSnapshot(districts), labelSnapshot(content)];
    assert.equal(root.indexCount, 0, "idle paint skips the full index scan");
    assert.equal(layers.keyElementsDirty, true);
    const groups = [cards, districts, content, refs];
    const unindexedCard = cards.children[0];
    caches.reservedChromeBoxes = [[0, 0, 1, 1]];
    assert.equal(layers.updatePaintedSymbolDetail(), true);
    assert.notEqual(cards.children[0], unindexedCard);
    assert.notEqual(districts.children[0], name, "the redraw also replaces labels when chrome changes");
    caches.reservedChromeBoxes = [];
    assert.equal(layers.updatePaintedSymbolDetail(), true);
    const previousName = districts.children[0];
    fileBoxes.set(0, [1000, 0, 2000, 400]);
    assert.equal(layers.updatePaintedSymbolDetail(), true);
    assert.equal(districts.children[0], previousName, "a content-only redraw reuses the district layer");
    assert.deepEqual([labelSnapshot(districts), labelSnapshot(content)], fullPaintLabels,
      "reused district boxes produce identical content placement when the changed blocker is offscreen");
    fileBoxes.clear();
    assert.equal(layers.updatePaintedSymbolDetail(), true);
    assert.deepEqual(groups.map(group => group.indexCount), [0, 0, 0, 0], "redraw skips group scans while the index is dirty");
    assert.equal(root.indexCount, 0);
    assert.equal(layers.keyElementsDirty, true);

    layers.setHover("d:0");
    assert.equal(root.indexCount, 1, "first pointer hover indexes the current SVG");
    assert.equal(layers.keyElementsDirty, false);
    const currentName = districts.children[0];
    const currentSubtitle = districts.children[1];
    assert.ok(layers.keyElements.get("d:0")?.includes(currentName));
    assert.ok(currentName.classes.has("hovered"));
    layers.reapplyHover();
    assert.equal(root.indexCount, 1, "hover reuses the current index");
    layers.setHover(null);

    const redrawLayers = (district: boolean, otherLabels: boolean, reason: string) => {
      const counts = groups.map(group => [group.clearCount, group.indexCount]);
      assert.equal(layers.updatePaintedSymbolDetail(), true);
      for (const [i, group] of groups.entries()) {
        const changed = [true, district, otherLabels, true][i];
        assert.equal(group.clearCount > counts[i][0], changed, reason);
        assert.equal(group.indexCount > counts[i][1], changed, reason);
      }
    };
    const indexedCard = cards.children[0];
    redrawLayers(false, false, "equal boxes leave both label layers and their hover index entries in place");
    assert.deepEqual(layers.keyElements.get("hs:10"), [cards.children[0]], "redraw indexes the replacement card");
    assert.notEqual(cards.children[0], indexedCard);
    assert.equal(root.indexCount, 1, "redraw updates the existing index without a full scan");
    cardBoxes = [[450, 300, 20, 20]];
    redrawLayers(false, true, "adding a distant card only replaces content labels");
    assert.equal(districts.children[0], currentName);
    assert.equal(districts.children[1], currentSubtitle);
    assert.deepEqual(folders(), [], "the content pass reserves both the retained district labels and the new card label");
    fileBoxes.set(0, [400, 300, 420, 320]);
    redrawLayers(false, true, "a changed carded-file hit box only replaces content labels");
    redrawLayers(false, false, "new box objects with equal values reuse both layers");
    cardBoxes = [[145, 52, 10, 1], ...cardBoxes];
    redrawLayers(true, true, "a card touching a district name replaces both layers");
    cardBoxes = cardBoxes.slice(1);
    redrawLayers(true, true, "removing a card label can free a better spot");
    caches.reservedChromeBoxes = [[0, 0, 1, 1]];
    redrawLayers(true, true, "changed chrome replaces both layers");
    layers.hoverKey = "d:0";
    redrawLayers(true, true, "changed pointer hover replaces both layers");
    renderer.highlightDistricts([0]);
    redrawLayers(true, true, "changed overview highlighting replaces both layers");

    root.replaceChildren();
    renderer.highlightDistricts(null);
    layers.paint();
    assert.equal(root.indexCount, 2, "paint rebuilds the index once to reapply active hover");
    assert.equal(layers.keyElementsDirty, false);
    const repaintedDistrict = layers.keyElements.get("d:0")?.[0];
    assert.ok(repaintedDistrict?.classes.has("hovered"));
    layers.reapplyHover();
    assert.equal(root.indexCount, 2);

    root.replaceChildren();
    layers.setHover(null);
    layers.paint();
    assert.equal(root.indexCount, 2);
    renderer.highlightDistricts([0]);
    assert.equal(root.indexCount, 3, "the first overview highlight indexes the current SVG");
    assert.equal(layers.keyElementsDirty, false);
    const highlightedDistrict = layers.keyElements.get("d:0")?.[0];
    assert.notEqual(highlightedDistrict, repaintedDistrict);
    assert.ok(highlightedDistrict?.classes.has("hovered"));
    renderer.highlightDistricts([0]);
    assert.equal(root.indexCount, 3, "overview highlighting reuses the current index");

    root.replaceChildren();
    cardBoxes = [];
    fileBoxes = new Map();
    layers.hoverKey = null;
    renderer.highlightDistricts(null);
    districtState.doc.districts[0].c = [150, 160];
    Object.assign(caches, {
      state: { ...districtState, selD: 0 }, mapBoxW: 390, mapBoxH: 800,
      reservedChromeBoxes: [[0, 70, 600, 120]],
    });
    layers.paint();
    assert.ok(layers.paintedSymbolDetail?.redraw);
    const phoneDistricts = layers.paintedSymbolDetail.groups[1] as unknown as PaintNode;
    assert.deepEqual(phoneDistricts.children.map(node => [node.textContent, node.getAttribute("x")]), [["A", "150.0"]]);
    cardBoxes = [[149, 60, 2, 1]];
    assert.equal(layers.updatePaintedSymbolDetail(), true);
    assert.deepEqual(phoneDistricts.children.map(node => [node.textContent, node.getAttribute("x")]), [["A", "120.0"]],
      "a card blocking the phone fallback's undrawn subtitle changes its preferred name spot");

    const cardSymbols: DistrictSymbols = {
      ...raw,
      symbols: [raw.symbols[0], [0, "n", 3, 2, 3, 10, 2, false]],
      symbol_indices: [10, 11],
      symbol_rings: [rootRings, [[4e11, 2e11, 2e11, 0, 0, 1e11, -2e11, 0]]],
      edges: [],
    };
    Object.assign(caches, {
      state: { ...districtState, selHSym: 10, districtSymbols: new Map([[0, cardSymbols]]) },
      k: 40, tx: 10, ty: 20,
    });
    caches.fileWorldPath.clear();
    const cardLayer = new PaintNode();
    const world = "translate(10 20) scale(40)";
    originalCards.call(layers, cardLayer as unknown as SVGGElement, world, [0], 10, null, [], false);
    const [paths, labels] = cardLayer.children;
    assert.equal(paths.getAttribute("transform"), world);
    assert.equal(labels.getAttribute("transform"), null);
    const rootLabel = labels.children.find(node => node.getAttribute("data-label-for") === "10");
    assert.equal(rootLabel?.getAttribute("x"), "50", "labels still use screen coordinates");
    assert.deepEqual(layers.symScreenAnchor.get(10), [50, (4 / 3) * 40 + 20]);
    const pathAttrs = (name: string, value: string) => {
      const path = paths.children.find(node => node.getAttribute(name) === value);
      assert.ok(path, `expected a path with ${name}=${value}`);
      return ["d", "stroke-width", "stroke-dasharray"].map(attr => path.getAttribute(attr));
    };
    const exterior = "M1 2L2 1L0 1Z";
    assert.deepEqual(pathAttrs("data-k", "hs:10"), [exterior, String(1.1 / 40), null]);
    assert.deepEqual(pathAttrs("data-k", "hs:11"), ["M4 2L6 2L6 3L4 3Z", String(0.7 / 40), `${3 / 40} ${2 / 40}`]);
    assert.deepEqual(pathAttrs("stroke", "var(--hot)"), [exterior, String(1.8 / 40), null]);
    assert.deepEqual(pathAttrs("stroke", "var(--dim)"), ["M3 4L4 5Z", String(0.8 / 40), `${4 / 40} ${3 / 40}`]);
    const outline = worldRingPath(districtState.doc.P![0]);
    assert.equal(caches.fileWorldPath.get(0), outline, "drawing cards caches the file outline");
    assert.deepEqual(pathAttrs("stroke-opacity", "0.55"), [outline, String(1.6 / 40), null]);
    const header = paths.children.find(node => node.getAttribute("d") === headerPath);
    assert.equal(header?.getAttribute("fill-rule"), "evenodd");

    const packedRectangle = ([x0, y0, x1, y1]: Bounds) =>
      [x0, y0, x1 - x0, 0, 0, y1 - y0, x0 - x1, 0].map(n => n * 1e11);
    const cardBounds: Bounds[] = [
      [20, 90, 200, 320], [30, 160, 170, 220], [410, 90, 560, 260], [420, 160, 550, 220],
      [690, 90, 790, 260], [700, 160, 775, 220], [60, 330, 65, 335], [20, 330, 45, 355],
    ];
    const coordinateReads = cardBounds.map(() => 0);
    const moduleBounds: Bounds[] = [[20, 45, 100, 80], [380, 45, 460, 80]];
    const headerBounds: Bounds[] = [[20, 90, 200, 145], [410, 90, 560, 145]];
    const batchSymbols: DistrictSymbols = {
      ...cardSymbols,
      files: [0, 1],
      symbols: [
        [0, "A", 0, 1, 20, -1, 20, false], [0, "a", 2, 2, 3, 60, 2, false],
        [1, "B", 0, 1, 20, -1, 20, false], [1, "b", 2, 2, 3, 62, 2, false],
        [1, "Far", 0, 21, 40, -1, 20, false], [1, "farChild", 2, 22, 23, 64, 2, false],
        [0, "tiny", 1, 21, 22, -1, 2, false],
        [0, "aNameFarTooLongToFitInTheCard", 1, 23, 24, -1, 2, false],
      ],
      symbol_indices: [60, 61, 62, 63, 64, 65, 66, 67],
      symbol_rings: cardBounds.map((bounds, local) => [new Proxy(packedRectangle(bounds), {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) coordinateReads[local]++;
          return Reflect.get(target, prop, receiver);
        },
      })]),
      header_rings: { 60: [packedRectangle(headerBounds[0])], 62: [packedRectangle(headerBounds[1])] },
      module_rings: { 0: [packedRectangle(moduleBounds[0])], 1: [packedRectangle(moduleBounds[1])] },
      edges: [[65, 61, 1, 0]],
    };
    const batchState = state([{
      ...pieceA,
      files: {
        0: { ...file(0, 100, "a.ts"), parcel: rectangle([10, 40, 350, 390]) },
        1: { ...file(0, 500, "b.ts"), parcel: rectangle([370, 40, 860, 390]) },
      },
      symbols: batchSymbols,
    }]);
    renderer.loadDocument(batchState.doc, batchState.pieces);
    Object.assign(caches, { state: batchState, k: 1, tx: 0, ty: 0, mapBoxW: 1280, mapBoxH: 720 });
    const drawBatch = (files: readonly number[], selected: number | null = null) => {
      caches.state = { ...batchState, selHSym: selected };
      const cardLayer = new PaintNode();
      originalCards.call(layers, cardLayer as unknown as SVGGElement, "translate(0 0) scale(1)", files, selected, null, [], selected != null);
      return cardLayer.children;
    };
    const [batchedPaths, batchedLabels] = drawBatch([0, 1]);
    const batchAttrs = (node: PaintNode) => [
      node.getAttribute("data-k"), node.getAttribute("d"), node.getAttribute("fill-rule"), node.getAttribute("pointer-events"),
    ];
    const boxPath = (bounds: Bounds) => worldRingPath(rectangle(bounds));
    const batchOutline = [0, 1].map(file => worldRingPath(batchState.doc.P![file])).join(" ");
    assert.deepEqual(batchedPaths.children.map(batchAttrs), [
      [null, moduleBounds.map(boxPath).join(" "), "evenodd", "none"],
      ["hs:60", boxPath(cardBounds[0]), "evenodd", "all"],
      ["hs:62", boxPath(cardBounds[2]), "evenodd", "all"],
      [null, headerBounds.map(boxPath).join(" "), "evenodd", "none"],
      ["hs:61", boxPath(cardBounds[1]), "evenodd", "all"],
      ["hs:63", boxPath(cardBounds[3]), "evenodd", "all"],
      [null, batchOutline, null, "none"],
    ], "module paths go below the cards, headers between depths, and outlines on top");
    const ink = districtColor(batchState.doc, 0);
    const attrs = (node: PaintNode, names: string[]) => names.map(name => node.getAttribute(name));
    assert.deepEqual(attrs(batchedPaths.children[0], ["fill", "stroke", "stroke-width", "stroke-dasharray"]),
      [`color-mix(in srgb, var(--canvas) 75%, ${ink} 25%)`, "var(--dim)", "0.8", "4 3"]);
    assert.equal(batchedPaths.children[3].getAttribute("fill"), `color-mix(in srgb, var(--canvas) 30%, ${ink} 70%)`);
    assert.deepEqual(attrs(batchedPaths.children[6], ["fill", "stroke", "stroke-width", "stroke-opacity"]),
      ["none", "var(--ink)", "1.6", "0.55"]);
    assert.deepEqual(batchedLabels.children.flatMap(node => node.getAttribute("data-label-for") ?? []), ["60", "62", "61", "63"]);
    assert.equal(batchedLabels.getAttribute("pointer-events"), "none");
    assert.equal(batchedLabels.getAttribute("paint-order"), "stroke");
    assert.deepEqual(coordinateReads, [16, 16, 16, 16, 8, 0, 8, 8],
      "offscreen, below-floor and unlabelled cards measure once without formatting an SVG path");
    assert.equal(layers.symScreenAnchor.has(64), false);

    drawBatch([0, 1], 65);
    assert.deepEqual(layers.symScreenAnchor.get(64), [740, 175], "a selected member expands its offscreen class");
    assert.deepEqual(layers.symScreenAnchor.get(65), [737.5, 190]);
    const refsLayer = new PaintNode();
    layers.gSymRefs = refsLayer;
    layers.renderSymbolRefs(65);
    assert.equal(refsLayer.children[0].getAttribute("data-symref-target"), "s:61");
    assert.equal(refsLayer.children[0].getAttribute("d"), "M737.5 190.0 L100.0 190.0",
      "reference lines join the selected offscreen card to a visible card");
    layers.gSymRefs = null;

    const batchDecoded = caches.symDecodedByDistrict.get(0)!;
    const warmCard = batchDecoded.cardGeometry(2);
    const warmModule = batchDecoded.moduleGeometry(1);
    drawBatch([0]);
    drawBatch([0, 1]);
    assert.deepEqual(coordinateReads.slice(2, 4), [16, 16], "panning back reuses both packed metrics and paths");
    assert.equal(batchDecoded.cardGeometry(2), warmCard);
    assert.equal(batchDecoded.moduleGeometry(1), warmModule);
    Object.assign(caches, { HOVER: false });
    drawBatch([0]);
    assert.notEqual(batchDecoded.cardGeometry(2), warmCard, "touch views still prune offscreen geometry");
    Object.assign(caches, { HOVER: true });
    const currentModule = batchDecoded.moduleGeometry(1);
    caches.refreshDecodedSymbols(batchState.districtSymbols, []);
    assert.notEqual(batchDecoded.moduleGeometry(1), currentModule, "returning to overview clears module paths");
    const currentCard = batchDecoded.cardGeometry(2);
    caches.refreshDecodedSymbols(new Map(), [0]);
    assert.equal(caches.symDecodedByDistrict.has(0), false);
    assert.notEqual(batchDecoded.cardGeometry(2), currentCard, "district eviction drops geometry while the raw document is still held");

    const findNodes = (node: PaintNode, predicate: (node: PaintNode) => boolean): PaintNode[] => [
      ...(predicate(node) ? [node] : []),
      ...node.children.flatMap(child => findNodes(child, predicate)),
    ];
    let footprintPolyReads = 0;
    const rawPoly0 = rectangle([142, 90, 198, 150]);
    const trackedPoly0 = new Proxy(rawPoly0, {
      get(target, prop, receiver) {
        footprintPolyReads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const rawPoly2 = rectangle([200, 90, 240, 150]);
    const rawPoly3 = rectangle([205, 95, 225, 115]);
    const rawPoly4 = rectangle([900, 90, 940, 150]);
    const footprintDoc: MapDocument = {
      ...base,
      F: ["a.ts", "dot.ts", "c.ts", "d.ts", "offscreen.ts"],
      N: [
        [0, 150, 120, 12, 1, 1, 0, 150, 0, 1, 1],
        [0, 199, 120, 12, 1, 1, 0, 199, 0, 1, 1],
        [0, 220, 120, 12, 1, 1, 0, 220, 0, 1, 1],
        [0, 225, 120, 12, 1, 1, 0, 225, 0, 1, 1],
        [0, 920, 120, 12, 1, 1, 0, 920, 0, 1, 1],
      ],
      P: {
        "0": trackedPoly0,
        "2": rawPoly2,
        "3": rawPoly3,
        "4": rawPoly4,
      },
      E: [],
      districts: {
        0: { ...base.districts[0], size: 5, c: [180, 120], blob: [rectangle([50, 20, 250, 220])] },
      },
      neighbourhoods: {},
    };
    const footprintState: MapRenderState = {
      doc: footprintDoc,
      districtSymbols: new Map(),
      geo: "r",
      layer: "d",
      sel: 0,
      selD: null,
      selSym: null,
      selHSym: null,
      route: null,
      packageGrouping: { depth: 1, groups: [], filePackages: [], fileColors: [] },
      districtPaths: new Map(),
      folderFiles: new Set([0]),
      folderOnlyIslands: false,
      folderLabels: [],
      impactFiles: ["a.ts", "dot.ts"],
      impactDistricts: [0],
    };
    renderer.loadDocument(footprintDoc);
    let gatedFiles: readonly number[] = [];
    layers.drawSymbolCardsPass = (_group, _world, files) => { gatedFiles = files; };
    footprintPolyReads = 0;
    Object.assign(caches, {
      state: footprintState, k: 2, tx: 10, ty: 20, VW: 600, VH: 400,
      fitScale: () => 0.5, mapBoxW: 1280, mapBoxH: 720, reservedChromeBoxes: [],
    });
    root.replaceChildren();
    layers.paint();
    assert.deepEqual(gatedFiles, [0, 2, 3], "visible symbol-gated files keep their order and include the 40 px footprint");

    const footprintWorld = "translate(10 20) scale(2)";
    const expectedWorldPath0 = worldRingPath(rawPoly0);
    const detail = caches.detailLayer as unknown as PaintNode;
    const cell0 = findNodes(detail, node => node.getAttribute("data-footprint-cell") === "0")[0];
    const dot1 = findNodes(detail, node => node.tagName === "circle" && node.getAttribute("data-k") === "f:1")[0];
    const cell2 = findNodes(detail, node => node.getAttribute("data-footprint-cell") === "2")[0];
    const cell3 = findNodes(detail, node => node.getAttribute("data-footprint-cell") === "3")[0];
    assert.ok(cell0 && dot1 && cell2 && cell3, "visible footprints and interleaved dot all render");
    assert.equal(findNodes(detail, node => node.getAttribute("data-footprint-cell") === "4").length, 0,
      "offscreen footprints are culled");

    const group0 = cell0.parentNode!;
    const group2 = cell2.parentNode!;
    assert.equal(group0.tagName, "g");
    assert.equal(group0.getAttribute("transform"), footprintWorld, "individual footprints sit inside a world-transformed group");
    assert.equal(group0.getAttribute("stroke-linejoin"), "round");
    assert.equal(cell0.getAttribute("stroke-linejoin"), null);
    assert.equal(group2.getAttribute("transform"), footprintWorld);
    assert.equal(cell3.parentNode, group2, "consecutive individual footprints share one world-transformed group");
    assert.notEqual(group0, group2, "an interleaved non-footprint mark splits the footprint group to preserve z-order");
    assert.ok(detail.children.indexOf(group0) < detail.children.indexOf(dot1));
    assert.ok(detail.children.indexOf(dot1) < detail.children.indexOf(group2));

    assert.equal(caches.fileWorldPath.get(0), expectedWorldPath0, "footprint paint caches the file world path");
    assert.equal(cell0.getAttribute("d"), expectedWorldPath0);
    assert.equal(cell0.getAttribute("data-cx"), "310.0", "data-cx stays in screen space");
    assert.equal(cell0.getAttribute("data-cy"), "260.0", "data-cy stays in screen space");
    assert.equal(cell0.getAttribute("stroke-width"), String(0.7 / 2), "footprint stroke scales by 1/k in world space");
    assert.equal(cell0.children.length, 1);
    assert.equal(cell0.children[0].tagName, "title");
    assert.equal(cell0.children[0].textContent, "a.ts\n12 loc · churn 1 · cplx 1");

    const selected0 = group0.children.find(node => node.getAttribute("data-selected-footprint") === "0");
    assert.ok(selected0, "selected footprint outline renders in the same world group");
    assert.equal(selected0.getAttribute("d"), cell0.getAttribute("d"));
    assert.equal(selected0.getAttribute("stroke-width"), "2.2");
    assert.equal(selected0.getAttribute("stroke-linejoin"), "miter");
    assert.equal(selected0.getAttribute("vector-effect"), "non-scaling-stroke");

    const folder0 = group0.children.find(node => node.getAttribute("data-folder-highlight") === "0");
    assert.ok(folder0, "folder highlight outline renders in the same world group");
    assert.equal(folder0.getAttribute("d"), cell0.getAttribute("d"));
    assert.equal(folder0.getAttribute("stroke-width"), String(1.4 / 2));

    const comparisonGroup = findNodes(root, node => node.hasAttribute("data-comparison-outlines"))[0];
    assert.ok(comparisonGroup, "comparison outlines render");
    const impactFootprint = comparisonGroup.children.find(
      node => node.getAttribute("data-impact") === "f" && node.hasAttribute("data-footprint-cell"),
    );
    const impactDot = comparisonGroup.children.find(
      node => node.getAttribute("data-impact") === "f" && node.tagName === "circle",
    );
    const impactDistrict = comparisonGroup.children.find(node => node.getAttribute("data-impact") === "d");
    assert.ok(impactFootprint && impactDot && impactDistrict);
    assert.equal(impactFootprint.getAttribute("d"), expectedWorldPath0);
    assert.equal(impactFootprint.getAttribute("transform"), footprintWorld, "cloned footprint carries world transform");
    assert.equal(impactFootprint.getAttribute("stroke-width"), String(2 / 2));
    assert.equal(impactFootprint.getAttribute("stroke-linejoin"), "round", "the clone keeps its join outside the footprint group");
    assert.equal(impactFootprint.getAttribute("stroke-dasharray"), "none");
    assert.equal(impactDot.getAttribute("transform"), null, "screen-space marks stay untransformed");
    assert.equal(impactDot.getAttribute("stroke-width"), "2");
    assert.equal(impactDistrict.getAttribute("transform"), footprintWorld);
    assert.equal(impactDistrict.getAttribute("stroke-dasharray"), `${6 / 2} ${4 / 2}`);

    const readsAfterFirstPaint = footprintPolyReads;
    assert.ok(readsAfterFirstPaint > 0, "cold paint reads the polygon once to cache its world path");
    Object.assign(caches, { tx: -30, ty: 5 });
    root.replaceChildren();
    layers.paint();
    assert.equal(footprintPolyReads, readsAfterFirstPaint,
      "panning reuses cached bounds and fileWorldPath without scanning polygon vertices");
    const pannedCell0 = findNodes(root, node => node.getAttribute("data-footprint-cell") === "0")[0];
    assert.equal(pannedCell0.parentNode?.getAttribute("transform"), "translate(-30 5) scale(2)");
    assert.equal(pannedCell0.getAttribute("d"), expectedWorldPath0);
    assert.equal(pannedCell0.getAttribute("data-cx"), "270.0");
    assert.equal(pannedCell0.getAttribute("data-cy"), "245.0");

    caches.fileFootprintBounds.delete(4);
    let culledGroupCalls = 0;
    const culledDrawn = layers.footprint(
      () => { culledGroupCalls++; return new PaintNode("g") as unknown as SVGGElement; },
      4, null, 4, 1, new Set(), null,
    );
    assert.equal(culledDrawn, false, "missing cached bounds falls back to ring bounds and still culls offscreen files");
    assert.equal(culledGroupCalls, 0, "culled footprints never allocate an empty world group");

    caches.fileFootprintBounds.delete(0);
    const fallbackGroup = new PaintNode("g");
    const fallbackDrawn = layers.footprint(
      () => fallbackGroup as unknown as SVGGElement,
      0, null, 4, 1, new Set(), null,
    );
    assert.equal(fallbackDrawn, true, "missing cached bounds falls back to ring bounds and draws visible files");
    assert.equal(fallbackGroup.children[0]?.getAttribute("d"), expectedWorldPath0);
  } finally {
    layers.desktopDistrictLabelSpot = originalSpot;
    layers.drawSymbolCardsPass = originalCards;
    Object.assign(caches, { svg, HOVER: previousHoverProfile });
  }
} finally {
  caches.anchor = anchor;
  if (styleDescriptor) Object.defineProperty(globalThis, "getComputedStyle", styleDescriptor);
  else Reflect.deleteProperty(globalThis, "getComputedStyle");
  if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
  else Reflect.deleteProperty(globalThis, "document");
}

const empty = state([]);
renderer.loadDocument(empty.doc, empty.pieces);
assert.deepEqual(caches.fileProminenceOrder, [], "an empty snapshot clears the previous order");
renderer.loadDocument(withA.doc, withA.pieces);
renderer.destroy();
assert.deepEqual(caches.fileProminenceOrder, [], "destroy clears the order");

console.log("viewer piece caches, viewport requests, symbol card batches, eviction, references and wheel interruptions passed");

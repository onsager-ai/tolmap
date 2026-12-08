import assert from "node:assert/strict";
import type { MapDistrictDetail } from "../../bindings/MapDistrictDetail";
import type { MapFileDetail } from "../../bindings/MapFileDetail";
import type { DistrictSymbols, MapDocument, NodeRow } from "../src/types";
import { buildPiecePackageLayout } from "../src/map/packageLayout";
import { rankViewportDistricts, retainDistricts, viewportRequests, type Bounds, type DistrictViewport } from "../src/map/districtViewport";
import { buildFootprintIndex, hitTestFootprint, MAX_CELLS_PER_POLY, type FootprintIndex } from "../src/map/footprints";
import { buildAdj } from "../src/map/graph";
import { MapRenderer, type MapRenderState } from "../src/map/MapRenderer";
import type { RenderGate } from "../src/map/renderGate";
import { decodeDistrictSymbols, externalReferences, type DecodedDistrictSymbols } from "../src/map/symbolCards";

function rectangle([left, top, right, bottom]: Bounds): Array<[number, number]> {
  return [[left, top], [right, top], [right, bottom], [left, bottom]];
}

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
  visible: new Set([3, 2, 4, 5, 8]), protected: new Set([1]), candidates: ordered, overview: false, limit: 2,
};
assert.deepEqual([...viewportRequests(view, new Set(), new Set())], [3, 2]);
assert.deepEqual([...viewportRequests({ ...view, protected: new Set([3]) }, new Set(), new Set())], [3, 2],
  "an unrequested protected district still gets a detail request when it is a candidate");
assert.deepEqual([...viewportRequests({ ...view, protected: new Set([3]) }, new Set([3]), new Set())], [3, 2, 4],
  "an already-requested protected district does not use a priority slot");
assert.deepEqual([...viewportRequests(view, new Set([9, 1, 2]), new Set())], [1, 2, 3],
  "new centre starts immediately, obsolete in-flight work is dropped and explicit requests stay");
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
assert.deepEqual([...retainDistricts(new Set([0, 1, 2, 3, 4, 5, 6, 7]), view)], [1, 2, 3, 4, 5], "visible and pinned pieces can exceed the compact cap");
assert.deepEqual([...retainDistricts(new Set([0, 1, 2, 3, 7]), { ...view, visible: new Set([3]) })], [1, 7, 3],
  "compact maps retain at most three pieces when only one is visible");
assert.deepEqual([...retainDistricts(new Set([1, 2, 3]), { ...view, protected: new Set(), overview: true })], []);

const rootRings = [[1e11, 2e11, 1e11, -1e11, -2e11, 0], [1e11, 1e11, 1e10, 0]];
const remoteRings = [[7e11, 8e11, -1e11, 0]];
const headerRings = { 10: [[2e11, 3e11, 0, 1e11]] };
const moduleRings = { 0: [[3e11, 4e11, 1e11, 1e11]] };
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
assert.deepEqual(remoteContours, [[[7, 8], [6, 8]]]);
assert.deepEqual(decoded.headerContours(0), [[[2, 3], [2, 4]]]);
assert.deepEqual(decoded.moduleContours(0), [[[3, 4], [4, 5]]]);
assert.equal(decoded.cardContours(1), null);
decoded.retainContourFiles(new Set([0]));
assert.equal(decoded.cardContours(0), rootContours, "the next paint reuses geometry for retained files");
const reloadedContours = decoded.cardContours(2);
assert.notEqual(reloadedContours, remoteContours, "leaving the viewport drops decoded contours for that file");
assert.deepEqual(reloadedContours, remoteContours);

function file(district: number, x: number, path: string): MapFileDetail {
  const node: NodeRow = [district, x, 2, 12, 1, 1, 0, x, 0, 1, 1];
  return { node, path, code_lines: 12, is_test: false, parcel: rectangle([x, 1, x + 1, 3]), centroid: [x + 0.5, 2], neighbourhood: null, symbols: [] };
}

const a = file(0, 1, "src/a.ts");
const b = file(1, 12, "b.ts");
const pieceA: MapDistrictDetail = { district: 0, files: { 0: a }, edges: [], uses: {}, neighbourhoods: {}, symbols: raw };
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


function state(parts: MapDistrictDetail[]): MapRenderState {
  const doc = { ...base, F: new Array<string>(4), N: new Array<NodeRow>(4), P: {} as NonNullable<MapDocument["P"]>, E: parts.flatMap(part => part.edges) };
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
const reportedViewports: DistrictViewport[] = [];
const renderer = new MapRenderer({
  addEventListener: noop, removeEventListener: noop,
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 400 }),
} as unknown as SVGSVGElement, {
  onSelectDistrict: noop, onSelectFile: noop, onSelectSymbol: noop, onSelectHierSymbol: noop,
  onClearSelection: noop, onSelectDirectory: noop, onPreviewDirectory: noop, onNeedSymbols: noop,
  onDistrictViewport: (view) => reportedViewports.push(view),
});
const caches = renderer as unknown as {
  state: MapRenderState;
  draw(): void;
  refreshDecodedSymbols(symbols: ReadonlyMap<number, DistrictSymbols>, filesNeedingCards: readonly number[]): void;
  wheel(event: WheelEvent): void;
  glide(k: number, tx: number, ty: number): void;
  wheelActive: boolean;
  renderGate: RenderGate<MapRenderState>;
  districtWorldBounds: Map<number, Bounds>;
  districtFiles: Map<number, number[]>;
  footprintIndexes: Map<number, FootprintIndex>;
  symDecodedByDistrict: Map<number, DecodedDistrictSymbols>;
  symAsked: Set<number>;
  outAdj: Map<number, number[]>;
};
// Run render and cache synchronization without the SVG paint.
const painted: MapRenderState[] = [];
caches.draw = () => {
  painted.push(caches.state);
  caches.refreshDecodedSymbols(caches.state.districtSymbols, []);
};
const withA = state([pieceA]);
renderer.render(withA);
const fullLoad = renderer.loadDocument.bind(renderer);
let loads = 0;
renderer.loadDocument = (...args) => { loads++; fullLoad(...args); };
const bounds = caches.districtWorldBounds.get(0);
const files = caches.districtFiles.get(0);
const oldIndex = buildFootprintIndex(withA.doc, files);
caches.footprintIndexes.set(0, oldIndex);
caches.symAsked.add(2);

renderer.render(state([pieceA, pieceB]));
assert.equal(loads, 0, "district arrivals do not reload the snapshot");
assert.equal(caches.districtWorldBounds.get(0), bounds);
assert.equal(caches.districtFiles.get(0), files);
assert.equal(caches.footprintIndexes.get(0), oldIndex);
assert.equal(caches.symDecodedByDistrict.get(0), decoded);
assert.equal(caches.symAsked.has(2), true);
assert.deepEqual(caches.outAdj.get(1), [0]);

renderer.render(state([pieceB]));
assert.equal(loads, 0, "district eviction does not reload the snapshot");
assert.equal(caches.footprintIndexes.has(0), false);
assert.equal(caches.symDecodedByDistrict.has(0), false);
assert.equal(caches.districtFiles.has(0), false);

const nextSnapshot = state([pieceB]);
nextSnapshot.pieces = { ...nextSnapshot.pieces!, base: { ...base } };
renderer.render(nextSnapshot);
assert.equal(loads, 1, "a different overview reloads snapshot caches");
assert.equal(caches.symAsked.has(2), false);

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

const heldForFit = queueRenderAfterWheel();
renderer.fit(false);
assertResumed(heldForFit);

queueRenderAfterWheel();
caches.glide(2, 10, 10);
const replacement = { ...caches.state, selD: 0 };
renderer.fit(false, replacement);
assertResumed(replacement);

reportedViewports.length = 0;
caches.symAsked.add(0);
renderer.fit(true, { ...caches.state, selD: null });
assert.equal(frames.size, 1, "overview fit still schedules the glide");
assert.equal(reportedViewports[0]?.overview, true, "overview fit releases district demand before the first glide frame");
assert.equal(caches.symAsked.size, 0, "interrupting an overview fit can request evicted symbols again");

renderer.destroy();

console.log("viewer piece caches, bounded footprint hits, viewport requests, eviction, external references and wheel interruptions passed");

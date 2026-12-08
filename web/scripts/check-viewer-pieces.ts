import assert from "node:assert/strict";
import type { MapDistrictDetail } from "../../bindings/MapDistrictDetail";
import type { MapFileDetail } from "../../bindings/MapFileDetail";
import type { DistrictSymbols, MapDocument, NodeRow } from "../src/types";
import { rankViewportDistricts, retainDistricts, viewportRequests, type Bounds, type DistrictViewport } from "../src/map/districtViewport";
import { buildFootprintIndex, hitTestFootprint, MAX_CELLS_PER_POLY, type FootprintIndex } from "../src/map/footprints";
import { buildAdj } from "../src/map/graph";
import { MapRenderer, type MapRenderState } from "../src/map/MapRenderer";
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
assert.deepEqual([...viewportRequests(view, new Set([9, 1, 2]), new Set())], [1, 2, 3],
  "new centre starts immediately, obsolete in-flight work is dropped and explicit requests stay");
assert.deepEqual([...viewportRequests({ ...view, limit: 3 }, new Set([3]), new Set([3]))], [3, 2, 4, 5]);
const sameCamera = new Set([9, 1, 2]);
assert.equal(viewportRequests({ ...view, candidates: null }, sameCamera, new Set([2])), sameCamera,
  "a result arriving at the same camera does not start another batch");
assert.deepEqual([...retainDistricts(new Set([0, 1, 2, 3, 4, 5, 6, 7]), view)], [1, 7, 2, 3, 4, 5]);
assert.deepEqual([...retainDistricts(new Set([1, 2, 3]), { ...view, protected: new Set(), overview: true })], []);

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
};
const decoded = decodeDistrictSymbols(raw);
assert.equal(decodeDistrictSymbols(raw), decoded, "different readers reuse the decoded symbol document");
const refs = externalReferences(decoded, { ...base, F: ["root.ts", "a.ts", "b.ts", "possible.ts"] }, 0);
assert.deepEqual(refs.map(group => [group.from.global, group.targets]), [[10, [
  { key: "s:30", count: 3, label: "b.ts › b" },
  { key: "s:20", count: 3, label: "a.ts › a" },
  { key: "f:99", count: 1, label: "file 99" },
]]], "the previous edge scan's counts, exact-reference filter and tie order are preserved");

function file(district: number, x: number, path: string): MapFileDetail {
  const node: NodeRow = [district, x, 2, 12, 1, 1, 0, x, 0, 1, 1];
  return { node, path, code_lines: 12, is_test: false, parcel: rectangle([x, 1, x + 1, 3]), centroid: [x + 0.5, 2], neighbourhood: null, symbols: [] };
}

const a = file(0, 1, "a.ts");
const b = file(1, 12, "b.ts");
const pieceA: MapDistrictDetail = { district: 0, files: { 0: a }, edges: [], uses: {}, neighbourhoods: {}, symbols: raw };
const pieceB: MapDistrictDetail = { district: 1, files: { 1: b }, edges: [[1, 0]], uses: {}, neighbourhoods: {}, symbols: null };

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
Object.defineProperty(globalThis, "matchMedia", { value: () => ({ matches: false }), configurable: true });
const renderer = new MapRenderer({ addEventListener: noop, removeEventListener: noop } as unknown as SVGSVGElement, {
  onSelectDistrict: noop, onSelectFile: noop, onSelectSymbol: noop, onSelectHierSymbol: noop,
  onClearSelection: noop, onSelectDirectory: noop, onPreviewDirectory: noop, onNeedSymbols: noop,
});
const caches = renderer as unknown as {
  state: MapRenderState;
  draw(): void;
  refreshDecodedSymbols(symbols: ReadonlyMap<number, DistrictSymbols>, needed: ReadonlySet<number>): void;
  districtWorldBounds: Map<number, Bounds>;
  districtFiles: Map<number, number[]>;
  footprintIndexes: Map<number, FootprintIndex>;
  symDecodedByDistrict: Map<number, DecodedDistrictSymbols>;
  symAsked: Set<number>;
  outAdj: Map<number, number[]>;
};
// Run render and cache synchronization without the SVG paint.
caches.draw = () => caches.refreshDecodedSymbols(caches.state.districtSymbols, new Set());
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
renderer.destroy();
delete (globalThis as { matchMedia?: typeof matchMedia }).matchMedia;

console.log("viewer piece caches, bounded footprint hits, viewport requests, eviction and external references passed");

// B4 perf follow-up (issue #82, owner review of the first B4 PR): footprint
// mode's per-file paint cost was the blocker -- one <path> element per file,
// with hit-testing riding on the browser's own native hit-test for each of
// them, put dify's paint well over budget (measured: desktop drag p50
// 198.8ms, phone p50 1325ms against a ~150ms target -- see the PR
// description). The fix has two halves:
//
//   1. Fills for SMALL-on-screen files batch into one <path> per (district,
//      shade), pointer-events:none (MapRenderer's own batching logic).
//   2. Hit-testing for those files moves off the DOM entirely: a world-space
//      spatial index over every file's `P` polygon, queried by point-in-
//      polygon on click/hover instead of relying on an element existing to
//      hit-test against at all. This module is that index -- pure and
//      DOM-free, like every other map/*.ts geometry module, so it's testable
//      without a browser.
import type { MapDocument } from "@/types";
import { D_, polygonArea } from "./geometry";
import { viewportOverlap, type Bounds } from "./districtViewport";
import { inRings } from "./roads";

type Pt = [number, number];

/** Each district's MEDIAN file footprint area (world units^2) -- the input
 * to MapRenderer's own "is this district's footprints large enough on
 * screen to draw individually" decision (perf follow-up, issue #82): the
 * caller multiplies by k^2 and compares the square root against a px
 * threshold every paint, but the per-file areas themselves are static
 * geometry, computed once per document like every other loadDocument()
 * cache. Median, not mean: a district with one huge landmark file and many
 * tiny ones should still batch the tiny ones, which a mean would resist. */
export function districtMedianFootprintArea(doc: MapDocument): Map<number, number> {
  const byDistrict = new Map<number, number[]>();
  if (doc.P) {
    for (let i = 0; i < doc.F.length; i++) {
      const poly = doc.P[String(i)];
      if (!poly || poly.length < 3) continue;
      const d = D_(doc, i);
      let list = byDistrict.get(d);
      if (!list) {
        list = [];
        byDistrict.set(d, list);
      }
      list.push(polygonArea(poly));
    }
  }
  const out = new Map<number, number>();
  for (const [d, areas] of byDistrict) {
    areas.sort((a, b) => a - b);
    out.set(d, areas[areas.length >> 1] || 0);
  }
  return out;
}

export const MAX_CELLS_PER_POLY = 64;

export interface FootprintIndex {
  cell: number;
  grid: Map<string, number[]>;
  large: number[];
  boxes: Map<number, Bounds>;
}

/** Bbox overlap puts an ordinary polygon in every cell where it can be hit.
 * Use the district's median extent to keep buckets small, and handle large
 * outliers separately so a single parcel cannot turn a fine grid into a
 * multi-million-cell allocation. */
export function buildFootprintIndex(doc: MapDocument, files?: Iterable<number>): FootprintIndex {
  const grid = new Map<string, number[]>();
  const large: number[] = [];
  const boxes = new Map<number, Bounds>();
  const extents: number[] = [];
  for (const i of files ?? Object.keys(doc.P ?? {}).map(Number)) {
    const poly = doc.P?.[i];
    if (!poly || poly.length < 3) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of poly) {
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
    boxes.set(i, [x0, y0, x1, y1]);
    extents.push(Math.max(x1 - x0, y1 - y0));
  }
  extents.sort((a, b) => a - b);
  const cell = Math.max(extents[extents.length >> 1] || 1e-6, 1e-6);
  for (const [i, [x0, y0, x1, y1]] of boxes) {
    const cx0 = Math.floor(x0 / cell);
    const cx1 = Math.floor(x1 / cell);
    const cy0 = Math.floor(y0 / cell);
    const cy1 = Math.floor(y1 / cell);
    if (![cx0, cx1, cy0, cy1].every(Number.isSafeInteger) ||
        (cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CELLS_PER_POLY) {
      large.push(i);
      continue;
    }
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = `${cx},${cy}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(i);
      }
    }
  }
  return { cell, grid, large, boxes };
}

function withinBoundary(p: Pt, poly: readonly Pt[], tolerance: number): boolean {
  const limit = tolerance * tolerance;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length2 = dx * dx + dy * dy;
    const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length2));
    const x = a[0] + t * dx;
    const y = a[1] + t * dy;
    if ((p[0] - x) ** 2 + (p[1] - y) ** 2 <= limit) return true;
  }
  return false;
}

/** Which file's footprint (if any) contains world point `(wx, wy)` --
 * point-in-polygon (roads.ts's own `inRings`, one ring at a time) over the
 * point's grid cell, not the whole document. A boundary tolerance adds
 * neighboring cells. Ties (touching polygons at a shared edge, vanishingly
 * rare with a Voronoi-style diagram) resolve to the lowest file index,
 * deterministically. The tolerance is for batched paths only: their projected
 * vertices are rounded to tenths of a viewBox pixel, so a tap on that tiny painted
 * fringe can sit just outside the exact world polygon. Called from
 * MapRenderer's click/hover resolution, replacing the DOM hit-test a
 * batched (pointer-events:none) footprint has no element to receive.
 *
 * Known limitation, measured on the django fixture rather than assumed: a
 * file's own reported `footprint_centroids` entry does not always land
 * inside that file's own `P` polygon (roughly 15% of django's files, all in
 * districts with many near-degenerate, reserved-minimum-pixel cells --
 * finding 27's own prototype measurement of the same phenomenon, "only 17%
 * of sites fell inside their own cell", was never claimed fully closed by
 * finding 29's rewrite at this sub-pixel scale). For those files, a tap
 * exactly on the reported centroid can resolve to a geometrically adjacent
 * file instead. This is a layout/backend precision question, not a viewer
 * bug -- the exact test faithfully tests the polygon it's given -- and is
 * out of scope for this (viewer-only) change; it has not been observed to
 * affect anything larger than the smallest slivers in a district. The batch
 * edge tolerance above covers only rounding in this renderer. */
export function hitTestFootprint(doc: MapDocument, index: FootprintIndex, wx: number, wy: number, boundaryTolerance = 0): number | null {
  if (!doc.P) return null;
  const p: Pt = [wx, wy];
  const bounds: Bounds = [wx - boundaryTolerance, wy - boundaryTolerance, wx + boundaryTolerance, wy + boundaryTolerance];
  const [cx0, cy0, cx1, cy1] = bounds.map(value => Math.floor(value / index.cell));
  const candidates = new Set(index.large);
  if (![cx0, cx1, cy0, cy1].every(Number.isSafeInteger) ||
      (cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CELLS_PER_POLY) {
    // A pixel of tolerance can span many cells at low zoom in a tiny district.
    for (const i of index.boxes.keys()) candidates.add(i);
  } else {
    for (let x = cx0; x <= cx1; x++) {
      for (let y = cy0; y <= cy1; y++) {
        for (const i of index.grid.get(`${x},${y}`) ?? []) candidates.add(i);
      }
    }
  }
  let exact: number | null = null;
  let near: number | null = null;
  for (const i of candidates) {
    if (exact != null && i >= exact) continue;
    const poly = doc.P[i];
    if (!poly || !viewportOverlap(index.boxes.get(i)!, bounds)) continue;
    if (inRings(p, [poly])) exact = i;
    else if (boundaryTolerance > 0 && (near == null || i < near) && withinBoundary(p, poly, boundaryTolerance)) near = i;
  }
  return exact ?? near;
}

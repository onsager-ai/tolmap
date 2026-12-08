// A2 (district colour, issue #82): a district's hue is no longer `id % 12`
// against a 12-colour wheel with no adjacency awareness -- it's a greedy
// graph colouring over six colour-blind-validated hues (--H0..--H5, matching
// the prototype's arch20.head.html palette), so two districts that actually
// TOUCH on the map never render the same colour. This module is pure and
// deterministic: no DOM, no randomness, so `check-district-colours.ts` can
// run it over a fixture from plain Node and so the SAME assignment always
// comes out of the SAME map JSON (CLAUDE.md's determinism rule, applied to
// colour rather than geometry).
import type { District, MapDocument } from "@/types";
import { districtClass } from "./geometry";

export const HUE_COUNT = 6;

type Point = [number, number];
type Blob = Point[][];

/** Adjacency threshold, in world units (the same units `district.blob`
 * coordinates are already in -- no `k` scaling here, this runs once per
 * document, before any viewport exists).
 *
 * The prototype (arch20.body.html: `near()`, right above its own greedy
 * colouring loop) used a flat 0.14 on a world extent of about 4 units --
 * 3.5% of span. Measured on this port's own fixtures (dify: span 5.30x4.29,
 * django: span 3.84x3.91 -- see the district blob bounding box below), the
 * two builds land in the same ~4-5 unit range the prototype was tuned
 * against, so the same RATIO (not the same flat constant, since the compact
 * schema's coordinates are not pinned to a fixed 0..4 box across every
 * fixture) is what actually travels: `ADJACENCY_SPAN_FRACTION * span` gives
 * 0.14-0.19 on this port's own maps, i.e. materially the same absolute
 * distance the prototype validated by eye. A flat constant would either
 * under-trigger on a map whose layout happens to pack into a smaller box, or
 * over-trigger (colouring distant districts as "neighbours") on a larger
 * one.
 */
export const ADJACENCY_SPAN_FRACTION = 0.035;

function blobBounds(districts: Record<string, District>, ids: string[]): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of ids) {
    const [left, top, right, bottom] = blobBox(districts[id].blob);
    x0 = Math.min(x0, left);
    y0 = Math.min(y0, top);
    x1 = Math.max(x1, right);
    y1 = Math.max(y1, bottom);
  }
  if (x1 < x0) return [0, 0, 1, 1];
  return [x0, y0, x1, y1];
}

// Fetched outlines are immutable and keep their identity across piece updates.
const blobBoxes = new WeakMap<Blob, readonly [number, number, number, number]>();

/** Bounding box of any blob (a district's or a neighbourhood's -- both are
 * `Point[][]`, possibly several disjoint rings). Exported so
 * neighbourhoods.ts's own adjacency check reuses the exact box/grid/near
 * machinery below instead of a second copy at the smaller (neighbourhood)
 * scale. */
export function blobBox(blob: Blob): readonly [number, number, number, number] {
  const cached = blobBoxes.get(blob);
  if (cached) return cached;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const poly of blob) {
    for (const [x, y] of poly) {
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  const box = [x0, y0, x1, y1] as const;
  blobBoxes.set(blob, box);
  return box;
}
// The threshold is a fraction of the enclosing span, so each axis uses
// only a few dozen cells. Pack the two signed cell coordinates in one number.
const CELL_OFFSET = 0x100000;
const GRID_STRIDE = 0x200000;
const cellKey = (x: number, y: number) => (x + CELL_OFFSET) * GRID_STRIDE + y + CELL_OFFSET;

/** Reuse one lazily built grid per blob for an adjacency pass, then release
 * it with the pass. A point only needs its own cell and eight neighbours. */
export function nearBlobs(threshold: number): (a: Blob, b: Blob) => boolean {
  const grids = new Map<Blob, Map<number, Point[]>>();
  const squared = threshold * threshold;
  function index(blob: Blob): Map<number, Point[]> {
    const cached = grids.get(blob);
    if (cached) return cached;
    const cells = new Map<number, Point[]>();
    for (const ring of blob) {
      for (const point of ring) {
        const key = cellKey(Math.floor(point[0] / threshold), Math.floor(point[1] / threshold));
        const bucket = cells.get(key);
        if (bucket) bucket.push(point);
        else cells.set(key, [point]);
      }
    }
    grids.set(blob, cells);
    return cells;
  }

  return (a, b) => {
    const boxA = blobBox(a);
    const boxB = blobBox(b);
    if (boxA[2] + threshold < boxB[0] || boxB[2] + threshold < boxA[0]) return false;
    if (boxA[3] + threshold < boxB[1] || boxB[3] + threshold < boxA[1]) return false;
    const gridA = index(a);
    const gridB = index(b);
    const [probe, grid] = gridA.size <= gridB.size ? [gridA, gridB] : [gridB, gridA];
    for (const [key, points] of probe) {
      for (let dx = -GRID_STRIDE; dx <= GRID_STRIDE; dx += GRID_STRIDE) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = grid.get(key + dx + dy);
          if (!bucket) continue;
          for (const point of points) {
            for (const q of bucket) {
              const ddx = point[0] - q[0];
              const ddy = point[1] - q[1];
              if (ddx * ddx + ddy * ddy < squared) return true;
            }
          }
        }
      }
    }
    return false;
  };
}

export interface DistrictAdjacency {
  /** district id (numeric) -> ids of districts whose blob comes within the
   * adjacency threshold. */
  neighbours: Map<number, number[]>;
  threshold: number;
}

/** Every mainland/island district's neighbour set -- exported on its own
 * (not just the final hue map) because `check-district-colours.ts` needs it
 * to report "a district with >=6 coloured neighbours" as the one case six
 * hues cannot avoid a repeat for. */
export function districtAdjacency(doc: MapDocument): DistrictAdjacency {
  const ids = Object.keys(doc.districts).filter((id) => districtClass(doc.districts[id]) !== "unconnected");
  const bounds = blobBounds(doc.districts, ids);
  const span = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]) || 1;
  const threshold = span * ADJACENCY_SPAN_FRACTION;
  const near = nearBlobs(threshold);
  const neighbours = new Map<number, number[]>();
  for (const id of ids) neighbours.set(+id, []);
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      if (near(doc.districts[ids[i]].blob, doc.districts[ids[j]].blob)) {
        neighbours.get(+ids[i])!.push(+ids[j]);
        neighbours.get(+ids[j])!.push(+ids[i]);
      }
    }
  }
  return { neighbours, threshold };
}

/** Greedy colouring: districts visited size-descending (ties by id
 * ascending, so two same-sized districts always resolve the same way --
 * CLAUDE.md's determinism rule), each picking the lowest-index hue not
 * already used by an ALREADY-COLOURED neighbour (later neighbours haven't
 * been assigned yet and don't constrain this pick -- same as the prototype's
 * `adj[k].map(n=>DC[n])`, which reads whatever's in `DC` so far). If every
 * hue is taken among coloured neighbours (only possible once a district has
 * six or more of them, which six hues can't avoid), fall back to the
 * globally least-used hue, ties to the lowest index -- keeps the six hues
 * roughly balanced across the whole map rather than piling onto hue 0. */
export function assignDistrictHues(doc: MapDocument): Map<number, number> {
  const { neighbours } = districtAdjacency(doc);
  const ids = [...neighbours.keys()].sort((a, b) => doc.districts[String(b)].size - doc.districts[String(a)].size || a - b);
  const hue = new Map<number, number>();
  const used = new Array(HUE_COUNT).fill(0);
  for (const id of ids) {
    const takenByNeighbour = new Set((neighbours.get(id) ?? []).map((n) => hue.get(n)).filter((h): h is number => h != null));
    let pick = -1;
    for (let h = 0; h < HUE_COUNT; h++) {
      if (!takenByNeighbour.has(h)) {
        pick = h;
        break;
      }
    }
    if (pick === -1) {
      pick = 0;
      for (let h = 1; h < HUE_COUNT; h++) if (used[h] < used[pick]) pick = h;
    }
    hue.set(id, pick);
    used[pick]++;
  }
  return hue;
}

import { polygonArea } from "./geometry";

const DESKTOP_RETAIN_MIN = 12;
const DESKTOP_OFFSCREEN_HEADROOM = 8;

export type Bounds = readonly [left: number, top: number, right: number, bottom: number];

export function viewportOverlap(bounds: Bounds, view: Bounds): readonly [number, number] | null {
  const width = Math.min(bounds[2], view[2]) - Math.max(bounds[0], view[0]);
  const height = Math.min(bounds[3], view[3]) - Math.max(bounds[1], view[1]);
  return width >= 0 && height >= 0 ? [width, height] : null;
}

/** Touching edges and zero-area intersections count, as in viewportOverlap. */
export function boundsOverlap(a: Bounds, b: Bounds): boolean {
  return Math.min(a[2], b[2]) - Math.max(a[0], b[0]) >= 0 &&
    Math.min(a[3], b[3]) - Math.max(a[1], b[1]) >= 0;
}

/** Area inside the viewport. Bounding boxes cheaply reject offscreen
 * districts, but a concave district may cover only a sliver of its box. */
export function visibleDistrictArea(polygons: ReadonlyArray<Array<[number, number]>>, view: Bounds): number {
  let area = 0;
  for (const polygon of polygons) {
    let clipped = polygon;
    const sides = [[0, view[0], 1], [0, view[2], -1], [1, view[1], 1], [1, view[3], -1]] as const;
    for (const [axis, edge, sign] of sides) {
      if (!clipped.length) break;
      const inside = clipped;
      clipped = [];
      let previous = inside[inside.length - 1];
      for (const point of inside) {
        const a = (previous[axis] - edge) * sign;
        const b = (point[axis] - edge) * sign;
        if ((a >= 0) !== (b >= 0)) {
          const t = a / (a - b);
          clipped.push([
            previous[0] + t * (point[0] - previous[0]),
            previous[1] + t * (point[1] - previous[1]),
          ]);
        }
        if (b >= 0) clipped.push(point);
        previous = point;
      }
    }
    area += polygonArea(clipped);
  }
  return area;
}

interface ViewportDistrict {
  id: number;
  bounds: Bounds;
  perFilePx: number;
  polygons: ReadonlyArray<Array<[number, number]>>;
}

export function rankViewportDistricts(
  districts: readonly ViewportDistrict[],
  view: Bounds,
  contains: (id: number, x: number, y: number) => boolean,
): number[] {
  const cx = (view[0] + view[2]) / 2;
  const cy = (view[1] + view[3]) / 2;
  return districts.flatMap(({ id, bounds, perFilePx, polygons }) => {
    if (!boundsOverlap(bounds, view) || perFilePx < 7) return [];
    const centre = cx >= bounds[0] && cx <= bounds[2] && cy >= bounds[1] && cy <= bounds[3] && contains(id, cx, cy);
    const area = visibleDistrictArea(polygons, view);
    return area > 0 ? [{ id, centre: Number(!!centre), area }] : [];
  }).sort((a, b) => b.centre - a.centre || b.area - a.area || a.id - b.id)
    .map(({ id }) => id);
}

export interface DistrictViewport {
  /** Compact viewports order visible districts by descending screen coverage. */
  visible: ReadonlySet<number>;
  protected: ReadonlySet<number>;
  centerDistrict: number | null;
  /** Null for a state update at the same camera, which does not start a batch. */
  candidates: readonly number[] | null;
  overview: boolean;
  limit: number;
}

export function viewportRequests(
  view: DistrictViewport,
  wanted: ReadonlySet<number>,
  settled: ReadonlySet<number>,
): ReadonlySet<number> {
  if (view.candidates == null) return wanted;
  const center = view.centerDistrict;
  const soloCenter = view.limit <= 2 && center != null && !settled.has(center) &&
    (view.candidates.includes(center) || wanted.has(center));
  const priority = soloCenter ? [center] : view.candidates
    .filter(id => !settled.has(id) && !(view.protected.has(id) && wanted.has(id))).slice(0, view.limit);
  // A rapid second zoom can settle while the first batch is still in flight.
  // Unsubscribe from superseded requests so the latest view can use the
  // budget. Loaded pieces and explicit selections keep their observers.
  const next = new Set([...wanted].filter(id =>
    settled.has(id) || view.protected.has(id) || priority.includes(id)));
  for (const id of priority) next.add(id);
  return next;
}

/** The Set is ordered least to most recently used. A fitted overview
 * without any active detail is the point where we release every piece. */
export function retainDistricts(
  ids: ReadonlySet<number>,
  view: DistrictViewport,
): Set<number> {
  if (view.overview) return new Set();
  const { visible, protected: pinned } = view;
  const recent = new Set([...ids].filter(id => !visible.has(id)));
  for (const id of ids) if (visible.has(id)) recent.add(id);
  if (view.limit === 2) {
    const keep = new Set([...recent].filter(id => pinned.has(id) || id === view.centerDistrict));
    for (const id of [...visible, ...[...recent].reverse()]) {
      if (keep.size >= 2) break;
      if (recent.has(id)) keep.add(id);
    }
    return new Set([...recent].filter(id => keep.has(id)));
  }
  // Keep room for recently visible districts even when the current view fills the cache.
  let protectedCount = 0;
  for (const id of recent) if (visible.has(id) || pinned.has(id)) protectedCount++;
  const desktopCap = Math.max(DESKTOP_RETAIN_MIN, protectedCount + DESKTOP_OFFSCREEN_HEADROOM);
  for (const id of recent) {
    if (recent.size <= desktopCap) break;
    if (!visible.has(id) && !pinned.has(id)) recent.delete(id);
  }
  return recent;
}

/** Piece objects are immutable within a snapshot. Keep derived geometry for
 * every district whose piece instance is still present. */
export function* changedDistricts<T>(previous: ReadonlyMap<number, T>, next: ReadonlyMap<number, T>): Iterable<number> {
  for (const [id, piece] of previous) if (next.get(id) !== piece) yield id;
  for (const id of next.keys()) if (!previous.has(id)) yield id;
}

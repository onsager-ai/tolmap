import type { District, DistrictClass, MapDocument } from "@/types";
import { assignDistrictHues } from "./colour";
import type { Geo } from "./constants";

/** A district's legibility class (issue #34), defaulting to "mainland" when
 * absent or unrecognised. ts-rs types `District.class` as required, but the
 * nine `data/*.json` acceptance fixtures were recorded before this field
 * existed and carry no such key at all -- at runtime `district.class` is
 * `undefined` for every district in those maps. Reading it through this
 * helper everywhere (never `district.class` directly) is what keeps a
 * pre-#34 fixture rendering byte-for-byte as it does on `main`: unclassified
 * reads as mainland, which is what every district effectively was before
 * this feature existed, and is also what `#[serde(default)]` on the Rust
 * struct itself resolves to for the same fixtures. */
export function districtClass(district: District): DistrictClass {
  return district.class === "island" || district.class === "unconnected" ? district.class : "mainland";
}

// ---------- row accessors ----------
// NodeRow = [d, x, y, loc, cplx, churn, fanin, rx, ry, rw, rh] — a fixed tuple
// shape from the Rust side (see bindings/NodeRow.ts). Indexing by position
// instead of decoding into an object matches the reference exactly and keeps
// this file a straight line-for-line port of the accessor block in
// viewer/template.html.
export const D_ = (doc: MapDocument, i: number) => doc.N[i][0];
export const PX = (doc: MapDocument, i: number) => doc.N[i][1];
export const PY = (doc: MapDocument, i: number) => doc.N[i][2];
export const LOC = (doc: MapDocument, i: number) => doc.N[i][3];
export const CODE_LINES = (doc: MapDocument, i: number) => doc.C?.[i] ?? LOC(doc, i);
export const CX_ = (doc: MapDocument, i: number) => doc.N[i][4];
export const CH = (doc: MapDocument, i: number) => doc.N[i][5];
export const FI = (doc: MapDocument, i: number) => doc.N[i][6];
export const RECT = (doc: MapDocument, i: number): [number, number, number, number] =>
  doc.N[i].slice(7) as [number, number, number, number];

/** Node position: world coords in every geometry mode except treemap, where a
 * file has no fixed point and "position" means the centre of its rect. */
export function px(doc: MapDocument, geo: Geo, i: number): [number, number] {
  if (geo !== "t") return [PX(doc, i), PY(doc, i)];
  const r = RECT(doc, i);
  return [r[0] + r[2] / 2, r[1] + r[3] / 2];
}

/** B4 (nested footprints, issue #82): the point every DRAWING anchor uses --
 * import lines, hover previews, selection links, blast-radius lines, route
 * lines, hub rings, file labels and search/pan targets. `N`'s own x,y
 * (what `px` reads) stays a LAYOUT input -- the warm-start anchor for the
 * next build, per finding 29 -- and is no longer where any of those things
 * are drawn once the document carries `footprint_centroids`: that array is
 * index-aligned with F/N and holds the DISPLAYED footprint's own centroid,
 * which can sit measurably away from `N`'s site (finding 27's prototype
 * measurement: only 17% of its power-diagram sites fell inside their own
 * cell). Falls back to `px` for a document with no `footprint_centroids` at
 * all (every fixture before #85) and, for treemap, to `px`'s own rect-centre
 * rule -- a treemap tile has no footprint centroid of its own to prefer. */
export function fileXY(doc: MapDocument, geo: Geo, i: number): [number, number] {
  if (geo !== "t") {
    const c = doc.footprint_centroids?.[i];
    if (c) return c;
  }
  return px(doc, geo, i);
}

export function symbolsOf(doc: MapDocument, i: number) {
  return doc.S?.[String(i)] ?? [];
}

/** Extent of drawable files and polygons. Unconnected files have no map
 * placement, so they cannot set the zoom-out floor. */
export function worldBounds(doc: MapDocument, geo: Geo): [number, number, number, number] {
  const a: [number, number, number, number] = [1e9, 1e9, -1e9, -1e9];
  const put = (x: number, y: number) => {
    a[0] = Math.min(a[0], x);
    a[1] = Math.min(a[1], y);
    a[2] = Math.max(a[2], x);
    a[3] = Math.max(a[3], y);
  };
  for (let i = 0; i < doc.N.length; i++) {
    if (!doc.N[i]) continue;
    if (districtClass(doc.districts[String(D_(doc, i))]) === "unconnected") continue;
    const p = px(doc, geo, i);
    put(p[0], p[1]);
  }
  if (geo === "r") {
    for (const d in doc.districts) {
      if (districtClass(doc.districts[d]) === "unconnected") continue;
      for (const poly of doc.districts[d].blob) {
        for (const q of poly) put(q[0], q[1]);
      }
    }
  } else {
    for (let i = 0; i < doc.N.length; i++) {
      if (!doc.N[i]) continue;
      if (districtClass(doc.districts[String(D_(doc, i))]) === "unconnected") continue;
      const r = RECT(doc, i);
      put(r[0] + r[2], r[1] + r[3]);
    }
  }
  return a[2] < a[0] ? [0, 0, 1, 1] : a;
}

/** Same as `worldBounds`, but scoped to mainland districts only (issue #34).
 * This is the box the default view and the "fit" control frame -- islands
 * sit on a ring well outside it (`geometry.rs::relocate_offshore`), and framing the full extent by
 * default would open a repository like n8n on a mostly-empty frame with the
 * actual 28-district map squeezed into a corner of it (measured: mainland
 * is 27.2% of n8n's full extent, 31.6% of dify's). The full extent stays
 * reachable by zooming out -- see `MapRenderer`'s `clampK`, which floors on
 * `fullFitScale`, not this -- islands remain reachable by zooming out.
 *
 * When every district is mainland (every pre-#34 fixture: a missing `class`
 * defaults there, see `districtClass`), every `continue` below is a no-op
 * and this returns exactly what `worldBounds` does -- today's framing is
 * unchanged. */
export function mainlandBounds(doc: MapDocument, geo: Geo): [number, number, number, number] {
  const a: [number, number, number, number] = [1e9, 1e9, -1e9, -1e9];
  const put = (x: number, y: number) => {
    a[0] = Math.min(a[0], x);
    a[1] = Math.min(a[1], y);
    a[2] = Math.max(a[2], x);
    a[3] = Math.max(a[3], y);
  };
  const isMainland = (i: number) => districtClass(doc.districts[String(D_(doc, i))]) === "mainland";
  for (let i = 0; i < doc.N.length; i++) {
    if (!doc.N[i]) continue;
    if (!isMainland(i)) continue;
    const p = px(doc, geo, i);
    put(p[0], p[1]);
  }
  if (geo === "r") {
    for (const d in doc.districts) {
      if (districtClass(doc.districts[d]) !== "mainland") continue;
      for (const poly of doc.districts[d].blob) {
        for (const q of poly) put(q[0], q[1]);
      }
    }
  } else {
    for (let i = 0; i < doc.N.length; i++) {
      if (!doc.N[i]) continue;
      if (!isMainland(i)) continue;
      const r = RECT(doc, i);
      put(r[0] + r[2], r[1] + r[3]);
    }
  }
  // A document with no mainland district at all is a degenerate case no
  // real corpus reaches (it needs >=100 districts of near-equal size to
  // clear MAINLAND_SHARE_PERCENT's 1% floor nowhere -- geometry.rs's own
  // classify_districts doc comment) -- fall back to the full extent rather
  // than hand the caller the untouched +-1e9 sentinel.
  if (a[2] < a[0]) return worldBounds(doc, geo);
  return a;
}

// Split out of fitScale/fullFitScale so MapRenderer can reuse it against a
// CACHED bounds box (issue #51 perf follow-up). MapRenderer.paint() used to
// call fitScale() -- which recomputes mainlandBounds(), an O(N + blob
// points) walk -- once PER FILE DOT, turning an O(N) paint into O(N^2)
// (profiled on langgenius/dify, 6.3k files: 3.1s of 3.5s paint CPU was
// mainlandBounds's own self time). The fix caches the BOUNDS, not the
// scale -- a viewport resize changes the scale but not the bounds, and
// caching the final number would have to be invalidated on VW/VH anyway --
// so this is the one place both the uncached callers below and
// MapRenderer's cached ones turn a bounds box back into a scale.
/** Space the map keeps clear of chrome, in CSS pixels from the map box's
 * edges. docs/UX.md §3.3: the fit and every programmatic camera move frame
 * into the box minus these, and the caller measures them from the real
 * chrome (the phone's pill, control column and sheet; map/phoneShell.ts)
 * rather than guessing from the window width -- the old width-keyed
 * constants gave an 821-1070 px desktop window phone margins and ignored
 * the sheet's actual height. */
export interface Insets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
/** The desktop map's margins, unchanged from before §3.3: the desktop
 * chrome (rail, top bar, inspector) is realigned in docs/UX.md phase 5. */
export const DESKTOP_INSETS: Insets = { left: 24, top: 12, right: 24, bottom: 38 };
/** For callers with no chrome to measure -- the offline analysis scripts
 * (no-change-proof.ts) -- the old width-keyed margins, so
 * their numbers stay comparable with earlier runs. The app never uses this:
 * MapRenderer is always given measured insets (MapCanvas's `insets` prop). */
export function defaultInsets(vw: number): Insets {
  return vw <= 820 ? { left: 16, top: 110, right: 16, bottom: 158 } : DESKTOP_INSETS;
}
/** Screen rect `[left, top, right, bottom]` a fit frames into. */
export function fitViewport(vw: number, vh: number, insets: Insets = defaultInsets(vw)): [number, number, number, number] {
  return [insets.left, insets.top, vw - insets.right, vh - insets.bottom];
}
/** Vertical centre a fit uses: the middle of the rect. (The phone used to
 * clamp this to 315 px to lift the map above a chip and a sheet the rect
 * did not know about; with the sheet's real height in the insets the middle
 * of the rect is already above it.) */
export function fitCentreY(vw: number, vh: number, _fittedHeight: number, insets: Insets = defaultInsets(vw)): number {
  const [, top, , bottom] = fitViewport(vw, vh, insets);
  return (top + bottom) / 2;
}
export function scaleToFit(b: [number, number, number, number], vw: number, vh: number, insets: Insets = defaultInsets(vw)): number {
  const [left, top, right, bottom] = fitViewport(vw, vh, insets);
  return Math.min((right - left) / (b[2] - b[0] || 1), (bottom - top) / (b[3] - b[1] || 1));
}

export function fitScale(doc: MapDocument, geo: Geo, vw: number, vh: number, insets?: Insets): number {
  return scaleToFit(mainlandBounds(doc, geo), vw, vh, insets);
}

/** Like `fitScale`, but against the drawable extent (mainland + islands).
 * `MapRenderer` uses this only as the floor for how far a
 * viewer can zoom OUT -- never as the default framing, which is
 * `fitScale`/`mainlandBounds` (see that function's doc comment for why). */
export function fullFitScale(doc: MapDocument, geo: Geo, vw: number, vh: number, insets?: Insets): number {
  return scaleToFit(worldBounds(doc, geo), vw, vh, insets);
}

// ---------- colour ----------
const hx = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
const mix = (a: number[], b: number[], t: number) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

let cssCache: CSSStyleDeclaration | null = null;

/** Issue #82 "chrome follows the theme" (theme switch, owner decision
 * 2026-09-24): `cssCache` above and `hueCache` below (its own doc comment)
 * resolve CSS custom properties into plain JS values ONCE and hold onto
 * them, on the correct assumption that a page load never changes them --
 * true until a runtime System/Light/Dark switch, which flips `--canvas`/
 * `--H0..--H5` etc without a reload. Without invalidating both here, every
 * colour this module hands out (districtColor, mixTowardCanvas, ramp,
 * neighbourhoodShadeColor) would keep painting the PREVIOUS theme's
 * resolved values until the next full document load. lib/theme.ts calls
 * this (alongside packageLayout.ts's own invalidatePackageColourCache) from
 * the one place a theme change is ever applied, so no caller of the colour
 * functions above needs to know this cache exists at all. */
export function invalidateColourCache(): void {
  cssCache = null;
  hueCache = null;
}

// "the fill is the hue mixed toward the surface colour ... about 40% for
// now" (issue #82 A2) -- the neighbourhood 3-shade scheme (the prototype's
// lobe tints at .30/.40/.50) is the district layer's own texture, not a
// second ratio for other layers to pick from.
//
// Owner feedback (issue #82, "layer brightness"): this ratio used to be
// DISTRICT_HUE_MIX, and only districtColor()/neighbourhoodShadeColor()
// (the district layer) ever applied it -- the package layer's own
// `--p0..--p9` swatches (map/packageLayout.ts's packageColor()) and this
// file's own churn/complexity `ramp()` below were drawn at FULL strength, so
// layer p (and, in dark mode specifically, `--p1: #ffc247`) read
// measurably brighter against the same `--canvas` than layer d ever did.
// Renamed and reused by every layer's own top colour via mixTowardCanvas()
// below, so every layer sits at the brightness layer d always has, in both
// themes -- not just the district layer's.
export const LAYER_SURFACE_MIX = 0.4;

/** Mixes an already-resolved colour toward `--canvas` at `ratio` (default
 * LAYER_SURFACE_MIX) -- the exact blend districtColor() gives district
 * hues, factored out so every OTHER layer's colours (package swatches,
 * churn/complexity ramps) get the identical treatment rather than a second,
 * possibly-drifting copy of the same three lines. `color` is either an
 * already-resolved "#rrggbb" hex string or an [r,g,b] triple (ramp() below
 * already has one from its own A/B/C interpolation and shouldn't have to
 * round-trip it through hex first). */
export function mixTowardCanvas(color: string | number[], ratio: number = LAYER_SURFACE_MIX): string {
  if (!cssCache) cssCache = getComputedStyle(document.documentElement);
  const surface = hx(cssCache.getPropertyValue("--canvas").trim());
  const rgb = Array.isArray(color) ? color : hx(color);
  return `rgb(${mix(surface, rgb, ratio).join(",")})`;
}

/** Churn/complexity ramp: cool → warm, three fixed stops, mixed toward the
 * canvas the same as every other layer (see LAYER_SURFACE_MIX's own doc
 * comment) -- affine mixing toward one fixed target preserves both the
 * ramp's ordering and the gap between its stops, so "cool → warm" still
 * reads correctly, just at the same brightness the district layer already
 * has. Same source palette as the reference so screenshots and
 * colour-blind-safe review stay comparable. */
/** The ramp's three source stops, cool to warm. Exported so the chrome's
 * churn/complexity legends (the Layers sheet, the desktop map-quality
 * strip) draw the renderer's own stops
 * instead of a second hard-coded copy (docs/UX.md principle 7 and §4.6). */
export const RAMP_STOPS = ["#3E6E88", "#B8B06A", "#C0472F"] as const;
export function ramp(t: number): string {
  const A = hx(RAMP_STOPS[0]);
  const B = hx(RAMP_STOPS[1]);
  const C = hx(RAMP_STOPS[2]);
  const r = t < 0.5 ? mix(A, B, t * 2) : mix(B, C, (t - 0.5) * 2);
  return mixTowardCanvas(r);
}

// A2 (issue #82): district colour used to be a pure function of `district id
// % 12` against a 12-colour wheel with no idea which districts actually
// touch on the map. It is now a greedy colouring of the district ADJACENCY
// graph over six colour-blind-validated hues (map/colour.ts's
// assignDistrictHues) -- still a pure function of the document (never
// randomised, never a hash of the district's NAME, which can change on
// rename), just one that needs the whole document rather than one id to
// compute, since a district's hue depends on its neighbours'. Piece arrivals
// rebuild the document wrapper but share the snapshot's district outlines.
// Key the cache by those outlines so arrivals do not rerun adjacency.
let hueCache: { districts: MapDocument["districts"]; mixed: Map<number, string>; assigned: Map<number, number> } | null = null;
const HUE_VARS = ["--H0", "--H1", "--H2", "--H3", "--H4", "--H5"];

function districtHueCache(doc: MapDocument): { mixed: Map<number, string>; assigned: Map<number, number> } {
  if (hueCache?.districts === doc.districts) return hueCache;
  if (!cssCache) cssCache = getComputedStyle(document.documentElement);
  const hues = HUE_VARS.map((v) => hx(cssCache!.getPropertyValue(v).trim()));
  const surface = hx(cssCache.getPropertyValue("--canvas").trim());
  const assigned = assignDistrictHues(doc);
  const mixed = new Map<number, string>();
  for (const [d, h] of assigned) {
    const rgb = mix(surface, hues[h] ?? hues[0], LAYER_SURFACE_MIX);
    mixed.set(d, `rgb(${rgb.join(",")})`);
  }
  hueCache = { districts: doc.districts, mixed, assigned };
  return hueCache;
}

// Note: colour.ts imports `districtClass` from this file, so this is a
// two-file import cycle. ES modules tolerate it (neither side runs anything
// at module-eval time that needs the other, only inside functions called
// later), and `districtAdjacency`/`assignDistrictHues` themselves stay pure
// and DOM-free in colour.ts precisely so they can be unit-tested and run
// from check-district-colours.ts without a browser.

/** A district's fill/stroke colour: the hue map/colour.ts's greedy
 * colouring assigned it, mixed toward the surface colour (~40% hue -- see
 * LAYER_SURFACE_MIX). Falls back to hue 0's mix for a district id the
 * current document doesn't actually have (shouldn't happen; defensive only,
 * matching the old function's total-for-any-integer contract). */
export function districtColor(doc: MapDocument, d: number): string {
  const { mixed } = districtHueCache(doc);
  return mixed.get(d) ?? mixed.get(0) ?? "#888";
}

// B4 (nested footprints, issue #82, owner decision D3): the three
// "alternating shades" a neighbourhood's footprints are filled with -- the
// exact ratios LAYER_SURFACE_MIX's own comment already named as the plan
// ("the prototype's lobe tints at .30/.40/.50"). Deliberately close together
// (a 20-point spread) so the three shades read as one district's texture,
// never as three different districts -- distinguishing ADJACENT
// neighbourhoods (map/neighbourhoods.ts's greedy colouring) is the only job
// this does; it is not a second hue system.
const NEIGHBOURHOOD_SHADE_MIX = [0.3, 0.4, 0.5];

/** A file's footprint fill: its district's hue, mixed at the strength its
 * neighbourhood's shade index picked (map/neighbourhoods.ts). `shade` is
 * `null` for a document with no neighbourhood data at all (pre-#85 maps),
 * which falls back to LAYER_SURFACE_MIX's plain district colour -- identical
 * to `districtColor` for every document this can't apply to. */
export function neighbourhoodShadeColor(doc: MapDocument, d: number, shade: number | null): string {
  if (shade == null) return districtColor(doc, d);
  const { assigned } = districtHueCache(doc);
  if (!cssCache) cssCache = getComputedStyle(document.documentElement);
  const hues = HUE_VARS.map((v) => hx(cssCache!.getPropertyValue(v).trim()));
  const surface = hx(cssCache!.getPropertyValue("--canvas").trim());
  const hueIdx = assigned.get(d) ?? 0;
  const ratio = NEIGHBOURHOOD_SHADE_MIX[shade] ?? NEIGHBOURHOOD_SHADE_MIX[0];
  const rgb = mix(surface, hues[hueIdx] ?? hues[0], ratio);
  return `rgb(${rgb.join(",")})`;
}

// ---------- rooms / treemap ----------
// A file, opened. Everything on this map is a plan view, so a file is not a
// tower — it is a PLOT, and its symbols are rooms inside the footprint. Rooms
// run in source order along rows, like a floor plan read left to right, and
// the lines that belong to no symbol (imports, module-level code) stay as
// common area so the footprint accounts for the whole file.
export interface Room {
  v: number;
  sm: import("@/types").SymbolRow | null;
}
export function rooms(sy: import("@/types").SymbolRow[], loc: number): Room[] {
  const out: Room[] = [];
  let cursor = 1;
  for (const sm of sy) {
    if (sm[2] > cursor) out.push({ v: sm[2] - cursor, sm: null });
    out.push({ v: Math.max(1, sm[3] - sm[2] + 1), sm });
    cursor = Math.max(cursor, sm[3] + 1);
  }
  if (loc > cursor) out.push({ v: loc - cursor, sm: null });
  return out.filter((r) => r.v > 0);
}

export interface Cell {
  x: number;
  y: number;
  w: number;
  h: number;
  sm: import("@/types").SymbolRow | null;
}
// Strip treemap: rooms stay in source order, but a row closes as soon as
// adding another room would make the row's average aspect ratio worse.
// Order-preserving and sliver-free, which a naive equal-sum split is not.
export function stripRows(items: Room[], w: number, h: number): Cell[] {
  const total = items.reduce((a, b) => a + b.v, 0) || 1;
  const scale = (w * h) / total;
  const A = items.map((it) => ({ a: Math.max(it.v * scale, 0.0001), sm: it.sm }));
  const aspect = (row: typeof A, sum: number) => {
    const rh = sum / w;
    if (rh <= 0) return Infinity;
    let acc = 0;
    for (const r of row) {
      const rw = r.a / rh;
      acc += Math.max(rw / rh, rh / rw);
    }
    return acc / row.length;
  };
  const rowsOut: { items: typeof A; sum: number }[] = [];
  let cur: typeof A = [];
  let sum = 0;
  for (const it of A) {
    if (!cur.length) {
      cur = [it];
      sum = it.a;
      continue;
    }
    if (aspect(cur.concat(it), sum + it.a) <= aspect(cur, sum)) {
      cur.push(it);
      sum += it.a;
    } else {
      rowsOut.push({ items: cur, sum });
      cur = [it];
      sum = it.a;
    }
  }
  if (cur.length) rowsOut.push({ items: cur, sum });
  const out: Cell[] = [];
  let y = 0;
  const totalA = A.reduce((a, b) => a + b.a, 0) || 1;
  for (const r of rowsOut) {
    const rh = h * (r.sum / totalA);
    let x = 0;
    for (const it of r.items) {
      const rw = w * (it.a / (r.sum || 1));
      out.push({ x, y, w: rw, h: rh, sm: it.sm });
      x += rw;
    }
    y += rh;
  }
  return out;
}

// ---------- file-dot density (issue #48) ----------
/** Shoelace formula: absolute area of a simple polygon, in world units. A
 * district's on-screen area is this (summed over its `blob` polygons) times
 * k² -- see MapRenderer.dotFactor, which is why this lives here rather than
 * inline in the renderer: the same area-from-a-polygon math the plots layer
 * would need if it ever wanted a density measure of its own. */
export function polygonArea(poly: Array<[number, number]>): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    a += x0 * y1 - x1 * y0;
  }
  return Math.abs(a) / 2;
}

/** A district's world-space area: the sum over its (possibly several)
 * `blob` polygons. Zero for a district with an EMPTY blob -- unconnected
 * districts, whose polygon geometry.rs drops entirely (see districtClass's
 * doc comment) -- callers must treat that zero as "no area to budget
 * against", not "budget everything to nothing"; see MapRenderer.dotFactor. */
export function districtWorldArea(district: District): number {
  let a = 0;
  for (const poly of district.blob) a += polygonArea(poly);
  return a;
}

export function tmCentre(doc: MapDocument, d: number): [number, number] {
  const a: [number, number, number, number] = [1e9, 1e9, -1e9, -1e9];
  for (let i = 0; i < doc.N.length; i++) {
    if (!doc.N[i]) continue;
    if (D_(doc, i) !== d) continue;
    const r = RECT(doc, i);
    a[0] = Math.min(a[0], r[0]);
    a[1] = Math.min(a[1], r[1]);
    a[2] = Math.max(a[2], r[0] + r[2]);
    a[3] = Math.max(a[3], r[1] + r[3]);
  }
  return [(a[0] + a[2]) / 2, (a[1] + a[3]) / 2];
}

import type { MapDistrictDetail } from "@bindings/MapDistrictDetail";
import type { DistrictSummary } from "@bindings/DistrictSummary";
import type { LensComparison } from "@bindings/LensComparison";
import type { LensReport } from "@bindings/LensReport";
import type { LensTarget } from "@bindings/LensTarget";
import type { CutRoad } from "@/lens/debt";
import { terminateJsonWorker } from "@/api/streaming";
// Imperative SVG renderer, ported from the <script> block of
// viewer/template.html. This is the ONE piece of the app that is not React:
// see docs/ARCHITECTURE.md, "Rendering: do not put nodes in the React tree".
// State flows in through render(state); interaction (tap on a district, a
// file, a symbol, or empty space) flows out through the callbacks passed to
// the constructor. React owns selection/geo/layer state and the URL; this
// class only draws and reports gestures.
import type { DistrictSymbols, MapDocument, Neighbourhood } from "@/types";
import { compareSymbolCardFiles, type SymbolCardDepth, type SymbolCardFile, type SymbolCardRequest } from "@/data/symbolCardRequests";
import {
  BUILD_ZOOM,
  CARD_HARD_FLOOR_PX,
  CARD_MIN_PX,
  DOT_DENSITY_FLOOR,
  KCOL,
  KIND,
  LINK_PREVIEW_MAX,
  NEIGHBOURHOOD_LABEL_MIN_EXTENT_PX,
  NEIGHBOURHOOD_LABEL_MIN_FILES,
  NEIGHBOURHOOD_LABEL_MIN_FILES_FOCUSED,
  PARCEL_ZOOM,
  type Geo,
  type Layer,
} from "./constants";
import { blobBox } from "./colour";
import {
  CH,
  CX_,
  D_,
  FI,
  LOC,
  RECT,
  districtClass,
  districtColor,
  districtWorldArea,
  fileXY,
  DESKTOP_INSETS,
  fitCentreY,
  fitViewport,
  mainlandBounds,
  neighbourhoodShadeColor,
  polygonArea,
  px as pxOf,
  ramp,
  rooms,
  scaleToFit,
  stripRows,
  symbolsOf,
  tmCentre,
  worldBounds,
  type Insets,
} from "./geometry";
import { buildFootprintIndex, hitTestFootprint, type FootprintIndex } from "./footprints";
import { boundsOverlap, changedDistricts, rankViewportDistricts, viewportOverlap, type Bounds, type DistrictViewport } from "./districtViewport";
import { buildAdj, computeBlast, rankedNeighbours, type AdjMap, type RankedEdge, type Route } from "./graph";
import { computeHubs, hubRingRadius, type HubSet } from "./hubs";
import { LabelCollisionGrid, type LabelBox } from "./labelCollisionGrid";
import { archivoLabelWidth, MAP_LABEL_FONT } from "./labelMetrics";
import { assignNeighbourhoodShades, neighbourhoodCentroids } from "./neighbourhoods";
import type { FolderLabel, PackageGrouping } from "./packageLayout";
import { HoverCard, cardLines, hoverContent, type HoverCardContent } from "./hoverCard";
import { GestureRecognizer, PAN_DISMISS_PX, QUIET_AFTER_GESTURE_MS, type GestureEvent, type GestureEventType, type GestureIntent } from "./gestures";
import { pinchTransform, type PinchAnchor } from "./pinch";
import { RenderGate } from "./renderGate";
import { StreamingRender } from "./streamingRender";
import { aggregateDistrictFlows, buildRoadGeom, buildRoadPlan, districtRadius, planRoad, roadEnds, type DistrictFlow, type RoadEnds, type RoadPlan } from "./roads";
import { aggregateCrossDistrictFlows, aggregateIntraDistrictFlows, selectCrossDistrictPairs, selectStreetPairs, type CrossFlow, type StreetFlow } from "./streets";
import { compactMap, hasDesktopMapLabels, layoutProfile } from "./layoutProfile";
import {
  ancestorsOf,
  cardFillRatio,
  decodeDistrictSymbols,
  fileCrossesSymbolGate,
  isBoldKind,
  isClassExpanded,
  isDashedKind,
  labelFitsBox,
  MODULE_FILL_RATIO,
  referenceLineWidth,
  ringBounds,
  rollInheritanceReferences,
  rollReferences,
  rowKind,
  symbolLabel,
  topN,
  type CardGeometry,
  type DecodedDistrictSymbols,
  type RolledInheritanceLink,
} from "./symbolCards";

declare global {
  interface Window {
    /** Issue #51: set by web/scripts/perf-bench.mjs via page.addInitScript,
     * before the app boots. Enables the draw-duration measurements. */
    __TOLMAP_PERF__?: boolean;
  }
}

const NS = "http://www.w3.org/2000/svg";

type FootprintBatch = {
  shade: number | null;
  path: string;
  bounds: Bounds | null;
  // Offsets let a mixed batch omit individual subpaths without
  // retaining a second copy of every polygon string.
  parts: { file: number; bounds: Bounds | undefined; end: number }[];
};

type GutterBlob = { bounds: Bounds; end: number };
type NeighbourhoodGutter = { id: string; bounds: Bounds; path: string; blobs: readonly GutterBlob[] };
type NeighbourhoodGutters = {
  bounds: Bounds | null;
  path: string;
  blobs: readonly GutterBlob[];
  items: readonly NeighbourhoodGutter[];
};

function extendBounds(bounds: Bounds | null, box: Bounds): Bounds {
  return bounds ? [
    Math.min(bounds[0], box[0]), Math.min(bounds[1], box[1]),
    Math.max(bounds[2], box[2]), Math.max(bounds[3], box[3]),
  ] : box;
}

function sliceVisibleGutters(path: string, blobs: readonly GutterBlob[], bounds: Bounds, view: Bounds): string {
  if (bounds[0] >= view[0] && bounds[1] >= view[1] && bounds[2] <= view[2] && bounds[3] <= view[3]) return path;

  let visible = "";
  let start = 0;
  let runStart = 0;
  for (const { bounds: blobBounds, end } of blobs) {
    if (!boundsOverlap(blobBounds, view)) {
      if (runStart < start) visible += path.slice(runStart, start);
      runStart = end;
    }
    start = end;
  }
  // No excluded blobs means we can reuse the whole path, even for a partial view.
  if (runStart === 0) return path;
  if (runStart < path.length) visible += path.slice(runStart);
  return visible;
}

type DistrictIndex = {
  files: number[];
  neighbourhoods: string[];
  basenames: string[];
  repeated: Map<number, number>;
  footprints: { file: number; area: number; box: Bounds }[];
  bounds: Bounds | undefined;
  medianArea: number | undefined;
  maxima: [number, number, number];
  shades: Map<string, number>;
  centroids: Map<string, [number, number]>;
  order: number[];
  prominence: Map<number, number>;
};

export function worldRingPath(ring: readonly [number, number][]): string {
  // The camera scales these coordinates, and hit testing uses the original ring.
  let path = "";
  for (let i = 0; i < ring.length; i++) {
    const [x, y] = ring[i];
    path += `${i === 0 ? "M" : "L"}${x} ${y}`;
  }
  return path + "Z";
}
type HubRingCandidate = { hub: HubSet["hubs"][number]; cx: number; cy: number; r: number };
// docs/UX.md §8.1: the smallest size the map's Archivo labels (district and
// neighbourhood names and their subtitles) are drawn at.
const MIN_LABEL_PX = 12;
// §5's desktop/tablet room gate: a district needs this much projected
// screen area per file before its file marks and labels add detail over the
// district silhouette. This is a visual-density threshold, independent of
// D1's 40 px file-card and 110 px class-member gates.
const MIN_DESKTOP_DISTRICT_ROOM_PX_PER_FILE = 120;
// A district's second line sits this far below its name's baseline: one
// MIN_LABEL_PX line (box height 1.25 x 12 = 15 px) plus 1 px, so its
// collision box never overlaps the name's.
const SUBTITLE_OFFSET_PX = 16;
// Phone district-name anchors, relative to the name's usual centre anchor,
// tried in this fixed order (the first fitting one wins). Centre first, then
// the desktop rings, then the diagonals and the wider steps.
const PHONE_DISTRICT_LABEL_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0], [-24, 0], [24, 0], [0, -18], [0, 18],
  [-24, -18], [24, -18], [-24, 18], [24, 18],
  [-48, 0], [48, 0], [0, -36], [0, 36],
  [-48, -18], [48, -18], [-48, 18], [48, 18],
  [-72, 0], [72, 0], [0, -54], [0, 54],
];
// The mono data labels (hub, folder, file and file-tab labels), which reserve
// `length * size * 0.62` per label. 12 px meets §8.1's floor, and it is also
// the size where that estimate holds on a hinted rasteriser: Chromium on
// Linux (CI) draws each Plex Mono glyph a whole number of pixels wide,
// round(0.6 * size), so the old 10.5 px and 11 px labels drew 7 px per
// character (0.667 / 0.636 em) and overran their boxes -- measured by
// check-view-stability's checkLabelsFitTheirBoxes. At 12 px it is 7 of 7.44.
const MONO_LABEL_PX = 12;
const FOLDER_LABEL_MAX_X_SHIFT = 60;
const FOLDER_LABEL_MAX_Y_SHIFT = 48;
const DESKTOP_FOLDER_LABEL_OFFSETS = [[0, 0]] as const;
const PHONE_FOLDER_LABEL_OFFSETS = [
  [0, 0], [0, -16], [0, 16], [-20, 0], [20, 0],
  [0, -32], [0, 32], [-40, 0], [40, 0],
  [-20, -16], [20, -16], [-20, 16], [20, 16],
  [0, -FOLDER_LABEL_MAX_Y_SHIFT], [0, FOLDER_LABEL_MAX_Y_SHIFT],
  [-FOLDER_LABEL_MAX_X_SHIFT, 0], [FOLDER_LABEL_MAX_X_SHIFT, 0],
] as const;

function el<K extends keyof SVGElementTagNameMap>(
  name: K,
  attrs?: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, name) as SVGElementTagNameMap[K];
  if (attrs) for (const k in attrs) {
    const value = attrs[k];
    e.setAttribute(k, typeof value === "string" ? value : String(value));
  }
  return e;
}

function sameMembers(a: ReadonlySet<number> | null, b: ReadonlySet<number> | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

const NO_PAINT_FILES: readonly number[] = [];

/** UML's hollow (unfilled) triangle arrowhead, apex at `parent` pointing
 * back along the line toward `child` -- #103 build item 1's extends/
 * implements marker. Drawn as a small closed path rather than an SVG
 * `<marker>` element (this file draws every other line-end decoration --
 * the call lines' own endpoint dots just above -- as a plain appended
 * shape, not a marker def, so a hover-only redraw stays one flat list of
 * elements under `gSymRefs` with no separate defs bookkeeping to keep in
 * sync). "Hollow" is the canvas colour fill, not `fill: none`, so it
 * occludes whatever's behind it exactly the way a real UML arrowhead does. */
function hollowTriangleGlyph(parent: [number, number], child: [number, number], size = 9): SVGPathElement {
  const angle = Math.atan2(parent[1] - child[1], parent[0] - child[0]);
  const backX = parent[0] - Math.cos(angle) * size;
  const backY = parent[1] - Math.sin(angle) * size;
  const perp = angle + Math.PI / 2;
  const halfW = size * 0.52;
  const p1x = backX + Math.cos(perp) * halfW;
  const p1y = backY + Math.sin(perp) * halfW;
  const p2x = backX - Math.cos(perp) * halfW;
  const p2y = backY - Math.sin(perp) * halfW;
  return el("path", {
    d: `M${parent[0].toFixed(1)} ${parent[1].toFixed(1)} L${p1x.toFixed(1)} ${p1y.toFixed(1)} L${p2x.toFixed(1)} ${p2y.toFixed(1)} Z`,
    fill: "var(--canvas)",
    stroke: "var(--ink)",
    "stroke-width": 1.3,
    "stroke-linejoin": "round",
    "pointer-events": "none",
  });
}

export interface MapRenderState {
  pieces?: {
    base: MapDocument;
    flows: readonly DistrictFlow[];
    loaded: ReadonlySet<number>;
    districts: ReadonlyMap<number, MapDistrictDetail>;
    adjacency: ReturnType<typeof buildAdj>;
    summaries?: Record<number, DistrictSummary>;
  };
  lens?: LensReport;
  /** Issue #348: the debt lens's suggested cuts by directed district pair
   * (`cutRoads`). drawRoads paints those roads red, stronger with more cut
   * edges, with one direction mark along the cut; width still shows traffic. */
  lensRoads?: readonly CutRoad[];
  lensComparison?: LensComparison;
  impactFiles?: readonly string[];
  impactDistricts?: readonly number[];
  doc: MapDocument;
  geo: Geo;
  layer: Layer;
  sel: number | null;
  selSym: number | null;
  selD: number | null;
  route: Route | null;
  packageGrouping: PackageGrouping;
  districtPaths: ReadonlyMap<number, readonly { path: string | null; share: number; other: boolean }[]>;
  folderFiles: ReadonlySet<number> | null;
  folderOnlyIslands: boolean;
  folderLabels: readonly FolderLabel[];
  activeDirectory?: string;
  /** Issue #82 C2: every district's symbols document React currently has in
   * hand (TanStack Query cache, fetched lazily -- see data/queries.ts's
   * useDistrictSymbolsMap). A district not yet fetched (or a document with
   * no symbols sibling at all) is simply absent here; the renderer requests
   * missing files via `onNeedSymbolCards` and degrades silently until data
   * arrives (scope item 1's "must degrade silently"). */
  districtSymbols: ReadonlyMap<number, DistrictSymbols>;
  unavailableCenterDistrict?: number;
  /** A GLOBAL hierarchical-symbol index (docs/API.md's `symbol_indices`
   * space) -- MapSearch's new `hsym` param, distinct from `selSym` (the
   * map's own parity-constrained `S` list, untouched by this feature). */
  selHSym: number | null;
}

export interface MapRendererCallbacks {
  onSelectLensStop?(target: LensTarget): void;
  onSelectDistrict(d: number): void;
  onSelectFile(i: number): void;
  onSelectSymbol(i: number, s: number): void;
  /** Issue #82 C2 scope item 3: a tap on a symbol CARD selects the symbol
   * directly, setting every level (repo/district/file/symbol) at once --
   * unlike a plain file tap, which the two-step rule below can resolve to a
   * district selection instead. `global` is the symbol's GLOBAL index into
   * its `DistrictSymbols.symbol_indices` space. */
  onSelectHierSymbol(global: number): void;
  onClearSelection(): void;
  onSelectDirectory(path: string): void;
  onPreviewDirectory(path?: string): void;
  /** Full district detail for selection and symbol references. */
  onNeedSymbols(district: number): void;
  onNeedSymbolCards?(requests: SymbolCardRequest[]): void;
  onDistrictViewport?(view: DistrictViewport): void;
  /** Fired once a drag has actually moved the map, so React can dismiss
   * transient chrome (the mobile drawer, a suggestion list) the way a real
   * map app does. */
  onDragStart?(): void;
  /** docs/UX.md §3.5: a pan has travelled more than PAN_DISMISS_PX
   * (gestures.ts) since it started -- the phone returns a raised sheet to
   * Peek so the map being moved is not covered. Fired once per pan. */
  onPanDismiss?(): void;
  /** docs/UX.md §3.2/§4: a tap on a road, a street or a neighborhood label.
   * `lines` is the same explanation the floating card shows. Returning
   * true means the caller showed it (the phone's sheet) and the floating
   * card is not drawn; false or no handler keeps the floating card
   * (desktop). */
  onTapStructure?(key: string, lines: string[]): boolean;
}

/** Framing for fits and programmatic camera moves (docs/UX.md §3.3), in
 * CSS pixels from the map box's edges. `frame` is the resting layout (the
 * phone's pill and Peek sheet): the fit SCALE the level-of-detail rules are
 * measured against (`zf = k / fitScale()`) comes from it, so raising the
 * sheet never changes what the map draws. `safe` is the current layout (the
 * sheet at its current detent): fit, pan-into-view, district zoom and the
 * zoom buttons frame into it. `centreInSafe` centres a camera move in the
 * safe rect; off (desktop), moves centre in the viewport as they always
 * have. */
export interface FrameInsets {
  frame: Insets;
  safe: Insets;
  centreInSafe: boolean;
}

// HTML and SVG surfaces both support these DOM event types.
type MapSurface = Element & {
  addEventListener<K extends keyof GlobalEventHandlersEventMap>(
    type: K, listener: (event: GlobalEventHandlersEventMap[K]) => void, options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof GlobalEventHandlersEventMap>(
    type: K, listener: (event: GlobalEventHandlersEventMap[K]) => void, options?: boolean | EventListenerOptions,
  ): void;
};

type DistrictLabelProbe = { x: number; y: number; radius: number; inside: boolean };

function outsideBounds(bounds: Bounds, x: number, y: number): boolean {
  return x < bounds[0] || y < bounds[1] || x > bounds[2] || y > bounds[3];
}

export class MapRenderer {
  private svg: SVGSVGElement;
  private surface: MapSurface;
  private callbacks: MapRendererCallbacks;
  private state: MapRenderState | null = null;

  private maxLoc = 1;
  private maxCh = 1;
  private maxCx = 1;

  // Issue #48: per-district file-dot prominence order, and each district's
  // world-space area, precomputed once per document in loadDocument() --
  // not per frame, since a pinch-zoom redraws dozens of times a second and
  // sorting every district's members each time would defeat the point of
  // thinning dots for performance. draw() only ever does an O(1) map lookup
  // (fileRank, districtArea) plus a multiply by k² per file; see dotFactor.
  private districtOrder = new Map<number, number[]>();
  private districtArea = new Map<number, number>();
  private districtBlobPaths = new Map<number, readonly string[]>();
  private districtPaths = new Map<number, SVGPathElement[]>();
  private detailLayer: SVGGElement | null = null;
  private paintedSymbolDetail: {
    groups: readonly SVGGElement[];
    cardDistricts: readonly number[];
    redraw: (() => void) | null;
  } | null = null;
  private overviewGlide: "hidden" | "released" | null = null;
  private districtWorldBounds = new Map<number, Bounds>();
  private districtRingBounds = new Map<number, Bounds[]>();
  private districtLabelProbes = new Map<number, DistrictLabelProbe[]>();
  private fileRank = new Map<number, number>();
  private fileProminence = new Map<number, number>();
  private fileProminenceOrder: number[] = [];
  private paintFileOrder: { districts: ReadonlySet<number> | null; alwaysDrawn: ReadonlySet<number>; files: number[] } | null = null;
  // Look up district membership without resolving classes per file.
  private unconnectedDistricts = new Set<number>();
  private districtFiles = new Map<number, number[]>();
  private landmarkFiles = new Set<number>();
  private districtNeighbourhoods = new Map<number, string[]>();
  private districtMaxima = new Map<number, [number, number, number]>();
  private baseMaxima: [number, number, number] = [1, 1, 1];
  private drawableDistrictIds: string[] = [];
  private labelDistrictIds: string[] = [];
  private desktopLabelDistrictIds: string[] = [];
  private fileBasenames: string[] = [];
  // Each repeated basename maps its file indices to the first member of
  // that basename group in the district.
  private repeatedBasenameGroups = new Map<number, number>();
  // A3 (import roads, issue #82): which district pairs get a road and their
  // world-space mouth radii, selected/precomputed once per document
  // (loadDocument) -- see roads.ts's buildRoadPlan for why (same
  // "per-document work never repeats per paint()" rule districtOrder/
  // districtArea/fileRank above already follow). roadMaxTotal is the
  // denominator for the width formula (1.5 + 6*sqrt(flow/max)) -- computed
  // once here rather than per road per paint.
  private roadPlan: RoadPlan[] = [];
  private extraRoadPlans = new Map<string, RoadPlan>();
  private roadMaxTotal = 1;
  // Issue #348: every mainland pair's flow, so a debt-lens cycle pair the
  // road selection left out still gets its road; `drawnRoads` is what the
  // last paint drew, which the road hover card reads.
  private roadFlows = new Map<string, DistrictFlow>();
  private drawnRoads: RoadPlan[] = [];
  // A4 (hubs, issue #82): every file with fan-in >= HUB_FANIN_THRESHOLD,
  // ranked and named once per document -- see hubs.ts's computeHubs.
  private hubSet: HubSet = { hubs: [], maxFi: 1 };

  // B4 (nested footprints, issue #82): footprint mode is the default view
  // whenever the document carries `P` (scope item 1) -- computed once per
  // document, not per paint, the same as every other loadDocument() cache
  // above. neighbourhoodShade/neighbourhoodCentroid are like districtOrder/
  // districtArea one level up: pure per-document derivations (map/
  // neighbourhoods.ts) that would be wasted work to recompute on every
  // pinch-zoom frame. streetCache is different in kind -- it's keyed by
  // WHICH district is currently focused (selD), not by the document alone,
  // so it's invalidated both here (a new document) and lazily in
  // getStreetPlan() (a different district focused) rather than eagerly for
  // every district up front, since most documents' districts are never
  // focused in a given session.
  private hasFootprints = false;
  private neighbourhoodShade: Map<string, number> = new Map();
  private neighbourhoodCentroid: Map<string, [number, number]> = new Map();
  private streetCache: {
    d: number;
    intra: (StreetFlow & { ends: RoadEnds })[];
    cross: (CrossFlow & { ends: RoadEnds })[];
  } | null = null;
  // Perf follow-up (issue #82, owner review of the first B4 PR): per-district
  // median file footprint area (world units^2, districtFootprintsLarge's own
  // input) and the world-space spatial index resolveKey()'s JS point-in-
  // polygon fallback queries. The median is computed when a piece arrives,
  // and the spatial index is built on the district's first hit test.
  private districtMedianArea: Map<number, number> = new Map();
  private footprintBatches = new Map<number, FootprintBatch[]>();
  private neighbourhoodGutters = new Map<number, NeighbourhoodGutters>();
  private footprintIndexes = new Map<number, FootprintIndex>();
  private fileFootprintBounds = new Map<number, Bounds>();
  private fileWorldPath = new Map<number, string>();
  private districtFootprintBounds = new Map<number, Bounds>();

  // Cache the square root of world area for the 40 px symbol gate.
  private fileFootprintSide = new Map<number, number>();
  // Raw and decoded symbol documents share a weak cache in symbolCards.ts.
  private symbolSource: ReadonlyMap<number, DistrictSymbols> | null = null;
  private loadedFilesByDistrict = new Map<number, Set<number>>();
  private symFilesAsked = new Map<number, SymbolCardDepth>();
  private symFullAsked = new Set<number>();
  private symbolCardOrder: number[] = [];
  private centerDistrict: number | null = null;
  private centerSettled = false;
  // Rebuilt every paint by drawSymbolCardsPass: every symbol that actually
  // got a card drawn this frame (VIS, in the prototype's own terms) plus
  // its screen-space anchor -- rollReferences' "roll up to what's on
  // screen" needs the former, the hover/selection reference-line redraw
  // (renderSymbolRefs, called WITHOUT a full repaint -- see setHover) needs
  // the latter to draw a line without re-walking the whole document.
  private symVisible = new Set<number>();
  private symScreenAnchor = new Map<number, [number, number]>();
  // CI review finding (issue #82 C2): a carded file's own basename label
  // (placeContentLabels), a hub label or a folder label
  // could all still land ON TOP of that file's cards -- each of those is
  // drawn in a LATER pass than drawSymbolCardsPass, and none of them knew
  // the card region existed. A tap on a card then hit the overlay instead
  // (`text[data-k=f:i]`, the file's own label, was the one a CI diagnostic
  // actually caught -- selecting the file instead of the symbol underneath).
  // Recording each carded file's screen bbox here lets paint() seed the
  // shared collision grid that each of those passes consults.
  private cardedFileBBox = new Map<number, [number, number, number, number]>();
  // docs/UX.md §5, review follow-up 2: every symbol-card tab and symbol
  // label box drawSymbolCardsPass drew this paint (its own local collision
  // list). Every profile reserves these before district labels, so a
  // district name never lands on a card's name when zoomed in.
  private cardLabelBoxes: Array<[number, number, number, number]> = [];
  private symDecodedByDistrict = new Map<number, DecodedDistrictSymbols>();
  private symLocalByGlobal = new Map<number, { decoded: DecodedDistrictSymbols; local: number }>();
  // Persistent groups this paint() (re)creates so hover can redraw just the
  // reference lines / fade just the roads without a full repaint -- the SAME
  // technique index.css's ".hovered" class toggle already uses for
  // everything else hoverable (MapRenderer's own doc comment, "desktop
  // hover" section, further down).
  private gSymRefs: SVGGElement | null = null;
  private gRoadsFade: SVGGElement | null = null;

  // Issue #51 perf follow-up: cache of mainlandBounds()/worldBounds() and
  // the two scales derived from them (see geometry.ts's scaleToFit), keyed
  // by (doc reference, geo, VW, VH). A plain field compared by reference
  // plus numbers, not a WeakMap keyed on doc alone: MapRenderer is already
  // one instance per canvas with its own render()/resize()/loadDocument()
  // lifecycle (districtOrder etc. above use the same "one instance, one
  // current document" assumption), so there's exactly one cache entry worth
  // keeping at a time, and a WeakMap would need geo/VW/VH in its own key
  // anyway -- no simpler than this. bounds() below checks all four fields on
  // every call and recomputes lazily, so a document swap (loadDocument), a
  // geo change (render()/fit(state)), or a viewport change (resize()) all
  // invalidate it for free without a separate invalidate() call at each of
  // those sites -- there's no other path back to fitScale()/fullScale()/
  // frameBounds() below that could observe a stale entry.
  private boundsCache: {
    doc: MapDocument;
    geo: Geo;
    vw: number;
    vh: number;
    frameKey: string;
    mainland: [number, number, number, number];
    world: [number, number, number, number];
    fit: number;
    full: number;
  } | null = null;

  private scale = 1;
  private get k() { return this.scale; }
  private set k(value: number) {
    if (value !== this.scale && this.districtLabelProbes.size) this.districtLabelProbes.clear();
    this.scale = value;
  }
  private tx = 0;
  private ty = 0;
  private VW = 1000;
  private VH = 700;
  // The wrapper's real CSS size. VW/VH are floored (resize()), so below
  // 360 px wide the viewBox is wider than the box; insets arrive in CSS px
  // and are scaled by VW/cssW (the same linear mapping toSvg() uses).
  private cssW = 1000;
  private cssH = 700;
  // Level of detail follows the real map SVG box, not the outer window or
  // the 360x300 floor used to keep the coordinate system usable below it
  // (docs/UX.md §9, issue #180).
  private mapBoxW = 0;
  private mapBoxH = 0;
  private insets: FrameInsets = { frame: DESKTOP_INSETS, safe: DESKTOP_INSETS, centreInSafe: false };
  // docs/UX.md §3.5: the running length of the current pan, CSS px, and
  // whether onPanDismiss already fired for it.
  private panTravel = 0;
  private panDismissed = false;
  // docs/UX.md §4.7: while the phone is picking a path's other end, a file
  // tap selects that file directly (the two-step district-first tap would
  // turn a tap into another district's selection instead).
  private directFileTaps = false;

  // docs/UX.md §7.1: every tap/pan/pinch/double-tap decision is made by
  // gestures.ts's GestureRecognizer, fed from the pointer listeners below;
  // this class only applies the intents it returns (applyGestureIntents).
  private gestures = new GestureRecognizer();
  // tx0/ty0 (PinchAnchor) are the pinch's own start tx/ty, captured once on
  // the pinch-start intent -- see pinch.ts's doc comment for why a pinch
  // frame must read these instead of the live this.tx/this.ty.
  private pinch: PinchAnchor | null = null;
  // Set by a "tap" intent and consumed by the very next click: only a click
  // that follows a recognised single tap reaches selection. Replaces the old
  // `moved >= threshold` / `tapped` checks in click(), which read state the
  // pointer handlers had left behind rather than a verdict.
  private clickAllowed = false;
  // docs/UX.md §7.1 rule 4: React's render() calls are held while a pointer
  // is down and for QUIET_AFTER_GESTURE_MS after the last pointerup (or until
  // that sequence's click has been handled, whichever is first -- see
  // click()). renderGate.ts has the why.
  private renderGate = new RenderGate<MapRenderState>();
  private streaming = new StreamingRender();
  private streamedState: MapRenderState | null = null;
  private preparedStreaming: {
    doc: MapDocument;
    districts: ReadonlyMap<number, MapDistrictDetail>;
    indexes: ReadonlyMap<number, DistrictIndex>;
  } | null = null;
  private quietTimer: ReturnType<typeof setTimeout> | null = null;
  private animId: number | null = null;
  /** Issue #248: a symbol step framed before its district symbols arrived. */
  private pendingLensStep: { target: LensTarget; hop: readonly LensTarget[]; camera: [number, number, number] } | null = null;

  // Issue #51: scale the last painted strokes and labels during motion,
  // then rebuild visible detail when the camera settles.
  private drawnK = 1;
  private drawnTx = 0;
  private drawnTy = 0;
  private previewRaf: number | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private wheelActive = false;
  private svgRect: DOMRect | null = null;
  private reservedChromeBoxes: Array<[number, number, number, number]> | null = null;
  private previewing = false;
  private overviewFastSelected = false;
  private labelledDistricts = new Set<number>();
  private visibleDistricts: ReadonlySet<number> = new Set();
  private lastDistrictViewport: string | undefined;
  private lastDistrictCamera: string | undefined;
  private static readonly SETTLE_MS = 140;

  // Issue #63: island districts fade in with zoom instead of being visible
  // (or nearly so) at the opening fit view. zf0 (= k/fitScale(), computed
  // once per paint below) is 1 exactly at fit; ISLAND_FADE_START_ZF is where
  // the zoom-IN reveal begins and ISLAND_FADE_END_ZF is where it finishes.
  // See islandFadeOpacity for the measured zoom cutoff and the symmetric
  // zoom-OUT half of the curve.
  //
  // ISLAND_FADE_VISIBLE_EPS is the "visible" opacity threshold the PR's own
  // measurements use (an island's fill/stroke-opacity has to clear this to
  // count as visible). It is NOT compared against the fade fraction
  // directly for the interactivity gate below -- an earlier version of this
  // comment claimed the two could never disagree, which was wrong: the fade
  // fraction is a MULTIPLIER, and the district polygon's own rendered
  // opacity is that multiplier times a base as low as 0.22 (the
  // `districtFaded` stroke-opacity branch) -- so a fade fraction just over
  // 0.05 could still render at under 0.011 opacity, tappable well before its
  // outline is actually visible. ISLAND_STROKE_MIN_BASE is that worst-case
  // base; islandFadeVisible() below is what every "should this even be
  // drawn" gate actually calls, so "interactive" and "its outline is
  // perceptible" can't come apart in the other direction either.
  private static readonly ISLAND_FADE_START_ZF = 1;
  private static readonly ISLAND_FADE_END_ZF = 3.4;
  private static readonly ISLAND_FADE_VISIBLE_EPS = 0.05;
  private static readonly ISLAND_STROKE_MIN_BASE = 0.22;

  // Issue #82 A1 ("drag vs. click") unified the tap/drag threshold at 4 px of
  // cumulative Euclidean path, shared by pointerMove and click(). docs/UX.md
  // §7.1 rule 1 replaced that: cumulative path turned ordinary finger jitter
  // into drags. The threshold is now straight-line distance from pointerdown
  // (10 px touch, 4 px mouse) and lives in gestures.ts with its tests; click()
  // no longer measures anything itself (see clickAllowed).

  private readonly TOUCH = matchMedia("(pointer: coarse)").matches;
  private readonly onPointerDown = (e: PointerEvent) => this.pointerDown(e);
  private readonly onPointerMove = (e: PointerEvent) => this.pointerMove(e);
  private readonly onPointerUp = (e: PointerEvent) => this.pointerUp(e);
  private readonly onPointerCancel = (e: PointerEvent) => this.pointerCancel(e);
  private readonly onLostCapture = (e: PointerEvent) => this.lostCapture(e);
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private readonly onClick = (e: MouseEvent) => this.click(e);

  // ---------- desktop hover (readable-overview PR, scope item 4) ----------
  // Fine-pointer only: matched once at construction, the same pattern as
  // TOUCH above, so a touch profile never registers these listeners at all
  // -- new listeners, not a rewire of pointerDown/pointerMove/pointerUp/
  // click, which is what keeps every touch-only bug fix documented at the
  // bottom of this file completely unchanged.
  private readonly HOVER = matchMedia("(hover: hover) and (pointer: fine)").matches;
  private readonly onHoverMove = (e: PointerEvent) => this.hoverMove(e);
  private readonly onHoverLeave = () => this.clearHover();
  private hoverKey: string | null = null;
  private hoverSymbolDocument: DistrictSymbols | undefined;
  // A Package overview row can span several districts. Keep it in this same
  // renderer-owned hover path so map paint and pointer hover never need a
  // second React-side highlighting model.
  private overviewDistricts: Set<number> | null = null;
  private overviewHighlightEls: Element[] = [];
  private overviewDimEls: Element[] = [];
  // Every element sharing hoverKey's data-k, not just the one the pointer
  // happened to land on: a multi-polygon district's blob draws one <path>
  // per polygon under the SAME "d:N" key (and its label carries it too), so
  // highlighting only the event target used to light up one polygon of a
  // district while leaving the rest of it dark. keyElements (below) is
  // built on demand after paint(); this is just the current key's slice of it.
  private hoverEls: Element[] = [];
  private hoverCard: HoverCard;
  private hoverImportG: SVGGElement | null = null;
  private hoverImportTimer: ReturnType<typeof setTimeout> | null = null;
  // Direct-neighbour indices for the import-link preview, built once per
  // document (loadDocument()) by reusing graph.ts's buildAdj -- the same
  // function MapView.tsx already builds route-finding's adjacency from --
  // rather than re-scanning doc.E (which can be tens of thousands of pairs
  // on the corpus's large repos) on every hover.
  private outAdj: AdjMap = new Map();
  private inAdj: AdjMap = new Map();
  // data-k -> every element carrying it. The first lookup after paint()
  // indexes the SVG, and later lookups reuse the map.
  private keyElements: Map<string, Element[]> = new Map();
  private keyElementsDirty = false;
  // Selection's ranked/capped neighbour list (map/graph.ts's
  // rankedNeighbours), cached by `sel` so a paint() NOT triggered by a
  // selection change (a layer switch, a resize, a repo-unrelated
  // re-render) doesn't re-sort a hub file's degree -- which can be in the
  // thousands (see LINK_PREVIEW_MAX's doc comment) -- every time. The
  // separate perf/cache-fit-scale PR fixes an O(N²) elsewhere in paint();
  // this cache is what keeps this feature from adding a new per-paint cost
  // of its own. Invalidated in loadDocument() (a new document invalidates
  // outAdj/inAdj too, which this is derived from).
  private linkCache: { sel: number; result: { shown: RankedEdge[]; total: number } } | null = null;

  private readonly mapLayer: HTMLElement;

  constructor(svg: SVGSVGElement, callbacks: MapRendererCallbacks, surface: MapSurface, mapLayer: HTMLElement) {
    this.svg = svg;
    this.surface = surface;
    this.mapLayer = mapLayer;
    this.hoverCard = new HoverCard(svg, this.HOVER, surface);
    this.callbacks = callbacks;
    surface.addEventListener("pointerdown", this.onPointerDown);
    surface.addEventListener("pointermove", this.onPointerMove);
    surface.addEventListener("pointerup", this.onPointerUp);
    surface.addEventListener("pointercancel", this.onPointerCancel);
    surface.addEventListener("lostpointercapture", this.onLostCapture);
    surface.addEventListener("wheel", this.onWheel, { passive: false });
    surface.addEventListener("click", this.onClick);
    if (this.HOVER) {
      surface.addEventListener("pointermove", this.onHoverMove);
      surface.addEventListener("pointerleave", this.onHoverLeave);
    }
  }

  destroy() {
    this.discardStreaming();
    this.fileProminenceOrder = [];
    this.paintFileOrder = null;
    if (this.animId != null) cancelAnimationFrame(this.animId);
    this.cancelPendingGestureWork();
    this.clearPreview();
    if (this.drawMeasures) performance.clearMeasures("tolmap:draw");
    if (this.quietTimer != null) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    this.surface.removeEventListener("pointerdown", this.onPointerDown);
    this.surface.removeEventListener("pointermove", this.onPointerMove);
    this.surface.removeEventListener("pointerup", this.onPointerUp);
    this.surface.removeEventListener("pointercancel", this.onPointerCancel);
    this.surface.removeEventListener("lostpointercapture", this.onLostCapture);
    this.surface.removeEventListener("wheel", this.onWheel);
    this.surface.removeEventListener("click", this.onClick);
    if (this.HOVER) {
      this.surface.removeEventListener("pointermove", this.onHoverMove);
      this.surface.removeEventListener("pointerleave", this.onHoverLeave);
      this.clearHover();
      this.hoverCard.destroy();
    }
  }

  /** Call once per repo/document change, before the first render(). Resets
   * the per-repo maxima used to scale node radius and the churn/complexity
   * ramps. Route-finding (BFS over the import graph) lives in map/graph.ts
   * and is called from React (MapView), not here — the renderer only draws
   * whatever Route object it's handed in render(state). */
  loadDocument(doc: MapDocument, pieces?: MapRenderState["pieces"]) {
    // Resize and pointer events can arrive before the first fit. Drop old
    // state and queued work before replacing the document's indices.
    this.state = null;
    this.discardStreaming();
    this.cancelCameraMotion();
    this.clearPreview();
    this.renderGate.release();
    if (this.quietTimer != null) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    this.pendingLensStep = null;
    this.clickAllowed = false;
    this.pinch = null;
    if (this.gestures.active) this.svg.classList.remove("dragging");
    this.gestures = new GestureRecognizer();
    this.invalidateChromeBounds();
    this.overviewDistricts = null;
    this.clearOverviewDistrictHighlight();
    if (this.HOVER) this.clearHover();
    this.keyElements.clear();
    this.keyElementsDirty = false;
    this.svg.textContent = "";
    this.detailLayer = null;
    this.paintedSymbolDetail = null;
    this.lastDistrictViewport = undefined;
    this.lastDistrictCamera = undefined;
    const base = pieces?.base ?? doc;
    this.landmarkFiles = new Set(doc.L.map(([i]) => i));
    this.baseMaxima = [1, 1, 1];
    base.N.forEach(row => {
      this.baseMaxima[0] = Math.max(this.baseMaxima[0], row[3]);
      this.baseMaxima[1] = Math.max(this.baseMaxima[1], row[5]);
      this.baseMaxima[2] = Math.max(this.baseMaxima[2], row[4]);
    });
    this.districtFiles.clear();
    this.paintFileOrder = null;
    this.districtNeighbourhoods.clear();
    this.districtMaxima.clear();
    this.districtOrder.clear();
    this.districtArea.clear();
    this.districtWorldBounds.clear();
    this.districtRingBounds.clear();
    this.districtLabelProbes.clear();
    this.districtBlobPaths.clear();
    this.fileRank.clear();
    this.fileProminence.clear();
    this.fileProminenceOrder = [];
    this.fileBasenames = [];
    this.repeatedBasenameGroups.clear();
    this.unconnectedDistricts = new Set(Object.keys(doc.districts).map(Number)
      .filter(d => districtClass(doc.districts[d]) === "unconnected"));
    this.drawableDistrictIds = Object.keys(doc.districts)
      .filter((d) => districtClass(doc.districts[d]) !== "unconnected");
    // A5 (district labels always on, issue #82): phone keeps its
    // mainland-first label order. Desktop/tablet use the separate order
    // below so selection and hover can take priority without changing the
    // phone's cached order. The desktop remainder sorts by file count, then
    // numeric id, so collisions never depend on object-key iteration order.
    this.labelDistrictIds = [...this.drawableDistrictIds].sort((a, b) =>
      Number(districtClass(doc.districts[a]) === "island") - Number(districtClass(doc.districts[b]) === "island") ||
      doc.districts[b].size - doc.districts[a].size || +a - +b);
    this.desktopLabelDistrictIds = [...this.drawableDistrictIds].sort((a, b) =>
      doc.districts[b].size - doc.districts[a].size || +a - +b);
    this.roadFlows = pieces ? new Map(pieces.flows.map(flow => [`${flow.a}-${flow.b}`, flow])) : aggregateDistrictFlows(doc);
    this.roadPlan = buildRoadPlan(base, this.roadFlows);
    this.extraRoadPlans.clear();
    this.roadMaxTotal = Math.max(1, ...this.roadPlan.map((r) => r.total));
    this.hubSet = computeHubs(base);
    this.hasFootprints = !!doc.P;
    this.neighbourhoodShade.clear();
    this.neighbourhoodCentroid.clear();
    this.districtMedianArea.clear();
    this.footprintBatches.clear();
    this.neighbourhoodGutters.clear();
    this.footprintIndexes.clear();
    this.fileFootprintBounds.clear();
    this.fileWorldPath.clear();
    this.districtFootprintBounds.clear();
    this.fileFootprintSide.clear();
    this.symbolSource = null;
    this.loadedFilesByDistrict.clear();
    this.symFilesAsked.clear();
    this.symFullAsked.clear();
    this.symbolCardOrder = [];
    this.centerDistrict = null;
    this.symVisible.clear();
    this.symScreenAnchor.clear();
    this.symDecodedByDistrict.clear();
    this.symLocalByGlobal.clear();
    this.gSymRefs = null;
    this.gRoadsFade = null;
    if (pieces) {
      this.syncDocumentPieces(doc, undefined, pieces);
    } else {
      const members = new Map<number, number[]>();
      doc.N.forEach((_, i) => {
        const d = D_(doc, i);
        if (!members.has(d)) members.set(d, []);
        members.get(d)!.push(i);
      });
      const neighbourhoods = new Map<number, string[]>();
      for (const [id, row] of Object.entries(doc.neighbourhoods ?? {})) {
        if (!neighbourhoods.has(row.d)) neighbourhoods.set(row.d, []);
        neighbourhoods.get(row.d)!.push(id);
      }
      for (const [d, files] of members) {
        this.installDistrictIndex(d, this.buildDistrictIndex(doc, files, neighbourhoods.get(d) ?? []));
      }
      this.rebuildFileProminenceOrder(doc);
      this.updateDocumentGraph(buildAdj(doc));
    }
    for (const key in doc.districts) {
      const district = doc.districts[key];
      this.districtArea.set(+key, districtWorldArea(district));
      // The bounds cover every polygon, including disjoint parts used for
      // viewport culling and desktop district label placement.
      const bounds = blobBox(district.blob);
      if (bounds.every(Number.isFinite)) this.districtWorldBounds.set(+key, bounds);
    }
  }

  private syncDocumentPieces(
    doc: MapDocument,
    previous: MapRenderState["pieces"],
    next: NonNullable<MapRenderState["pieces"]>,
    indexes?: ReadonlyMap<number, DistrictIndex>,
  ) {
    let districtsChanged = false;
    for (const d of changedDistricts(previous?.districts ?? new Map(), next.districts)) {
      districtsChanged = true;
      for (const i of this.districtFiles.get(d) ?? []) {
        this.fileRank.delete(i);
        this.fileProminence.delete(i);
        delete this.fileBasenames[i];
        this.repeatedBasenameGroups.delete(i);
        this.fileFootprintSide.delete(i);
        this.fileFootprintBounds.delete(i);
        this.fileWorldPath.delete(i);
      }
      for (const id of this.districtNeighbourhoods.get(d) ?? []) {
        this.neighbourhoodShade.delete(id);
        this.neighbourhoodCentroid.delete(id);
      }
      if (previous?.districts.has(d) && !next.districts.has(d)) this.clearSymbolRequests(d);
      this.districtFiles.delete(d);
      this.districtOrder.delete(d);
      this.districtNeighbourhoods.delete(d);
      this.districtMedianArea.delete(d);
      this.footprintBatches.delete(d);
      this.neighbourhoodGutters.delete(d);
      this.districtMaxima.delete(d);
      this.footprintIndexes.delete(d);
      this.districtFootprintBounds.delete(d);
      const piece = next.districts.get(d);
      if (piece) this.installDistrictIndex(d, indexes?.get(d) ?? this.indexPiece(doc, piece));
    }
    if (districtsChanged) {
      this.paintFileOrder = null;
      this.rebuildFileProminenceOrder(doc);
    }
    this.updateDocumentGraph(next.adjacency);
  }

  private updateDocumentGraph({ adj, radj }: ReturnType<typeof buildAdj>) {
    this.outAdj = adj;
    this.inAdj = radj;
    this.linkCache = null;
    this.streetCache = null;
    [this.maxLoc, this.maxCh, this.maxCx] = this.baseMaxima;
    for (const [loc, churn, complexity] of this.districtMaxima.values()) {
      this.maxLoc = Math.max(this.maxLoc, loc);
      this.maxCh = Math.max(this.maxCh, churn);
      this.maxCx = Math.max(this.maxCx, complexity);
    }
  }

  private indexPiece(doc: MapDocument, piece: MapDistrictDetail): DistrictIndex {
    // A piece includes remote endpoints for links. Its own files have the
    // parcel geometry that belongs in this district's draw caches.
    const files = Object.keys(piece.files).map(Number).filter(i => D_(doc, i) === piece.district);
    return this.buildDistrictIndex(doc, files, Object.keys(piece.neighbourhoods));
  }

  private buildDistrictIndex(doc: MapDocument, files: number[], neighbourhoods: string[]): DistrictIndex {
    const basenames: string[] = [];
    const basenameGroups = new Map<string, { first: number; count: number }>();
    const footprints: DistrictIndex["footprints"] = [];
    const prominence = new Map<number, number>();
    let bounds: Bounds | undefined;
    let loc = 1, churn = 1, complexity = 1;
    for (const i of files) {
      const basename = doc.F[i].split("/").pop()!;
      basenames.push(basename);
      const group = basenameGroups.get(basename);
      if (group) group.count++;
      else basenameGroups.set(basename, { first: i, count: 1 });
      const fileLoc = LOC(doc, i);
      prominence.set(i, FI(doc, i) + fileLoc / 50);
      loc = Math.max(loc, fileLoc);
      churn = Math.max(churn, CH(doc, i));
      complexity = Math.max(complexity, CX_(doc, i));
      const poly = doc.P?.[i];
      if (poly && poly.length >= 3) {
        const area = polygonArea(poly);
        const box = ringBounds(poly);
        footprints.push({ file: i, area, box });
        bounds = bounds ? [
          Math.min(bounds[0], box[0]), Math.min(bounds[1], box[1]),
          Math.max(bounds[2], box[2]), Math.max(bounds[3], box[3]),
        ] : box;
      }
    }
    // A single large landmark should not prevent batching many small files.
    const areas = footprints.map(({ area }) => area);
    areas.sort((a, b) => a - b);

    // Issue #48: landmark files first, then the same FI + LOC/50 score as
    // labels. Break ties by file index so overlapping elements stay stable.
    const order = [...files].sort((a, b) =>
      Number(this.landmarkFiles.has(b)) - Number(this.landmarkFiles.has(a)) || this.compareFileProminence(doc, a, b, prominence));
    const repeated = new Map<number, number>();
    for (let offset = 0; offset < files.length; offset++) {
      const { first, count } = basenameGroups.get(basenames[offset])!;
      if (count >= 3) repeated.set(files[offset], first);
    }
    return {
      files, neighbourhoods, basenames, repeated, footprints, bounds, order, prominence,
      medianArea: areas[areas.length >> 1],
      maxima: [loc, churn, complexity],
      shades: assignNeighbourhoodShades(doc, neighbourhoods),
      centroids: neighbourhoodCentroids(doc, files),
    };
  }

  private installDistrictIndex(d: number, index: DistrictIndex) {
    if (index.bounds) this.districtFootprintBounds.set(d, index.bounds);
    if (index.medianArea !== undefined) this.districtMedianArea.set(d, index.medianArea);
    this.districtFiles.set(d, index.files);
    this.districtNeighbourhoods.set(d, index.neighbourhoods);
    this.districtMaxima.set(d, index.maxima);
    this.districtOrder.set(d, index.order);
    index.order.forEach((i, rank) => this.fileRank.set(i, rank));
    for (const [i, score] of index.prominence) this.fileProminence.set(i, score);
    index.files.forEach((i, offset) => { this.fileBasenames[i] = index.basenames[offset]; });
    for (const [i, group] of index.repeated) this.repeatedBasenameGroups.set(i, group);
    for (const [id, shade] of index.shades) this.neighbourhoodShade.set(id, shade);
    for (const [id, point] of index.centroids) this.neighbourhoodCentroid.set(id, point);
    for (const { file, area, box } of index.footprints) {
      this.fileFootprintSide.set(file, Math.sqrt(area));
      this.fileFootprintBounds.set(file, box);
    }
  }

  private rebuildFileProminenceOrder(doc: MapDocument) {
    // The district indexes include all loaded files, even those without parcels.
    this.fileProminenceOrder = [...this.fileProminence.keys()].sort((a, b) => this.compareFileProminence(doc, a, b));
  }

  private paintsDistrict(district: number, districts: ReadonlySet<number> | null): boolean {
    return !this.unconnectedDistricts.has(district) && (!districts || districts.has(district));
  }

  private filesForPaint(doc: MapDocument, districts: ReadonlySet<number> | null, alwaysDrawn: ReadonlySet<number>): readonly number[] {
    const cached = this.paintFileOrder;
    if (cached && sameMembers(cached.districts, districts) && sameMembers(cached.alwaysDrawn, alwaysDrawn)) return cached.files;

    // The district indexes own disjoint files. Merge in the exceptions, including
    // endpoints outside those indexes, then order the SVG marks by file index.
    const files = cached?.files ?? [];
    files.length = 0;
    for (const [district, members] of this.districtFiles) {
      if (this.paintsDistrict(district, districts)) for (const file of members) files.push(file);
    }
    for (const file of alwaysDrawn) {
      if (doc.N[file] && (!this.fileProminence.has(file) || !this.paintsDistrict(D_(doc, file), districts))) files.push(file);
    }
    files.sort((a, b) => a - b);
    this.paintFileOrder = { districts, alwaysDrawn, files };
    return files;
  }

  private compareFileProminence(doc: MapDocument, a: number, b: number, prominence = this.fileProminence): number {
    const scoreA = prominence.get(a) ?? (FI(doc, a) + LOC(doc, a) / 50);
    const scoreB = prominence.get(b) ?? (FI(doc, b) + LOC(doc, b) / 50);
    return (scoreB - scoreA) || (a - b);
  }

  /** issue #48: how much of file `i`'s dot to draw this frame, from 0 (skip
   * the element entirely -- the perf win, and a tap there falls through to
   * the district path underneath, data-k="d:...") to 1 (full strength).
   * Callers that need a file drawn unconditionally (landmarks, the current
   * selection, a route or blast set) must check that themselves first --
   * this function only ever answers the density question. */
  private dotFactor(i: number): number {
    const { doc } = this.state!;
    const d = D_(doc, i);
    const district = doc.districts[String(d)];
    // Unconnected files are omitted before this function is called. A
    // size-zero legacy district still gets its ordinary fast path.
    if (district.size <= 0) return 1;
    const area = this.districtArea.get(d) ?? 0;
    const edge = (area * this.k * this.k) / DOT_DENSITY_FLOOR;
    // Fast path: once the budget covers every file in the district there is
    // nothing to rank or fade, and every acceptance fixture + crawlab lives
    // here at the fit zoom (DOT_DENSITY_FLOOR's comment) -- skip straight to
    // "draw everything" so the DOM stays byte-identical to the pre-#48
    // renderer there, rather than asymptotically approaching 1 through the
    // fade math below.
    if (edge >= district.size) return 1;
    const rank = this.fileRank.get(i) ?? district.size;
    // Fade band: the last ~half of the CURRENT (continuous, unfloored)
    // budget ramps in rather than popping, so a pinch-zoom fills a district
    // in gradually instead of one file blinking on at a time. Using the
    // continuous `edge` (not Math.floor(edge)) is what makes the ramp itself
    // continuous -- floored, every whole-number crossing would still be a
    // pop for whichever one file sits at that exact rank.
    const fadeWidth = Math.max(1, edge * 0.5);
    return Math.min(1, Math.max(0, (edge - rank) / fadeWidth));
  }

  /** How many of district `d`'s files #49's budget hides this frame (issue's
   * scope item 2: count badges) -- files with `dotFactor(i) <= 0`, i.e.
   * budgeted OUT entirely, minus any that `alwaysDrawn` forces onto the map
   * regardless (a landmark, the selection, a route/blast member). Shares
   * `dotFactor`'s exact edge/fast-path math rather than re-deriving it, so
   * the badge's count can never disagree with what actually got drawn.
   * `districtOrder` is already rank-sorted ascending (loadDocument), so the
   * hidden set is exactly its tail from `Math.ceil(edge)` on -- no need to
   * re-walk or re-sort the whole district to find it. */
  private hiddenFileCount(d: number, alwaysDrawn: Set<number>): number {
    const district = this.state!.doc.districts[String(d)];
    if (districtClass(district) === "unconnected" || district.size <= 0) return 0;
    const area = this.districtArea.get(d) ?? 0;
    const edge = (area * this.k * this.k) / DOT_DENSITY_FLOOR;
    if (edge >= district.size) return 0;
    const order = this.districtOrder.get(d) ?? [];
    const cut = Math.ceil(edge);
    let hidden = Math.max(0, order.length - cut);
    for (let idx = cut; idx < order.length; idx++) {
      if (alwaysDrawn.has(order[idx])) hidden--;
    }
    return hidden;
  }

  /** Issue #63 (revised after review): an island's fade multiplier for THIS
   * zoom -- a V shape in zf0, zero only exactly at fit, rising continuously
   * on BOTH sides. `floorZf` is `fullScale()/fitScale()`, the zf0 at which
   * the whole drawable offshore extent (mainland + islands) is just
   * framed -- the same number `clampK`'s own floor is built from (its
   * `Math.min(fitScale()*0.5, fullScale())` guarantees the reachable floor
   * is never ABOVE this zf0, so opacity is already saturated at 1 by the
   * time a viewer can actually get there, even on the maps where
   * `fitScale()*0.5` lets them zoom out further still).
   *
   * - `zf0 <= floorZf` (zoomed out to, or past, the full extent): 1.
   * - `floorZf < zf0 < START` (zooming OUT from fit, but not yet past the
   *   full extent): ramps from 0 at fit up to 1 at floorZf. Issue #34's
   *   requirement 2 (offshore reachable by zooming out) still holds -- it's
   *   now a continuous reveal instead of a jump-to-1 the instant `zf0`
   *   ticks below 1, which the initial version of this fix got wrong (a
   *   tiny pinch-out from fit used to snap the WHOLE ring in at once).
   * - `zf0 >= START` (zooming IN from fit): unchanged from the original fix
   *   -- ramps from 0 at fit to 1 by ISLAND_FADE_END_ZF, the zoom where
   *   dots read on their own. Zoom-relative rather than area-relative
   *   (the other option the issue offered: fade once a typical island's
   *   on-screen area clears DOT_DENSITY_FLOOR) because, measured on dify
   *   (PR description has the full table), a MEDIAN island's on-screen area
   *   already clears DOT_DENSITY_FLOOR at zf0 as low as ~0.09 (desktop) /
   *   ~0.31 (phone) -- both comfortably below fit, so an area threshold
   *   can't be what keeps an island hidden AT fit in the first place.
   *
   * Both ramps meet at exactly 0 at `zf0 === START` (one from each side),
   * so the whole function is continuous across its entire domain -- "no
   * pop" now holds whichever direction a viewer zooms away from fit, not
   * just the zoom-in direction the original fix covered.
   *
   * Degenerate guard: `floorZf` is always `<= START` (mainland is always a
   * subset of the full extent, so `fitScale() >= fullScale()` always), with
   * equality only when mainland already IS the full extent -- every pre-#34
   * fixture, and any map whose islands happen to sit inside mainlandBounds.
   * `START - floorZf` collapsing to ~0 there would blow up the zoom-out
   * ramp's slope; guarded by falling back to the pre-revision behaviour
   * (full strength anywhere below fit) for that sliver, which is moot in
   * practice since a map with `floorZf === START` has no ISLAND to apply
   * this to in the first place (that equality means no district sits
   * outside mainlandBounds at all). */
  private islandFadeOpacity(zf0: number, floorZf: number): number {
    if (zf0 <= floorZf) return 1;
    if (zf0 < MapRenderer.ISLAND_FADE_START_ZF) {
      const span = MapRenderer.ISLAND_FADE_START_ZF - floorZf;
      if (span <= 1e-6) return 1;
      return (MapRenderer.ISLAND_FADE_START_ZF - zf0) / span;
    }
    return Math.min(1, (zf0 - MapRenderer.ISLAND_FADE_START_ZF) / (MapRenderer.ISLAND_FADE_END_ZF - MapRenderer.ISLAND_FADE_START_ZF));
  }

  /** `d`'s fade multiplier for THIS paint: 1 for every non-island district
   * (mainland, unconnected -- both keep whatever treatment they already
   * have, per #63's spec) and for any island in `exceptionDistricts` (a
   * selection, route, blast radius or search result touching it -- see
   * paint()'s own build of that set from the SAME dim/alwaysDrawn machinery
   * the file-level treatment already uses), `islandFadeOpacity(zf0, floorZf)`
   * otherwise. The one function every island-affecting draw call below goes
   * through, so the polygon, its labels/badges and its file dots can never
   * disagree about how faded a given island is this frame. Always exactly 1
   * for a pre-#63 fixture (no district is ever "island" there), and ×1 is
   * exact in floating point, so every opacity multiplication below is a
   * byte-for-byte no-op on the nine acceptance fixtures. */
  private islandFadeForDistrict(d: number, zf0: number, floorZf: number, exceptionDistricts: Set<number>): number {
    if (districtClass(this.state!.doc.districts[String(d)]) !== "island") return 1;
    if (exceptionDistricts.has(d)) return 1;
    return this.islandFadeOpacity(zf0, floorZf);
  }

  /** Whether a fade fraction of `fade` (1 for an exception or a non-island
   * district, from islandFadeForDistrict) renders visibly enough to be
   * worth creating the element at all. Every "should I draw/create this
   * island-affected thing" gate calls this instead of comparing `fade` to
   * ISLAND_FADE_VISIBLE_EPS directly -- see that constant's own comment for
   * why a raw comparison is wrong (fade is a multiplier, not an opacity).
   * The district polygon, its files and its labels/badges share the same
   * bound: the polygon's own thinnest realistic stroke base
   * (ISLAND_STROKE_MIN_BASE, the `districtFaded` branch) is lower than any
   * base a dot or label uses, so gating everything on it means the
   * polygon's outline is guaranteed perceptible by the time anything in the
   * district becomes tappable -- dots and labels clear their own,
   * higher bar with room to spare, rather than needing a second threshold
   * each. */
  private islandFadeVisible(fade: number): boolean {
    return fade * MapRenderer.ISLAND_STROKE_MIN_BASE > MapRenderer.ISLAND_FADE_VISIBLE_EPS;
  }

  /** VW/VH track the canvas element's own box, not the window — the sidebar
   * and mobile drawer both change available width without a window resize
   * firing, and the reference's window-resize listener under-reacted to
   * exactly that case.
   *
   * This used to always re-fit (hence the `anim` parameter this method no
   * longer takes). That was wrong: MapCanvas's ResizeObserver re-subscribed
   * on every selection/layer/route change, and observe() always delivers one
   * "initial size" callback on subscribe whether or not the box actually
   * changed — so tapping a file dot, tapping it away, or switching layers
   * each re-fit the map back to its opening view. MapCanvas no longer
   * re-subscribes for that reason, but resize() still has to hold up its own
   * end: a GENUINE resize (rotation, the phone URL bar showing/hiding, the
   * sidebar opening) must not discard whatever the viewer was looking at
   * either. So instead of fitting, this keeps the world point that was under
   * the viewport centre still under the centre, and keeps k — clamped,
   * because a smaller viewport can raise fitScale()'s floor out from under
   * the old k. Fitting stays explicit: MapCanvas's repoKey effect (a new
   * document has no "current view" worth preserving) and the fit button. */
  resize(vw: number, vh: number) {
    // Capture the map element's own CSS-pixel box before the internal viewBox
    // floor below; otherwise a short landscape map is treated as desktop
    // after clamping (docs/UX.md §9, issue #180).
    const wasCompact = compactMap(this.mapBoxW, this.mapBoxH);
    this.invalidateChromeBounds();
    this.mapBoxW = Math.round(vw);
    this.mapBoxH = Math.round(vh);
    const compactChanged = compactMap(this.mapBoxW, this.mapBoxH) !== wasCompact;
    this.cssW = vw;
    this.cssH = vh;
    // The viewBox keeps its 360 x 300 floor, but scales BOTH axes by the
    // same factor to reach it: flooring only the width letterboxed a 320 px
    // phone (a 360-wide viewBox "meet"-fitted into 320 px left bands above
    // and below the map), and put every CSS-px inset (docs/UX.md §3.3) in
    // the wrong place vertically. Same aspect, no bands.
    const floor = Math.max(1, 360 / (vw || 360), 300 / (vh || 300));
    const newVW = vw * floor;
    const newVH = vh * floor;
    // A compact/full transition can happen with the same floored viewBox;
    // repaint so the box-based level of detail takes effect in that case too.
    if (newVW === this.VW && newVH === this.VH && !compactChanged) return;
    const prevVW = this.VW;
    const prevVH = this.VH;
    this.VW = newVW;
    this.VH = newVH;
    if (!this.state) return;
    // Issue #51: a resize can land mid-gesture (the phone URL bar can hide
    // while a finger is still down, mid-drag). Cancel whatever preview/settle
    // work is pending against the OLD viewport before repainting at the new
    // one, the same as fit()'s non-anim path and render() do — otherwise a
    // leftover settle timer could fire a redundant repaint a moment later, or
    // a leftover preview transform could still be mid-flight when draw()
    // below replaces the frame. draw() then re-establishes
    // drawnK/drawnTx/drawnTy from the (k, tx, ty) computed here, so nothing
    // stale is left for a later gestureFrame() to compare against.
    if (!this.gestures.active && !this.wheelActive) this.cancelPendingGestureWork();
    const worldX = (prevVW / 2 - this.tx) / this.k;
    const worldY = (prevVH / 2 - this.ty) / this.k;
    this.k = this.clampK(this.k);
    this.tx = this.VW / 2 - worldX * this.k;
    this.ty = this.VH / 2 - worldY * this.k;
    if (this.gestures.active || this.wheelActive) this.gestureFrame();
    else this.draw();
  }

  render(state: MapRenderState, streamingOnly = false) {
    if (streamingOnly) this.streamedState = state;
    else this.discardStreaming();
    // docs/UX.md §7.1 rule 4: held while a gesture (or its quiet window) is
    // in progress, applied once when it ends -- see renderGate.ts.
    if (!this.renderGate.offer(state)) return;
    if (streamingOnly) this.scheduleStreaming();
    else this.applyRender(state);
  }

  private scheduleStreaming(settling = false) {
    this.streaming.schedule(() => this.flushStreaming(), settling, () => this.prepareStreaming());
  }

  private prepareStreaming(): boolean {
    const state = this.streamedState;
    const previous = this.state?.pieces;
    if (!state?.pieces || !previous || previous.base !== state.pieces.base) return false;
    const next = state.pieces;
    if (previous.districts === next.districts || !compactMap(this.mapBoxW, this.mapBoxH)) return false;
    // Phone zoom traces put district indexing and the SVG paint in one long
    // task. Prepare off the displayed state so hit testing stays in sync
    // with the SVG, then install the prepared indices in the paint frame.
    const indexes = new Map<number, DistrictIndex>();
    for (const d of changedDistricts(previous.districts, next.districts)) {
      const piece = next.districts.get(d);
      if (piece) indexes.set(d, this.indexPiece(state.doc, piece));
    }
    if (!indexes.size) return false;
    this.preparedStreaming = { doc: state.doc, districts: next.districts, indexes };
    return true;
  }

  flushStreaming() {
    const state = this.streamedState;
    if (!state || this.renderGate.held) return;
    const prepared = this.preparedStreaming;
    const indexes = prepared?.doc === state.doc && prepared.districts === state.pieces?.districts
      ? prepared.indexes
      : undefined;
    this.discardStreaming();
    this.applyRender(state, indexes);
  }

  private discardStreaming() {
    this.streaming.cancel();
    this.streamedState = null;
    this.preparedStreaming = null;
  }

  private applyRender(state: MapRenderState, indexes?: ReadonlyMap<number, DistrictIndex>) {
    const previous = this.state;
    if (previous?.doc !== state.doc || previous?.pieces !== state.pieces) {
      if (state.pieces && previous?.pieces?.base === state.pieces.base) {
        this.syncDocumentPieces(state.doc, previous?.pieces, state.pieces, indexes);
      } else {
        this.loadDocument(state.doc, state.pieces);
      }
    }
    this.state = state;
    // Issue #51: a real state change (selection, layer, geo, a route...)
    // gets a settled frame, never a transform -- preview() only ever
    // moves geometry that's still valid for the CURRENT state. Cancel
    // whatever gesture-settling work was pending so it can't fire moments
    // later against a state this paint() has already superseded.
    this.cancelPendingGestureWork();
    if (!this.updateSymbolDetail(previous, state) && !this.updateOverviewSelection(previous, state)) this.draw();
    const pending = this.pendingLensStep;
    if (pending && state.districtSymbols.get(pending.target.district)?.files.includes(pending.target.file)) {
      this.pendingLensStep = null;
      const [k, tx, ty] = pending.camera;
      // Refine the step only while its own camera move stands.
      const still = this.animId != null || (Math.abs(this.k - k) <= 1e-9 * k && Math.abs(this.tx - tx) < 0.5 && Math.abs(this.ty - ty) < 0.5);
      if (still) this.frameLensStep(pending.target, pending.hop);
    }
  }

  // ---------- viewport ----------
  /** The one place mainlandBounds()/worldBounds() are actually called from
   * this class -- fitScale()/fullScale()/frameBounds() below all read off
   * the cached result instead of walking doc.N themselves. See
   * `boundsCache`'s comment for the profile numbers this fixes and the
   * invalidation argument. */
  private bounds() {
    const { doc: document, geo, pieces } = this.state!;
    const doc = pieces?.base ?? document;
    const c = this.boundsCache;
    const frame = this.viewInsets(this.insets.frame);
    const frameKey = `${frame.left},${frame.top},${frame.right},${frame.bottom}`;
    if (c && c.doc === doc && c.geo === geo && c.vw === this.VW && c.vh === this.VH && c.frameKey === frameKey) return c;
    const mainland = mainlandBounds(doc, geo);
    const world = worldBounds(doc, geo);
    const next = {
      doc,
      geo,
      vw: this.VW,
      vh: this.VH,
      frameKey,
      mainland,
      world,
      fit: scaleToFit(mainland, this.VW, this.VH, frame),
      full: scaleToFit(world, this.VW, this.VH, frame),
    };
    this.boundsCache = next;
    return next;
  }
  private fitScale(): number {
    if (!this.state) return 1;
    return this.bounds().fit;
  }
  /** Floor for how far a viewer can zoom OUT, based on the FULL extent
   * (mainland + offshore rings) -- never the default framing. Without this,
   * `clampK`'s `fitScale()*0.5` floor would be a fraction of a view that
   * itself excludes the offshore rings (see `frameBounds`), so scrolling or
   * pinching out could never reach far enough to see an island at all.
   * Unconnected files now live in the footer list. */
  private fullScale(): number {
    if (!this.state) return 1;
    return this.bounds().full;
  }
  /** The box the default view and the "fit" control frame: mainland only
   * (issue #34) -- see `mainlandBounds`'s doc comment in geometry.ts for why
   * framing the full extent by default would bury the actual map (n8n:
   * mainland is 27.2% of the full extent) under its own offshore rings. */
  private frameBounds() {
    if (!this.state) return [0, 0, 1, 1] as [number, number, number, number];
    return this.bounds().mainland;
  }
  /** `state` is for MapCanvas's repoKey effect only: on a repo change it has
   * to fit the NEW document, but frameBounds()/draw() both read `this.state`,
   * and `this.state` is only otherwise updated by render() -- which paints.
   * Setting it here, inline with the one paint fit() already does, is what
   * makes "reset derived indices and fit before the first paint of the new
   * document" (see that effect's comment) actually true, rather than the
   * effect's OWN fit() call framing whatever document `this.state` still
   * held from the PREVIOUS repo (React runs a component's layout effects in
   * declaration order within a commit, so the later state-render effect
   * hasn't updated `this.state` yet when this one runs) -- painted over a
   * beat later by that state-render effect's own render(), which doesn't
   * refit, leaving the NEW document's geometry drawn at the OLD document's
   * transform. A prior version of this bug shipped invisibly: the
   * ResizeObserver effect this fix (fix/keep-view-on-select) stopped
   * re-subscribing on every prop change used to deliver a spurious extra
   * resize()-then-fit() shortly after, which re-fit against the by-then-
   * current `this.state` and papered over it. Every other caller passes no
   * `state` and gets exactly today's behaviour. */
  fit(anim: boolean, state?: MapRenderState) {
    if (state) {
      this.discardStreaming();
      this.state = state;
      this.renderGate.drop();
    }
    const b = this.frameBounds();
    // docs/UX.md §3.3: into the CURRENT safe rect (the sheet at its current
    // height). On desktop, and on a phone at Peek, safe === frame and this
    // scale is exactly fitScale().
    const safe = this.viewInsets(this.insets.safe);
    const [left, , right] = fitViewport(this.VW, this.VH, safe);
    const s = scaleToFit(b, this.VW, this.VH, safe);
    const nx = left + ((right - left) - (b[2] - b[0]) * s) / 2 - b[0] * s;
    const ny = fitCentreY(this.VW, this.VH, (b[3] - b[1]) * s, safe) - ((b[1] + b[3]) / 2) * s;
    if (anim) this.glide(s, nx, ny, 520, true);
    else {
      this.cancelCameraMotion();
      this.k = s;
      this.tx = nx;
      this.ty = ny;
      this.finishOverviewFit();
      if (!this.gestures.active && !this.releaseRenders()) this.draw();
    }
  }

  private isOverviewTarget(k: number): boolean {
    const target = this.renderGate.latest ?? this.state;
    return !!target && k / this.fitScale() <= 1.2 && target.sel == null && target.selD == null &&
      !target.route && !target.folderFiles && !target.lens && !target.lensComparison &&
      !target.impactDistricts?.length && !target.impactFiles?.length;
  }

  private resetOverviewRequests() {
    this.symFilesAsked.clear();
    this.symFullAsked.clear();
    this.symbolCardOrder = [];
    this.centerDistrict = null;
    this.centerSettled = false;
    this.lastDistrictViewport = undefined;
    this.lastDistrictCamera = undefined;
  }

  private finishOverviewFit(k = this.k) {
    if (!this.isOverviewTarget(k)) return;
    this.resetOverviewRequests();
    terminateJsonWorker();
    // draw() emits the settled overview viewport.
  }

  private glide(nk: number, ntx: number, nty: number, ms = 520, fitting = false) {
    const k0 = this.k;
    const x0 = this.tx;
    const y0 = this.ty;
    const t0 = performance.now();
    const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.cancelCameraMotion();
    const zoomingOut = k0 / nk > 1.2;
    const overview = (fitting || zoomingOut) && this.isOverviewTarget(nk);
    const hideDetail = zoomingOut && nk / this.fitScale() <= 1.2;
    if (reduce) {
      this.k = nk;
      this.tx = ntx;
      this.ty = nty;
      if (overview) this.finishOverviewFit();
      if (!this.gestures.active && !this.releaseRenders("immediate")) this.draw();
      return;
    }
    if (this.quietTimer != null) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    this.holdRenders();
    const releaseDetail = overview && zoomingOut;
    this.overviewGlide = releaseDetail ? "released" : hideDetail ? "hidden" : null;
    if (hideDetail) this.detailLayer?.setAttribute("display", "none");
    if (releaseDetail) {
      this.gSymRefs = null;
      if (this.HOVER) this.clearHover();
      if (this.gRoadsFade) this.gRoadsFade.style.opacity = "";
      this.clearOverviewDistrictHighlight();
      if (this.detailLayer) this.detailLayer.textContent = "";
      this.keyElements.clear();
      this.keyElementsDirty = this.HOVER;
      this.paintedSymbolDetail = null;
      this.finishOverviewFit(nk);
      this.reportGlideViewport(nk, ntx, nty);
    }
    const step = (now: number) => {
      const u = Math.min(1, (now - t0) / ms);
      const e = ease(u);
      this.k = k0 + (nk - k0) * e;
      this.tx = x0 + (ntx - x0) * e;
      this.ty = y0 + (nty - y0) * e;
      if (u < 1) {
        // Issue #51: glide()'s intermediate frames use the same transform
        // as drag and pinch, with one paint at the final camera position.
        if (this.HOVER) this.clearHover();
        this.applyPreview();
        this.animId = requestAnimationFrame(step);
      } else {
        // Animation complete: always a real paint(), not a transform left
        // to the settle timer, so the view is exactly right the instant the
        // glide visibly stops rather than up to SETTLE_MS later.
        this.animId = null;
        this.overviewGlide = null;
        if (overview) this.finishOverviewFit();
        this.cancelPendingGestureWork();
        if (!this.gestures.active && !this.wheelActive && !this.releaseRenders("immediate")) this.draw();
      }
    };
    this.animId = requestAnimationFrame(step);
  }
  /** Issue #82 A1 ("selecting never moves the map"): the pan-only
   * counterpart to the old flyTo/flyToDetail, which used to zoom in on
   * every sidebar pick, search result and deep link. Keeps k fixed always;
   * translates only far enough to bring `(wx, wy)` back inside the safe
   * content rect (fitViewport -- the same rect fit() itself frames into),
   * and does NOTHING at all if the point is already there. That "already
   * visible -> no-op" case is what makes it safe to call unconditionally
   * from every selection path, including a plain map tap (the tapped
   * target is by definition already on screen) -- there is no separate
   * "fly" flag to thread through callers any more. `anim=false` is for the
   * very first paint of a fresh deep link (MapCanvas's repoKey effect),
   * where fit() itself does not animate either; every user-triggered call
   * (sidebar, search, breadcrumb) keeps the default glide. */
  private panToPoint(wx: number, wy: number, anim = true) {
    if (!this.state) return;
    const [left, top, right, bottom] = fitViewport(this.VW, this.VH, this.viewInsets(this.insets.safe));
    const x = this.X(wx);
    const y = this.Y(wy);
    if (x >= left && x <= right && y >= top && y <= bottom) return;
    const [cx, cy] = this.moveCentre();
    const nx = cx - wx * this.k;
    const ny = cy - wy * this.k;
    if (anim) this.glide(this.k, nx, ny);
    else {
      this.cancelCameraMotion();
      this.tx = nx;
      this.ty = ny;
      if (!this.gestures.active && !this.releaseRenders()) this.draw();
    }
  }
  /** Pan-only selection of a file (or, since the map stops at the file, a
   * symbol within one -- there is no deeper "room zoom" any more, see
   * #82 A1 scope item 1: "Symbol search gets the same treatment"). */
  panTo(i: number, anim = true) {
    if (!this.state) return;
    const p = this.anchor(i);
    this.panToPoint(p[0], p[1], anim);
  }
  /** Pan-only selection of a district, for the sidebar row and a `?d=` deep
   * link -- zoomDistrict() below is kept for the one thing that's still
   * allowed to zoom, the explicit ⤢ button. */
  panToDistrict(d: number, anim = true) {
    if (!this.state) return;
    const district = this.state.doc.districts[d];
    if (!district) return;
    let c = this.state.geo !== "t" ? district.c : tmCentre(this.state.doc, d);
    if (!Number.isFinite(c[0]) || !Number.isFinite(c[1])) c = district.c;
    this.panToPoint(c[0], c[1], anim);
  }
  /** Frame every visible district in a Package overview group into the real
   * safe rectangle. Unconnected districts have no geometry and are skipped. */
  frameDistricts(districts: readonly number[]) {
    if (!this.state || districts.length === 0) return;
    const { doc, geo } = this.state;
    const wanted = new Set(districts);
    const bounds: [number, number, number, number] = [1e9, 1e9, -1e9, -1e9];
    const put = (x: number, y: number) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      bounds[0] = Math.min(bounds[0], x);
      bounds[1] = Math.min(bounds[1], y);
      bounds[2] = Math.max(bounds[2], x);
      bounds[3] = Math.max(bounds[3], y);
    };
    if (geo === "t") {
      for (let file = 0; file < doc.N.length; file++) {
        if (!doc.N[file]) continue;
        if (!wanted.has(D_(doc, file))) continue;
        const [x, y, w, h] = RECT(doc, file);
        put(x, y);
        put(x + w, y + h);
      }
    } else {
      for (const id of wanted) {
        for (const polygon of doc.districts[String(id)]?.blob ?? []) {
          for (const [x, y] of polygon) put(x, y);
        }
      }
    }
    if (bounds[2] < bounds[0] || bounds[3] < bounds[1]) return;
    const safe = this.viewInsets(this.insets.safe);
    const [left, top, right, bottom] = fitViewport(this.VW, this.VH, safe);
    const scale = this.clampK(scaleToFit(bounds, this.VW, this.VH, safe));
    const nx = (left + right - (bounds[2] - bounds[0]) * scale) / 2 - bounds[0] * scale;
    const ny = (top + bottom - (bounds[3] - bounds[1]) * scale) / 2 - bounds[1] * scale;
    this.glide(scale, nx, ny);
  }
  /** Hover or keyboard focus linked to a chrome index row; district paths
   * receive the existing `.hovered` treatment and other district paths dim. */
  highlightDistricts(districts: readonly number[] | null) {
    this.overviewDistricts = districts?.length ? new Set(districts) : null;
    this.applyOverviewDistrictHighlight();
  }
  zoomDistrict(d: number) {
    if (!this.state) return;
    const district = this.state.doc.districts[d];
    let c = this.state.geo !== "t" ? district.c : tmCentre(this.state.doc, d);
    // tmCentre folds min/max over every N row whose district matches `d`; a
    // district with no member row would leave its accumulator at the
    // untouched +-1e9 sentinel, averaging to a wrong-but-finite (0,0) --
    // not NaN, but just as useless a place to fly to. Empirically
    // unreachable today (every id `compact()` emits already carries >=1
    // file, mainland or not, per geometry.rs), guarded anyway: `district.c`
    // is always a valid, finite coordinate either way -- mainland's own
    // centroid, or an island's ring position
    // (geometry.rs::relocate_offshore) -- so it's a correct fallback for a
    // literal NaN too, if that invariant is ever violated from elsewhere.
    if (!Number.isFinite(c[0]) || !Number.isFinite(c[1])) c = district.c;
    const compact = compactMap(this.mapBoxW, this.mapBoxH);
    const nk = this.fitScale() * (compact ? 2.2 : 2.6);
    const [cx, cy] = this.moveCentre();
    this.glide(nk, cx - c[0] * nk, cy - c[1] * nk);
  }
  /** docs/UX.md §3.3: the point a programmatic move centres on -- the safe
   * rect's centre on a phone (above the sheet, left of the control column),
   * the viewport's centre on desktop, as before. */
  private moveCentre(): [number, number] {
    if (!this.insets.centreInSafe) return [this.VW / 2, this.VH / 2];
    const [left, top, right, bottom] = fitViewport(this.VW, this.VH, this.viewInsets(this.insets.safe));
    return [(left + right) / 2, (top + bottom) / 2];
  }
  /** CSS-pixel insets in viewBox units (see cssW's comment). */
  private viewInsets(i: Insets): Insets {
    const sx = this.VW / (this.cssW || this.VW);
    const sy = this.VH / (this.cssH || this.VH);
    return { left: i.left * sx, top: i.top * sy, right: i.right * sx, bottom: i.bottom * sy };
  }
  invalidateChromeBounds() {
    this.svgRect = null;
    this.reservedChromeBoxes = null;
  }

  /** The visible floating controls and panels in viewBox coordinates. */
  private chromeBoxes(): Array<[number, number, number, number]> {
    if (this.reservedChromeBoxes) return this.reservedChromeBoxes;
    const map = this.svgRect ??= this.surface.getBoundingClientRect();
    const sx = this.VW / (map.width || 1);
    const sy = this.VH / (map.height || 1);
    const selectors = [
      "[data-command-bar]",
      "[data-desktop-actions]",
      "[data-desktop-panel]",
      "[data-panel-tab]",
      "[data-desktop-legend]",
      "[data-map-controls]",
      "[data-search-pill]",
      "[data-control-column]",
      "[data-phone-sheet]",
      "[data-side-sheet]",
    ].join(",");
    const boxes: Array<[number, number, number, number]> = [];
    const moving: Animation[] = [];
    this.svg.ownerDocument.querySelectorAll<HTMLElement>(selectors).forEach((chrome) => {
      const style = window.getComputedStyle(chrome);
      if (style.display === "none" || style.visibility === "hidden" || chrome.getAttribute("aria-hidden") === "true") return;
      const r = chrome.getBoundingClientRect();
      // A phone sheet moves by a 300 ms `transform` transition, and its
      // rect reads as the position the transition STARTS from. That is not
      // where the sheet will sit, so a repaint is owed once it has settled.
      if (typeof chrome.getAnimations === "function") {
        for (const animation of chrome.getAnimations()) {
          if (animation.playState === "running" && Number.isFinite(animation.effect?.getComputedTiming().endTime)) moving.push(animation);
        }
      }
      if (r.width <= 0 || r.height <= 0 || r.right <= map.left || r.left >= map.right || r.bottom <= map.top || r.top >= map.bottom) return;
      boxes.push([(r.left - map.left) * sx, (r.top - map.top) * sy, r.width * sx, r.height * sy]);
    });
    if (moving.length) this.repaintWhenChromeSettles(moving);
    this.reservedChromeBoxes = boxes;
    return boxes;
  }
  private chromeSettlePending = false;
  /** Refresh placement against the resting boxes once the chrome settles. */
  private repaintWhenChromeSettles(animations: Animation[]) {
    if (this.chromeSettlePending) return;
    this.chromeSettlePending = true;
    void Promise.allSettled(animations.map((a) => a.finished)).then(() => {
      this.chromeSettlePending = false;
      this.invalidateChromeBounds();
      if (this.state && this.svg.isConnected && !this.gestures.active && !this.wheelActive && this.animId == null &&
          !this.updatePaintedSymbolDetail()) this.draw();
    });
  }
  /** docs/UX.md §3.3: the chrome's real extent, from MapCanvas. A new
   * `frame` (a resize, a safe-area change) moves the level-of-detail
   * reference, so the map repaints at the same camera; a new `safe` alone
   * (the sheet changed detent) changes nothing on screen -- it only
   * reframes the NEXT programmatic move. Never moves the camera itself. */
  setInsets(next: FrameInsets) {
    this.invalidateChromeBounds();
    const same = (a: Insets, b: Insets) => a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
    const frameChanged = !same(next.frame, this.insets.frame);
    this.insets = next;
    if (frameChanged && this.state && !this.gestures.active && !this.wheelActive && this.animId == null) {
      this.cancelPendingGestureWork();
      this.k = this.clampK(this.k);
      this.draw();
    }
  }
  /** docs/UX.md §4.7: see `directFileTaps`. */
  setDirectFileTaps(on: boolean) {
    this.directFileTaps = on;
  }
  private clampK(v: number) {
    // The lower bound is whichever scale is smaller, so a viewer can always
    // zoom out far enough to see all drawable districts, including islands,
    // even though the default view only frames mainland. Unconnected files
    // are listed off-map. On a pre-#34 fixture (no `class`
    // anywhere) mainland IS the full extent, so fullScale() === fitScale()
    // and this is exactly today's `fitScale() * 0.5` floor.
    const lo = Math.min(this.fitScale() * 0.5, this.fullScale());
    return Math.max(lo, Math.min(this.fitScale() * 40, v));
  }
  zoomBy(f: number) {
    const [cx, cy] = this.moveCentre();
    this.zoomAbout(f, cx, cy);
  }
  /** Zooms by `f`, keeping the SVG-space point (x, y) fixed on screen: the
   * zoom buttons use the viewport centre, a double-tap its own tap point
   * (docs/UX.md §7.1 rule 2; the old double-tap zoomed about the centre). */
  private zoomAbout(f: number, x: number, y: number) {
    const nk = this.clampK(this.k * f);
    this.glide(nk, x - (x - this.tx) * (nk / this.k), y - (y - this.ty) * (nk / this.k), 240);
  }

  private px(i: number): [number, number] {
    if (!this.state) return [0, 0];
    return pxOf(this.state.doc, this.state.geo, i);
  }
  /** B4 scope item 3: the one accessor every DRAWING anchor uses --
   * file import lines, hover previews, selection links, blast-radius lines,
   * route lines, hub rings, file labels and panTo all call this
   * instead of `px()` directly, so none of them can quietly keep reading
   * `N`'s layout site once a document carries `footprint_centroids`. See
   * geometry.ts's `fileXY` for the actual fallback rule. */
  private anchor(i: number): [number, number] {
    if (!this.state) return [0, 0];
    return fileXY(this.state.doc, this.state.geo, i);
  }
  private X(v: number) {
    return v * this.k + this.tx;
  }
  private Y(v: number) {
    return v * this.k + this.ty;
  }
  private S(v: number) {
    return v * this.k;
  }
  private tint(i: number): string {
    const { doc, layer, packageGrouping } = this.state!;
    if (layer === "d") return districtColor(doc, D_(doc, i));
    if (layer === "c") return ramp(Math.min(1, CH(doc, i) / (this.maxCh || 1)));
    if (layer === "x") return ramp(Math.min(1, CX_(doc, i) / (this.maxCx || 1)));
    return packageGrouping.fileColors[i];
  }
  /** Lenses only project saved targets through the current camera. No layout,
   * seed, document mutation, fit or camera operation belongs in these passes. */
  private drawLensAreas(g: SVGGElement) {
    const { doc, lens } = this.state!;
    if (!lens) return;
    lens.areas.forEach((area, index) => {
      const districts = new Set(area.members.map(member => member.target.district));
      for (const district of districts) for (const poly of doc.districts[String(district)]?.blob ?? []) {
        g.appendChild(el("path", {
          d: "M" + poly.map(q => `${this.X(q[0])} ${this.Y(q[1])}`).join("L") + "Z",
          fill: `var(--lens-${area.color})`, "fill-opacity": 0.22,
          stroke: `var(--lens-${area.color})`, "stroke-width": 2,
          "stroke-dasharray": index % 2 ? "6 3" : "none",
          "pointer-events": "none", "data-lens-area": area.label,
        }));
      }
    });
  }

  private lensPoint(target: LensTarget, detail: boolean): [number, number] {
    const { doc } = this.state!;
    if (detail) {
      if (target.symbol) {
        const raw = this.state!.districtSymbols.get(target.district);
        const local = raw?.symbols.findIndex(row => row[0] === target.file && (row[1] === target.symbol!.name || target.symbol!.name.endsWith(`.${row[1]}`)) && row[3] === target.symbol!.start) ?? -1;
        const global = raw && local >= 0 ? raw.symbol_indices[local] : undefined;
        const anchor = global == null ? undefined : this.symScreenAnchor.get(global);
        if (anchor) return anchor;
      }
      const p = this.anchor(target.file);
      return [this.X(p[0]), this.Y(p[1])];
    }
    const [x0, y0, x1, y1] = blobBox(doc.districts[String(target.district)].blob);
    return [this.X((x0 + x1) / 2), this.Y((y0 + y1) / 2)];
  }

  private lensTargetVisible(target: LensTarget, zf: number): boolean {
    // No selected-file escape hatch for a lens: overview stays district-only.
    const side = this.fileFootprintSide.get(target.file);
    if (zf <= 1 || side == null || !fileCrossesSymbolGate(side, this.k, false)) return false;
    if (!target.symbol) return true;
    const raw = this.state!.districtSymbols.get(target.district);
    const local = raw?.symbols.findIndex(row => row[0] === target.file && (row[1] === target.symbol!.name || target.symbol!.name.endsWith(`.${row[1]}`)) && row[3] === target.symbol!.start) ?? -1;
    if (!raw || local < 0 || !this.symVisible.has(raw.symbol_indices[local])) return false;
    // The ordinary selection can expand its ancestors below 110px. A lens
    // does not inherit that exception: every containing card must qualify.
    const decoded = this.symDecodedByDistrict.get(target.district);
    if (!decoded) return false;
    for (const ancestor of ancestorsOf(decoded, local)) {
      const rings = decoded.cardContours(ancestor);
      if (!rings?.length) return false;
      const [x0, y0, x1, y1] = ringBounds(rings[0]);
      if (Math.min(Math.abs(x1 - x0), Math.abs(y1 - y0)) * this.k < 110) return false;
    }
    return true;
  }

  /** Issue #248: frame one lens walkthrough step -- the stop, and when it
   * fits, the hop arriving at it (`hop`: the previous stop and any computed
   * route files). Called only on an explicit step, never on lens selection.
   * It never bypasses a gate: the zoom rises to the lowest k at which the
   * stop passes lensTargetVisible's geometric gates (40 px file footprint,
   * 110 px short side for every containing class card), and is kept where it
   * already is when the stop passes there. A symbol stop whose district
   * symbols have not arrived is framed on its file now and refined once,
   * when they do, unless the camera has moved since. */
  frameLensStep(target: LensTarget, hop: readonly LensTarget[], anim = true) {
    if (!this.state) return;
    this.pendingLensStep = null;
    const geometry = this.lensStepGeometry(target);
    const fs = this.fitScale();
    // Overview (zf <= 1) is district-only; any stop needs a zoom beyond it.
    let gate = fs;
    const side = this.fileFootprintSide.get(target.file);
    if (side != null && side > 0) gate = Math.max(gate, 40 / side);
    for (const side of geometry.sides) if (side > 0) gate = Math.max(gate, 110 / side);
    // A small margin keeps rounding from leaving the stop exactly on its gate.
    gate *= 1.04;
    const safe = this.viewInsets(this.insets.safe);
    const [left, top, right, bottom] = fitViewport(this.VW, this.VH, safe);
    const bounds: [number, number, number, number] = [geometry.point[0], geometry.point[1], geometry.point[0], geometry.point[1]];
    for (const end of hop) {
      const [x, y] = this.lensStepGeometry(end).point;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      bounds[0] = Math.min(bounds[0], x); bounds[1] = Math.min(bounds[1], y);
      bounds[2] = Math.max(bounds[2], x); bounds[3] = Math.max(bounds[3], y);
    }
    const spread = bounds[2] > bounds[0] || bounds[3] > bounds[1];
    // Frame the hop at 80% of the safe rectangle so its ends are not on the edge.
    const hopFit = spread ? 0.8 * Math.min((right - left) / Math.max(bounds[2] - bounds[0], 1e-9), (bottom - top) / Math.max(bounds[3] - bounds[1], 1e-9)) : Infinity;
    const nk = this.clampK(Math.max(gate, Math.min(this.k, hopFit)));
    const fitsHop = spread && nk <= hopFit / 0.8;
    const [cx, cy] = fitsHop ? [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2] : geometry.point;
    const nx = (left + right) / 2 - cx * nk;
    const ny = (top + bottom) / 2 - cy * nk;
    if (geometry.pending) this.pendingLensStep = { target, hop, camera: [nk, nx, ny] };
    if (anim) this.glide(nk, nx, ny);
    else {
      this.cancelCameraMotion();
      this.k = nk; this.tx = nx; this.ty = ny;
      if (!this.gestures.active && !this.releaseRenders()) this.draw();
    }
  }

  /** World point and containing class-card short sides of a lens target. */
  private lensStepGeometry(target: LensTarget): { point: [number, number]; sides: number[]; pending: boolean } {
    const file = this.anchor(target.file);
    if (!target.symbol) return { point: file, sides: [], pending: false };
    const raw = this.state!.districtSymbols.get(target.district);
    if (!raw || !raw.files.includes(target.file)) return { point: file, sides: [], pending: true };
    const decoded = decodeDistrictSymbols(raw);
    const local = raw.symbols.findIndex(row => row[0] === target.file && (row[1] === target.symbol!.name || target.symbol!.name.endsWith(`.${row[1]}`)) && row[3] === target.symbol!.start);
    const rings = local >= 0 ? decoded.cardContours(local) : null;
    if (!rings?.length) return { point: file, sides: [], pending: false };
    const [x0, y0, x1, y1] = ringBounds(rings[0]);
    const sides = ancestorsOf(decoded, local).map(ancestor => {
      const ring = decoded.cardContours(ancestor)?.[0];
      if (!ring) return 0;
      const [a0, b0, a1, b1] = ringBounds(ring);
      return Math.min(Math.abs(a1 - a0), Math.abs(b1 - b0));
    });
    return { point: [(x0 + x1) / 2, (y0 + y1) / 2], sides, pending: false };
  }

  private drawLens(g: SVGGElement, zf: number, districtLabels: SVGGElement) {
    const { doc, lens } = this.state!;
    if (!lens) return;
    const overlay = el("g", { "data-lens-overlay": "", "data-lens-zoom": zf });
    const markers = el("g", { "data-lens-markers": "" });
    g.appendChild(overlay);
    lens.paths.forEach((path, pathIndex) => {
      path.hops.forEach((hop, hopIndex) => {
        if (!hop.resolved) return; // The full unresolved report stays in React.
        const from = path.stops[hop.from]?.target, to = path.stops[hop.to]?.target;
        if (!from || !to) return;
        const files = hop.source === "declared" ? [from.file, to.file] : hop.via.map(file => doc.F.indexOf(file));
        // Each point takes its own LOD, and endpoints use the stop target, so
        // a route ends on its drawn stop marker. A whole-hop LOD switch sent
        // lines to district centres while one visible stop sat on its file.
        const points = files.map((file, i): [number, number] => {
          const target = i === 0 ? from : i === files.length - 1 ? to : { ...from, file, district: D_(doc, file), symbol: null };
          return this.lensPoint(target, this.lensTargetVisible(target, zf));
        });
        // Consecutive files within one district collapse at overview. A small
        // loop keeps an intra-district declared hop available to tap there.
        const unique = points.filter((point, i) => i === 0 || point[0] !== points[i - 1][0] || point[1] !== points[i - 1][1]);
        const [x, y] = unique[0];
        // Different fixed bends keep an out-and-back path's computed and
        // declared hops independently visible and tappable at district LOD.
        const d = unique.length === 1
          ? `M${x} ${y}c-28 -32 28 -32 0 0`
          : "M" + unique[0].join(" ") + unique.slice(1).map((point, index) => {
              const previous = unique[index];
              const dx = point[0] - previous[0], dy = point[1] - previous[1];
              const length = Math.hypot(dx, dy);
              // Issue #348: the extra bend cycles through six 8 px steps. When
              // it grew with the index, semon's 108-stop debt cycle path bent
              // its last hop 30 + 106 * 8 = 878 px off the chord.
              const bend = (hop.source === "declared" ? 30 : 14) + ((hopIndex + pathIndex) % 6) * 8;
              return `Q${(previous[0] + point[0]) / 2 - dy / length * bend} ${(previous[1] + point[1]) / 2 + dx / length * bend} ${point.join(" ")}`;
            }).join("");
        const key = `lh:${pathIndex}:${hopIndex}`;
        const stroke = hop.source === "declared" ? "var(--lens-declared)" : "var(--lens-computed)";
        overlay.appendChild(el("path", { d, fill: "none", stroke: "var(--canvas)", "stroke-width": 6, "pointer-events": "none" }));
        overlay.appendChild(el("path", { d, fill: "none", stroke, "stroke-width": 2.5, "stroke-linecap": "round", "stroke-linejoin": "round", "stroke-dasharray": hop.source === "declared" ? "7 5" : "none", "pointer-events": "none", "data-lens-hop": hop.source, "data-k": key }));
        overlay.appendChild(el("path", { d, fill: "none", stroke: "transparent", "stroke-width": 16, "pointer-events": "stroke", "data-k": key, "data-lens-hop-hit": hop.source }));
      });
      path.stops.forEach((stop, index) => {
        if (!stop.target || !this.lensTargetVisible(stop.target, zf)) return;
        const [x, y] = this.lensPoint(stop.target, true);
        const mark = el("g", { "data-k": `ls:${pathIndex}:${index}`, "data-lens-stop": stop.spec });
        mark.appendChild(el("circle", { cx: x, cy: y, r: 13, fill: "var(--chrome)", stroke: "var(--lens-computed)", "stroke-width": 2, "pointer-events": "all" }));
        const text = el("text", { x, y: y + 4, "text-anchor": "middle", "font-size": 12, fill: "var(--on)", "pointer-events": "none" });
        text.textContent = String(index + 1); mark.appendChild(text); markers.appendChild(mark);
      });
    });
    lens.notes.forEach((note, index) => {
      if (zf <= 1) return;
      const district = note.district;
      if (note.target ? !this.lensTargetVisible(note.target, zf) : district == null) return;
      const target = note.target ?? { file: 0, path: "", district: district!, symbol: null };
      const [x, y] = this.lensPoint(target, !!note.target);
      const mark = el("g", { "data-k": `ln:${index}`, "data-lens-note": note.anchor });
      mark.appendChild(el("rect", { x: x + 16, y: y - 12, width: 24, height: 24, rx: 5, fill: "var(--chrome)", stroke: "var(--dim)", "pointer-events": "all" }));
      const text = el("text", { x: x + 28, y: y + 4, "text-anchor": "middle", "font-size": 12, fill: "var(--on)", "pointer-events": "none" });
      text.textContent = "N"; mark.appendChild(text); markers.appendChild(mark);
    });
    // Names mask route strokes, while stop/note controls remain tappable.
    g.appendChild(districtLabels);
    g.appendChild(markers);
  }

  private drawLensComparison(g: SVGGElement, zf: number, districtLabels: SVGGElement) {
    const { doc, lensComparison } = this.state!;
    if (!lensComparison) return;
    const overlay = el("g", { "data-lens-comparison-overlay": "" });
    const markers = el("g", { "data-lens-comparison-markers": "" });
    g.appendChild(overlay);
    const marks = { added: ["+", "none", "var(--lens-teal)"], removed: ["−", "8 5", "var(--lens-orange)"], broken: ["×", "2 5", "var(--lens-orange)"], renamed: ["↗", "10 3 2 3", "var(--lens-blue)"], moved: ["↔", "5 3", "var(--lens-blue)"], shared: ["=", "none", "var(--dim)"] } as const;
    const paintedAreas = new Set<string>();
    const districtStatuses = new Map<number, Set<string>>();
    const ordered = lensComparison.changes.map((change, changeIndex) => ({ change, changeIndex })).sort((a, b) => Number(a.change.status !== "shared") - Number(b.change.status !== "shared"));
    ordered.forEach(({ change, changeIndex }) => {
      const [symbol, dash, stroke] = marks[change.status];
      const opacity = change.status === "shared" ? 0.22 : 1;
      if (change.status !== "shared") for (const district of change.districts) {
        const statuses = districtStatuses.get(district) ?? new Set<string>();
        statuses.add(change.status);
        districtStatuses.set(district, statuses);
      }
      const title = `${change.status} ${change.kind} · ${change.label}: ${change.before.join(" → ")} → ${change.after.join(" → ")}`;
      const put = (node: SVGElement) => { node.setAttribute("opacity", String(opacity)); const tip = el("title"); tip.textContent = title; node.appendChild(tip); (change.kind === "stop" ? markers : overlay).appendChild(node); };
      if (change.kind === "area") {
        for (const district of change.districts) {
          const areaKey = `${district}:${change.status}`;
          if (paintedAreas.has(areaKey)) continue;
          paintedAreas.add(areaKey);
          for (const poly of doc.districts[String(district)]?.blob ?? []) put(el("path", { d: "M" + poly.map(q => `${this.X(q[0])} ${this.Y(q[1])}`).join("L") + "Z", fill: stroke, "fill-opacity": change.status === "shared" ? 0.04 : 0.1, stroke, "stroke-width": 2, "stroke-dasharray": dash, "pointer-events": "none", "data-lens-change": change.status }));
        }
      } else if (change.kind === "hop") {
        // Per-endpoint LOD, as in drawLens: a visible stop marker is the line's end.
        const points = change.targets.length >= 2 ? change.targets.slice(0,2).map(target => this.lensPoint(target, this.lensTargetVisible(target, zf))) : change.districts.map(district => this.lensPoint({ file: 0, path: "", symbol: null, district }, false));
        if (points.length < 1) return;
        const [x,y] = points[0], [a,b] = points[1] ?? points[0];
        const d = x === a && y === b ? `M${x} ${y}c-30 -36 30 -36 0 0` : `M${x} ${y}Q${(x+a)/2+22} ${(y+b)/2-22} ${a} ${b}`;
        put(el("path", { d, fill: "none", stroke: "var(--canvas)", "stroke-width": 6, "pointer-events": "none" }));
        put(el("path", { d, fill: "none", stroke, "stroke-width": 2.5, "stroke-dasharray": dash, "pointer-events": "none", "data-lens-change": change.status }));
      } else {
        change.targets.forEach((target, targetIndex) => {
          if (!this.lensTargetVisible(target, zf)) return;
          const [x,y] = this.lensPoint(target, true);
          const mark = el("g", { "data-k": `lc:${changeIndex}:${targetIndex}`, "data-lens-change": change.status, "data-lens-comparison-stop": target.path });
          mark.appendChild(el("circle", { cx:x, cy:y, r:13, fill:"var(--chrome)", stroke, "stroke-width":2, "stroke-dasharray":dash, "pointer-events":"all" }));
          const label = el("text", { x, y:y+4, "text-anchor":"middle", "font-size":12, fill:"var(--on)", "pointer-events":"none" }); label.textContent = symbol; mark.appendChild(label); put(mark);
        });
      }
    });
    g.appendChild(districtLabels);
    // At overview these are district status badges, never file symbols. Keep
    // every status visible even when several kinds changed in one district.
    // Badges sit on the district point where overview hop lines end.
    for (const [district, statuses] of districtStatuses) {
      const [x, y] = this.lensPoint({ file: 0, path: "", symbol: null, district }, false);
      const entries = [...statuses].sort() as (keyof typeof marks)[];
      const badge = el("g", { "data-lens-district-status": district, "pointer-events": "none" });
      entries.forEach((status, index) => {
        const [symbol, , stroke] = marks[status];
        const bx = x + (index - (entries.length - 1) / 2) * 22;
        badge.appendChild(el("circle", { cx: bx, cy: y, r: 10, fill: "var(--chrome)", stroke, "stroke-width": 2 }));
        const text = el("text", { x: bx, y: y + 4, "text-anchor": "middle", "font-size": 13, fill: "var(--on)" });
        text.textContent = symbol;
        badge.appendChild(text);
      });
      markers.appendChild(badge);
    }
    g.appendChild(markers);
  }

  // ---------- draw ----------
  // Issue #51: performance.mark/measure around paint(), so
  // web/scripts/perf-bench.mjs can read draw() cost straight off the
  // Performance timeline via performance.getEntriesByName("tolmap:draw").
  // Gated behind window.__TOLMAP_PERF__ (set by the bench via
  // page.addInitScript, before any app code runs): the User Timing buffer
  // has no eviction, so leaving this unconditional would leak one
  // "tolmap:draw" measure per frame for the life of a real session -- a
  // slow, silent memory leak in every visitor's tab for a number only the
  // bench ever reads.
  private drawMeasures = 0;
  private draw() {
    if (!window.__TOLMAP_PERF__) {
      this.paint();
      return;
    }
    const start = performance.now();
    this.paint();
    // The bench slices this timeline by index between snapshots. The cap
    // leaves room for a full run without retaining timing data indefinitely.
    if (this.drawMeasures === 1024) {
      performance.clearMeasures("tolmap:draw");
      this.drawMeasures = 0;
    }
    performance.measure("tolmap:draw", { start, duration: performance.now() - start });
    this.drawMeasures++;
  }

  private paint() {
    const state = this.state;
    const svg = this.svg;
    if (!state) return;
    this.overviewFastSelected = false;
    this.paintedSymbolDetail = null;
    const { doc, geo, layer, sel, selSym, selD, selHSym, route, folderFiles, folderOnlyIslands } = state;
    const profile = layoutProfile(this.mapBoxW, this.mapBoxH);
    const desktopLabels = hasDesktopMapLabels(profile);
    this.clearPreview();
    const reserveMarkers = true;
    const reservedChromeBoxes = this.chromeBoxes();
    const viewBox = `0 0 ${this.VW} ${this.VH}`;
    if (svg.getAttribute("viewBox") !== viewBox) svg.setAttribute("viewBox", viewBox);
    svg.textContent = "";
    const g = el("g");
    svg.appendChild(g);
    // Issue #51: remember exactly what this paint() drew at, so a later
    // gesture frame can move the SVG with a transform (preview()) using the
    // geometry baked into the DOM at this camera position.
    this.drawnK = this.k;
    this.drawnTx = this.tx;
    this.drawnTy = this.ty;
    // Hoisted once for the whole paint(), not re-read per ring()/dot call --
    // #64 already made fitScale() itself O(1) (boundsCache), but there's
    // still no reason for a ring per selection neighbour (up to
    // LINK_PREVIEW_MAX of them), or the per-file dot-radius loop below, to
    // each re-call it when one value serves the whole frame.
    const fs = this.fitScale();
    const zf0 = this.k / fs;
    const outlinesOnly = this.outlinesOnly(zf0);
    // Issue #63: the zoom-out anchor for islandFadeOpacity's V curve -- see
    // that method's own comment. `fullScale()` is bounds()-cached the same
    // way `fitScale()` is (issue #64), so this is one more O(1) division,
    // not a re-walk of the document.
    const islandFadeFloorZf = this.fullScale() / fs;
    // Issue #51 perf follow-up (#64): file-dot radius below used to
    // recompute `Math.sqrt(this.k / this.fitScale())` once per file inside
    // the doc.N loop. Hoisted to the one value that loop actually needs;
    // same float either way since it's the same deterministic computation,
    // just done once instead of N times.
    const dotZoom = Math.sqrt(zf0);

    // Selection links (a user-reported readability gap: hovering a file
    // showed its import neighbours, selecting one showed nothing). Only
    // when nothing more specific already owns the highlight -- a symbol's
    // blast radius and an active route keep EXACT precedence over a plain
    // file selection, unchanged from before this feature (`computeBlast`
    // requires `selSym`; `route` is independent of `sel`). `out`/`in` are
    // the UNCAPPED direct neighbours straight from `outAdj`/`inAdj` -- O(1)
    // lookups into the adjacency built once per DOCUMENT in loadDocument(),
    // not a scan of doc.E here, so this is cheaper than "one pass per
    // selection change" even asks for. Every one of them gets dimmed/
    // undimmed and joins `alwaysDrawn` below, the same as a blast member
    // does; the separately RANKED, CAPPED subset (getSelLinks(), further
    // down) only decides which lines get drawn and never narrows this set.
    const blast = computeBlast(doc, sel, selSym);
    const selNeighbours = !route && !blast && sel != null && !this.unconnectedDistricts.has(D_(doc, sel))
      ? { out: this.outAdj.get(sel) ?? [], in: this.inAdj.get(sel) ?? [] } : null;
    const dim: ReadonlySet<number> | null = folderFiles
      ? folderFiles
      : route
        ? new Set(route.path)
        : blast
          ? new Set([...blast.set, sel!])
          : selNeighbours
            ? new Set([sel!, ...selNeighbours.out, ...selNeighbours.in])
            : null;
    // The desktop room exception is the selected file and files related to
    // it by imports, a selected symbol's blast radius, or an active path.
    // Landmarks and folder highlighting alone do not bypass §5's room gate.
    const desktopRoomExceptions = new Set<number>();
    if (desktopLabels) {
      if (sel != null) {
        desktopRoomExceptions.add(sel);
        for (const i of this.outAdj.get(sel) ?? []) desktopRoomExceptions.add(i);
        for (const i of this.inAdj.get(sel) ?? []) desktopRoomExceptions.add(i);
      }
      if (route) for (const i of route.path) desktopRoomExceptions.add(i);
      if (blast) for (const i of blast.set) desktopRoomExceptions.add(i);
    }
    // Room is measured as projected district polygon area per member file.
    // This is a per-frame O(districts) calculation; the geometry areas and
    // counts were already indexed once in loadDocument().
    const desktopRoomDistricts = new Set<number>();
    if (desktopLabels) for (const d of this.drawableDistrictIds) {
      const district = doc.districts[d];
      const screenAreaPerFile = (this.districtArea.get(+d) ?? 0) * this.k * this.k / Math.max(1, district.size);
      if (screenAreaPerFile >= MIN_DESKTOP_DISTRICT_ROOM_PX_PER_FILE) desktopRoomDistricts.add(+d);
    }
    // Districts touched by the plain-selection dim set, for fading the
    // ones that aren't (route/blast's district rendering is intentionally
    // untouched -- "keep precedence exactly as today"). Uses the same
    // opacity-only de-emphasis language an island already has; colour
    // stays districtColor's alone.
    const dimDistricts = selNeighbours
      ? new Set([D_(doc, sel!), ...selNeighbours.out.map((j) => D_(doc, j)), ...selNeighbours.in.map((j) => D_(doc, j))])
      : null;
    // Issue #63's fade exceptions: an island touched by a selection, route,
    // blast radius or search result is drawn at full strength. A folder is
    // different: it can span mainland and offshore districts, and treating
    // its whole dim set as a selection exception made hidden island geometry
    // suddenly appear at opening zoom. Preserve the fade unless EVERY file
    // in the folder is on an island, where suppressing those islands would
    // leave a valid folder highlight with nothing visible at all. Reuses the
    // SAME sets built above rather than a parallel notion of "important" --
    // `selD` directly (a district picked from the sidebar's islands list,
    // see Sidebar.tsx/MapView.tsx), `sel`'s own district (the selected
    // file's island, including a search hit -- MapView.tsx resolves a
    // search result to `sel`/`selSym` before this ever renders), and every
    // district `dim` touches (route path, blast set, or plain-selection
    // neighbours -- exactly the file-level alwaysDrawn/dim treatment,
    // projected onto districts).
    const islandExceptionDistricts = new Set<number>();
    if (selD != null) islandExceptionDistricts.add(selD);
    if (sel != null) islandExceptionDistricts.add(D_(doc, sel));
    if (dim && (!folderFiles || folderOnlyIslands))
      for (const i of dim) islandExceptionDistricts.add(D_(doc, i));

    const detailView = this.worldViewport(32);
    const world = `translate(${this.tx} ${this.ty}) scale(${this.k})`;
    this.districtPaths.clear();
    if (geo !== "t") {
      const outlines = el("g", { transform: world, "data-district-outlines": "" });
      g.appendChild(outlines);
      for (const key of this.drawableDistrictIds) {
        const d = +key;
        const bounds = this.districtWorldBounds.get(d);
        if (bounds && !boundsOverlap(bounds, detailView)) continue;
        const district = doc.districts[key];
        const faint = districtClass(district) === "island";
        const faded = dimDistricts != null && !dimDistricts.has(d);
        // Issue #63: skip islands until their own stroke is visibly opaque.
        // Hidden hit targets otherwise catch taps even on an empty offshore ring.
        // Above the threshold, the gradual fill/stroke fade avoids a pop.
        const fade = faint ? this.islandFadeForDistrict(d, zf0, islandFadeFloorZf, islandExceptionDistricts) : 1;
        if (faint && !this.islandFadeVisible(fade)) continue;
        const paths: SVGPathElement[] = [];
        let blobPaths = this.districtBlobPaths.get(d);
        if (!blobPaths) {
          blobPaths = district.blob.map(worldRingPath);
          this.districtBlobPaths.set(d, blobPaths);
        }
        for (const data of blobPaths) {
          const path = el("path", {
            d: data,
            "stroke-linejoin": "round",
            class: "hit",
            "pointer-events": "all",
            "data-k": "d:" + key,
          });
          this.styleDistrictPath(path, d, selD === d, faint, faded, fade);
          const title = el("title");
          title.textContent = `${doc.names[key]} — ${district.size} files`;
          path.appendChild(title);
          outlines.appendChild(path);
          paths.push(path);
        }
        this.districtPaths.set(d, paths);
      }
      this.drawLensAreas(g);
      // A3 (import roads, issue #82): drawn after every district polygon so
      // a ribbon crossing a district's fill is on top of it -- see
      // drawRoads's own doc comment for the full z-order argument.
      // Issue #82 C2 scope item 4 ("Fade roads while these lines are
      // showing"): wrapped in its own <g> so the reference-line hover/
      // selection redraw (renderSymbolRefs, below) can toggle ONE group's
      // opacity without touching drawRoads' own per-path fill-opacity
      // values or repainting anything -- the prototype's own
      // `gR.style.opacity=...` technique.
      const gRoads = el("g");
      g.appendChild(gRoads);
      this.gRoadsFade = gRoads;
      this.drawRoads(gRoads);
    } else {
      this.gRoadsFade = null;
    }

    const detail = el("g", { "data-detail-layer": "" });
    this.detailLayer = detail;
    g.appendChild(detail);
    if (!outlinesOnly && geo !== "t" && selD != null) this.drawStreets(detail, selD);

    const CELL = geo === "p" && doc.P && zf0 > PARCEL_ZOOM;
    const ROOMS = geo === "p" && zf0 > BUILD_ZOOM;
    // B4 (nested footprints, issue #82): footprint mode is the DEFAULT view
    // whenever the document carries `P` (scope item 1) -- unlike CELL above
    // (the older, still-reachable-by-deep-link "plots" geo mode gated behind
    // PARCEL_ZOOM), this has no zoom gate and no geo requirement beyond "not
    // treemap": a file with a footprint draws it at every zoom, the same as
    // a dot did before this PR. CELL is checked first in the loop below (a
    // document could reach geo==="p" AND carry footprints at the same time
    // on an old deep link; CELL's own explicit `geo==="p"` requirement means
    // the two conditions are mutually exclusive on any REACHABLE geo value
    // today, since footprint mode's own `geo !== "t"` covers "r" and "p"
    // both -- CELL keeps first-match priority defensively, not because a
    // real conflict is expected).
    const FOOTPRINTS = !outlinesOnly && this.hasFootprints && geo !== "t";
    // Perf follow-up: only the district ("d") layer's fill is a pure
    // function of (district, shade) -- see the per-file loop's own comment
    // on drawFootprintBatches/footprint for why churn/complexity/package stay
    // per-file-element on every layer.
    const BATCH_LAYER = layer === "d";
    const batchDistricts = new Set<number>();
    const defs = CELL ? el("defs") : null;
    if (defs) detail.appendChild(defs);
    // Issue #48: files that must never be thinned or culled, whatever their
    // district's dot budget says -- landmarks, the current selection, and
    // anything a route or blast radius is highlighting. `dim`, despite the
    // name, is exactly "the set to keep at full strength" whenever it's
    // non-null (see its use below); folding it in here means this list
    // can't drift from what the existing dim/undim opacity logic already
    // treats as important, including a search/panTo landing on `sel` --
    // panTo/panToDistrict don't need their own zoom-reveals-target logic
    // because the file they land on is always in this set.
    const alwaysDrawn = new Set(this.landmarkFiles);
    if (sel != null) alwaysDrawn.add(sel);
    if (dim) for (const i of dim) alwaysDrawn.add(i);
    const view = this.worldViewport();
    const visibleDistricts = new Set<number>();
    this.visibleDistricts = visibleDistricts;
    const detailDistricts = new Set<number>();
    for (const d of this.drawableDistrictIds.map(Number)) {
      const bounds = this.districtWorldBounds.get(d);
      if (bounds && boundsOverlap(bounds, view)) visibleDistricts.add(d);
      if (!bounds || boundsOverlap(bounds, detailView)) detailDistricts.add(d);
    }
    if (FOOTPRINTS && !CELL && BATCH_LAYER) {
      for (const d of detailDistricts) {
        if (!this.districtFootprintsLarge(d)) batchDistricts.add(d);
      }
    }
    const protectedDistricts = new Set(islandExceptionDistricts);
    if (blast) for (const i of blast.set) protectedDistricts.add(D_(doc, i));
    if (route) for (const i of route.path) protectedDistricts.add(D_(doc, i));
    for (const d of state.impactDistricts ?? []) protectedDistricts.add(d);
    const impactPaths = new Set(state.impactFiles ?? []);
    if (impactPaths.size) doc.F.forEach((file, i) => {
      if (impactPaths.has(file)) protectedDistricts.add(D_(doc, i));
    });
    // Treemap tiles have their own coordinate layout, independent of blobs.
    const paintDistricts = geo === "t" ? null : detailDistricts;
    const filesInView = outlinesOnly ? NO_PAINT_FILES : this.filesForPaint(doc, paintDistricts, alwaysDrawn);
    // Issue #82 C2 scope item 2 (D1): every file eligible for symbol cards
    // this paint -- its own on-screen footprint is >= 40px, or it's the
    // current selection (symbolCards.ts's fileCrossesSymbolGate). Computed
    // once here (not per file inside districtFootprintsLarge's own O(1)
    // lookup) because a gated file must draw INDIVIDUALLY even in a district
    // whose TYPICAL file is still small enough to batch -- a large landmark
    // file sitting in an otherwise-tiny district, for instance. Collected
    // into `filesNeedingCards` below for the dedicated symbol-card pass
    // after this loop (paint order: cards sit on top of every footprint).
    //
    // CI review finding (issue #82 C2): a few genuinely huge files (dify has
    // some) cross the raw 40px-of-footprint-AREA gate even at the fit-zoom
    // overview -- 31 of 6347 on desktop, measured. Finding 27's whole reason
    // for gating on-screen size at all was "the silhouette survives at the
    // overview," and drawing ANY card before the reader has done anything
    // more than open the map contradicts that, whatever the file's raw size.
    // Fixed by ALSO requiring `zf0 > 1` (zoomed in past the opening fit) for
    // a file that reached the gate by size alone -- the selected file is
    // still always eligible regardless of zoom (spec: "or the selected
    // file"), so a `?file=` deep link or a click still shows cards
    // immediately, at whatever zoom that lands on.
    const symbolGateFiles = FOOTPRINTS ? new Set<number>() : null;
    const filesNeedingCards: number[] = [];
    let footprintGroup: SVGGElement | null = null;
    const ensureFootprintGroup = () => {
      if (!footprintGroup) {
        footprintGroup = el("g", { transform: world, "stroke-linejoin": "round" });
        detail.appendChild(footprintGroup);
      }
      return footprintGroup;
    };
    for (const i of filesInView) {
      const d = D_(doc, i);
      const side = symbolGateFiles ? this.fileFootprintSide.get(i) : undefined;
      const inSymbolGate = side != null && (i === sel || zf0 > 1) &&
        fileCrossesSymbolGate(side, this.k, i === sel);
      if (inSymbolGate) symbolGateFiles!.add(i);
      if (this.unconnectedDistricts.has(d) || !this.hasFileGeometry(i)) continue;
      const parcel = (CELL || FOOTPRINTS) && doc.P?.[i];
      if (CELL && parcel) {
        const p = this.px(i);
        const cx = this.X(p[0]);
        const cy = this.Y(p[1]);
        if (cx < -260 || cx > this.VW + 260 || cy < -260 || cy > this.VH + 260) continue;
        footprintGroup = null;
        this.plot(detail, defs!, i, dim, ROOMS);
        continue;
      }
      if (FOOTPRINTS && parcel) {
        // Perf follow-up (issue #82, owner review): only files that need
        // their OWN styling this paint (alwaysDrawn -- landmarks, the
        // selection, a route/blast/folder member) or that sit in a district
        // whose footprints are large enough on screen to be worth a real DOM
        // element each get one. Everything else merges into one <path> per
        // (district, shade) -- BATCH_LAYER guards this on the "d" layer
        // only: churn/complexity/package colour every file individually
        // (this.tint(i) is per-file, sometimes per-file-unique), which a
        // shared (district, shade) fill can't represent. A symbol-gated file
        // ALSO forces an individual element, whatever BATCH_LAYER/
        // districtFootprintsLarge say -- it needs a real polygon in the DOM
        // for the card pass to draw on top of and hit-test against.
        if (batchDistricts.has(d) && !alwaysDrawn.has(i) && !inSymbolGate && side != null) continue;
        const bounds = this.fileFootprintBounds.get(i);
        if (bounds && !boundsOverlap(bounds, detailView)) continue;
        const drawn = this.footprint(ensureFootprintGroup, i, dim, zf0, islandFadeFloorZf, islandExceptionDistricts, folderFiles);
        // Use footprint bounds for card culling: older maps can place the
        // file's layout anchor far outside its visible polygon.
        if (inSymbolGate && drawn) filesNeedingCards.push(i);
        continue;
      }
      // §5's room gate applies to point marks only. District polygons and
      // file cells keep their district colour at every zoom; D1's existing
      // 40 px file / 110 px class gates still decide which footprints need
      // individual symbol-card geometry above.
      if (desktopLabels && geo !== "t" &&
        !desktopRoomDistricts.has(d) && !desktopRoomExceptions.has(i) &&
        !inSymbolGate) continue;
      const p = this.anchor(i);
      let node: SVGElement;
      if (geo !== "t") {
        // Density budget (issue #48): below the floor, don't create the
        // element at all -- that's the perf win, and it's also what makes
        // hit-testing fall through to the district path underneath for
        // free (there is no invisible dot left to swallow the tap).
        const factor = alwaysDrawn.has(i) ? 1 : this.dotFactor(i);
        if (factor <= 0) continue;
        // Issue #63: a file inside a still-faded island is hidden the same
        // way an over-budget file already is just above -- skipped outright,
        // not drawn transparent, so a tap falls through (the island's own
        // polygon is equally non-interactive below the same threshold; see
        // the districts loop). This check runs even for a landmark file
        // (`alwaysDrawn` already forced `factor` to 1 for it): #48's dot
        // budget and #63's island-zoom fade are independent gates, and a
        // landmark being budget-exempt doesn't make its island's
        // reveal-by-zoom exempt too -- only the exceptions in
        // `islandExceptionDistricts` (selection/route/blast/search) do that.
        const dIsland = this.islandFadeForDistrict(d, zf0, islandFadeFloorZf, islandExceptionDistricts);
        if (!this.islandFadeVisible(dIsland)) continue;
        const r = Math.max(1.1, (1.6 + 5.2 * Math.sqrt(LOC(doc, i) / this.maxLoc)) * dotZoom);
        // Cull margin covers the dot's own radius plus its touch hit-stroke
        // halo (up to 16px, see stroke-width below) -- the same treatment
        // the CELL/parcel path above already gives its (larger) plots.
        const cx = this.X(p[0]);
        const cy = this.Y(p[1]);
        const margin = r + 20;
        if (cx < -margin || cx > this.VW + margin || cy < -margin || cy > this.VH + margin) continue;
        const baseOpacity = dim && !dim.has(i) ? 0.2 : 0.85;
        // Keep the exact pre-#48 numeric literal when factor is 1 (the
        // common case, and required for the no-change proof's byte-for-byte
        // DOM comparison on the nine fixtures + crawlab at fit zoom) --
        // only files actually being thinned pay for the extra rounding.
        node = el("circle", {
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: r.toFixed(2),
          fill: this.tint(i),
          "fill-opacity": factor === 1 && dIsland === 1 ? baseOpacity : Math.round(baseOpacity * factor * dIsland * 1000) / 1000,
          class: "hit",
          stroke: "transparent",
          "stroke-width": this.TOUCH ? 16 : 0,
          "pointer-events": "all",
          "data-k": "f:" + i,
        });
      } else {
        // Treemap tiles are left ungated by the #48 budget: unlike a
        // fixed-radius dot, a treemap rect already occupies exactly this
        // file's share of its district's box, sized down and never
        // overlapping (the Math.max(...,0.6) floor below is the only
        // shrink limit) -- a dense district degenerates into a fine but
        // legible mosaic of colour rather than the illegible scatter of
        // overlapping circles the issue measured. Still viewport-culled.
        const r = RECT(doc, i);
        const rx = this.X(r[0]);
        const ry = this.Y(r[1]);
        const rw = Math.max(this.S(r[2]) - 1.2, 0.6);
        const rh = Math.max(this.S(r[3]) - 1.2, 0.6);
        if (rx + rw < -20 || rx > this.VW + 20 || ry + rh < -20 || ry > this.VH + 20) continue;
        node = el("rect", {
          x: rx.toFixed(1),
          y: ry.toFixed(1),
          width: rw.toFixed(1),
          height: rh.toFixed(1),
          rx: 1.4,
          fill: this.tint(i),
          "fill-opacity": dim && !dim.has(i) ? 0.18 : layer === "d" ? 0.8 : 0.92,
          class: "hit",
          stroke: "transparent",
          "stroke-width": this.TOUCH ? 12 : 0,
          "pointer-events": "all",
          "data-k": "f:" + i,
        });
      }
      const t = el("title");
      t.textContent = `${doc.F[i]}\n${LOC(doc, i)} loc · churn ${CH(doc, i)} · cplx ${CX_(doc, i)}`;
      node.appendChild(t);
      // Folder dimming deliberately matches #61's selection opacity. The
      // positive outline is what makes the kept set readable even when the
      // package/district fills beneath it remain strongly coloured. It is a
      // separate pointer-free element so the generous transparent touch
      // stroke on `node` stays intact.
      footprintGroup = null;
      if (folderFiles?.has(i)) {
        if (node.tagName === "circle") {
          detail.appendChild(
            el("circle", {
              cx: node.getAttribute("cx")!,
              cy: node.getAttribute("cy")!,
              r: (Number(node.getAttribute("r")) + 0.8).toFixed(2),
              fill: "none",
              stroke: "var(--ink)",
              "stroke-width": 1.1,
              "pointer-events": "none",
              "data-folder-highlight": i,
            }),
          );
        } else {
          detail.appendChild(
            el("rect", {
              x: (Number(node.getAttribute("x")) - 0.8).toFixed(1),
              y: (Number(node.getAttribute("y")) - 0.8).toFixed(1),
              width: (Number(node.getAttribute("width")) + 1.6).toFixed(1),
              height: (Number(node.getAttribute("height")) + 1.6).toFixed(1),
              rx: 2.4,
              fill: "none",
              stroke: "var(--ink)",
              "stroke-width": 1.1,
              "pointer-events": "none",
              "data-folder-highlight": i,
            }),
          );
        }
      }
      detail.appendChild(node);
    }

    const reservedHubCandidates = outlinesOnly ? [] : reserveMarkers ? this.hubCandidates() : null;
    const reservedMarkerBoxes = (reservedHubCandidates ?? []).map(
      ({ cx, cy, r }): [number, number, number, number] => [cx - r - 1, cy - r - 1, 2 * (r + 1), 2 * (r + 1)],
    );

    const noSelection = sel == null && selD == null && !route && !folderFiles && !state.lens && !state.lensComparison;
    this.reportDistrictViewport(view, visibleDistricts, protectedDistricts, zf0, noSelection, filesNeedingCards.length > 0);

    // B4 (nested footprints, issue #82 scope item 2; perf follow-up): flush
    // the batched footprint fills, THEN draw neighbourhood gutters -- both
    // AFTER the per-file loop (so a gutter's surface-coloured stroke paints
    // over the edge of the footprints it separates, batched or not, which is
    // what makes it read as a gap rather than a boundary line) and AFTER
    // drawRoads/drawStreets (already true: those ran earlier in this method,
    // before the per-file loop). Batched fills carry no data-k and are
    // pointer-events:none by construction (see drawFootprintBatches) -- resolveKey()'s JS point-in-polygon fallback is what
    // makes those files tappable/hoverable at all now; there is no DOM hit
    // target left to draw "above roads" for them (scope item 6's own small-
    // footprint hit circles are retired for the same reason: a world-space
    // index tests the file's REAL polygon, which is strictly more precise
    // than a synthetic circle ever was, for every batched file at once).
    const symbolCards = FOOTPRINTS ? el("g", { "data-symbol-card-layer": "" }) : null;
    const drawCards = (group: SVGGElement, chromeBoxes: ReadonlyArray<[number, number, number, number]>) => this.drawSymbolCardsPass(
      group, world, filesNeedingCards, selHSym, chromeBoxes, reservedMarkerBoxes, reserveMarkers,
    );
    if (FOOTPRINTS && symbolCards) {
      const fills = el("g", { transform: world, "stroke-linejoin": "round", "pointer-events": "none" });
      detail.appendChild(fills);
      this.drawFootprintBatches(fills, batchDistricts, detailView, alwaysDrawn, symbolGateFiles!, dim != null, zf0, islandFadeFloorZf, islandExceptionDistricts);
      this.drawNeighbourhoodGutters(detail, world, detailView, zf0, islandFadeFloorZf, islandExceptionDistricts, selD, detailDistricts);
      // Issue #82 C2: symbol cards, drawn on top of every footprint/gutter
      // above. Populates symVisible/symScreenAnchor/symDecodedByDistrict for
      // the reference-line pass at the very end of paint() (below) and for a
      // later hover-only redraw (renderSymbolRefs, called without a full
      // repaint -- see setHover's "hs:" branch).
      detail.appendChild(symbolCards);
      drawCards(symbolCards, reservedChromeBoxes);
    } else {
      this.refreshDecodedSymbols(state.districtSymbols, []);
      this.cardLabelBoxes = [];
      this.cardedFileBBox.clear();
      this.symVisible = new Set();
      this.symScreenAnchor = new Map();
    }

    // blast radius: a thread from every file that names this symbol
    if (blast && sel != null) {
      const o = this.anchor(sel);
      const ox = this.X(o[0]);
      const oy = this.Y(o[1]);
      blast.files.forEach((j) => {
        const q = this.anchor(j);
        detail.appendChild(
          el("line", {
            x1: this.X(q[0]).toFixed(1),
            y1: this.Y(q[1]).toFixed(1),
            x2: ox.toFixed(1),
            y2: oy.toFixed(1),
            stroke: "var(--hot)",
            "stroke-width": 1,
            "stroke-opacity": 0.34,
            "pointer-events": "none",
          }),
        );
      });
      blast.files.forEach((j) => {
        const q = this.anchor(j);
        detail.appendChild(
          el("circle", {
            cx: this.X(q[0]).toFixed(1),
            cy: this.Y(q[1]).toFixed(1),
            r: 4.6,
            fill: "none",
            stroke: "var(--hot)",
            "stroke-width": 1.8,
            "stroke-opacity": 0.9,
            "pointer-events": "none",
          }),
        );
      });
    }

    if (route) {
      const pts = route.path.map((i) => {
        const p = this.anchor(i);
        return [this.X(p[0]), this.Y(p[1])];
      });
      detail.appendChild(
        el("polyline", {
          points: pts.map((q) => q[0].toFixed(1) + "," + q[1].toFixed(1)).join(" "),
          fill: "none",
          stroke: "var(--hot)",
          "stroke-width": 2.6,
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
          "stroke-opacity": 0.92,
          // Issue #82 A1 scope item 6: a painted stroke is hit-testable by
          // default even with no data-k -- a tap landing on the line itself
          // (not a stop) fell through to nothing and stepped back the
          // selection.
          "pointer-events": "none",
        }),
      );
      pts.forEach((q, n) =>
        detail.appendChild(
          el("circle", {
            cx: q[0].toFixed(1),
            cy: q[1].toFixed(1),
            r: n === 0 || n === pts.length - 1 ? 6 : 3.6,
            fill: "var(--hot)",
            stroke: "var(--canvas)",
            "stroke-width": 1.6,
            // Issue #82 A1 scope item 6: route stops had no data-k at all
            // (filled, so hit-testable by default), same bug as the polyline
            // above but the opposite fix -- a stop IS a real file, so route
            // it to that file's selection instead of swallowing the tap.
            class: "hit",
            "pointer-events": "all",
            "data-k": "f:" + route.path[n],
          }),
        ),
      );
    }

    // Selection links: persistent, redrawn by every real paint() (not an
    // ephemeral hover overlay -- this lives inside `g`, so it moves with
    // the SVG preview transform during a gesture same as everything
    // else here, and simply gets rebuilt like the rest of `g` on the next
    // real paint()). Ranked/capped the same way hover's own preview is
    // (getSelLinks -> map/graph.ts's rankedNeighbours, LINK_PREVIEW_MAX);
    // the dim/highlight set above is NOT capped -- only which lines get
    // DRAWN is. Direction shown by colour AND dash (never colour alone):
    // solid var(--link-out) for what `sel` imports, dashed var(--link-in)
    // for what imports `sel` (docs/UX.md §8.3; these were --hot/--cold). The
    // file card's LinkLegend reads the same two tokens.
    if (selNeighbours && sel != null) {
      const { shown } = this.getSelLinks(sel);
      const o = this.anchor(sel);
      const ox = this.X(o[0]);
      const oy = this.Y(o[1]);
      for (const { j, dir } of shown) {
        const p = this.anchor(j);
        detail.appendChild(
          el("line", {
            x1: ox.toFixed(1),
            y1: oy.toFixed(1),
            x2: this.X(p[0]).toFixed(1),
            y2: this.Y(p[1]).toFixed(1),
            stroke: dir === "out" ? "var(--link-out)" : "var(--link-in)",
            "stroke-width": 1.4,
            "stroke-opacity": 0.55,
            "stroke-dasharray": dir === "in" ? "4 3" : "none",
            "pointer-events": "none",
          }),
        );
      }
      for (const { j, dir } of shown) this.ring(detail, j, dir === "out" ? "var(--link-out)" : "var(--link-in)", fs);
    }

    // Every profile reserves live chrome, hub rings and
    // symbol-card labels before district labels. Phone keeps A5's compact
    // district ordering and label position. Hub, folder, neighbourhood and
    // file labels continue to share the same list.
    const districtLabelLayer = el("g");
    const contentLabels = el("g", { "data-content-label-layer": "", "paint-order": "stroke", "stroke-linejoin": "round" });
    // B4 scope item 5: neighbourhood labels share the SAME collision list
    // ("below district names", spec) but are placed later, inside
    // placeContentLabels (after folder labels and hub labels, before file
    // labels) -- NOT here. Folder labels and hub labels both predate this
    // PR; a brand-new label kind does not get to outrank either of them for
    // the same reason A4's hubs didn't outrank folder labels (see
    // placeContentLabels' own comment). Placing it here instead regressed a
    // pre-existing check: a focused, neighbourhood-dense district (dify's
    // "workflow", many neighbourhoods >=6 files) filled the collision budget
    // before the folder-label pass ever ran, so "workflow folder label
    // appears after zooming in" started failing.

    if (sel != null && !this.unconnectedDistricts.has(D_(doc, sel))) this.ring(detail, sel, "var(--hot)", fs);

    // A4 (hubs, issue #82): rings drawn after roads and the file-dot loop
    // (both earlier in this method), so a hub ring's hit
    // target sits above a road passing under it (spec) and above its own
    // file dot. Hub LABEL text is placed later (see placeContentLabels),
    // after folder labels -- folder labels existed before this PR and hubs
    // did not, so a folder label's established placement priority isn't
    // demoted by a brand-new label kind sharing the same collision budget.
    const hubCandidates = this.drawHubRings(detail, reservedHubCandidates ?? undefined);
    // District labels reserve visible ring boxes but may still sit inside the
    // larger transparent touch target. Keep their explicit district hit target
    // above that target so the name remains tappable.
    detail.appendChild(districtLabelLayer);

    // A5: folder labels, then hub labels, then file labels -- the tail of
    // the old drawLabels(), now reusing the SAME `placed` list rather than a
    // fresh local one (see placeDistrictLabels's own call above for why).
    let placedDistrictBoxes: Array<[number, number, number, number]> = [];
    const districtPlacementDependencies: LabelBox[] = [];
    const drawLabels = (chromeBoxes: ReadonlyArray<[number, number, number, number]>, reuseDistricts = false) => {
      const placed = [...chromeBoxes, ...reservedMarkerBoxes, ...this.cardLabelBoxes];
      if (reuseDistricts) placed.push(...placedDistrictBoxes);
      const grid = new LabelCollisionGrid();
      for (const box of placed) grid.add(box);
      if (!reuseDistricts) {
        this.labelledDistricts.clear();
        districtPlacementDependencies.length = 0;
        const start = placed.length;
        this.placeDistrictLabels(districtLabelLayer, alwaysDrawn, islandFadeFloorZf, islandExceptionDistricts, placed, desktopLabels, reserveMarkers, districtPlacementDependencies, grid);
        placedDistrictBoxes = placed.slice(start);
      }
      if (!outlinesOnly) {
        // The prominence order contains only indexed files.
        this.placeContentLabels(contentLabels, grid, alwaysDrawn, zf0, hubCandidates, desktopLabels,
          reserveMarkers, desktopRoomDistricts, desktopRoomExceptions,
          (i, d) => alwaysDrawn.has(i) || this.paintsDistrict(d, paintDistricts), detailDistricts);
      }
    };
    detail.appendChild(contentLabels);
    drawLabels(reservedChromeBoxes);

    // Issue #82 C2 scope item 4: reference lines for the selected symbol (if
    // any), topmost so they read over labels and hub rings -- a fresh,
    // persistent group every paint(), repopulated here for the initial
    // draw and later in place (no full repaint) by setHover/hoverSymbol.
    const symbolRefs = el("g", { "data-symbol-ref-layer": "" });
    this.gSymRefs = symbolRefs;
    detail.appendChild(symbolRefs);
    this.renderSymbolRefs(selHSym);

    this.drawLensComparison(detail, zf0, districtLabelLayer);
    this.drawLens(detail, zf0, districtLabelLayer);

    if (this.HOVER) {
      this.keyElements.clear();
      this.keyElementsDirty = true;
    }

    // "Re-apply it after any paint if the pointer is still over the same
    // data-k" (scope item 4): paint() just replaced svg.textContent, which
    // destroyed the elements the highlight class was on (and any
    // import-preview overlay, satisfying that feature's own "clear ... on
    // any paint" requirement for free -- it's a child of `svg`, same as
    // everything else paint() wipes). Re-find the new elements for the SAME
    // key and re-toggle the class on the newly drawn elements.
    if (this.HOVER && this.hoverKey) this.reapplyHover();
    this.applyOverviewDistrictHighlight();
    // Comparison outlines only decorate geometry that passed the existing
    // visibility gates. Pointer targets and symbol budgets remain untouched.
    // Hub rings share the file key for hover only.
    if (state.impactFiles?.length || state.impactDistricts?.length) {
      const paths = new Set(state.impactFiles);
      const districts = new Set(state.impactDistricts);
      const outlines = el("g", { "pointer-events": "none", "data-comparison-outlines": "" });
      for (const node of Array.from(g.querySelectorAll<SVGElement>("path[data-k],rect[data-k],circle[data-k]:not([data-hub-ring])"))) {
        const [kind, raw] = (node.getAttribute("data-k") ?? "").split(":");
        if (!(kind === "f" && paths.has(doc.F[Number(raw)])) && !(kind === "d" && districts.has(Number(raw)))) continue;
        const isFootprint = node.hasAttribute("data-footprint-cell");
        const inWorld = kind === "d" || isFootprint;
        const copy = node.cloneNode(false) as SVGElement;
        copy.removeAttribute("data-k"); copy.removeAttribute("class");
        if (inWorld) copy.setAttribute("transform", world);
        if (isFootprint) copy.setAttribute("stroke-linejoin", "round");
        copy.setAttribute("fill", "none"); copy.setAttribute("stroke", "var(--accent)");
        copy.setAttribute("stroke-width", String(inWorld ? 2 / this.k : 2));
        copy.setAttribute("stroke-dasharray", kind === "d" ? `${6 / this.k} ${4 / this.k}` : "none");
        copy.setAttribute("pointer-events", "none"); copy.setAttribute("data-impact", kind);
        outlines.appendChild(copy);
      }
      g.appendChild(outlines);
    }

    // Labels share the card collision budget. Keep their original slots
    // around the hub rings, so refreshing cards keeps the full paint's
    // placement and hit order without touching the stable map geometry.
    if (!state.lens && !state.lensComparison) {
      const groups = [districtLabelLayer, contentLabels, symbolRefs];
      if (symbolCards) groups.unshift(symbolCards);
      let prevChromeBoxes = reservedChromeBoxes;
      let prevCardLabelBoxes = this.cardLabelBoxes;
      let prevCardedFileBBox = this.cardedFileBBox;
      let prevHoverKey = this.hoverKey;
      let prevOverviewDistricts = this.overviewDistricts;
      const equalBox = (a: LabelBox, b: LabelBox) =>
        a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
      const equalBoxes = (a: readonly LabelBox[], b: readonly LabelBox[]) =>
        a === b || (a.length === b.length && a.every((box, i) => equalBox(box, b[i])));
      const redraw = symbolCards && filesNeedingCards.length ? () => {
        const chromeBoxes = this.chromeBoxes();
        const changedGroups = [symbolCards, symbolRefs];
        const updateHoverKeys = this.HOVER && !this.keyElementsDirty;
        const clearGroup = (group: SVGGElement) => {
          if (updateHoverKeys) this.indexHoverKeys(group, true);
          group.replaceChildren();
        };
        clearGroup(symbolCards);
        if (updateHoverKeys) this.indexHoverKeys(symbolRefs, true);
        drawCards(symbolCards, chromeBoxes);
        this.renderSymbolRefs(selHSym);

        const cardLabelsUnchanged = equalBoxes(prevCardLabelBoxes, this.cardLabelBoxes);
        let districtLabelsUnchanged = equalBoxes(prevChromeBoxes, chromeBoxes) &&
          prevHoverKey === this.hoverKey && prevOverviewDistricts === this.overviewDistricts;
        if (districtLabelsUnchanged && !cardLabelsUnchanged) {
          // Adding blockers can only eliminate candidates. The greedy
          // choices survive if every previous blocker and chosen spot does.
          const current = new Set(this.cardLabelBoxes.map(box => box.join(",")));
          districtLabelsUnchanged = prevCardLabelBoxes.every(box => current.has(box.join(",")));
          if (districtLabelsUnchanged) {
            const previous = new Set(prevCardLabelBoxes.map(box => box.join(",")));
            const grid = new LabelCollisionGrid();
            for (const box of placedDistrictBoxes) grid.add(box);
            for (const box of districtPlacementDependencies) grid.add(box);
            districtLabelsUnchanged = this.cardLabelBoxes.every(box => previous.has(box.join(",")) || !grid.overlaps(box));
          }
        }
        const contentLabelsUnchanged = districtLabelsUnchanged && cardLabelsUnchanged &&
          this.cardedFileBBox.size === prevCardedFileBBox.size &&
          [...this.cardedFileBBox].every(([file, box]) => {
            const prev = prevCardedFileBBox.get(file);
            return prev !== undefined && equalBox(box, prev);
          });

        if (!districtLabelsUnchanged) {
          clearGroup(districtLabelLayer);
          changedGroups.push(districtLabelLayer);
        }
        if (!contentLabelsUnchanged) {
          clearGroup(contentLabels);
          changedGroups.push(contentLabels);
          drawLabels(chromeBoxes, districtLabelsUnchanged);
        }
        prevChromeBoxes = chromeBoxes;
        prevCardLabelBoxes = this.cardLabelBoxes;
        prevCardedFileBBox = this.cardedFileBBox;
        prevHoverKey = this.hoverKey;
        prevOverviewDistricts = this.overviewDistricts;

        if (updateHoverKeys) {
          for (const group of changedGroups) this.indexHoverKeys(group);
        }
        if (this.HOVER) {
          this.clearImportPreview();
          if (this.hoverKey) this.reapplyHover();
        }
        this.applyOverviewDistrictHighlight();
      } : null;
      this.paintedSymbolDetail = {
        groups,
        cardDistricts: [...new Set(filesNeedingCards.map(file => D_(doc, file)))],
        redraw,
      };
    }
  }

  private ensureHoverKeys() {
    if (!this.HOVER || !this.keyElementsDirty) return;
    this.keyElementsDirty = false;
    this.keyElements.clear();
    this.indexHoverKeys(this.svg);
  }

  private indexHoverKeys(root: SVGElement, remove = false) {
    for (const element of Array.from(root.querySelectorAll("[data-k]"))) {
      const key = element.getAttribute("data-k")!;
      const bucket = this.keyElements.get(key);
      if (!remove) {
        if (bucket) bucket.push(element);
        else this.keyElements.set(key, [element]);
      } else if (bucket) {
        const index = bucket.indexOf(element);
        if (index >= 0) bucket.splice(index, 1);
        if (!bucket.length) this.keyElements.delete(key);
      }
    }
  }

  private updateSymbolDetail(previous: MapRenderState | null, state: MapRenderState): boolean {
    if (!previous || !this.paintedSymbolDetail ||
        (previous.districtSymbols === state.districtSymbols && this.reservedChromeBoxes !== null)) return false;
    const keys = [...Object.keys(previous), ...Object.keys(state)] as (keyof MapRenderState)[];
    if (keys.some(key => key !== "districtSymbols" && previous[key] !== state[key])) return false;
    return this.updatePaintedSymbolDetail(previous.districtSymbols);
  }

  private updatePaintedSymbolDetail(previousSymbols?: ReadonlyMap<number, DistrictSymbols>): boolean {
    const painted = this.paintedSymbolDetail;
    const detail = this.detailLayer;
    if (!painted || !detail || this.previewing || this.hoverKey?.startsWith("hs:") ||
        this.k !== this.drawnK || this.tx !== this.drawnTx || this.ty !== this.drawnTy ||
        !this.svg.isConnected || !this.svg.contains(detail) ||
        painted.groups.some(group => group.parentNode !== detail)) return false;

    const { districtSymbols, selHSym } = this.state!;
    if (previousSymbols && this.reservedChromeBoxes !== null &&
        painted.cardDistricts.every(d => previousSymbols.get(d) === districtSymbols.get(d))) {
      // Selected reference lines can read a district outside the card gate.
      // Sync ownership so arrivals and removals of that symbol are detected,
      // while remote endpoint rows in other districts leave it alone.
      const selected = selHSym == null ? undefined : this.symLocalByGlobal.get(selHSym);
      this.syncDecodedSymbols(districtSymbols);
      if (selHSym == null || selected === this.symLocalByGlobal.get(selHSym)) return true;
    }
    if (!painted.redraw) return false;
    painted.redraw();
    return true;
  }

  private styleDistrictPath(path: SVGPathElement, district: number, selected: boolean, faint: boolean, faded: boolean, fade: number) {
    const { doc, layer } = this.state!;
    const color = districtColor(doc, district);
    const fillOpacity = layer === "d"
      ? (selected ? 0.3 : faded ? 0.035 : faint ? 0.07 : 0.14)
      : (selected ? 0.16 : faded ? 0.02 : faint ? 0.03 : 0.06);
    path.setAttribute("fill", color);
    path.setAttribute("fill-opacity", String(fillOpacity * fade));
    path.setAttribute("stroke", selected ? "var(--hot)" : color);
    path.setAttribute("stroke-width", String((selected ? 2.6 : faint ? 0.9 : 1.5) / this.k));
    path.setAttribute("stroke-opacity", String((selected ? 1 : faded ? 0.22 : faint ? 0.4 : 0.7) * fade));
  }

  private updateOverviewSelection(previous: MapRenderState | null, state: MapRenderState): boolean {
    const zoom = this.k / this.fitScale();
    if (!previous || previous.selD === state.selD || !this.outlinesOnly(zoom) ||
        state.geo === "t" || state.lens || state.lensComparison || state.impactFiles?.length ||
        state.impactDistricts?.length || this.reservedChromeBoxes == null ||
        this.previewing || this.k !== this.drawnK ||
        this.tx !== this.drawnTx || this.ty !== this.drawnTy) return false;

    const { selD: before, ...previousState } = previous;
    const { selD: after, ...nextState } = state;
    const keys = [...Object.keys(previousState), ...Object.keys(nextState)] as (keyof typeof nextState)[];
    if (keys.some(key => nextState[key] !== previousState[key])) return false;
    // A full paint gives the selected label priority over its neighbours.
    // Repaint to give a hidden name room or restore names it displaced.
    if ((after != null && !this.labelledDistricts.has(after)) ||
        (before != null && !this.overviewFastSelected)) return false;
    const changed = [before, after].filter((id): id is number => id != null);
    // Selecting a faded island can reveal geometry and labels that were
    // absent in the previous frame, so it still needs a paint.
    if (changed.some(d => !this.districtPaths.has(d) || districtClass(state.doc.districts[d]) !== "mainland")) return false;
    for (const d of changed) for (const path of this.districtPaths.get(d)!) {
      this.styleDistrictPath(path, d, d === after, false, false, 1);
    }
    this.overviewFastSelected = after != null;
    this.reportDistrictViewport(this.worldViewport(), this.visibleDistricts, new Set(after == null ? [] : [after]), zoom, after == null, false);
    return true;
  }

  private worldViewport(margin = 0, k = this.k, tx = this.tx, ty = this.ty): Bounds {
    return [(-tx - margin) / k, (-ty - margin) / k,
      (this.VW - tx + margin) / k, (this.VH - ty + margin) / k];
  }

  private reportGlideViewport(k: number, tx: number, ty: number) {
    const state = this.renderGate.latest ?? this.state;
    if (!state) return;
    const view = this.worldViewport(0, k, tx, ty);
    const visible = new Set<number>();
    for (const [district, bounds] of this.districtWorldBounds) {
      if (!this.unconnectedDistricts.has(district) && boundsOverlap(bounds, view)) visible.add(district);
    }
    const pinned = new Set<number>();
    if (state.selD != null) pinned.add(state.selD);
    if (state.sel != null && state.doc.N[state.sel]) pinned.add(D_(state.doc, state.sel));
    this.reportDistrictViewport(view, visible, pinned, k / this.fitScale(), this.isOverviewTarget(k), false, k, state);
  }

  private reportDistrictViewport(
    view: Bounds, visible: ReadonlySet<number>, pinned: ReadonlySet<number>, zf: number, noSelection: boolean, hasCards: boolean,
    k = this.k, state = this.state!,
  ) {
    if (this.gestures.active || this.wheelActive || this.animId != null) return;
    const limit = compactMap(this.mapBoxW, this.mapBoxH) ? 2 : 3;
    const overview = zf <= 1.2 && noSelection && pinned.size === 0;
    const camera = `${view.join(",")}|${k}|${zf}|${limit}`;
    const cx = (view[0] + view[2]) / 2;
    const cy = (view[1] + view[3]) / 2;
    let centerDistrict: number | null = null;
    for (const d of visible) {
      if ((centerDistrict == null || d < centerDistrict) && this.districtContains(d, cx, cy)) centerDistrict = d;
    }
    const centerSettled = centerDistrict != null &&
      (!!state.pieces?.loaded.has(centerDistrict) || state.unavailableCenterDistrict === centerDistrict);
    const signature = `${camera}|${overview}|${hasCards}|${centerSettled}|${[...pinned].sort((a, b) => a - b).join(",")}`;
    if (this.lastDistrictViewport === signature) return;
    const moved = this.lastDistrictCamera !== camera;
    const centerJustSettled = limit <= 2 && this.centerDistrict === centerDistrict && !this.centerSettled && centerSettled;
    this.lastDistrictViewport = signature;
    this.lastDistrictCamera = camera;
    this.centerSettled = centerSettled;
    this.centerDistrict = centerDistrict;
    for (const d of this.symFullAsked) if (overview || (!visible.has(d) && !pinned.has(d))) this.symFullAsked.delete(d);
    if (overview) {
      this.symFilesAsked.clear();
      this.symbolCardOrder = [];
    } else {
      for (const d of this.districtFiles.keys()) {
        if (visible.has(d) || pinned.has(d)) continue;
        for (const file of this.districtFiles.get(d)!) this.symFilesAsked.delete(file);
      }
      this.symbolCardOrder = this.symbolCardOrder.filter(d => visible.has(d) || pinned.has(d));
    }
    // A dense center can be below the normal piece gate while a neighboring
    // parcel is already large enough for cards. Give the center a piece
    // request so it can settle and release the queued neighbors.
    const prioritizeCenter = hasCards && centerDistrict != null && !!state.pieces && zf > 1.4 && !centerSettled;
    const candidates = (moved || prioritizeCenter || centerJustSettled) && state.pieces && zf > 1.4
      ? rankViewportDistricts([...visible].flatMap(id => {
          const bounds = this.districtWorldBounds.get(id);
          if (!bounds || state.pieces!.loaded.has(id)) return [];
          const size = state.doc.districts[id].size;
          const perFilePx = k * Math.sqrt((this.districtArea.get(id) ?? 0) / Math.max(1, size));
          return [{ id, bounds, perFilePx, polygons: state.doc.districts[id].blob }];
        }), view, (id, x, y) => this.districtContains(id, x, y))
      : moved ? [] : null;
    if (prioritizeCenter && centerDistrict != null && candidates && candidates[0] !== centerDistrict) {
      const index = candidates.indexOf(centerDistrict);
      if (index >= 0) candidates.splice(index, 1);
      candidates.unshift(centerDistrict);
    }
    let retentionOrder = visible;
    if (limit === 2 && !overview && visible.size > 1) {
      const ordered = [...visible].map(id => {
        const bounds = this.districtWorldBounds.get(id);
        const overlap = bounds && viewportOverlap(bounds, view);
        return { id, area: overlap ? overlap[0] * overlap[1] : 0 };
      }).sort((a, b) => b.area - a.area || a.id - b.id);
      retentionOrder = new Set(ordered.map(({ id }) => id));
    }
    this.callbacks.onDistrictViewport?.({ visible: retentionOrder, protected: pinned, candidates, centerDistrict, overview, limit });
  }

  /** Even-odd point-in-polygon over a district's blob polygons, in world
   * coordinates. A point inside any one of them is inside the district. */
  private districtContains(d: number, x: number, y: number, probe?: DistrictLabelProbe): boolean {
    const bounds = this.districtWorldBounds.get(d);
    if (!bounds || outsideBounds(bounds, x, y)) {
      if (probe) probe.radius = 0;
      return false;
    }
    const polygons = this.state!.doc.districts[String(d)].blob;
    let rings = this.districtRingBounds.get(d);
    if (!rings) {
      rings = polygons.length === 1 ? [bounds] : polygons.map(ringBounds);
      this.districtRingBounds.set(d, rings);
    }
    const radius = probe?.radius ?? 0;
    const x0 = x - radius, x1 = x + radius, y0 = y - radius, y1 = y + radius;
    if (probe && (outsideBounds(bounds, x0, y0) || outsideBounds(bounds, x1, y1))) probe.radius = 0;
    for (let ring = 0; ring < polygons.length; ring++) {
      const box = rings[ring];
      if (outsideBounds(box, x, y)) {
        if (probe?.radius && x1 >= box[0] && x0 <= box[2] && y1 >= box[1] && y0 <= box[3]) probe.radius = 0;
        continue;
      }
      if (probe?.radius && (outsideBounds(box, x0, y0) || outsideBounds(box, x1, y1))) probe.radius = 0;
      const poly = polygons[ring];
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        // Screen-to-world round trips can shift a probe slightly when panning.
        // The crossing's x coordinate is monotone in y, so the two endpoints
        // certify the whole box if it stays on one side of both comparisons.
        if (probe?.radius && yi !== yj && ((yi > y0) !== (yi > y1) || (yj > y0) !== (yj > y1))) {
          probe.radius = 0;
        }
        if ((yi > y) !== (yj > y)) {
          const dx = xj - xi, dy = yj - yi;
          if (x < (dx * (y - yi)) / dy + xi) inside = !inside;
          if (probe?.radius) {
            const a = (dx * (y0 - yi)) / dy + xi;
            const b = (dx * (y1 - yi)) / dy + xi;
            if (!(x1 < Math.min(a, b) || x0 >= Math.max(a, b))) probe.radius = 0;
          }
        }
      }
      if (inside) return true;
    }
    return false;
  }

  /** docs/UX.md §5 (desktop/tablet): where a district's name goes -- its
   * baseline centre -- and whether its "N files" subtitle fits under it, or
   * null to drop the name. A name and its subtitle are one unit: the
   * subtitle can be left off, the name never.
   *
   * Review follow-up 2: the first version only looked inside the top 42% of
   * the district's bounding box and required the whole name to fit inside
   * that box's width, so a long name on a mid-sized district had nowhere to
   * go once a marker sat in its upper band -- dify's "header &
   * account-setting" (204 files) lost its name at fit while the smaller
   * "e2e" (100) next to it kept its own. Candidates now come in tiers, each
   * a fixed, deterministic list, and the first tier with any room wins:
   *   1. the upper part of the district (rows 16-40% down its box);
   *   2. its centroid, then rows further down;
   *   3. a district wholly on screen: a fine grid over it, with the looser
   *      in-polygon test below;
   *   4. selected district only: a grid over the part of it on screen, so
   *      its name survives zooming into it;
   *   5. selected district only: tiers 1-4 again without the in-polygon
   *      test (the name may then overhang its outline).
   * A mainland candidate is kept only if the name box's centre and the
   * points a quarter of its width either side lie inside the district (tier
   * 3: the centre and one of them): a name may overhang its outline, but
   * never sit mostly on a neighbour. Islands keep the first version's rule (inside the bounding
   * box). Within a tier the first spot with room for the subtitle too wins,
   * otherwise the first spot with room for the name. */
  private desktopDistrictLabelSpot(
    d: number,
    name: string,
    size: number,
    isIsland: boolean,
    isSelected: boolean,
    hits: (x: number, y: number, w: number, h: number) => boolean,
    reserveMarkers: boolean,
  ): { at: [number, number]; subtitle: boolean } | null {
    const { doc } = this.state!;
    const bounds = this.districtWorldBounds.get(d);
    if (!bounds) return null;
    const [wx0, wy0, wx1, wy1] = bounds;
    const nameWidth = archivoLabelWidth(name, size, isIsland ? 500 : 600);
    const nameHeight = size * 1.25;
    const subtitle = isIsland ? null : doc.districts[String(d)].size + " files";
    const subtitleWidth = subtitle ? subtitle.length * MIN_LABEL_PX * 0.62 : 0;
    const subtitleHeight = MIN_LABEL_PX * 1.25;
    const onScreen = (x: number, y: number, w: number, h: number) =>
      x >= 0 && x + w <= this.VW && y >= 0 && y + h <= this.VH;
    let probes = this.districtLabelProbes.get(d);
    let nextCandidate = 0;
    let candidate: number | undefined;
    const inside = (sx: number, sy: number, sample: number) => {
      const x = (sx - this.tx) / this.k, y = (sy - this.ty) / this.k;
      if (candidate === undefined) return this.districtContains(d, x, y);
      const index = candidate * 4 + sample;
      const cached = probes?.[index];
      // Compare actual probe coordinates so changes in text metrics or in the
      // fine-grid row count can reuse an entry only if its result still holds.
      if (cached && x >= cached.x - cached.radius && x <= cached.x + cached.radius &&
          y >= cached.y - cached.radius && y <= cached.y + cached.radius) return cached.inside;
      // This window only absorbs floating-point drift. The raycast shrinks it
      // to the exact point whenever the window could change a crossing.
      const probe = { x, y, radius: 1e-9, inside: false };
      probe.inside = this.districtContains(d, x, y, probe);
      if (!probes) this.districtLabelProbes.set(d, probes = []);
      probes[index] = probe;
      return probe.inside;
    };
    // How much of the name must sit on the district: 2 = its centre and
    // both quarter points, 1 = its centre and at least one quarter point,
    // 0 = no polygon test (the selected district's last resort).
    type Fit = 0 | 1 | 2;
    const nameFits = (cx: number, cy: number, fit: Fit) => {
      const bx = cx - nameWidth / 2;
      const by = cy - nameHeight;
      if ((reserveMarkers && !onScreen(bx, by, nameWidth, nameHeight)) || hits(bx, by, nameWidth, nameHeight)) return false;
      if (fit === 0) return true;
      if (isIsland) {
        if (!isSelected && (bx < this.X(wx0) || bx + nameWidth > this.X(wx1))) return false;
        return by >= this.Y(wy0) && cy <= this.Y(wy1);
      }
      const midY = cy - nameHeight / 2;
      if (!inside(cx, midY, 0)) return false;
      const left = inside(cx - nameWidth / 4, midY, 1);
      return fit === 2 ? left && inside(cx + nameWidth / 4, midY, 2) : left || inside(cx + nameWidth / 4, midY, 2);
    };
    const subtitleFits = (cx: number, cy: number, fit: Fit) => {
      if (!subtitle) return false;
      const bx = cx - subtitleWidth / 2;
      const by = cy + SUBTITLE_OFFSET_PX - subtitleHeight;
      if ((reserveMarkers && !onScreen(bx, by, subtitleWidth, subtitleHeight)) || hits(bx, by, subtitleWidth, subtitleHeight)) return false;
      return fit === 0 || inside(cx, by + subtitleHeight / 2, 3);
    };
    type Spot = { at: [number, number]; subtitle: boolean };
    let spot: Spot | null = null;
    const tryPoint = (cx: number, cy: number, fit: Fit, fixed = true): boolean => {
      candidate = fixed ? nextCandidate++ : undefined;
      if (!nameFits(cx, cy, fit)) return false;
      const withSubtitle = subtitleFits(cx, cy, fit);
      if (!subtitle || withSubtitle) {
        spot = { at: [cx, cy], subtitle: withSubtitle };
        return true;
      }
      spot ??= { at: [cx, cy], subtitle: false };
      return false;
    };
    const [cx, cy] = doc.districts[String(d)].c;
    const columns = [0.5, 0.35, 0.65, 0.2, 0.8, 0.08, 0.92];
    const scanGrid = (rows: number[], fit: Fit) => {
      for (const row of rows) {
        const py = this.Y(wy0 + (wy1 - wy0) * row);
        for (const column of columns) {
          if (tryPoint(this.X(wx0 + (wx1 - wx0) * column), py, fit)) return true;
        }
      }
      // A name-only spot also wins this tier, after checking every point
      // for a spot that fits the subtitle.
      return spot !== null;
    };
    const sx0 = this.X(wx0), sx1 = this.X(wx1), sy0 = this.Y(wy0), sy1 = this.Y(wy1);
    // Tier 3: a fine grid over a mainland district wholly on screen (the
    // overview case, where file-count priority between neighbours is what
    // the reader sees). Up to 20 rows, top first, each row centre-out,
    // with the looser half-on-the-district test. CI review follow-up 2:
    // dify's "deploy & app-publisher" is about 80 px wide at fit, crowded by
    // hub rings and its neighbours' names; the coarse rows above missed the
    // gap a person can see. Kept to wholly visible districts so zooming in
    // does not add district names in the lower part of the view.
    const scanFineGrid = (fit: Fit) => {
      const eligible = !isIsland && sx0 >= 0 && sy0 >= 0 && sx1 <= this.VW && sy1 <= this.VH &&
        sx1 - sx0 >= nameWidth / 4 && sy1 > sy0;
      if (!eligible) return false;
      const rowCount = Math.min(20, Math.max(1, Math.floor((sy1 - sy0) / 6)));
      const columnOrder = [4, 3, 5, 2, 6, 1, 7, 0, 8];
      for (let row = 0; row < rowCount; row++) {
        const py = sy0 + ((sy1 - sy0) * (row + 0.5)) / rowCount;
        for (const column of columnOrder) {
          const px = sx0 + ((sx1 - sx0) * (column + 0.5)) / columnOrder.length;
          if (tryPoint(px, py + nameHeight / 2, fit)) return true;
        }
      }
      return spot !== null;
    };
    const visibleGrid = () => {
      const vx0 = Math.max(0, sx0);
      const vx1 = Math.min(this.VW, sx1);
      const vy0 = Math.max(0, sy0);
      const vy1 = Math.min(this.VH, sy1);
      const visible: Array<{ at: [number, number]; distance: number; index: number }> = [];
      if (vx1 <= vx0 || vy1 <= vy0) return visible;
      const n = 9;
      for (let row = 0; row < n; row++) for (let column = 0; column < n; column++) {
        const px = vx0 + ((vx1 - vx0) * (column + 0.5)) / n;
        const py = vy0 + ((vy1 - vy0) * (row + 0.5)) / n;
        visible.push({ at: [px, py + nameHeight / 2], distance: Math.hypot(px - (vx0 + vx1) / 2, py - (vy0 + vy1) / 2), index: visible.length });
      }
      return visible.sort((a, b) => a.distance - b.distance || a.index - b.index);
    };
    let visible: ReturnType<typeof visibleGrid> | undefined;
    const search = (fit: 0 | 2) => {
      if (isIsland) {
        if (tryPoint(this.X(cx), this.Y(cy), fit) ||
            scanGrid(isSelected ? [0.16, 0.3, 0.04, 0.42, 0.56, 0.72, 0.88] : [0.16, 0.3, 0.04, 0.42], fit)) return;
      } else {
        if (scanGrid([0.16, 0.24, 0.08, 0.32, 0.4], fit) ||
            tryPoint(this.X(cx), this.Y(cy), fit) ||
            scanGrid([0.5, 0.6, 0.7, 0.8, 0.9], fit) ||
            scanFineGrid(fit === 2 ? 1 : 0)) return;
      }
      if (!isSelected) return;
      visible ??= visibleGrid();
      for (const { at: [px, py] } of visible) {
        if (tryPoint(px, py, fit, false)) return;
      }
    };
    search(2);
    if (isSelected && !spot) search(0);
    return spot;
  }

  /** Phone labels keep their mainland-first order and center anchors. Every
   * profile reserves live chrome, hub rings and symbol-card labels
   * first (paint()); desktop/tablet then place selected and hovered districts
   * before the descending file-count/id remainder. */
  private placeDistrictLabels(g: SVGGElement, alwaysDrawn: Set<number>, islandFadeFloorZf: number, islandExceptionDistricts: Set<number>, placed: Array<[number, number, number, number]>, desktopLabels: boolean, reserveMarkers: boolean, placementDependencies: LabelBox[], grid: LabelCollisionGrid) {
    const { doc, geo } = this.state!;
    const hits = (x: number, y: number, w: number, h: number) => grid.overlaps([x, y, w, h]);
    // docs/UX.md §8.1: district names and their subtitles are UI text, in
    // Archivo, and measured with Archivo's own advance widths
    // (labelMetrics.ts) -- not the old `length * size * 0.62`, which was
    // IBM Plex Mono's advance and over- or under-reserved a proportional
    // face depending on the letters.
    const put = (x: number, y: number, txt: string, size: number, op: number, weight?: number, dk?: number, mono = false, chosen = false) => {
      const w = mono ? txt.length * size * 0.62 : archivoLabelWidth(txt, size, weight ?? 400);
      const h = size * 1.25;
      const box: [number, number, number, number] = [x - w / 2, y - h, w, h];
      if ((reserveMarkers && (box[0] < 0 || x + w / 2 > this.VW || box[1] < 0 || y > this.VH)) || grid.overlaps(box)) {
        // The search and final clipping tests use different arithmetic.
        // A chosen spot omitted at the edge still affects placement.
        if (chosen) placementDependencies.push(box);
        return false;
      }
      placed.push(box);
      grid.add(box);
      const t = el("text", {
        x: x.toFixed(1),
        y: y.toFixed(1),
        "font-size": size,
        "text-anchor": "middle",
        fill: "var(--ink)",
        "fill-opacity": op,
        "font-family": mono ? "IBM Plex Mono, monospace" : MAP_LABEL_FONT,
        "paint-order": "stroke",
        stroke: "var(--canvas)",
        "stroke-width": 3.2,
        "stroke-linejoin": "round",
        // The collision-box width this label reserved, so a check can compare
        // it with what the browser actually drew (checkLabelsFitTheirBoxes).
        "data-label-box": w.toFixed(1),
      });
      // Keep the existing map-label halo explicit on desktop district names
      // and subtitles so roads cannot read through their translucent glyphs.
      if (desktopLabels) {
        t.style.strokeWidth = "3.2px";
        t.style.strokeOpacity = "1";
        if (mono) t.style.fillOpacity = "0.82";
      }
      if (weight) t.setAttribute("font-weight", String(weight));
      // Issue #82 A1 scope item 6: a label text glyph is painted, so it's
      // hit-testable by default -- without an explicit data-k, a tap that
      // landed on a district subtitle fell through to nothing and stepped
      // back the selection instead of selecting the district it names.
      // (placeDistrictLabels only ever labels districts -- no `fi`/file-index
      // case here; that half of A1's fix lives in placeContentLabels's own
      // `put()`, the one that actually draws file labels.)
      if (dk != null) {
        t.setAttribute("class", "hit");
        t.setAttribute("pointer-events", "all");
        t.setAttribute("data-k", "d:" + dk);
      }
      t.textContent = txt;
      g.appendChild(t);
      return true;
    };
    const compact = compactMap(this.mapBoxW, this.mapBoxH);
    const zf = this.k / this.fitScale();
    let selectedDistrict: number | null = this.state!.selD;
    if (selectedDistrict == null && this.state!.sel != null) selectedDistrict = D_(doc, this.state!.sel);
    let hoveredDistrict: number | null = null;
    if (this.hoverKey) {
      const districtHover = /^d:(\d+)$/.exec(this.hoverKey);
      const fileHover = /^f:(\d+)$/.exec(this.hoverKey);
      const symbolHover = /^hs:(\d+)$/.exec(this.hoverKey);
      if (districtHover) hoveredDistrict = Number(districtHover[1]);
      else if (fileHover && doc.N[Number(fileHover[1])]) hoveredDistrict = D_(doc, Number(fileHover[1]));
      else if (symbolHover) {
        const symbol = this.symLocalByGlobal.get(Number(symbolHover[1]));
        const file = symbol?.decoded.raw.symbols[symbol.local]?.[0];
        if (file != null) hoveredDistrict = D_(doc, file);
      }
    }
    let districtOrder = this.labelDistrictIds;
    if (desktopLabels) {
      const allowed = new Set(this.desktopLabelDistrictIds);
      const seen = new Set<string>();
      districtOrder = [];
      // Phase 7b: a district lit from the panel (an index row under the
      // pointer or the keyboard, §5 linked hover) is the hovered district seen
      // from the other side, so it takes the hovered slot's priority here --
      // through this same greedy, no-overlap placement, never around it. Like
      // a map hover, lighting a row does not itself repaint; the order holds
      // for whatever paint comes next.
      const lit = this.overviewDistricts ? this.desktopLabelDistrictIds.filter((id) => this.overviewDistricts!.has(Number(id))).map(Number) : [];
      for (const d of [selectedDistrict, hoveredDistrict, ...lit]) {
        if (d == null) continue;
        const key = String(d);
        if (allowed.has(key) && !seen.has(key)) {
          districtOrder.push(key);
          seen.add(key);
        }
      }
      for (const d of this.desktopLabelDistrictIds) if (!seen.has(d)) districtOrder.push(d);
    } else {
      // Phones keep the mainland-first order, but the selected and hovered
      // districts are placed before it: a selected district's own name is
      // what the reader looks for first, and a greedy pass that reaches it
      // last can find its room taken by neighbours.
      const allowed = new Set(this.labelDistrictIds);
      const first: string[] = [];
      for (const d of [selectedDistrict, hoveredDistrict]) {
        if (d != null && allowed.has(String(d)) && !first.includes(String(d))) first.push(String(d));
      }
      if (first.length) districtOrder = [...first, ...this.labelDistrictIds.filter((id) => !first.includes(id))];
    }
    // Phone's A5 order still gives mainlands priority over islands; desktop
    // follows its selected/hovered/size order. An island's `put()` only
    // succeeds where that greedy order leaves room, preserving the fade and
    // the sparse label budget. Unconnected districts have no polygon and
    // are listed off-map instead.
    for (const d of districtOrder) {
      const cls = districtClass(doc.districts[d]);
      const isIsland = cls === "island";
      // Issue #63: the SAME fade the polygon and its file dots use (see
      // islandFadeForDistrict) -- a label/badge is the district's own
      // wayfinding text, so it has to disappear and reappear in lockstep
      // with the place it names, never lagging or leading it. Skipped
      // entirely below the visibility threshold (like the polygon), rather
      // than placed at ~0 opacity, so an invisible island's name can't still
      // consume a slot in the label collision budget (`hits()` below) that a
      // visible label might have wanted.
      const iFade = isIsland ? this.islandFadeForDistrict(+d, zf, islandFadeFloorZf, islandExceptionDistricts) : 1;
      if (isIsland && !this.islandFadeVisible(iFade)) continue;
      const c = geo !== "t" ? doc.districts[d].c : tmCentre(doc, +d);
      // Desktop/tablet (geo !== "t") ignore this centre and pick their own
      // spot in desktopDistrictLabelSpot, starting in the upper part.
      let x = this.X(c[0]);
      const y = this.Y(c[1]);
      // docs/UX.md §8.1: nothing under 12 px. The phone formula used to start
      // at 10.5 px (zf 0.5) and read 11 px at fit.
      const size = compact ? Math.min(13, Math.max(MIN_LABEL_PX, 10 + zf)) : Math.min(17, Math.max(MIN_LABEL_PX, 12 + zf));
      // Islands read as minor: smaller, dimmer, lighter weight, and no "N
      // files" subtitle -- with up to hundreds of them on a real repo, a
      // second line per label would be its own kind of clutter even after
      // the priority sort above thins the count that gets placed at all.
      // Phone keeps the prior zoomed-in offset above the district centre.
      // Desktop uses the upper polygon band above; file marks keep their own
      // anchors in the denser lower part.
      const labelSize = isIsland ? Math.max(MIN_LABEL_PX, size * 0.75) : size;
      const isSelected = selectedDistrict === +d;
      let labelY = desktopLabels ? y : !isIsland && zf > 1 ? y - 32 : y;
      // Islands stay "minor" by weight and opacity; their old 0.75x size put
      // them under 12 px, so it is floored like every other label.
      let labelPlaced = false;
      let desktopSubtitleAllowed = false;
      if (desktopLabels && geo !== "t") {
        if (reserveMarkers && !isSelected && (x < 0 || x > this.VW || y < 0 || y > this.VH)) {
          const bounds = this.districtWorldBounds.get(+d);
          if (!bounds) continue;
          const [wx0, wy0, wx1, wy1] = bounds;
          // X and Y increase with the positive camera scale. With both
          // the bounds and centroid offscreen, no tier can fit a name.
          if (this.X(wx1) < 0 || this.X(wx0) > this.VW ||
              this.Y(wy1) < 0 || this.Y(wy0) > this.VH) continue;
        }
        const spot = this.desktopDistrictLabelSpot(+d, doc.names[d], labelSize, isIsland, isSelected, hits, reserveMarkers);
        if (spot) {
          [x, labelY] = spot.at;
          labelPlaced = put(x, labelY, doc.names[d], labelSize, (isIsland ? 0.5 : 0.82) * iFade, isIsland ? 500 : 600, +d, false, true);
          desktopSubtitleAllowed = labelPlaced && spot.subtitle;
        }
      } else if (desktopLabels) {
        const offsets: Array<[number, number]> = isSelected
          ? [[0, 0], [-28, 0], [28, 0], [-56, 0], [56, 0], [0, -18], [0, 18], [0, -36], [0, 36]]
          : [[0, 0], [-24, 0], [24, 0], [0, -18], [0, 18]];
        const nameWidth = archivoLabelWidth(doc.names[d], labelSize, isIsland ? 500 : 600);
        const nameHeight = labelSize * 1.25;
        const candidate = offsets.map(([dx, dy]) => [x + dx, y + dy] as [number, number]).find(([candidateX, candidateY]) => {
          const box: [number, number, number, number] = [candidateX - nameWidth / 2, candidateY - nameHeight, nameWidth, nameHeight];
          return (!reserveMarkers || (box[0] >= 0 && box[0] + box[2] <= this.VW && box[1] >= 0 && candidateY <= this.VH)) && !hits(...box);
        });
        if (candidate) {
          [x, labelY] = candidate;
          labelPlaced = put(x, labelY, doc.names[d], labelSize, (isIsland ? 0.5 : 0.82) * iFade, isIsland ? 500 : 600, +d, false, true);
        }
        desktopSubtitleAllowed = labelPlaced;
      } else {
        // Phone: hub rings and chrome are reserved before any name, so
        // the centre anchor alone left most overview names without room
        // (dify at fit: 8 -> 2). Nearby anchors are tried in a fixed order,
        // and an off-centre one only counts while the name's middle and one
        // quarter point stay inside this district's own outline -- a name
        // that slid into a neighbour would label the wrong place. The
        // tilemap has no such outline (its centres are the tile centres), so
        // there only the box-fit rule applies.
        const nameWidth = archivoLabelWidth(doc.names[d], labelSize, isIsland ? 500 : 600);
        const nameHeight = labelSize * 1.25;
        const inOwnDistrict = (cx: number, cy: number) => {
          if (geo === "t") return true;
          const midY = cy - nameHeight / 2;
          const at = (sx: number) => this.districtContains(+d, (sx - this.tx) / this.k, (midY - this.ty) / this.k);
          // Centre plus at least one quarter point, desktop's tier-3 rule: at
          // fit a long name is wider than its district, so demanding both
          // quarter points would drop it, but its middle never leaves home.
          return at(cx) && (at(cx - nameWidth / 4) || at(cx + nameWidth / 4));
        };
        let candidate: [number, number] | undefined = PHONE_DISTRICT_LABEL_OFFSETS.map(([dx, dy]) => [x + dx, labelY + dy] as [number, number]).find(([candidateX, candidateY], i) => {
          const box: [number, number, number, number] = [candidateX - nameWidth / 2, candidateY - nameHeight, nameWidth, nameHeight];
          if (box[0] < 0 || box[0] + box[2] > this.VW || box[1] < 0 || candidateY > this.VH) return false;
          if (hits(...box)) return false;
          return i === 0 || inOwnDistrict(candidateX, candidateY);
        });
        // The selected district's own name is what the sheet is about: when
        // no nearby anchor fits, it gets desktop's wider search (grids over
        // the district, then over its visible part, then unconstrained by
        // the outline), still through the same reserved boxes.
        if (!candidate && isSelected && geo !== "t") {
          const spot = this.desktopDistrictLabelSpot(+d, doc.names[d], labelSize, isIsland, true, hits, true);
          candidate = spot?.at;
          // The desktop search prefers a spot with subtitle clearance even
          // when the phone only uses the name.
          if (spot?.subtitle) {
            const [cx, cy] = spot.at;
            const w = `${doc.districts[d].size} files`.length * MIN_LABEL_PX * 0.62;
            const h = MIN_LABEL_PX * 1.25;
            placementDependencies.push([cx - w / 2, cy + SUBTITLE_OFFSET_PX - h, w, h]);
          }
        }
        if (candidate) {
          [x, labelY] = candidate;
          labelPlaced = put(x, labelY, doc.names[d], labelSize, (isIsland ? 0.5 : 0.82) * iFade, isIsland ? 500 : 600, +d, false, true);
        }
      }
      // Issue's scope item 2: a "+N files" badge once #49's budget is
      // actually hiding members of this district AND the name label itself
      // found room -- a floating count with no name above it would read
      // like the file-label bug #48's own comment warns about ("a floating
      // name with nothing under it reads as a bug"). It takes the name
      // label's slot (mainland's "N files" subtitle, or an island's blank
      // second line) rather than adding a third line, so it costs no extra
      // vertical room and can't newly collide with anything the old
      // subtitle didn't already contend with. Tappable with the SAME
      // data-k="d:..." the district polygon and name label already use
      // (put()'s dk param) -- a tap on it is a district tap, not a new
      // touch path. Placement/overlap goes through the same `put()`/`hits()`
      // budget as every other label here, so it's deterministic and can
      // never overlap a previously placed label -- it simply doesn't render
      // if there's no room, the same trade every label on this map makes.
      // B4 scope item 1: "+N files" badges are a #48 dot-thinning artefact --
      // footprint mode never thins (every file always draws its own
      // footprint), so there is never a hidden count to report there.
      if (labelPlaced) this.labelledDistricts.add(+d);
      const hidden = !desktopLabels && labelPlaced && !this.hasFootprints ? this.hiddenFileCount(+d, alwaysDrawn) : 0;
      if (desktopLabels && labelPlaced && desktopSubtitleAllowed && !isIsland) {
        put(x, labelY + SUBTITLE_OFFSET_PX, `${doc.districts[d].size} files`, MIN_LABEL_PX, 0.45, undefined, +d, true, geo !== "t");
      } else if (hidden > 0) {
        // 12 px (was 8.5/9.5) and a 16 px line below the name (was 10/13):
        // a 12 px line's box is 15 px tall, so the old offsets would have put
        // its box inside the name's and hits() would always reject it.
        put(x, labelY + SUBTITLE_OFFSET_PX, `+${hidden} files`, MIN_LABEL_PX, (isIsland ? 0.55 : 0.7) * iFade, 600, +d);
        // Issue #82 A1 scope item 6: the "+N files" badge above already
        // passed `+d` as `dk`; the plain "N files" subtitle below (shown
        // instead, once nothing is hidden) had not, and so had no data-k at
        // all -- the exact bug this issue's scope item 6 calls out.
      } else if (!desktopLabels && zf < 1.8 && !compact && !isIsland) {
        // Not on desktop/tablet (review follow-up 2): §5 places a name and
        // its subtitle as one unit above, and this legacy line used to run
        // whenever that unit lost its subtitle -- or its name -- drawing an
        // "N files" with no district name over it.
        put(x, labelY + SUBTITLE_OFFSET_PX, doc.districts[d].size + " files", MIN_LABEL_PX, 0.45, undefined, +d);
      }
    }
  }

  /** A4 (hubs, issue #82): every visible hub's ring + centre dot, plus its
   * (screen-space) label anchor for `placeHubLabels` to place later --
   * rings are never gated by the label collision budget ("the ring is
   * tappable", spec; the number of RINGS is not what the spec caps, only
   * labels). Drawn from paint() after roads and the per-file dot loop, so a
   * ring's hit target -- a plain `data-k="f:i"`, the SAME key the file's own
   * dot uses, so tapping either selects the same file -- sits above both
   * (spec: "its hit target sits ABOVE roads"). Returns the on-screen
   * candidates rather than placing labels itself: label placement runs
   * LATER, after folder labels (see paint()'s own comment on relative
   * priority among hub labels/folder labels/file labels -- hubs did
   * not exist before this PR and folder labels did, so folder labels keep
   * the priority they already had rather than losing it to a brand-new
   * label kind). */
  /** Issue #82 C2 scope item 6: on a dense repo (dify) at fit zoom on a
   * phone, hub rings pack edge to edge -- ~100 of them, per the spec's own
   * measurement. Declutters deterministically, over the candidates in their
   * ALREADY fan-in-descending rank (computeHubs, issue #82 A4): the top 12
   * by fan-in are always eligible (spec), so they can never be hidden by a
   * bigger neighbour or a district cap; every candidate after that is
   * dropped if its on-screen circle overlaps one already kept -- since
   * rank order and ring radius both track fan-in (hubRingRadius is
   * monotonic in it), every circle already kept at this point has a radius
   * >= this candidate's, so a plain overlap test IS "overlaps a
   * larger-or-equal ring" without a separate size comparison. Districts are
   * additionally capped by their own on-screen area: `sqrt(area)/50` more
   * rings per district beyond a floor of 3, so a huge on-screen district
   * doesn't lose ALL its rings to overlap with one one giant hub, while a
   * small one doesn't get crowded past what its own screen space can
   * legibly hold -- chosen because it scales with the same "on-screen
   * footprint size" quantity every other density gate in this file already
   * keys off (districtFootprintsLarge, the #48 dot budget), not an
   * independent constant.
   *
   * Compact map boxes (issue #214, owner 2026-09-29) are stricter: at fit on
   * a phone ~40 rings took the room the district names needed (dify portrait
   * named 5 of 19). There the cap is `max(1, floor(sqrt(area)/100))` per
   * district, and the top-12 exemption covers neither the cap nor the overlap
   * test. The area is the district's on-screen area, which scales with k², so
   * rings return as you zoom in, the way symbols only appear when there is
   * room. Desktop and tablet keep the rules above unchanged. Ring order is
   * the candidates' fan-in rank, so the same input gives the same rings. */
  private declutterHubCandidates<T extends { hub: { i: number }; cx: number; cy: number; r: number }>(
    candidates: readonly T[],
    compact: boolean,
  ): T[] {
    const { doc } = this.state!;
    const TOP_ALWAYS_ELIGIBLE = 12;
    const kept: T[] = [];
    const districtCount = new Map<number, number>();
    const districtCap = new Map<number, number>();
    const capFor = (d: number): number => {
      let cap = districtCap.get(d);
      if (cap == null) {
        const areaPx = (this.districtArea.get(d) ?? 0) * this.k * this.k;
        const side = Math.sqrt(Math.max(areaPx, 0));
        cap = compact ? Math.max(1, Math.floor(side / 100)) : Math.max(3, Math.floor(side / 50));
        districtCap.set(d, cap);
      }
      return cap;
    };
    for (let idx = 0; idx < candidates.length; idx++) {
      const c = candidates[idx];
      const always = !compact && idx < TOP_ALWAYS_ELIGIBLE;
      if (!always) {
        const overlapsLarger = kept.some((k) => Math.hypot(k.cx - c.cx, k.cy - c.cy) < k.r + c.r);
        if (overlapsLarger) continue;
        const d = D_(doc, c.hub.i);
        const used = districtCount.get(d) ?? 0;
        if (used >= capFor(d)) continue;
      }
      kept.push(c);
      const d = D_(doc, c.hub.i);
      districtCount.set(d, (districtCount.get(d) ?? 0) + 1);
    }
    return kept;
  }

  private hubCandidates(): HubRingCandidate[] {
    const { hubs, maxFi } = this.hubSet;
    const compact = compactMap(this.mapBoxW, this.mapBoxH);
    const rawCandidates: HubRingCandidate[] = [];
    for (const hub of hubs) {
      if (!this.hasFileGeometry(hub.i)) continue;
      if (this.unconnectedDistricts.has(D_(this.state!.doc, hub.i))) continue;
      const p = this.anchor(hub.i);
      const cx = this.X(p[0]);
      const cy = this.Y(p[1]);
      const r = hubRingRadius(hub.fi, maxFi, compact);
      if (cx < -r - 20 || cx > this.VW + r + 20 || cy < -r - 20 || cy > this.VH + r + 20) continue;
      rawCandidates.push({ hub, cx, cy, r });
    }
    return this.declutterHubCandidates(rawCandidates, compact);
  }

  private drawHubRings(g: SVGGElement, candidates: HubRingCandidate[] = this.hubCandidates()): HubRingCandidate[] {
    const { doc } = this.state!;
    for (const { hub, cx, cy, r } of candidates) {
      g.appendChild(
        el("circle", {
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: r.toFixed(2),
          fill: "none",
          stroke: "var(--ink)",
          // Explicit, in px: an unset stroke-width defaults to 1 USER unit,
          // which is a WORLD unit at this point in the render (before any
          // zoom transform) on some paths in the prototype -- "an unset
          // stroke-width on a circle bit the prototype" (spec). Every
          // attribute here is already a screen-space px value (this.X/Y,
          // hubRingRadius), so this one has to be too.
          "stroke-width": 1.6,
          "pointer-events": "none",
          "data-k": "f:" + hub.i,
          // Test marker only (no visual/behavioural effect): lets
          // check-view-stability.mjs count actual decluttered hub rings
          // directly, instead of relying on stroke/fill coincidence with
          // some other circle kind.
          "data-hub-ring": hub.i,
        }),
      );
      g.appendChild(
        el("circle", { cx: cx.toFixed(1), cy: cy.toFixed(1), r: 1.6, fill: "var(--ink)", "pointer-events": "none" }),
      );
      const hit = el("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: (r + (this.TOUCH ? 11 : 5)).toFixed(1),
        fill: "transparent",
        class: "hit",
        "pointer-events": "all",
        "data-k": "f:" + hub.i,
      });
      const title = el("title");
      title.textContent = `${doc.F[hub.i]}\nhub · fan-in ${hub.fi}`;
      hit.appendChild(title);
      g.appendChild(hit);
    }
    return candidates;
  }

  /** The text half of A4's hubs: "name · FI" for as many hub-ring candidates
   * as this zoom's budget and the shared `placed` collision list allow.
   * Split out of drawHubRings (see its own comment) so the CALLER controls
   * where hub labels sit in the shared placement priority -- paint() calls
   * this from inside placeContentLabels, after folder labels and before
   * file labels. */
  private placeHubLabels(g: SVGGElement, zf0: number, candidates: HubRingCandidate[], placed: LabelCollisionGrid, desktopLabels: boolean, reserveMarkers: boolean) {
    if (candidates.length === 0) return;
    const compact = compactMap(this.mapBoxW, this.mapBoxH);
    // "The number of hub labels is capped by zoom" (spec) -- growing in from
    // nothing at a zoomed-out overview (where a name per hub would be
    // illegible clutter on top of the district names this PR just made
    // unconditional) to a generous cap once zoomed in enough that few hubs
    // are on screen at once anyway. Tuned by eye against the corpus
    // fixtures, not derived from a measurement -- see the PR description;
    // the shared collision list is what actually keeps this legible
    // regardless of the exact numbers.
    const labelBudget = zf0 < 1.3 ? 0 : zf0 < 2.2 ? 8 : Math.min(candidates.length, compact ? 20 : 40);
    let labelled = 0;
    for (const { hub, cx, cy, r } of candidates) {
      if (labelled >= labelBudget) break;
      const text = `${hub.name} · ${hub.fi}`;
      const size = MONO_LABEL_PX;
      const w = text.length * size * 0.62;
      const h = size * 1.25;
      let lx = cx + r + 4;
      let ly = cy + 3.5;
      if (desktopLabels) {
        const positions: Array<[number, number]> = [
          [lx, ly],
          [cx - r - 4 - w, ly],
          [cx - w / 2, cy - r - 5],
          [cx - w / 2, cy + r + size + 5],
        ];
        const clear = positions.find(([x, y]) =>
          (!reserveMarkers || (x >= 4 && x + w <= this.VW - 4 && y - h >= 4 && y <= this.VH - 4)) && !placed.overlaps([x, y - h, w, h]));
        if (!clear) continue;
        [lx, ly] = clear;
      } else if (placed.overlaps([lx, ly - h, w, h])) continue;
      if (reserveMarkers && (lx < 0 || lx + w > this.VW || ly - h < 0 || ly > this.VH)) continue;
      placed.add([lx, ly - h, w, h]);
      const t = el("text", {
        x: lx.toFixed(1),
        y: ly.toFixed(1),
        "font-size": size,
        "font-family": "IBM Plex Mono, monospace",
        "font-weight": 700,
        fill: "var(--ink)",
        stroke: "var(--canvas)",
        "stroke-width": 3,
        "pointer-events": "none",
        "data-label-box": w.toFixed(1),
      });
      t.textContent = text;
      g.appendChild(t);
      labelled++;
    }
  }

  /** A3 (import roads, issue #82): district-to-district import ribbons, from
   * `this.roadPlan` (which pairs get a road, and their world-space mouth
   * radii, are both picked once per document -- loadDocument) against the
   * CURRENT (k, tx, ty). Unlike `roadPlan` itself, the on-screen geometry
   * (exit points, the bezier, the ribbon's screen-space offsets) is
   * recomputed every real paint(), the same as every other shape in this
   * file. Called from paint() right after the district polygons and before
   * the per-file dot loop, so a ribbon is visually on top of the district
   * fill it crosses (and captures the tap -- "do not let the tap fall
   * through to the district underneath") while a file dot or hub ring drawn
   * later still wins over it. */
  private drawRoads(g: SVGGElement) {
    const { doc, lensRoads } = this.state!;
    const toScreen = (p: [number, number]): [number, number] => [this.X(p[0]), this.Y(p[1])];
    // Issue #348: the debt lens recolours roads instead of drawing its paths.
    // `cuts` maps an unordered pair to its suggested cuts, larger first.
    const cuts = new Map<string, CutRoad[]>();
    for (const road of lensRoads ?? []) {
      const key = `${Math.min(road.from, road.to)}-${Math.max(road.from, road.to)}`;
      cuts.set(key, [...(cuts.get(key) ?? []), road].sort((x, y) => y.edges - x.edges || x.from - y.from));
    }
    const maxCut = Math.max(1, ...(lensRoads ?? []).map((road) => road.edges));
    const plans = [...this.roadPlan];
    for (const key of cuts.keys()) {
      const flow = this.roadFlows.get(key);
      if (!flow || plans.some((plan) => plan.a === flow.a && plan.b === flow.b)) continue;
      let plan = this.extraRoadPlans.get(key);
      if (!plan) {
        plan = planRoad(doc, flow);
        this.extraRoadPlans.set(key, plan);
      }
      plans.push(plan);
    }
    // Include the screen-sized ribbon, chevrons and transparent hit stroke.
    const view = this.worldViewport(32);
    this.drawnRoads = plans.filter(plan => boundsOverlap(plan.bounds, view));
    for (const plan of this.drawnRoads) {
      // Dominant direction: the ribbon's single chevron (or the first of two)
      // always points the way most imports actually flow. A cut road's one
      // chevron points along its suggested cut instead (the larger one if
      // both directions are cut): 13 of semon's 15 cut pairs import both
      // ways, so traffic direction says nothing about what to remove.
      const cut = cuts.get(`${plan.a}-${plan.b}`)?.[0];
      const forward = cut ? cut.from === plan.a : plan.ab >= plan.ba;
      const p0 = forward ? plan.p0 : plan.p1;
      const p1 = forward ? plan.p1 : plan.p0;
      const raWorld = forward ? plan.raWorld : plan.rbWorld;
      const rbWorld = forward ? plan.rbWorld : plan.raWorld;
      const major = Math.max(plan.ab, plan.ba);
      const minor = Math.min(plan.ab, plan.ba);
      // "When minor/major >= 0.35, draw two chevrons ... pointing opposite
      // ways" (spec) -- a near-balanced pair of directed counts reads as
      // effectively bidirectional traffic.
      const both = !cut && major > 0 && minor / major >= 0.35;
      const widthPx = 1.5 + 6 * Math.sqrt(plan.total / this.roadMaxTotal);
      const geom = buildRoadGeom({
        p0,
        p1,
        raWorld,
        rbWorld,
        widthPx,
        bothDirections: both,
        k: this.k,
        toScreen,
      });
      const key = `r:${plan.a}:${plan.b}`;
      g.appendChild(
        el("path", {
          d: "M" + geom.polygon.map((p) => p[0].toFixed(1) + " " + p[1].toFixed(1)).join("L") + "Z",
          fill: cut ? "var(--lens-red)" : "var(--ink)",
          // A 2-edge cut stays a faint red, the map's largest cut near solid.
          "fill-opacity": cut ? (0.3 + 0.65 * Math.sqrt(cut.edges / maxCut)).toFixed(3) : 0.34,
          "pointer-events": "none",
          ...(cut ? { "data-lens-cut-road": key, "data-lens-cut-edges": cut.edges } : {}),
          // Carries the SAME data-k as the invisible hit path below (the
          // multi-polygon-district pattern this file already uses -- see
          // paint()'s district loop, one path per polygon, same data-k) so
          // hovering the road's hit path highlights the visible ribbon.
          "data-k": key,
        }),
      );
      // Issue #348: the cut direction is the point of a cut road, and the
      // ribbon's own notch was nearly invisible on its red at overview. One
      // larger chevron, re-centred from the geometry's mid-road chevron:
      // text-coloured over a canvas halo, wider than the ribbon, above it.
      if (cut) {
        const chev = geom.chevrons[0];
        const mx = (chev.back1[0] + chev.back2[0]) / 2, my = (chev.back1[1] + chev.back2[1]) / 2;
        const span = Math.hypot(chev.tip[0] - mx, chev.tip[1] - my) || 1;
        const ux = (chev.tip[0] - mx) / span, uy = (chev.tip[1] - my) / span;
        const cx = mx + ux * span * (0.5 / 1.1), cy = my + uy * span * (0.5 / 1.1);
        const size = Math.max(widthPx * 2.2, 14);
        const d = `M${(cx - ux * size * 0.45 - uy * size * 0.6).toFixed(1)} ${(cy - uy * size * 0.45 + ux * size * 0.6).toFixed(1)}`
          + `L${(cx + ux * size * 0.45).toFixed(1)} ${(cy + uy * size * 0.45).toFixed(1)}`
          + `L${(cx - ux * size * 0.45 + uy * size * 0.6).toFixed(1)} ${(cy - uy * size * 0.45 - ux * size * 0.6).toFixed(1)}`;
        const stroke = Math.max(2.5, size * 0.16);
        for (const [color, w] of [["var(--canvas)", stroke + 3], ["var(--on)", stroke]] as const) {
          g.appendChild(el("path", { d, fill: "none", stroke: color, "stroke-width": w.toFixed(2), "stroke-linecap": "round", "stroke-linejoin": "round", "pointer-events": "none", ...(color === "var(--on)" ? { "data-lens-cut-direction": key } : {}) }));
        }
      }
      for (const chev of cut ? [] : geom.chevrons) {
        g.appendChild(
          el("path", {
            d: `M${chev.back1[0].toFixed(1)} ${chev.back1[1].toFixed(1)}L${chev.tip[0].toFixed(1)} ${chev.tip[1].toFixed(1)}L${chev.back2[0].toFixed(1)} ${chev.back2[1].toFixed(1)}`,
            fill: "none",
            stroke: "var(--canvas)",
            "stroke-width": Math.max(widthPx * 0.28, 2.4).toFixed(2),
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "pointer-events": "none",
          }),
        );
      }
      // Transparent hit path: >= 10-12px wide regardless of the ribbon's
      // own (possibly much thinner) visible width, so a low-flow road stays
      // comfortably tappable on touch (spec) -- the sole pointer target for
      // the road (the visible ribbon fill above is pointer-events:none), so
      // hover/click both key off this element.
      const hit = el("path", {
        d: geom.hitD,
        fill: "none",
        stroke: "transparent",
        "stroke-width": Math.max(widthPx * 1.2, 12).toFixed(1),
        "stroke-linecap": "round",
        class: "hit",
        "pointer-events": "all",
        "data-k": key,
      });
      const nameA = doc.names[String(plan.a)] ?? `district ${plan.a}`;
      const nameB = doc.names[String(plan.b)] ?? `district ${plan.b}`;
      const title = el("title");
      title.textContent = `${nameA} → ${nameB}: ${plan.ab} imports\n${nameB} → ${nameA}: ${plan.ba} imports${cut ? `\nSuggested cut: ${doc.names[String(cut.from)] ?? `district ${cut.from}`} → ${doc.names[String(cut.to)] ?? `district ${cut.to}`}, ${cut.edges} edges` : ""}`;
      hit.appendChild(title);
      g.appendChild(hit);
    }
  }

  /** B4 (streets, issue #82 scope item 4): which neighbourhood pairs (inside
   * `d`) and which neighbourhood-to-other-district pairs get a street,
   * cached by `d` alone -- a district stays focused across many paints (a
   * hover, a pinch, a resize), and re-aggregating doc.E over the whole
   * district's edges on every one of those would repeat exactly the "per-
   * document work never repeats per paint" mistake roadPlan/hubSet/
   * districtOrder above exist to avoid, just keyed by "currently focused
   * district" instead of "document" -- so it's invalidated by district id
   * here rather than eagerly for every district in loadDocument(), since
   * most districts in a large map are never focused in one session. */
  private getStreetPlan(d: number) {
    if (this.streetCache?.d === d) return this.streetCache;
    const { doc } = this.state!;
    const neighbourhoods = doc.neighbourhoods!;
    const area = (n: Neighbourhood) => n.blob.reduce((sum, poly) => sum + polygonArea(poly), 0);
    const intra = selectStreetPairs(aggregateIntraDistrictFlows(doc, d)).flatMap(flow => {
      const forward = flow.ab >= flow.ba;
      const from = forward ? flow.a : flow.b;
      const to = forward ? flow.b : flow.a;
      const a = neighbourhoods[from], b = neighbourhoods[to];
      const ca = this.neighbourhoodCentroid.get(from), cb = this.neighbourhoodCentroid.get(to);
      if (!a || !b || !ca || !cb) return [];
      return [{ ...flow, ends: roadEnds(ca, cb, a.blob, b.blob, districtRadius(area(a)), districtRadius(area(b))) }];
    });
    const cross = selectCrossDistrictPairs(aggregateCrossDistrictFlows(doc, d)).flatMap(flow => {
      const a = neighbourhoods[flow.n], b = doc.districts[flow.d];
      const ca = this.neighbourhoodCentroid.get(flow.n);
      if (!a || !b || !ca) return [];
      return [{ ...flow, ends: roadEnds(ca, b.c, a.blob, b.blob, districtRadius(area(a)), districtRadius(districtWorldArea(b))) }];
    });
    const result = { d, intra, cross };
    this.streetCache = result;
    return result;
  }

  /** B4 scope item 4: streets inside a focused district -- neighbourhood <->
   * neighbourhood (solid ribbon, chevron(s), exactly roads.ts's own geometry
   * at a thinner width) and neighbourhood <-> other-mainland-district
   * (dashed, fainter, no ribbon fill -- see this method's own inline comment
   * for why a filled ribbon doesn't suit "dashed"). Both keyed as `data-k`
   * so hover/tap reuse drawRoads' own "r:" pattern one prefix over ("st:"),
   * including the two-neighbours-highlight/tap-card behaviour (setHover/
   * hoverContent/click all branch on it below). */
  private drawStreets(g: SVGGElement, focusedDistrict: number) {
    const { doc } = this.state!;
    if (!doc.neighbourhoods || !doc.file_neighbourhoods) return;
    const plan = this.getStreetPlan(focusedDistrict);
    const toScreen = (p: [number, number]): [number, number] => [this.X(p[0]), this.Y(p[1])];

    const intraMax = Math.max(1, ...plan.intra.map((f) => f.total));
    for (const f of plan.intra) {
      const na = doc.neighbourhoods[f.a];
      const nb = doc.neighbourhoods[f.b];
      const major = Math.max(f.ab, f.ba);
      const minor = Math.min(f.ab, f.ba);
      const both = major > 0 && minor / major >= 0.35;
      // Thinner than drawRoads' own 1.5 + 6*sqrt(...) (spec: "thinner
      // widths") -- a street is a smaller-scale road inside a district
      // that's already the size of the whole map a moment ago.
      const widthPx = 0.9 + 3 * Math.sqrt(f.total / intraMax);
      const geom = buildRoadGeom({
        ...f.ends,
        widthPx,
        bothDirections: both,
        k: this.k,
        toScreen,
      });
      const key = `st:n:${f.a}:${f.b}`;
      g.appendChild(
        el("path", {
          d: "M" + geom.polygon.map((p) => p[0].toFixed(1) + " " + p[1].toFixed(1)).join("L") + "Z",
          fill: "var(--ink)",
          "fill-opacity": 0.26,
          "pointer-events": "none",
          "data-k": key,
        }),
      );
      for (const chev of geom.chevrons) {
        g.appendChild(
          el("path", {
            d: `M${chev.back1[0].toFixed(1)} ${chev.back1[1].toFixed(1)}L${chev.tip[0].toFixed(1)} ${chev.tip[1].toFixed(1)}L${chev.back2[0].toFixed(1)} ${chev.back2[1].toFixed(1)}`,
            fill: "none",
            stroke: "var(--canvas)",
            "stroke-width": Math.max(widthPx * 0.3, 2).toFixed(2),
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "pointer-events": "none",
          }),
        );
      }
      const hit = el("path", {
        d: geom.hitD,
        fill: "none",
        stroke: "transparent",
        "stroke-width": Math.max(widthPx * 1.3, 10).toFixed(1),
        "stroke-linecap": "round",
        class: "hit",
        "pointer-events": "all",
        "data-k": key,
      });
      const title = el("title");
      title.textContent = `${na.label} → ${nb.label}: ${f.ab} imports\n${nb.label} → ${na.label}: ${f.ba} imports`;
      hit.appendChild(title);
      g.appendChild(hit);
    }

    const crossMax = Math.max(1, ...plan.cross.map((f) => f.total));
    for (const f of plan.cross) {
      const n = doc.neighbourhoods[f.n];
      const geom = buildRoadGeom({
        ...f.ends,
        widthPx: 0.8 + 2 * Math.sqrt(f.total / crossMax),
        bothDirections: false,
        k: this.k,
        toScreen,
      });
      const key = `st:c:${f.n}:${f.d}`;
      // Dashed and fainter (spec), and drawn as a STROKE along the same
      // quadratic-bezier centreline drawRoads/the intra-street ribbon above
      // use for their hit path (`geom.hitD`) rather than the filled ribbon
      // polygon -- a dash pattern on a filled shape isn't "a dashed line", it
      // just perforates the fill, which doesn't read as the lighter-weight,
      // secondary connection this is meant to be.
      g.appendChild(
        el("path", {
          d: geom.hitD,
          fill: "none",
          stroke: "var(--ink)",
          "stroke-width": 1.1,
          "stroke-opacity": 0.32,
          "stroke-dasharray": "5 4",
          "pointer-events": "none",
          "data-k": key,
        }),
      );
      const hit = el("path", {
        d: geom.hitD,
        fill: "none",
        stroke: "transparent",
        "stroke-width": 12,
        class: "hit",
        "pointer-events": "all",
        "data-k": key,
      });
      const title = el("title");
      const districtName = doc.names[String(f.d)] ?? `district ${f.d}`;
      title.textContent = `${n.label} → ${districtName}: ${f.out} imports\n${districtName} → ${n.label}: ${f.in} imports`;
      hit.appendChild(title);
      g.appendChild(hit);
    }
  }

  /** B4 scope item 1: a file's footprint -- its own `P` polygon, filled with
   * its neighbourhood's shade of its district's hue (map/neighbourhoods.ts,
   * map/geometry.ts's neighbourhoodShadeColor), stroked in a thin surface
   * colour so adjoining footprints read as tiles rather than one solid
   * fill. Returns whether the footprint was drawn, so the symbol-card pass
   * can use the same viewport and island visibility decisions. */
  private footprint(
    getGroup: () => SVGGElement,
    i: number,
    dim: ReadonlySet<number> | null,
    zf0: number,
    islandFadeFloorZf: number,
    islandExceptionDistricts: Set<number>,
    folderFiles: ReadonlySet<number> | null,
  ): boolean {
    const { doc, sel, layer } = this.state!;
    const d = D_(doc, i);
    const dIsland = this.islandFadeForDistrict(d, zf0, islandFadeFloorZf, islandExceptionDistricts);
    if (!this.islandFadeVisible(dIsland)) return false;
    let bounds = this.fileFootprintBounds.get(i);
    if (!bounds) {
      const poly = doc.P?.[i];
      if (!poly) return false;
      bounds = ringBounds(poly);
    }
    const [wx0, wy0, wx1, wy1] = bounds;
    const x0 = this.X(wx0);
    const y0 = this.Y(wy0);
    const x1 = this.X(wx1);
    const y1 = this.Y(wy1);
    const margin = 20;
    if (x1 < -margin || x0 > this.VW + margin || y1 < -margin || y0 > this.VH + margin) return false;
    const dAttr = this.getFileWorldPath(doc, i);
    if (!dAttr) return false;
    const g = getGroup();
    const faded = !!(dim && !dim.has(i));
    const neigh = doc.file_neighbourhoods?.[i];
    const shade = neigh != null ? this.neighbourhoodShade.get(neigh) ?? null : null;
    const fillColor = layer === "d" ? neighbourhoodShadeColor(doc, d, shade) : this.tint(i);
    // Same 0.2 (dimmed) / 0.85 (full strength) convention the dot loop's own
    // `baseOpacity` uses (a few blocks above, in the non-footprint branch) --
    // deliberately, not independently tuned: check-view-stability.mjs reads
    // an exact "0.2" fill-opacity as its "this file is dim" signal in
    // several checks (dimmed-on-selection, folder dim, package-layout dim),
    // and this file has no separate "is footprint mode" case for that
    // reasoning to live in -- reusing the identical constants is what keeps
    // those checks meaningful unchanged rather than needing a second,
    // footprint-specific dim signal.
    const baseOpacity = faded ? 0.2 : 0.85;
    const anchorWorld = this.anchor(i);
    const acx = this.X(anchorWorld[0]);
    const acy = this.Y(anchorWorld[1]);
    const path = el("path", {
      // data-cx/data-cy (screen space, the same anchor `panTo`/rings/labels
      // use): a rounded, cheap-to-read surrogate for "this file's on-screen
      // position" that a geometry-stability check can read straight off the
      // attribute instead of reparsing `d`'s point list -- the polygon's own
      // circle-mode equivalent (cx/cy) doesn't exist on a `path`.
      "data-cx": acx.toFixed(1),
      "data-cy": acy.toFixed(1),
      d: dAttr,
      fill: fillColor,
      "fill-opacity": dIsland === 1 ? baseOpacity : Math.round(baseOpacity * dIsland * 1000) / 1000,
      stroke: "var(--canvas)",
      "stroke-width": 0.7 / this.k,
      "stroke-opacity": faded ? 0.35 : 0.85,
      class: "hit",
      "pointer-events": "all",
      "data-k": "f:" + i,
      "data-footprint-cell": i,
      "data-footprint-district": d,
      "data-footprint-shade": shade == null ? "none" : shade,
    });
    const t = el("title");
    t.textContent = `${doc.F[i]}\n${LOC(doc, i)} loc · churn ${CH(doc, i)} · cplx ${CX_(doc, i)}`;
    path.appendChild(t);
    g.appendChild(path);
    if (sel === i) {
      g.appendChild(el("path", {
        d: dAttr, fill: "none", stroke: "var(--hot)", "stroke-width": 2.2,
        "stroke-linejoin": "miter",
        "vector-effect": "non-scaling-stroke",
        "pointer-events": "none", "data-selected-footprint": i,
      }));
    }
    // Same folder-highlight outline the dot/rect path draws (issue: folder
    // dimming matches #61's selection opacity) -- a separate pointer-free
    // element so the footprint's own hit area is untouched.
    if (folderFiles?.has(i)) {
      g.appendChild(el("path", {
        d: dAttr, fill: "none", stroke: "var(--ink)", "stroke-width": 1.4 / this.k,
        "stroke-linejoin": "miter",
        "pointer-events": "none", "data-folder-highlight": i,
      }));
    }
    return true;
  }

  /** District shading allows one fill per shade, with cached paths spliced
   * as needed to omit individually drawn or offscreen files. */
  private drawFootprintBatches(
    g: SVGGElement,
    districts: ReadonlySet<number>,
    detailView: Bounds,
    alwaysDrawn: ReadonlySet<number>,
    symbolGate: ReadonlySet<number>,
    faded: boolean,
    zf0: number,
    islandFadeFloorZf: number,
    islandExceptionDistricts: Set<number>,
  ) {
    if (!districts.size) return;
    const { doc } = this.state!;
    const districtsWithExclusions = new Set<number>();
    for (const files of [alwaysDrawn, symbolGate]) {
      for (const file of files) {
        if (!doc.N[file] || this.landmarkFiles.has(file)) continue;
        const d = D_(doc, file);
        if (districts.has(d)) districtsWithExclusions.add(d);
      }
    }

    const draws: { d: number; shade: number | null; first: number; path: string; islandFade: number }[] = [];
    for (const d of districts) {
      const distBounds = this.districtFootprintBounds.get(d);
      if (distBounds && !boundsOverlap(distBounds, detailView)) continue;
      const islandFade = this.islandFadeForDistrict(d, zf0, islandFadeFloorZf, islandExceptionDistricts);
      if (!this.islandFadeVisible(islandFade)) continue;
      const hasExclusions = districtsWithExclusions.has(d);
      for (const batch of this.getFootprintBatches(doc, d)) {
        const bounds = batch.bounds;
        if (bounds && !boundsOverlap(bounds, detailView)) continue;
        const contained = bounds && bounds[0] >= detailView[0] && bounds[1] >= detailView[1] &&
          bounds[2] <= detailView[2] && bounds[3] <= detailView[3];
        let first: number | undefined;
        let path = batch.path;
        if (contained && !hasExclusions) {
          first = batch.parts[0].file;
        } else {
          let start = 0;
          let runStart = 0;
          let visible = "";
          for (const { file, bounds: partBounds, end } of batch.parts) {
            const individuallyDrawn = hasExclusions && (alwaysDrawn.has(file) || symbolGate.has(file));
            // The first batch member still sets the shade order when offscreen.
            if (!individuallyDrawn) first ??= file;
            if (individuallyDrawn || (!contained && partBounds && !boundsOverlap(partBounds, detailView))) {
              if (runStart < start) visible += path.slice(runStart, start);
              runStart = end;
            }
            start = end;
          }
          if (runStart > 0) {
            // Each ring ends in Z and the next starts with M, so runs join directly.
            if (runStart < path.length) visible += path.slice(runStart);
            path = visible;
          }
        }
        if (path && first !== undefined) draws.push({ d, shade: batch.shade, first, path, islandFade });
      }
    }

    // The original file-index order also decides which shade paints on top
    // at shared edges. Keep that order when a file leaves its batch.
    draws.sort((a, b) => a.first - b.first);
    for (const { d, shade, path, islandFade } of draws) {
      g.appendChild(el("path", {
        d: path,
        fill: neighbourhoodShadeColor(doc, d, shade),
        "fill-opacity": Math.round((faded ? 0.2 : 0.85) * islandFade * 1000) / 1000,
        stroke: "var(--canvas)",
        "stroke-width": 0.7 / this.k,
        "stroke-opacity": Math.round((faded ? 0.35 : 0.85) * islandFade * 1000) / 1000,
        "data-footprint-batch": `${d}:${shade ?? "x"}`,
        "data-footprint-district": d,
        "data-footprint-shade": shade == null ? "none" : shade,
      }));
    }
  }

  private getFootprintBatches(doc: MapDocument, district: number): FootprintBatch[] {
    const cached = this.footprintBatches.get(district);
    if (cached) return cached;
    const byShade = new Map<number | null, FootprintBatch>();
    for (const file of this.districtFiles.get(district) ?? []) {
      const poly = doc.P?.[file];
      if (!poly || poly.length < 3 || this.landmarkFiles.has(file)) continue;
      const neighbourhood = doc.file_neighbourhoods?.[file];
      const shade = neighbourhood != null ? this.neighbourhoodShade.get(neighbourhood) ?? null : null;
      let batch = byShade.get(shade);
      if (!batch) {
        batch = { shade, path: "", parts: [], bounds: null };
        byShade.set(shade, batch);
      }
      batch.path += worldRingPath(poly);
      const bounds = this.fileFootprintBounds.get(file);
      batch.parts.push({ file, bounds, end: batch.path.length });
      if (bounds) batch.bounds = extendBounds(batch.bounds, bounds);
    }
    const batches = [...byShade.values()];
    for (const batch of batches) {
      // A footprint without indexed bounds still draws. Its batch cannot be culled as a unit.
      if (batch.parts.some(part => !part.bounds)) batch.bounds = null;
    }
    this.footprintBatches.set(district, batches);
    return batches;
  }

  /** B4 perf follow-up: is district `d`'s TYPICAL file large enough on
   * screen, at the CURRENT zoom, to justify drawing every one of its files
   * as its own DOM element? `districtMedianArea` (world units^2, one entry
   * per district, computed when its district is indexed)
   * scales into an on-screen px side length by `sqrt(area) * k` -- k, not
   * k^2, because area scales with k^2 and a LENGTH threshold (the spec's own
   * "~24px") needs one sqrt to get there. Recomputed here (not cached) since
   * it depends on the CURRENT k and this is an O(1) lookup + a sqrt, called
   * once per district per paint (dify: ~80 districts), not once per file. A
   * district with no measured median (no files with `P`, or none of its
   * files' polygons met the >=3-point sanity check) draws every file
   * individually -- the safe default when there's nothing to size a
   * decision on. */
  private static readonly LARGE_FOOTPRINT_PX = 24;
  private districtFootprintsLarge(d: number): boolean {
    const medianArea = this.districtMedianArea.get(d);
    if (!medianArea || medianArea <= 0) return true;
    return Math.sqrt(medianArea) * this.k >= MapRenderer.LARGE_FOOTPRINT_PX;
  }

  /** B4 scope item 2: each neighbourhood's blob stroked as a white (surface-
   * colour) gutter under a thin ink outline -- no fill of its own, no grid
   * (finding 24's removed terrain). Batched into ONE path per district for
   * every district except the currently FOCUSED one (issue #82 A3-style
   * z-order/perf precedent: districts, not neighbourhoods, are the usual
   * element count on this map) -- the focused district's own neighbourhoods
   * are drawn as SEPARATE elements instead, each carrying `data-k="n:<id>"`,
   * because streets (drawStreets) need to highlight exactly the two
   * neighbourhoods a hovered/tapped street connects, and a batched multi-
   * neighbourhood path has no way to expose one neighbourhood's outline on
   * its own (the SAME reason a multi-polygon district gets one path PER
   * polygon under a shared data-k rather than one path for all of them). */
  private drawNeighbourhoodGutters(g: SVGGElement, transform: string, detailView: Bounds, zf0: number, islandFadeFloorZf: number, islandExceptionDistricts: Set<number>, focusedDistrict: number | null, visible: ReadonlySet<number>) {
    const { doc } = this.state!;
    if (!doc.neighbourhoods) return;
    let world: SVGGElement | undefined;
    const appendGutter = (path: string, iFade: number, id?: string) => {
      if (!world) {
        world = el("g", { transform, "stroke-linejoin": "round", "pointer-events": "none" });
        g.appendChild(world);
      }
      world.appendChild(el("path", { d: path, fill: "none", stroke: "var(--canvas)", "stroke-width": 3.2 / this.k, "stroke-opacity": 0.9 * iFade }));
      const outline = el("path", {
        d: path, fill: "none", stroke: "var(--ink)", "stroke-width": 0.7 / this.k,
        "stroke-opacity": (id === undefined ? 0.3 : 0.35) * iFade,
      });
      if (id !== undefined) outline.setAttribute("data-k", "n:" + id);
      world.appendChild(outline);
    };
    for (const [d, ids] of this.districtNeighbourhoods) {
      if (!visible.has(d) || !ids.length) continue;
      const district = doc.districts[String(d)];
      if (!district || districtClass(district) === "unconnected") continue;
      const faint = districtClass(district) === "island";
      const iFade = faint ? this.islandFadeForDistrict(d, zf0, islandFadeFloorZf, islandExceptionDistricts) : 1;
      if (faint && !this.islandFadeVisible(iFade)) continue;
      const cache = this.getNeighbourhoodGutters(doc.neighbourhoods, d, ids);
      if (!cache.bounds || !boundsOverlap(cache.bounds, detailView)) continue;
      if (d === focusedDistrict) {
        for (const { id, path, blobs, bounds } of cache.items) {
          if (!boundsOverlap(bounds, detailView)) continue;
          const visiblePath = sliceVisibleGutters(path, blobs, bounds, detailView);
          if (visiblePath) appendGutter(visiblePath, iFade, id);
        }
      } else {
        const combined = sliceVisibleGutters(cache.path, cache.blobs, cache.bounds, detailView);
        if (combined) appendGutter(combined, iFade);
      }
    }
  }

  private getNeighbourhoodGutters(neighbourhoods: NonNullable<MapDocument["neighbourhoods"]>, district: number, ids: readonly string[]): NeighbourhoodGutters {
    const cached = this.neighbourhoodGutters.get(district);
    if (cached) return cached;
    let bounds: Bounds | null = null;
    let path = "";
    const blobs: GutterBlob[] = [];
    const items: NeighbourhoodGutter[] = [];
    for (const id of ids) {
      let itemBounds: Bounds | null = null;
      let itemPath = "";
      const itemBlobs: GutterBlob[] = [];
      for (const poly of neighbourhoods[id].blob) {
        if (poly.length < 3) continue;
        const box = ringBounds(poly);
        itemBounds = extendBounds(itemBounds, box);
        itemPath += worldRingPath(poly);
        itemBlobs.push({ bounds: box, end: itemPath.length });
        // The district path contains the same subpaths at a different offset.
        blobs.push({ bounds: box, end: path.length + itemPath.length });
      }
      if (!itemBounds) continue;
      items.push({ id, bounds: itemBounds, path: itemPath, blobs: itemBlobs });
      bounds = extendBounds(bounds, itemBounds);
      path += itemPath;
    }
    const gutters = { bounds, path, blobs, items };
    this.neighbourhoodGutters.set(district, gutters);
    return gutters;
  }

  /** B4 scope item 5: neighbourhood labels, from `neighbourhoods[id].label`.
   * With no district focused: >= 4 files AND on-screen short-side blob
   * extent >= 120px AND its anchor on screen (spec). Inside a focused
   * district: only THAT district's own neighbourhoods, >= 6 files, no extent
   * gate -- being focused already means zoomed in enough to read them.
   * Shares `placed` with every other label kind (called right after district
   * names in paint()). */
  private placeNeighbourhoodLabels(g: SVGGElement, placed: LabelCollisionGrid, selD: number | null, reserveMarkers: boolean, visible: ReadonlySet<number>) {
    const { doc } = this.state!;
    if (!doc.neighbourhoods) return;
    // Archivo, measured with its own widths -- see placeDistrictLabels.
    const put = (x: number, y: number, txt: string, size: number, dk: string) => {
      const w = archivoLabelWidth(txt, size, 400);
      const h = size * 1.25;
      // A centre on the map is not enough -- drop a name that would be
      // clipped at the map's edge on every profile.
      if (reserveMarkers && (x - w / 2 < 0 || x + w / 2 > this.VW || y - h < 0 || y > this.VH)) return;
      const box = [x - w / 2, y - h, w, h] as const;
      if (placed.overlaps(box)) return;
      placed.add(box);
      const t = el("text", {
        x: x.toFixed(1),
        y: y.toFixed(1),
        "font-size": size,
        "text-anchor": "middle",
        fill: "var(--ink)",
        "fill-opacity": 0.85,
        "font-family": MAP_LABEL_FONT,
        stroke: "var(--canvas)",
        "stroke-width": 3,
        class: "hit",
        "pointer-events": "all",
        "data-k": "n:" + dk,
        "data-neighbourhood-label": dk,
        "data-label-box": w.toFixed(1),
      });
      t.textContent = txt;
      g.appendChild(t);
    };
    // Determinism (CLAUDE.md): size-descending, ties by id ascending -- the
    // same rule every other label-priority sort in this file uses.
    const candidates: Array<{ id: string; size: number; label: string; x: number; y: number }> = [];
    const minFiles = selD == null ? NEIGHBOURHOOD_LABEL_MIN_FILES : NEIGHBOURHOOD_LABEL_MIN_FILES_FOCUSED;
    for (const d of visible) {
      if (selD != null && d !== selD) continue;
      const ids = this.districtNeighbourhoods.get(d);
      if (!ids) continue;
      for (const id of ids) {
        const n = doc.neighbourhoods[id];
        if (n.size < minFiles) continue;
        const c = this.neighbourhoodCentroid.get(id);
        if (!c) continue;
        const x = this.X(c[0]);
        const y = this.Y(c[1]);
        if (x < 0 || x > this.VW || y < 0 || y > this.VH) continue;
        if (selD == null) {
          const [bx0, by0, bx1, by1] = blobBox(n.blob);
          const shortSidePx = Math.min(bx1 - bx0, by1 - by0) * this.k;
          if (shortSidePx < NEIGHBOURHOOD_LABEL_MIN_EXTENT_PX) continue;
        }
        candidates.push({ id, size: n.size, label: n.label, x, y });
      }
    }
    candidates.sort((a, b) => b.size - a.size || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const { id, label, x, y } of candidates) {
      // docs/UX.md §8.1: 12 px on both profiles (was 10 phone / 11 desktop).
      put(x, y, label, MIN_LABEL_PX, id);
    }
  }

  // ---------------------------------------------------------------------
  // Issue #82 C2: symbol cards inside file footprints, rolled-up reference
  // lines, outline tree support. Ported from the owner's prototype
  // (arch20.body.html's drawSyms/symOn/expanded/rolled, ~lines 247-315) --
  // see symbolCards.ts's own top comment for what changed for this
  // product's richer server-side geometry (header_rings/module_rings that
  // the prototype never had).
  // ---------------------------------------------------------------------

  /** Decode every district React currently has symbols for (cheap: it's
   * just walking already-fetched, already-parsed JSON into lookup maps --
   * see symbolCards.ts's decodeDistrictSymbols). Populates symDecodedByDistrict/
   * symLocalByGlobal for every loaded district's own symbols, including
   * files outside the current card gate. Full documents also carry remote
   * endpoint rows, which must not replace an endpoint's own symbol entry. */
  private syncDecodedSymbols(districtSymbols: ReadonlyMap<number, DistrictSymbols>): void {
    if (districtSymbols !== this.symbolSource) {
      for (const d of changedDistricts(this.symbolSource ?? new Map(), districtSymbols)) {
        const previous = this.symDecodedByDistrict.get(d);
        if (previous) {
          previous.retainContourFiles(new Set());
          for (const global of previous.globalToLocal.keys()) {
            if (this.symLocalByGlobal.get(global)?.decoded === previous) this.symLocalByGlobal.delete(global);
          }
        }
        const raw = districtSymbols.get(d);
        if (raw) {
          const decoded = decodeDistrictSymbols(raw);
          const files = new Set(raw.files);
          this.loadedFilesByDistrict.set(d, files);
          this.symDecodedByDistrict.set(d, decoded);
          for (const [global, local] of decoded.globalToLocal) {
            if (files.has(raw.symbols[local][0])) this.symLocalByGlobal.set(global, { decoded, local });
          }
        } else {
          this.clearSymbolRequests(d);
          this.symDecodedByDistrict.delete(d);
        }
      }
      this.symbolSource = districtSymbols;
    }
  }

  private refreshDecodedSymbols(districtSymbols: ReadonlyMap<number, DistrictSymbols>, filesNeedingCards: readonly number[]): void {
    this.syncDecodedSymbols(districtSymbols);
    const cardFiles = new Set(filesNeedingCards);
    // Keep geometry warm across desktop pans while the district stays loaded.
    // Compact/touch views keep the smaller viewport-scoped cache.
    if (cardFiles.size === 0 || !this.HOVER || compactMap(this.mapBoxW, this.mapBoxH)) {
      for (const decoded of this.symDecodedByDistrict.values()) decoded.retainContourFiles(cardFiles);
    }
    if (this.gestures.active || this.wheelActive || this.animId != null) return;
    if (!this.callbacks.onNeedSymbolCards) {
      for (const file of cardFiles) {
        const d = D_(this.state!.doc, file);
        if (!districtSymbols.has(d)) this.requestFullSymbols(d);
      }
      return;
    }

    const view = this.worldViewport();
    const cx = (view[0] + view[2]) / 2;
    const cy = (view[1] + view[3]) / 2;
    const byDistrict = new Map<number, SymbolCardFile[]>();
    for (const file of cardFiles) {
      const district = D_(this.state!.doc, file);
      const bounds = this.fileFootprintBounds.get(file);
      if (!bounds || !boundsOverlap(bounds, view)) continue;
      const [x0, y0, x1, y1] = bounds;
      const dx = (x0 + x1) / 2 - cx;
      const dy = (y0 + y1) / 2 - cy;
      const shortSidePx = Math.min(x1 - x0, y1 - y0) * this.k;
      const depth = isClassExpanded(true, shortSidePx, false) ? "full" : "top";
      const candidate = { file, depth, distanceSquared: dx * dx + dy * dy } satisfies SymbolCardFile;
      const files = byDistrict.get(district);
      if (files) files.push(candidate);
      else byDistrict.set(district, [candidate]);
    }

    for (const files of byDistrict.values()) files.sort(compareSymbolCardFiles);
    const order = [...byDistrict.keys()].sort((a, b) =>
      Number(b === this.centerDistrict) - Number(a === this.centerDistrict) ||
      byDistrict.get(a)![0].distanceSquared - byDistrict.get(b)![0].distanceSquared || a - b);
    const requests = order.map(district => ({ district, files: byDistrict.get(district)! }));
    const demand = new Map(requests.flatMap(({ files }) => files.map(({ file, depth }) => [file, depth] as const)));
    const previous = [...this.symFilesAsked];
    // A change in distance only matters when it changes request order.
    if (demand.size === previous.length && [...demand].every(([file, depth], i) =>
      file === previous[i][0] && depth === previous[i][1]) &&
      order.length === this.symbolCardOrder.length && order.every((d, i) => d === this.symbolCardOrder[i])) return;
    this.symFilesAsked = demand;
    this.symbolCardOrder = order;
    this.callbacks.onNeedSymbolCards(requests);
  }

  private clearSymbolRequests(district: number): void {
    for (const file of this.districtFiles.get(district) ?? this.loadedFilesByDistrict.get(district) ?? []) {
      this.symFilesAsked.delete(file);
    }
    this.symFullAsked.delete(district);
    this.loadedFilesByDistrict.delete(district);
  }

  private requestFullSymbols(district: number): void {
    if (this.symFullAsked.has(district)) return;
    this.symFullAsked.add(district);
    this.callbacks.onNeedSymbols(district);
  }

  private getFileWorldPath(doc: MapDocument, file: number): string | undefined {
    const cached = this.fileWorldPath.get(file);
    if (cached !== undefined) return cached;
    const poly = doc.P?.[file];
    if (!poly) return undefined;
    const path = worldRingPath(poly);
    this.fileWorldPath.set(file, path);
    return path;
  }

  /** The symbol-card layer for every file `filesNeedingCards` collected this
   * paint: module-level-code region, top-level symbol cards (recursing into
   * an expanded class's members), the file-name tab, and every label --
   * file tabs and symbol labels share ONE greedy collision list (spec item
   * 2), ordered outer-first then by area, exactly like the prototype's own
   * `cand.sort((a,b)=>a.depth-b.depth||b.a-a.a)`. `selHSym` only affects
   * WHICH class ancestry counts as "expanded because the selection is
   * inside it" (isClassExpanded) -- the reference lines themselves are
   * drawn later, by renderSymbolRefs, once every card's screen anchor is
   * known.
   *
   * `reservedChrome` and `reservedMarkers` supply the shared placement
   * boxes; when `reserveMarkers` is true, a tab or name under chrome, on a
   * marker or past the map's edge is dropped (docs/UX.md §5, #195/#201/#203). */
  private drawSymbolCardsPass(g: SVGGElement, world: string, filesNeedingCards: readonly number[], selHSym: number | null, reservedChrome: ReadonlyArray<[number, number, number, number]> | null, reservedMarkers: ReadonlyArray<[number, number, number, number]>, reserveMarkers: boolean) {
    const { doc } = this.state!;
    this.refreshDecodedSymbols(this.state!.districtSymbols, filesNeedingCards);
    this.symVisible = new Set();
    this.symScreenAnchor = new Map();
    this.cardedFileBBox = new Map();
    this.cardLabelBoxes = [];
    if (filesNeedingCards.length === 0) return;

    const selAncestryGlobal = new Set<number>();
    if (selHSym != null) {
      const entry = this.symLocalByGlobal.get(selHSym);
      if (entry) {
        selAncestryGlobal.add(selHSym);
        for (const a of ancestorsOf(entry.decoded, entry.local)) selAncestryGlobal.add(entry.decoded.raw.symbol_indices[a]);
      }
    }
    // Issue #82 follow-up: the currently hovered symbol is a third exception
    // to the draw-eligibility rule below (labelFitsBox/CARD_HARD_FLOOR_PX),
    // alongside the selection and its ancestors -- same "hs:" convention
    // renderSymbolRefs reads hoverKey with. A hover that starts or ends on a
    // symbol the rule would otherwise hide (only reachable via the outline
    // tree's hoverSymbol(), since a pointer can never land on a card that
    // isn't drawn) takes effect on the NEXT repaint, same as any other
    // hover-independent change here -- there is no separate hover-only
    // redraw of this pass (see renderSymbolRefs' own doc comment for why
    // hover avoids a full repaint; extending that to re-run just this pass
    // on every hover in/out was judged not worth the added bookkeeping for
    // a case a pointer itself can never trigger).
    const hoverGlobal = this.hoverKey?.startsWith("hs:") ? Number(this.hoverKey.slice(3)) : null;
    const hovered = hoverGlobal != null ? this.symLocalByGlobal.get(hoverGlobal) : undefined;
    const hoverAncestors = hovered && new Set(ancestorsOf(hovered.decoded, hovered.local)
      .map(local => hovered.decoded.raw.symbol_indices[local]));
    const detailView = this.worldViewport(32);

    const gCards = el("g", { transform: world });
    g.appendChild(gCards);
    const gLabels = el("g", { "pointer-events": "none", "paint-order": "stroke" });
    // Greedy label collision list, shared by file tabs and symbol labels
    // (spec item 2) -- kept LOCAL to this pass (not the district-label
    // `placed` array from earlier in paint()): the prototype keeps its own
    // symbol-label pass (`gSL`) independent of its district/lobe label
    // passes too, each with its own budget.
    const placed: Array<[number, number, number, number]> = [];
    const labelGrid = new LabelCollisionGrid();
    const fills = new Map<string, Map<number, string>>();
    const cardFill = (color: string, ratio: number) => {
      let byRatio = fills.get(color);
      if (!byRatio) {
        byRatio = new Map();
        fills.set(color, byRatio);
      }
      let fill = byRatio.get(ratio);
      if (fill === undefined) {
        fill = `color-mix(in srgb, var(--canvas) ${Math.round((1 - ratio) * 100)}%, ${color} ${Math.round(ratio * 100)}%)`;
        byRatio.set(ratio, fill);
      }
      return fill;
    };
    // Chrome, the map edge and hub rings outrank a tab or
    // in-card name on every profile.
    const placementBlocked = (b: [number, number, number, number]) => {
      if (!reserveMarkers) return false;
      const overlaps = (r: readonly number[]) => !(b[0] + b[2] < r[0] || b[0] > r[0] + r[2] || b[1] + b[3] < r[1] || b[1] > r[1] + r[3]);
      if (b[0] < 0 || b[1] < 0 || b[0] + b[2] > this.VW || b[1] + b[3] > this.VH || reservedChrome?.some(overlaps)) return true;
      return reservedMarkers.some(overlaps);
    };

    // Issue #82 follow-up (round 3): a card can lose its OWN label to
    // collision with a neighbour even when labelFitsBox says it would fit
    // in isolation -- the greedy placement loop below is what actually
    // decides who gets a rendered label, and CI caught cards "drawn" on the
    // round-2 fits-in-isolation test that ended up bare anyway once a
    // denser neighbour won the fight for the same screen space. Draw
    // eligibility has to be decided AFTER collision is resolved, not
    // before it -- so this pass now runs in three stages instead of one
    // interleaved walk: (1) collect() builds the whole candidate tree per
    // file (geometry + label text only, nothing painted yet); (2) every
    // candidate competes in the SAME depth/area-ordered greedy label
    // placement as before, marking `won` on whoever actually gets a
    // rendered label; (3) decideDrawn() walks each file's tree bottom-up,
    // so a container knows whether any child ended up drawn before
    // deciding its own fate, and paint() finally draws exactly the nodes
    // decideDrawn() kept. Splitting "decide" from "paint" this way still
    // gets the DOM z-order right despite labels being DECIDED first: gCards
    // was already appended to `g` above, gLabels only at the very end of
    // this method, so cards land underneath labels in paint order
    // regardless of which one this function computes first.
    interface CardCandidate {
      local: number;
      global: number;
      depth: number;
      kind: number;
      geometry: CardGeometry;
      area: number;
      expanded: boolean;
      memberCount: number;
      label: string;
      bold: boolean;
      isException: boolean;
      children: CardCandidate[];
      decoded: DecodedDistrictSymbols;
      fileColor: string;
      won: boolean;
      isDrawn: boolean;
    }
    type LabelCandidate = { node: CardCandidate; depth: number; area: number; x: number; y: number; text: string; bold: boolean };
    const labelCandidates: LabelCandidate[] = [];
    const tabCandidates: Array<{ cx: number; y0: number; widthPx: number; name: string }> = [];
    const fileEntries: Array<{ file: number; roots: CardCandidate[] }> = [];
    const modulePaths = new Map<string, string[]>();
    const addChromePath = (pathsByFill: Map<string, string[]>, fill: string, path: string) => {
      const paths = pathsByFill.get(fill);
      if (paths) paths.push(path);
      else pathsByFill.set(fill, [path]);
    };

    for (const i of filesNeedingCards) {
      const d = D_(doc, i);
      const decoded = this.symDecodedByDistrict.get(d);
      if (!decoded) continue; // requested above; degrades silently until it arrives
      const fileColor = this.tint(i);
      const mod = decoded.moduleGeometry(i);
      if (mod) {
        const [mbx0, mby0, mbx1, mby1] = mod.bounds;
        const moduleWidthPx = Math.abs(this.X(mbx1) - this.X(mbx0));
        const moduleHeightPx = Math.abs(this.Y(mby1) - this.Y(mby0));
        // Issue #82 follow-up: a module-level-code region follows the same
        // CARD_MIN_PX rule as a symbol card -- below it, it's the same
        // unlabelled, unreadable dashed sliver a tiny symbol card is.
        if (Math.min(moduleWidthPx, moduleHeightPx) >= CARD_MIN_PX) {
          // Exterior only, for the same reason as the symbol cards below.
          addChromePath(modulePaths, cardFill(fileColor, MODULE_FILL_RATIO), mod.exteriorPath);
        }
      }
      const topLocals = decoded.topByFile.get(i) ?? [];
      // File tab candidate, from the file's own outline (its `P` polygon,
      // already on screen -- footprint() drew it moments ago). Position:
      // centred on the top edge, same as the prototype's `tabs.push(...)`.
      const poly = doc.P![i];
      if (poly) {
        const [wx0, wy0, wx1, wy1] = this.fileFootprintBounds.get(i) ?? ringBounds(poly);
        const x0 = this.X(wx0), x1 = this.X(wx1), yTop = this.Y(wy0), yBot = this.Y(wy1);
        tabCandidates.push({ cx: (x0 + x1) / 2, y0: yTop, widthPx: x1 - x0, name: this.fileBasenames[i] });
        // CI review finding (issue #82 C2): the file's own bbox, in the same
        // screen space paint()'s `placed` collision list uses -- see
        // cardedFileBBox's own doc comment for why this is recorded here.
        this.cardedFileBBox.set(i, [x0, yTop, x1, yBot]);
      }
      // Stage 1 (this block's own doc comment): geometry + label text only,
      // nothing painted yet. CARD_HARD_FLOOR_PX (own comment) is still an
      // absolute cutoff applied here -- a sub-floor symbol never becomes a
      // candidate for anything below, label-fit, escape valve or exception
      // alike.
      const collect = (local: number, depth: number): CardCandidate | null => {
        const geometry = decoded.cardGeometry(local);
        if (!geometry) return null;
        const global = decoded.raw.symbol_indices[local];
        const isSelfOrAncestorOfSelection = selAncestryGlobal.has(global);
        const isException = isSelfOrAncestorOfSelection || global === hoverGlobal;
        // Beyond the detail margin a card and its contained descendants
        // cannot win an on-screen label. Only exceptions can have drawn
        // cards and reference anchors there. Walk a hovered symbol's
        // ancestors if they meet the normal expansion gate.
        if (!isException && !hoverAncestors?.has(global) && !boundsOverlap(geometry.bounds, detailView)) return null;
        const row = decoded.raw.symbols[local];
        const kind = rowKind(row);
        const { bounds: [bx0, by0, bx1, by1], centroid } = geometry;
        const sx0 = this.X(bx0), sx1 = this.X(bx1), sy0 = this.Y(by0), sy1 = this.Y(by1);
        const widthPx = Math.abs(sx1 - sx0);
        const heightPx = Math.abs(sy1 - sy0);
        const shortSidePx = Math.min(widthPx, heightPx);
        if (shortSidePx < CARD_HARD_FLOOR_PX) return null;
        const childrenLocal = decoded.children[local];
        const expanded = isClassExpanded(childrenLocal.length > 0, shortSidePx, isSelfOrAncestorOfSelection);
        const memberCount = childrenLocal.length;
        const label = symbolLabel(row, memberCount, !expanded && memberCount > 0);
        const children: CardCandidate[] = [];
        if (expanded) {
          for (const c of childrenLocal) {
            const child = collect(c, depth + 1);
            if (child) children.push(child);
          }
        }
        const node: CardCandidate = {
          local,
          global,
          depth,
          kind,
          geometry,
          area: widthPx * heightPx,
          expanded,
          memberCount,
          label,
          bold: isBoldKind(kind),
          isException,
          children,
          decoded,
          fileColor,
          won: false,
          isDrawn: false,
        };
        labelCandidates.push({
          node,
          depth,
          area: node.area,
          x: (sx0 + sx1) / 2,
          y: expanded ? Math.min(sy0, sy1) + 12 : this.Y(centroid[1]),
          text: label,
          bold: node.bold,
        });
        return node;
      };
      const roots: CardCandidate[] = [];
      for (const local of topLocals) {
        const root = collect(local, 0);
        if (root) roots.push(root);
      }
      fileEntries.push({ file: i, roots });
    }
    for (const [fill, paths] of modulePaths) {
      gCards.appendChild(el("path", {
        d: paths.join(" "),
        "fill-rule": "evenodd",
        fill,
        stroke: "var(--dim)",
        "stroke-width": 0.8 / this.k,
        "stroke-dasharray": `${4 / this.k} ${3 / this.k}`,
        "pointer-events": "none",
      }));
    }

    // Labels: file tabs first (by width, widest first -- prototype), then
    // symbol labels ordered depth-ascending then area-descending, all
    // sharing `placed`/`hits` above.
    tabCandidates.sort((a, b) => b.widthPx - a.widthPx);
    for (const t of tabCandidates) {
      const fs = MONO_LABEL_PX;
      const tw = t.name.length * fs * 0.62;
      const minWidth = Math.max(70, Math.min(tw, 90));
      if (t.widthPx < minWidth) continue;
      const box: [number, number, number, number] = [t.cx - tw / 2 - 5, t.y0 - fs - 6, tw + 10, fs + 8];
      if (labelGrid.overlaps(box)) continue;
      if (placementBlocked(box)) continue;
      labelGrid.add(box);
      placed.push(box);
      // CI review finding (issue #82 C2): an SVG <text> (and its backing
      // <rect> here) is hit-testable by default -- with no pointer-events
      // set, a tap that landed on this label (which sits right on top of
      // the card it names, at or near the card's own centroid) resolved to
      // the label element instead of the card underneath, found no data-k
      // on it or its ancestors, and fell through to an empty-tap step-back
      // instead of selecting the symbol. Every card/tab label is purely
      // decorative for hit-testing -- the polygon underneath already
      // carries the real data-k. Both inherit pointer-events:none from gLabels.
      gLabels.appendChild(el("rect", { x: box[0], y: box[1], width: box[2], height: box[3], rx: 3, fill: "var(--chrome)", "fill-opacity": 0.92, stroke: "var(--dim)", "stroke-width": 0.6, "paint-order": "normal" }));
      const text = el("text", { x: t.cx, y: t.y0 - 3, "text-anchor": "middle", "font-size": fs, "font-family": "IBM Plex Mono, monospace", fill: "var(--on)", "data-label-box": tw.toFixed(1), "data-symbol-card-label": "" });
      text.textContent = t.name;
      gLabels.appendChild(text);
    }

    // Stage 2 (this method's own doc comment): every candidate's label
    // competes for screen space -- `won` records who actually gets one
    // rendered, independent of whether the card ITSELF ends up drawn
    // (stage 3 below decides that, using `won`).
    labelCandidates.sort((a, b) => a.depth - b.depth || b.area - a.area);
    for (const c of labelCandidates) {
      if (!labelFitsBox(c.text, c.bold, c.area)) continue;
      const fs = c.bold ? 11.5 : Math.min(11, Math.max(8.5, Math.sqrt(Math.max(c.area, 1)) / 7));
      const tw = c.text.length * fs * 0.62;
      const box: [number, number, number, number] = [c.x - tw / 2 - 2, c.y - fs * 0.85, tw + 4, fs * 1.3];
      if (labelGrid.overlaps(box)) continue;
      // Issue #201: an in-card name clipped by the map's edge, or under the
      // chrome, is dropped like a file tab is. `won` stays false, so the
      // existing draw rule (a card needs a label or a drawn child, unless
      // selected or hovered) still decides the card itself -- a bare card
      // is the failure round 3 above fixed, and the D1 gates are untouched.
      if (placementBlocked(box)) continue;
      labelGrid.add(box);
      placed.push(box);
      c.node.won = true;
      const text = el("text", {
        x: c.x,
        y: c.y,
        "text-anchor": "middle",
        "font-size": fs,
        "font-family": "IBM Plex Mono, monospace",
        "font-weight": c.bold ? 700 : 500,
        fill: "var(--ink)",
        stroke: "var(--canvas)",
        // Issue #82 follow-up (round 2): lets check-view-stability.mjs's
        // checkSymbolCardsCarryLabelOrChild read back which symbol a
        // rendered label belongs to directly, the same way every card's
        // own "data-sym" already does -- a label carries no other
        // identifying attribute otherwise.
        "data-label-for": c.node.global,
        // Issue #82 C2 pitfall (prototype note in the handoff): set stroke
        // width through `style`, not the plain attribute -- a CSS
        // stroke-width rule would override the attribute here, and this
        // text has no class of its own for one to target, but being
        // explicit through style keeps that true regardless.
      });
      text.style.strokeWidth = "2.6px";
      text.textContent = c.text;
      gLabels.appendChild(text);
    }

    // Every tab and symbol label drawn above, for paint()'s shared label
    // pass (see cardLabelBoxes).
    this.cardLabelBoxes = placed;

    // Stage 3 (this method's own doc comment): now that every label contest
    // is settled, decide bottom-up whether each card is drawn at all --
    // exception, OR its own label won, OR at least one child is
    // (recursively) drawn.
    const decideDrawn = (node: CardCandidate): boolean => {
      let anyChildDrawn = false;
      for (const child of node.children) if (decideDrawn(child)) anyChildDrawn = true;
      node.isDrawn = node.isException || node.won || anyChildDrawn;
      return node.isDrawn;
    };
    for (const entry of fileEntries) for (const root of entry.roots) decideDrawn(root);

    // Stage 4 (issue #82 follow-up, round 4): paint every drawn card from
    // its EXTERIOR contour only, in the SAME depth-ascending/area-descending
    // order Stage 2's label placement already used (reusing that sorted
    // `labelCandidates`, one candidate per card) -- no tree recursion here,
    // deliberately. src/symbol_cards.rs (since #90/#95) gives a card's rings
    // as `[exterior, hole, hole...]`, one hole per SIBLING card nested
    // inside its footprint, meant to be even-odd-filled around; painting
    // the FULL ring set drew that hole as a bare outlined cross or square
    // whenever the surrounded sibling itself failed the label-fit gate and
    // never got its OWN fill painted over it -- exactly the shapes the
    // owner flagged in the round-2/3 screenshots, surviving the gate for a
    // reason that had nothing to do with size or label length. Painting
    // exterior-only and biggest-first within a depth makes the holes
    // unnecessary for display: a smaller sibling drawn later simply paints
    // over the bigger one's area, and one NOT drawn just leaves the bigger
    // card's own fill showing through -- which is also why hit-testing
    // "just works" here without extra code: resolveKey() finds whatever
    // element is topmost at the tap point (native pointer-events/z-order),
    // so a tap where a hidden sibling WOULD have been now falls straight
    // through to the enclosing card underneath, same as any other point on
    // it. The selection-ring overlay and hit-tested fill both use the
    // cached exterior path.
    const headerPaths = new Map<string, string[]>();
    const paintHeaders = () => {
      for (const [fill, paths] of headerPaths) {
        gCards.appendChild(el("path", {
          d: paths.join(" "),
          "fill-rule": "evenodd",
          fill,
          "pointer-events": "none",
        }));
      }
      headerPaths.clear();
    };
    const paintOne = (node: CardCandidate) => {
      const { centroid, exteriorPath: path } = node.geometry;
      this.symVisible.add(node.global);
      this.symScreenAnchor.set(node.global, [this.X(centroid[0]), this.Y(centroid[1])]);
      const ratio = cardFillRatio(node.depth);
      gCards.appendChild(
        el("path", {
          d: path,
          "fill-rule": "evenodd",
          fill: cardFill(node.fileColor, ratio),
          stroke: "var(--ink)",
          "stroke-width": (node.kind === 0 ? 1.1 : 0.7) / this.k,
          "stroke-opacity": 0.45,
          ...(isDashedKind(node.kind) ? { "stroke-dasharray": `${3 / this.k} ${2 / this.k}` } : {}),
          class: "hit",
          "pointer-events": "all",
          "data-k": "hs:" + node.global,
          "data-sym": node.global,
        }),
      );
      if (this.state!.selHSym === node.global) {
        gCards.appendChild(el("path", { d: path, fill: "none", stroke: "var(--hot)", "stroke-width": 1.8 / this.k, "pointer-events": "none" }));
      }
      if (node.expanded && node.memberCount > 0) {
        const header = node.decoded.headerPath(node.local);
        if (header) {
          addChromePath(headerPaths, cardFill(node.fileColor, Math.min(1, ratio + 0.15)), header);
        }
      }
    };
    // Header bands at one depth occupy separate regions. Flush them before
    // the next depth so descendants still paint over their containers.
    let depth = 0;
    for (const { node } of labelCandidates) {
      if (!node.isDrawn) continue;
      if (node.depth !== depth) {
        paintHeaders();
        depth = node.depth;
      }
      paintOne(node);
    }
    paintHeaders();
    // File outline, re-drawn ON TOP of every card (spec: "the file outline
    // is the strongest") -- the prototype's own `fout` re-stroke, needed
    // because the cards above just painted fills (and, for an expanded
    // class, a header band) that would otherwise sit visually on top of
    // footprint()'s own thin 0.7px stroke. After Stage 4 so it lands over
    // every card this file drew, not just whichever happened to paint
    // before it under the old per-file interleaving.
    const outlines: string[] = [];
    for (const entry of fileEntries) {
      const path = this.getFileWorldPath(doc, entry.file);
      if (path !== undefined) outlines.push(path);
    }
    if (outlines.length) {
      gCards.appendChild(el("path", { d: outlines.join(" "), fill: "none", stroke: "var(--ink)", "stroke-width": 1.6 / this.k, "stroke-opacity": 0.55, "pointer-events": "none" }));
    }
    g.appendChild(gLabels);
  }

  /** Reference lines for the active symbol (hover, if any, else the current
   * selection -- prototype's `i=hovSym!=null?hovSym:selSym`), redrawn into
   * the persistent `gSymRefs` group WITHOUT a full repaint (called from
   * setHover/clearHover and once at the end of every real paint()). Also
   * fades the roads group while active, per spec item 4. */
  private renderSymbolRefs(selHSym: number | null): void {
    if (!this.gSymRefs) return;
    this.gSymRefs.replaceChildren();
    const hoverGlobal = this.hoverKey?.startsWith("hs:") ? Number(this.hoverKey.slice(3)) : null;
    const active = hoverGlobal ?? selHSym;
    const entry = active != null ? this.symLocalByGlobal.get(active) : undefined;
    if (this.gRoadsFade) this.gRoadsFade.style.opacity = entry ? "0.12" : "";
    if (!entry) return;
    const { decoded, local } = entry;
    const { out, in: inn } = rollReferences(decoded, local, this.symVisible);
    const meScreen = this.symScreenAnchor.get(active!) ?? (() => {
      const p = fileXY(this.state!.doc, this.state!.geo, decoded.raw.symbols[local][0]);
      return [this.X(p[0]), this.Y(p[1])] as [number, number];
    })();
    const anchorFor = (key: string): [number, number] | null => {
      const idNum = Number(key.slice(2));
      if (key.startsWith("s:")) {
        const a = this.symScreenAnchor.get(idNum);
        if (a) return a;
        const endpoint = decoded.globalToLocal.get(idNum);
        if (endpoint == null) return null;
        const p = fileXY(this.state!.doc, this.state!.geo, decoded.raw.symbols[endpoint][0]);
        return [this.X(p[0]), this.Y(p[1])];
      }
      const p = fileXY(this.state!.doc, this.state!.geo, idNum);
      return [this.X(p[0]), this.Y(p[1])];
    };
    const line = (key: string, count: number, isOut: boolean) => {
      const b = anchorFor(key);
      if (!b) return;
      const w = referenceLineWidth(count);
      this.gSymRefs!.appendChild(
        el("path", {
          d: `M${meScreen[0].toFixed(1)} ${meScreen[1].toFixed(1)} L${b[0].toFixed(1)} ${b[1].toFixed(1)}`,
          fill: "none",
          stroke: isOut ? "var(--link-out)" : "var(--link-in)",
          "stroke-width": w,
          "stroke-dasharray": isOut ? "none" : "5 3",
          "pointer-events": "none",
          // Test/debug markers only (no visual effect): "data-symref" is
          // "out"/"in" the same as the drawn direction; "data-symref-target"
          // is the rep-key itself ("hs:<global>" or "f:<global file>") --
          // check-view-stability.mjs's endpoint check reads this directly
          // rather than reverse-engineering it from screen geometry.
          "data-symref": isOut ? "out" : "in",
          "data-symref-target": key,
        }),
      );
      this.gSymRefs!.appendChild(
        el("circle", {
          cx: b[0].toFixed(1),
          cy: b[1].toFixed(1),
          r: key.startsWith("f:") ? 3.4 : 2.6,
          fill: isOut ? "var(--link-out)" : "var(--link-in)",
          "pointer-events": "none",
          "data-symref-dot": key,
        }),
      );
    };
    for (const [key, count] of topN(out, 120)) line(key, count, true);
    for (const [key, count] of topN(inn, 120)) line(key, count, false);
    // #103 build item 1: extends/implements/overrides draw separately from
    // the call lines above -- neutral ink, never the link-out/link-in direction
    // colour, with their own UML-ish styling instead of a count-scaled
    // width (rollInheritanceReferences already dropped anything that isn't
    // one of these three kinds, possible_implementation included).
    for (const inheritance of rollInheritanceReferences(decoded, local, this.symVisible)) {
      this.drawInheritanceLine(meScreen, anchorFor(inheritance.key), inheritance);
    }
    this.gSymRefs.appendChild(el("circle", { cx: meScreen[0].toFixed(1), cy: meScreen[1].toFixed(1), r: 3.6, fill: "var(--ink)", stroke: "var(--canvas)", "stroke-width": 1.4, "pointer-events": "none" }));
  }

  /** One extends/implements/overrides line, from the active symbol's own hub
   * point (`meScreen`, same single anchor every call line above converges
   * on) to `b` (already rolled to the nearest drawn card or file --
   * anchorFor, same as the call lines). UML convention: a hollow triangle at
   * the PARENT end of an extends/implements edge -- the far end (`b`) when
   * `local` is the child (isOut), the hub end (`meScreen`) when `local` IS
   * the parent and `b` is one of its subclasses/implementors (!isOut). An
   * `overrides` edge gets no arrowhead, just a thin dashed line (spec item
   * 1: "thin dashed lines from the overriding method to the base method"). */
  private drawInheritanceLine(meScreen: [number, number], b: [number, number] | null, link: RolledInheritanceLink): void {
    if (!b || !this.gSymRefs) return;
    const isOverrides = link.kind === "overrides";
    this.gSymRefs.appendChild(
      el("path", {
        d: `M${meScreen[0].toFixed(1)} ${meScreen[1].toFixed(1)} L${b[0].toFixed(1)} ${b[1].toFixed(1)}`,
        fill: "none",
        stroke: "var(--ink)",
        "stroke-width": isOverrides ? 1.1 : 1.5,
        "stroke-opacity": 0.7,
        "stroke-dasharray": isOverrides ? "3 2" : "none",
        "pointer-events": "none",
        // check-view-stability.mjs reads data-edge-kind directly (the same
        // "target" marker the call lines' data-symref-target already uses,
        // plus which of the three kinds this is).
        "data-edge-kind": link.kind,
        "data-symref-target": link.key,
      }),
    );
    if (isOverrides) return; // no arrowhead -- just the dashed line itself
    const parentPoint = link.isOut ? b : meScreen;
    const childPoint = link.isOut ? meScreen : b;
    this.gSymRefs.appendChild(hollowTriangleGlyph(parentPoint, childPoint));
  }

  /** Public: SelectionPanel's outline tree hovers a row -> highlight its
   * card on the map (spec item 5) without a full repaint, reusing the SAME
   * hover mechanism a pointer over the SVG itself uses. `null` clears it,
   * but only if THIS is what's currently hovered (a pointer that has since
   * moved onto the map itself owns hover now, and must not be clobbered by
   * a stale onMouseLeave from the sidebar row it left). */
  hoverSymbol(global: number | null): void {
    if (global == null) {
      if (this.hoverKey?.startsWith("hs:")) this.setHover(null);
      return;
    }
    this.setHover("hs:" + global);
  }

  /** Folder, hub, neighbourhood and file labels share the district collision grid. */
  private placeContentLabels(
    g: SVGGElement,
    placed: readonly LabelBox[] | LabelCollisionGrid,
    alwaysDrawn: Set<number>,
    zf0: number,
    hubCandidates: Array<{ hub: { i: number; fi: number; name: string }; cx: number; cy: number; r: number }>,
    desktopLabels: boolean,
    reserveMarkers: boolean,
    desktopRoomDistricts: Set<number>,
    desktopRoomExceptions: Set<number>,
    fileInView: (file: number, district: number) => boolean,
    visible: ReadonlySet<number>,
  ) {
    const { doc, geo } = this.state!;
    let grid: LabelCollisionGrid;
    if (placed instanceof LabelCollisionGrid) {
      grid = placed;
    } else {
      grid = new LabelCollisionGrid();
      for (const box of placed) grid.add(box);
    }
    // Only content labels reserve the entire symbol hit target. Their boxes
    // must fit inside the viewport when reserveMarkers is set. Leave a pixel
    // of margin for rounding differences between clipping and box arithmetic.
    for (const [x0, y0, x1, y1] of this.cardedFileBBox.values()) {
      const left = reserveMarkers ? Math.max(-1, x0) : x0;
      const top = reserveMarkers ? Math.max(-1, y0) : y0;
      const right = reserveMarkers ? Math.min(this.VW + 1, x1) : x1;
      const bottom = reserveMarkers ? Math.min(this.VH + 1, y1) : y1;
      if (left <= right && top <= bottom) grid.add([left, top, right - left, bottom - top], reserveMarkers);
    }
    const candidateBox: [number, number, number, number] = [0, 0, 0, 0];
    const put = (x: number, y: number, txt: string, size: number, op: number, weight?: number, dk?: number, fi?: number) => {
      const w = txt.length * size * 0.62;
      const h = size * 1.25;
      if (reserveMarkers && (x - w / 2 < 0 || x + w / 2 > this.VW || y - h < 0 || y > this.VH)) return false;
      candidateBox[0] = x - w / 2;
      candidateBox[1] = y - h;
      candidateBox[2] = w;
      candidateBox[3] = h;
      if (grid.overlaps(candidateBox)) return false;
      grid.add([...candidateBox]);
      const t = el("text", {
        x: x.toFixed(1),
        y: y.toFixed(1),
        "font-size": size,
        "text-anchor": "middle",
        fill: "var(--ink)",
        "fill-opacity": op,
        "font-family": "IBM Plex Mono, monospace",
        stroke: "var(--canvas)",
        "stroke-width": 3.2,
        "data-label-box": w.toFixed(1),
      });
      if (weight) t.setAttribute("font-weight", String(weight));
      // Issue #82 A1 scope item 6: a label text glyph is painted, so it's
      // hit-testable by default -- without an explicit data-k, a tap that
      // landed on a district subtitle or a file's basename label fell
      // through to nothing and stepped back the selection instead of
      // selecting the thing the label names. `dk` (a district id) and `fi`
      // (a file index) are mutually exclusive across every call site below.
      if (dk != null) {
        t.setAttribute("class", "hit");
        t.setAttribute("pointer-events", "all");
        t.setAttribute("data-k", "d:" + dk);
      } else if (fi != null) {
        t.setAttribute("class", "hit");
        t.setAttribute("pointer-events", "all");
        t.setAttribute("data-k", "f:" + fi);
      }
      // data-file-label is a SEPARATE marker kept for web/scripts/check-view-
      // stability.mjs, which looks file labels up by file index regardless
      // of the data-k scheme; not to be confused with data-k itself.
      if (fi != null) t.setAttribute("data-file-label", String(fi));
      t.textContent = txt;
      g.appendChild(t);
      return true;
    };
    const compact = compactMap(this.mapBoxW, this.mapBoxH);
    const zf = this.k / this.fitScale();
    // A folder earns a label only after its district spans one quarter of
    // the viewport's shorter side. World side, text and medians were all
    // computed when the document or district piece arrived. This pass only
    // projects candidates, and zf > 1 keeps the fitted overview uncluttered.
    const offsets = desktopLabels ? DESKTOP_FOLDER_LABEL_OFFSETS : PHONE_FOLDER_LABEL_OFFSETS;
    const xMargin = desktopLabels ? 0 : FOLDER_LABEL_MAX_X_SHIFT;
    const yMargin = desktopLabels ? 0 : FOLDER_LABEL_MAX_Y_SHIFT;
    const folderMinSide = Math.min(this.VW, this.VH) * 0.25;
    if (zf > 1) for (const label of this.state!.folderLabels) {
      if (this.state!.activeDirectory && this.state!.activeDirectory !== label.path) continue;
      if (label.worldSide * this.k < folderMinSide) continue;
      const x = this.X(label.x), y = this.Y(label.y);
      const size = MONO_LABEL_PX; // was 11 on phones (see MONO_LABEL_PX)
      const h = size * 1.25;
      // A median can fall outside its district, so cull it by the maximum
      // screen offset allowed by the profile, independent of district bounds.
      if (reserveMarkers && (x < -xMargin || x > this.VW + xMargin || y < h - yMargin || y > this.VH + yMargin)) continue;
      // Try two path segments for context, then the final segment when a
      // nearby district name leaves too little horizontal room. Phones first
      // try the existing median, then nearby points when a reserved marker
      // occupies it; the small offsets keep the label attached to its folder.
      let placement: { text: string; x: number; y: number; width: number; box: [number, number, number, number] } | null = null;
      for (const candidate of [label.longText, label.shortText]) {
        const width = candidate.length * size * 0.62;
        for (const [dx, dy] of offsets) {
          const atX = x + dx;
          const atY = y + dy;
          const withinView = !reserveMarkers || (atX >= width / 2 && atX <= this.VW - width / 2 && atY >= h && atY <= this.VH);
          if (!withinView) continue;
          // A phone folder label must sit on its own district. A shifted one
          // slid across a border names a neighbour's folder (django's
          // db/models/ read as part of gis & contrib), and a folder that
          // spans districts can have a median over none of them
          // (django/contrib/ floated above its district). Desktop keeps its
          // single unshifted median as before.
          const onOwnDistrict = desktopLabels || geo === "t" || this.districtContains(+label.district, (atX - this.tx) / this.k, (atY - h / 2 - this.ty) / this.k);
          if (!onOwnDistrict) continue;
          const box: [number, number, number, number] = [atX - width / 2, atY - h, width, h];
          if (!grid.overlaps(box)) {
            placement = { text: candidate, x: atX, y: atY, width, box };
            break;
          }
        }
        if (placement) break;
      }
      if (!placement) continue;
      grid.add(placement.box);
      const t = el("text", { x: placement.x.toFixed(1), y: placement.y.toFixed(1), "font-size": size,
        "text-anchor": "middle", fill: "var(--ink)", "fill-opacity": 0.95,
        "font-weight": 500,
        "font-family": "IBM Plex Mono, monospace", "pointer-events": "all",
        "data-k": `dir:${label.path}`, "data-folder-label": label.path,
        "data-folder-district": label.district, "data-label-box": placement.width.toFixed(1) });
      t.textContent = placement.text;
      g.appendChild(t);
    }
    // A4: hub labels come after folder labels (which predate this PR -- see
    // paint()'s own comment) and before file labels, sharing the same
    // `placed` list so neither collides with a district name, a hub ring, or a
    // folder label above it.
    this.placeHubLabels(g, zf0, hubCandidates, grid, desktopLabels, reserveMarkers);
    // B4 scope item 5: neighbourhood labels come after hub labels (see this
    // method's own doc comment and paint()'s call site for why -- folder and
    // hub labels both predate this PR and keep the priority they already
    // had) and before file labels.
    if (this.hasFootprints) this.placeNeighbourhoodLabels(g, grid, this.state!.selD, reserveMarkers, visible);
    // file labels appear as you zoom in — the budget grows with scale
    if (geo === "p" && zf > BUILD_ZOOM) return; // plots label themselves
    const budget = Math.round(Math.min(compact ? 18 : 60, Math.max(0, (zf - 1.5) * (compact ? 10 : 26))));
    if (budget > 0) {
      const shownRepeated = new Set<number>();
      let n = 0;
      for (const i of this.fileProminenceOrder) {
        if (n >= budget) break;
        const district = D_(doc, i);
        if (!fileInView(i, district) || this.unconnectedDistricts.has(district) || !this.hasFileGeometry(i)) continue;
        // Desktop/tablet file labels share the same district-room gate as
        // file marks, with only selected or import-linked files exempted.
        if (desktopLabels && geo !== "t" &&
          !desktopRoomDistricts.has(district) && !desktopRoomExceptions.has(i)) continue;
        // Issue #48: never label a file whose dot the density budget hid --
        // a floating name with nothing under it reads as a bug, not a
        // place. Treemap ("t") dots are left ungated (see the draw() loop),
        // so this check only ever applies to "r"/"p".
        // B4 scope item 1: footprint mode never thins, so every file is
        // "drawn" for this gate's purposes -- checking dotFactor() here
        // would apply the OLD dot budget's arithmetic to a file whose
        // footprint is actually on screen, hiding labels for no reason.
        if (!this.hasFootprints && geo !== "t" && !alwaysDrawn.has(i) && this.dotFactor(i) <= 0) continue;
        const p = this.anchor(i);
        const x = this.X(p[0]);
        const y = this.Y(p[1]);
        if (reserveMarkers && (x < 10 || x > this.VW - 10 || y < 14 || y > this.VH - 6)) continue;
        const labelY = y - 9;
        const card = this.cardedFileBBox.get(i);
        // The label box includes its baseline centre. An anchor inside
        // the card only guarantees overlap if that centre is inside too.
        if (card && x > card[0] && x < card[2] && labelY > card[1] && y < card[3]) continue;
        const repeatGroup = this.repeatedBasenameGroups.get(i);
        if (repeatGroup !== undefined && shownRepeated.has(repeatGroup)) continue;
        const basename = this.fileBasenames[i];
        // The anchor test above lets a long name run off the map's edge;
        // drop it rather than clip it on every profile.
        if (reserveMarkers) {
          const halfWidth = (basename.length * MONO_LABEL_PX * 0.62) / 2;
          if (x - halfWidth < 0 || x + halfWidth > this.VW || labelY - MONO_LABEL_PX * 1.25 < 0) continue;
        }
        if (put(x, labelY, basename, MONO_LABEL_PX, 0.82, undefined, undefined, i)) {
          n++;
          if (repeatGroup !== undefined) shownRepeated.add(repeatGroup);
        }
      }
    }
  }

  /** Ranked/capped direct neighbours of the SELECTED file, cached by `sel`
   * -- see linkCache's own doc comment for why. `rankedNeighbours` itself
   * (map/graph.ts) does the O(degree log degree) sort; this is what keeps
   * that sort from re-running on every paint() while the same file stays
   * selected (a layer switch, a resize -- anything that repaints without
   * changing `sel`). */
  private getSelLinks(sel: number): { shown: RankedEdge[]; total: number } {
    if (this.linkCache?.sel === sel) return this.linkCache.result;
    const result = rankedNeighbours(this.state!.doc, this.outAdj, this.inAdj, sel, LINK_PREVIEW_MAX);
    this.linkCache = { sel, result };
    return result;
  }

  /** `color` defaults to the selection ring's own `var(--hot)`; the
   * readable-overview PR's selection-links feature also calls this per
   * neighbour with `var(--link-out)` (imports) or `var(--link-in)`
   * (imported-by),
   * one ring style shared rather than a second copy of this geometry. `fs`
   * is paint()'s own hoisted fitScale() (its `fs` local) -- passed through
   * rather than re-read here, so a selection with many neighbours doesn't
   * re-call fitScale() once per ring. */
  private ring(g: SVGGElement, i: number, color = "var(--hot)", fs = this.fitScale()) {
    const { doc, geo } = this.state!;
    const p = this.anchor(i);
    if (geo !== "t") {
      g.appendChild(
        el("circle", {
          cx: this.X(p[0]).toFixed(1),
          cy: this.Y(p[1]).toFixed(1),
          r: (4 + 5.2 * Math.sqrt(LOC(doc, i) / this.maxLoc) * Math.sqrt(this.k / fs) + 3).toFixed(1),
          fill: "none",
          stroke: color,
          "stroke-width": 2.3,
          // Issue #82 A1 scope item 6 ("the selection ring"): fill:none
          // doesn't stop the STROKE from being hit-tested by default -- a
          // tap that landed on the ring itself (drawn on top of, and wider
          // than, the dot/room it surrounds) fell through to nothing and
          // stepped back the selection instead of re-selecting what it
          // already outlines.
          "pointer-events": "none",
          // B4: which file this ring belongs to, for a geometry-stability
          // check to read directly instead of re-deriving it by matching the
          // ring's own cx/cy against a "nearby dot" -- position-matching
          // stopped being reliable once footprint mode draws every file at
          // once (thousands of anchors on screen simultaneously, some closer
          // than 1px apart at a small fit-zoom k, versus the sparse
          // #48-thinned set dot mode ever had on screen at once). Not
          // `data-k` itself: this ring is `pointer-events:none` and must
          // never become a click/hover target or a hoverContent() key.
          "data-ring-for": "f:" + i,
        }),
      );
    } else {
      const r = RECT(doc, i);
      g.appendChild(
        el("rect", {
          x: (this.X(r[0]) - 2.5).toFixed(1),
          y: (this.Y(r[1]) - 2.5).toFixed(1),
          width: (this.S(r[2]) + 3).toFixed(1),
          height: (this.S(r[3]) + 3).toFixed(1),
          rx: 3,
          fill: "none",
          stroke: color,
          "stroke-width": 2.3,
          "pointer-events": "none",
        }),
      );
    }
  }

  // A plot is the file's actual share of its district: a weighted-Voronoi
  // cell, solved so that AREA tracks line count. Rooms are laid inside it and
  // clipped to its boundary, so a file's classes divide exactly the land the
  // file owns.
  private plot(g: SVGGElement, defs: SVGDefsElement, i: number, dim: ReadonlySet<number> | null, roomsOn: boolean) {
    const { doc, sel, selSym, layer } = this.state!;
    const poly = doc.P![i];
    const faded = !!(dim && !dim.has(i));
    let d = "M";
    let x0 = 1e9;
    let y0 = 1e9;
    let x1 = -1e9;
    let y1 = -1e9;
    for (let n = 0; n < poly.length; n++) {
      const X_ = this.X(poly[n][0]);
      const Y_ = this.Y(poly[n][1]);
      d += (n ? "L" : "") + X_.toFixed(1) + " " + Y_.toFixed(1);
      if (X_ < x0) x0 = X_;
      if (X_ > x1) x1 = X_;
      if (Y_ < y0) y0 = Y_;
      if (Y_ > y1) y1 = Y_;
    }
    d += "Z";
    const dcol = districtColor(doc, D_(doc, i));
    const sy = symbolsOf(doc, i);
    const showRooms = roomsOn && sy.length > 0 && x1 - x0 > 26 && y1 - y0 > 20;

    g.appendChild(
      el("path", {
        d,
        fill: showRooms ? "var(--canvas)" : this.tint(i),
        "fill-opacity": faded ? 0.12 : showRooms ? 0.96 : layer === "d" ? 0.5 : 0.82,
        stroke: dcol,
        "stroke-width": showRooms ? 1.1 : 0.8,
        "stroke-opacity": faded ? 0.2 : 0.55,
        "stroke-linejoin": "round",
        class: "hit",
        "pointer-events": "all",
        "data-k": "f:" + i,
      }),
    );

    if (!showRooms) {
      // Issue #82 A1 scope item 6: same selection-ring hit-testing bug as
      // ring() above, for the plot geometry's own outline.
      if (sel === i) g.appendChild(el("path", { d, fill: "none", stroke: "var(--hot)", "stroke-width": 2.2, "pointer-events": "none" }));
      return;
    }

    const cid = "cp" + i;
    const cp = el("clipPath", { id: cid });
    cp.appendChild(el("path", { d }));
    defs.appendChild(cp);
    const inner = el("g", { "clip-path": "url(#" + cid + ")" });
    g.appendChild(inner);

    const w = x1 - x0;
    const h = y1 - y0;
    const cells = stripRows(rooms(sy, LOC(doc, i)), w, h);
    cells.forEach((c) => {
      const idx = c.sm ? sy.indexOf(c.sm) : -1;
      const isSel = sel === i && c.sm != null && selSym === idx;
      const r = el("rect", {
        x: (x0 + c.x).toFixed(1),
        y: (y0 + c.y).toFixed(1),
        width: Math.max(0.6, c.w - 1).toFixed(1),
        height: Math.max(0.6, c.h - 1).toFixed(1),
        fill: c.sm ? KCOL[c.sm[1]] || "var(--room-fallback)" : dcol,
        "fill-opacity": faded ? 0.14 : c.sm ? (isSel ? 1 : 0.6) : 0.09,
        class: c.sm ? "hit" : "",
        "pointer-events": c.sm ? "all" : "none",
        ...(c.sm ? { "data-k": "s:" + i + ":" + idx } : {}),
      });
      if (c.sm) {
        const t = el("title");
        t.textContent = `${c.sm[0]}  (${KIND[c.sm[1]]})\n${doc.F[i]}:${c.sm[2]}-${c.sm[3]}`;
        r.appendChild(t);
      }
      inner.appendChild(r);
      if (isSel)
        inner.appendChild(
          el("rect", {
            x: (x0 + c.x).toFixed(1),
            y: (y0 + c.y).toFixed(1),
            width: Math.max(0.6, c.w - 1).toFixed(1),
            height: Math.max(0.6, c.h - 1).toFixed(1),
            fill: "none",
            stroke: "var(--hot)",
            "stroke-width": 1.8,
          }),
        );
      if (c.sm && !faded && c.w > 36 && c.h > 12) {
        const short = c.sm[0].split(".").pop()!;
        const fits = Math.floor((c.w - 6) / 5.4);
        if (fits >= 3) {
          const t2 = el("text", {
            x: (x0 + c.x + c.w / 2).toFixed(1),
            y: (y0 + c.y + c.h / 2 + 3.2).toFixed(1),
            "font-size": 8.5,
            "text-anchor": "middle",
            fill: "var(--room-label-ink)",
            "fill-opacity": 0.95,
            "font-family": "IBM Plex Mono, monospace",
            "pointer-events": "none",
          });
          t2.textContent = short.length > fits ? short.slice(0, fits - 1) + "…" : short;
          inner.appendChild(t2);
        }
      }
    });
    g.appendChild(
      el("path", {
        d,
        fill: "none",
        stroke: sel === i ? "var(--hot)" : dcol,
        "stroke-width": sel === i ? 2.4 : 1.8,
        "stroke-opacity": sel === i ? 1 : 0.92,
        "stroke-linejoin": "round",
        "pointer-events": "none",
      }),
    );
    if (w > 44 && h > 26) {
      const lbl = el("text", {
        x: ((x0 + x1) / 2).toFixed(1),
        y: (y0 + 10).toFixed(1),
        "font-size": 9,
        "text-anchor": "middle",
        fill: "var(--ink)",
        "fill-opacity": faded ? 0.3 : 0.9,
        "font-family": "IBM Plex Mono, monospace",
        "paint-order": "stroke",
        stroke: "var(--canvas)",
        "stroke-width": 3.4,
        "stroke-linejoin": "round",
        "pointer-events": "none",
        "font-weight": 600,
      });
      lbl.textContent = doc.F[i].split("/").pop()!;
      g.appendChild(lbl);
    }
  }

  // ---------- transform during gestures, redraw on settle (issue #51) ----------
  /** Move the already-drawn frame on an HTML layer. Pointer coordinates
   * continue to use the stationary surface. */
  private preview() {
    if (this.previewRaf != null) return;
    this.previewRaf = requestAnimationFrame(() => {
      this.previewRaf = null;
      this.applyPreview();
    });
  }

  private applyPreview() {
    if (!this.svg.firstChild) return;
    if (!this.previewing) {
      this.previewing = true;
      this.mapLayer.classList.add("previewing");
      this.svg.ownerDocument.documentElement.setAttribute("data-map-previewing", "1");
    }
    const r = this.k / this.drawnK;
    const tx = (this.tx - this.drawnTx * r) * (this.cssW / this.VW);
    const ty = (this.ty - this.drawnTy * r) * (this.cssH / this.VH);
    this.mapLayer.style.transform = `translate(${tx}px, ${ty}px) scale(${r})`;
  }

  private clearPreview() {
    if (!this.previewing) return;
    this.previewing = false;
    this.mapLayer.style.transform = "";
    this.mapLayer.classList.remove("previewing");
    this.svg.ownerDocument.documentElement.removeAttribute("data-map-previewing");
  }

  /** #51's drift redraw used to reveal content outside the last cull.
   * A large detailed map can spend seconds in that redraw, so let motion
   * scale the last paint and reveal freshly culled detail at settle. */
  private gestureFrame() {
    if (this.HOVER) this.clearHover();
    this.preview();
  }

  private scheduleSettle() {
    if (this.settleTimer != null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      const wheel = this.wheelActive;
      this.wheelActive = false;
      if (this.gestures.active) return;
      // A pan can release queued arrivals at settle once its click is
      // consumed, using the same paint that reconciles the camera.
      if (this.animId == null && (wheel || !this.clickAllowed) && this.releaseRenders()) return;
      if (!this.renderGate.latest && this.animId == null) this.draw();
    }, MapRenderer.SETTLE_MS);
  }

  /** Cancels whatever gesture-settling work is pending without drawing --
   * used right before a caller is about to draw() itself anyway (glide's
   * final frame, render() on a real state change), so that work never fires
   * a moment later against geometry that a fresh paint() already replaced.
   * destroy() also calls this, for the same reason cancelAnimationFrame is
   * already called there: nothing pending should outlive the renderer. */
  private cancelPendingGestureWork() {
    if (this.settleTimer != null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.previewRaf != null) {
      cancelAnimationFrame(this.previewRaf);
      this.previewRaf = null;
    }
  }

  /** A programmatic move replaces both an in-flight glide and the wheel
   * burst whose settle timer would otherwise clear the render hold. */
  private cancelCameraMotion() {
    this.cancelGlide();
    this.wheelActive = false;
    this.cancelPendingGestureWork();
  }

  private cancelGlide() {
    if (this.animId != null) cancelAnimationFrame(this.animId);
    this.animId = null;
    const overview = this.overviewGlide;
    this.overviewGlide = null;
    if (overview) {
      this.detailLayer?.removeAttribute("display");
      this.resetOverviewRequests();
      if (overview === "released" && this.state) {
        this.reportGlideViewport(this.k, this.tx, this.ty);
        // The settled draw must reconfirm demand after React applies any
        // eviction queued by the interrupted fit.
        this.lastDistrictCamera = undefined;
        this.lastDistrictViewport = undefined;
        this.applyPreview();
      }
    }
  }

  // ---------- desktop hover (readable-overview PR, scope item 4) ----------
  // Pointer hover and cards are fine-pointer only (HOVER, checked at
  // construction); touch never registers onHoverMove/onHoverLeave at all --
  // see those fields' doc comment. Chrome index focus can still highlight
  // the map on a touch-first tablet. The card and pointer highlight read the
  // SAME data-k convention click() already reads, never a repaint: the
  // highlight is a class toggle on the element the browser already resolved
  // for us, and the card is one HTML element this class owns outright,
  // repositioned and its text replaced on demand -- never a React render.

  // Hover-intent dwell before the import preview draws. The cap on how many
  // edges it draws is LINK_PREVIEW_MAX (constants.ts) -- shared with the
  // persistent selection-links feature and SelectionPanel's "showing N of
  // M" line, not a private constant here, so the three can't disagree.
  private static readonly IMPORT_PREVIEW_DELAY_MS = 150;

  private hoverMove(e: PointerEvent) {
    // Never mid-gesture or mid-preview-transform: the painted DOM's
    // data-k'd elements may not correspond to the CURRENT (k, tx, ty) yet
    // (see the "transform during gestures" block above), so highlighting
    // one now could light up the wrong element relative to the cursor.
    // gestureFrame() already clears hover the instant a gesture starts;
    // this guard additionally covers the pointermove that reports the
    // gesture itself, and a held mouse button before it has moved at all
    // (gestures.active is true from pointerdown on). e.pointerType excludes a touch/pen contact
    // reaching this HOVER-gated listener at all (defensive: the device-level
    // matchMedia check that gates registering it in the first place already
    // makes this unlikely).
    if (e.pointerType !== "mouse" || this.gestures.active || this.wheelActive || this.previewing) {
      this.clearHover();
      return;
    }
    const key = this.resolveKey(e.target as Element, e.clientX, e.clientY);
    if (key !== this.hoverKey) this.setHover(key);
    if (key) this.ensureHoverKeys();
    this.hoverCard.positionCard(e.clientX, e.clientY, e.target as Element, this.keyElements);
  }

  /** Every hoverable element genuinely under this file is already selected
   * (persistent links drawn inline in paint()) is a duplicate the hover
   * overlay shouldn't also draw -- "the hover preview ... must not clear or
   * duplicate the selection's links." Only the DRAWING is skipped; the
   * highlight class and card still behave normally when hovering the
   * selected file itself. */
  private isSelectionLinksTarget(i: number): boolean {
    const s = this.state;
    return !!s && s.sel === i && s.selSym == null && !s.route;
  }

  private setHover(key: string | null) {
    if (this.hoverKey?.startsWith("dir:") || key?.startsWith("dir:"))
      this.callbacks.onPreviewDirectory(key?.startsWith("dir:") ? key.slice(4) : undefined);
    for (const e of this.hoverEls) e.classList.remove("hovered");
    if (this.hoverImportTimer != null) {
      clearTimeout(this.hoverImportTimer);
      this.hoverImportTimer = null;
    }
    this.clearImportPreview();
    const previousKey = this.hoverKey;
    this.hoverKey = key;
    if (key) this.ensureHoverKeys();
    this.hoverEls = key ? (this.keyElements.get(key) ?? []) : [];
    const symbol = key?.startsWith("hs:") ? this.symLocalByGlobal.get(Number(key.slice(3))) : undefined;
    this.hoverSymbolDocument = symbol?.decoded.raw;
    // Issue #82 C2: hovering a symbol card (or leaving one) redraws just the
    // reference-line group -- no full repaint, see renderSymbolRefs' own
    // doc comment. Gated on either key actually being a symbol so a plain
    // file/road/district hover never pays for the (cheap, but non-zero)
    // rollReferences walk.
    if (this.HOVER && symbol && this.callbacks.onNeedSymbolCards) this.requestFullSymbols(symbol.decoded.raw.district);
    if (previousKey?.startsWith("hs:") || key?.startsWith("hs:")) {
      this.renderSymbolRefs(this.state?.selHSym ?? null);
    }
    // A3 (road hover, issue #82): "the outlines of both districts it
    // connects are highlighted" -- reuses the SAME .hovered class toggle
    // every other hoverable shape already gets, just applied to two more
    // elements (each district's own `d:N` path(s)) in addition to the
    // road's own hit path, rather than a second highlight mechanism.
    if (key?.startsWith("r:")) {
      const [, a, b] = key.split(":");
      this.hoverEls = [...this.hoverEls, ...(this.keyElements.get(`d:${a}`) ?? []), ...(this.keyElements.get(`d:${b}`) ?? [])];
    }
    // B4 scope item 4: "hovering or tapping a street highlights its two
    // neighbourhoods" -- the SAME pattern the road hover above uses for its
    // two districts, one level down. "st:n:" is neighbourhood<->
    // neighbourhood (both ends are "n:<id>" gutter outlines, drawStreets'
    // sibling drawNeighbourhoodGutters only gives the FOCUSED district's own
    // neighbourhoods that key, which is always true here since a street only
    // ever draws inside a focused district); "st:c:" is neighbourhood<->
    // other-district (one "n:<id>", one "d:<id>").
    if (key?.startsWith("st:n:")) {
      const [, , a, b] = key.split(":");
      this.hoverEls = [...this.hoverEls, ...(this.keyElements.get(`n:${a}`) ?? []), ...(this.keyElements.get(`n:${b}`) ?? [])];
    } else if (key?.startsWith("st:c:")) {
      const [, , n, d] = key.split(":");
      this.hoverEls = [...this.hoverEls, ...(this.keyElements.get(`n:${n}`) ?? []), ...(this.keyElements.get(`d:${d}`) ?? [])];
    }
    for (const e of this.hoverEls) e.classList.add("hovered");
    this.applyOverviewDistrictHighlight();
    if (!key) {
      this.hoverCard.hideCard();
      return;
    }
    const content = this.hoverContent(key);
    if (!content) {
      this.hoverCard.hideCard();
      return;
    }
    this.hoverCard.showCard(content);
    if (key.startsWith("f:")) {
      const i = +key.slice(2);
      if (!this.isSelectionLinksTarget(i)) {
        this.hoverImportTimer = setTimeout(() => this.drawImportPreview(i), MapRenderer.IMPORT_PREVIEW_DELAY_MS);
      }
    }
  }

  /** Re-finds every element for the current hoverKey after a paint or
   * symbol detail redraw. Refresh a symbol card when its
   * document changes so the reference counts follow the arriving edges.
   * The import-preview overlay was already wiped as a side effect of
   * `svg.textContent = ""` -- re-arm its timer too, the same as a fresh
   * hover would get, so a paint triggered by something OTHER than this
   * pointer moving (a different selection, a layer switch) doesn't leave
   * the preview dark until the mouse next jiggles. */
  private reapplyHover() {
    if (!this.hoverKey) {
      this.applyOverviewDistrictHighlight();
      return;
    }
    this.ensureHoverKeys();
    this.hoverEls = this.keyElements.get(this.hoverKey) ?? [];
    if (this.hoverKey.startsWith("hs:")) {
      const raw = this.symLocalByGlobal.get(Number(this.hoverKey.slice(3)))?.decoded.raw;
      if (raw !== this.hoverSymbolDocument) {
        this.hoverSymbolDocument = raw;
        const content = this.hoverContent(this.hoverKey);
        if (content) this.hoverCard.showCard(content);
        else this.hoverCard.hideCard();
      }
    }
    if (this.hoverKey.startsWith("r:")) {
      const [, a, b] = this.hoverKey.split(":");
      this.hoverEls = [...this.hoverEls, ...(this.keyElements.get(`d:${a}`) ?? []), ...(this.keyElements.get(`d:${b}`) ?? [])];
    } else if (this.hoverKey.startsWith("st:n:")) {
      const [, , a, b] = this.hoverKey.split(":");
      this.hoverEls = [...this.hoverEls, ...(this.keyElements.get(`n:${a}`) ?? []), ...(this.keyElements.get(`n:${b}`) ?? [])];
    } else if (this.hoverKey.startsWith("st:c:")) {
      const [, , n, d] = this.hoverKey.split(":");
      this.hoverEls = [...this.hoverEls, ...(this.keyElements.get(`n:${n}`) ?? []), ...(this.keyElements.get(`d:${d}`) ?? [])];
    }
    for (const e of this.hoverEls) e.classList.add("hovered");
    this.hoverImportG = null;
    if (this.hoverImportTimer != null) clearTimeout(this.hoverImportTimer);
    if (this.hoverKey.startsWith("f:")) {
      const i = +this.hoverKey.slice(2);
      if (!this.isSelectionLinksTarget(i)) {
        this.hoverImportTimer = setTimeout(() => this.drawImportPreview(i), MapRenderer.IMPORT_PREVIEW_DELAY_MS);
      }
    }
    this.applyOverviewDistrictHighlight();
  }

  private clearHover() {
    if (this.hoverKey?.startsWith("dir:")) this.callbacks.onPreviewDirectory(undefined);
    const wasSymbol = this.hoverKey?.startsWith("hs:");
    this.hoverSymbolDocument = undefined;
    for (const e of this.hoverEls) e.classList.remove("hovered");
    this.hoverEls = [];
    this.hoverKey = null;
    if (this.hoverImportTimer != null) {
      clearTimeout(this.hoverImportTimer);
      this.hoverImportTimer = null;
    }
    this.clearImportPreview();
    this.hoverCard.hideCard();
    if (wasSymbol) this.renderSymbolRefs(this.state?.selHSym ?? null);
    this.applyOverviewDistrictHighlight();
  }

  private clearOverviewDistrictHighlight() {
    const pointerHover = new Set(this.hoverEls);
    for (const element of this.overviewHighlightEls) {
      if (!pointerHover.has(element)) element.classList.remove("hovered");
    }
    for (const element of this.overviewDimEls) element.classList.remove("overview-dimmed");
    this.overviewHighlightEls = [];
    this.overviewDimEls = [];
  }

  private applyOverviewDistrictHighlight() {
    this.clearOverviewDistrictHighlight();
    if (!this.overviewDistricts) return;
    this.ensureHoverKeys();
    for (const [key, elements] of this.keyElements) {
      if (!key.startsWith("d:")) continue;
      const district = Number(key.slice(2));
      if (this.overviewDistricts.has(district)) {
        for (const element of elements) {
          element.classList.add("hovered");
          this.overviewHighlightEls.push(element);
        }
      } else {
        for (const element of elements) {
          element.classList.add("overview-dimmed");
          this.overviewDimEls.push(element);
        }
      }
    }
  }

  private clearImportPreview() {
    this.hoverImportG?.remove();
    this.hoverImportG = null;
  }

  private hoverContent(key: string): HoverCardContent | null {
    const { doc, lens, lensComparison, districtPaths } = this.state!;
    return hoverContent(key, {
      doc,
      lens,
      lensComparison,
      lensRoads: this.state!.lensRoads,
      districtPaths,
      districtSummaries: this.state!.pieces?.summaries,
      roadPlan: this.drawnRoads,
      streetCache: this.streetCache,
      inAdj: this.inAdj,
      symLocalByGlobal: this.symLocalByGlobal,
      symVisible: this.symVisible,
    });
  }

  /** Direct import edges (in and out) of file `i`, faint lines in an
   * overlay `<g>` appended straight to `svg` -- deliberately NOT a child of
   * the painted group, since this has to disappear the instant a real paint() runs (svg.textContent = ""
   * takes it with everything else) and never itself be part of that
   * rebuild. Same ranked/capped neighbour list (map/graph.ts's
   * rankedNeighbours) the persistent selection-links feature draws, so a
   * hover on one file and a selection on another can never disagree about
   * which neighbours "matter." isSelectionLinksTarget() (setHover/
   * reapplyHover) is what keeps this from ever running for the file that's
   * ALREADY drawing this same set persistently. */
  private drawImportPreview(i: number) {
    if (this.hoverKey !== "f:" + i) return; // stale timer: hover moved on before it fired
    const { shown } = rankedNeighbours(this.state!.doc, this.outAdj, this.inAdj, i, LINK_PREVIEW_MAX);
    if (shown.length === 0) return;
    const g = el("g", { class: "hover-imports", "pointer-events": "none" });
    const o = this.anchor(i);
    const ox = this.X(o[0]);
    const oy = this.Y(o[1]);
    for (const { j, dir } of shown) {
      const p = this.anchor(j);
      g.appendChild(
        el("line", {
          x1: ox.toFixed(1),
          y1: oy.toFixed(1),
          x2: this.X(p[0]).toFixed(1),
          y2: this.Y(p[1]).toFixed(1),
          stroke: dir === "out" ? "var(--link-out)" : "var(--ink)",
          "stroke-width": 1,
          "stroke-opacity": 0.4,
          "pointer-events": "none",
        }),
      );
    }
    this.svg.appendChild(g);
    this.hoverImportG = g;
  }

  // ---------- pan / zoom / tap (the subtle part) ----------
  // Perf follow-up: widened from `PointerEvent | WheelEvent` to accept a
  // plain `{clientX, clientY}` too -- resolveKey() below calls this from
  // click(), whose event is a MouseEvent (PointerEvent's own supertype), and
  // this function only ever reads those two fields regardless.
  private toSvg(ev: { clientX: number; clientY: number }): [number, number] {
    const r = this.svgRect ??= this.surface.getBoundingClientRect();
    return [((ev.clientX - r.left) / r.width) * this.VW, ((ev.clientY - r.top) / r.height) * this.VH];
  }
  private gestureEvent(e: PointerEvent, type: GestureEventType): GestureEvent {
    return { type, id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, pointerType: e.pointerType, isPrimary: e.isPrimary };
  }

  private capture(id: number) {
    try {
      this.surface.setPointerCapture(id);
    } catch {
      /* ignore: pointer already released */
    }
  }

  private pointerDown(e: PointerEvent) {
    if (!this.state) return;
    // Issue #51 follow-up: clear a settle timer inherited from a PREVIOUS,
    // already-finished gesture the instant a new pointer sequence starts.
    // Touch click dispatch is not guaranteed to land in the same task as
    // its pointerup, so a stale timer left ticking from before could
    // otherwise fire in the gap between THIS sequence's own pointerup and
    // its click -- deleting the click's target, Bug fix #2 again with a
    // timer as the culprit instead of a synchronous redraw. See the "end"
    // intent in applyGestureIntents() for the other half: re-arming a fresh
    // one if a real paint is still owed once this sequence ends.
    if (this.settleTimer != null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    this.wheelActive = false;
    this.cancelGlide();
    this.svgRect ??= this.surface.getBoundingClientRect();
    // Any new pointer voids a click the previous sequence had earned but the
    // browser never delivered, and a second finger never clicks at all.
    this.clickAllowed = false;
    // Bug fix #1 (see docs/ARCHITECTURE.md / HANDOFF.md): deliberately NOT
    // capturing the pointer here. A captured pointer retargets the
    // subsequent click to the <svg> element itself, so taps would never
    // reach the shape under the finger -- capture is taken only on the
    // "pan" intent's start (a drag is confirmed) or on "pinch-start".
    this.applyGestureIntents(this.gestures.handle(this.gestureEvent(e, "down")));
    this.syncRenderHold();
  }

  private pointerMove(e: PointerEvent) {
    // Hover moves (mouse, no button) reach here too; nothing is tracked then.
    if (!this.gestures.active) return;
    this.applyGestureIntents(this.gestures.handle(this.gestureEvent(e, "move")));
  }

  private pointerUp(e: PointerEvent) {
    this.applyGestureIntents(this.gestures.handle(this.gestureEvent(e, "up")));
    this.syncRenderHold();
  }

  private pointerCancel(e: PointerEvent) {
    this.applyGestureIntents(this.gestures.handle(this.gestureEvent(e, "cancel")));
    this.syncRenderHold();
  }

  /** docs/UX.md §7.1 rule 3: losing the map surface's capture resets the
   * gesture. Only the surface's own capture counts: lostpointercapture
   * bubbles, and a touch pointer is implicitly captured to the element it
   * went down on, so taking capture onto the surface for a pan or a pinch
   * fires lostpointercapture at that child first -- treating that as a
   * reset would cancel every pan and pinch the moment it started. The one
   * the surface gets right after a captured pointer's own pointerup is a
   * no-op in the recognizer (that pointer is no longer tracked). */
  private lostCapture(e: PointerEvent) {
    if (e.target !== this.surface) return;
    this.applyGestureIntents(this.gestures.handle(this.gestureEvent(e, "lostcapture")));
    this.syncRenderHold();
  }

  private applyGestureIntents(intents: GestureIntent[]) {
    for (const it of intents) {
      switch (it.kind) {
        case "pan": {
          if (it.start) {
            this.svg.classList.add("dragging");
            this.callbacks.onDragStart?.();
            this.capture(it.id);
            this.panTravel = 0;
            this.panDismissed = false;
          }
          this.panTravel += Math.hypot(it.dx, it.dy);
          if (!this.panDismissed && this.panTravel > PAN_DISMISS_PX) {
            this.panDismissed = true;
            this.callbacks.onPanDismiss?.();
          }
          // Intents are in CSS pixels; tx/ty are in viewBox units, which
          // differ once the box is narrower than resize()'s 360 px floor.
          this.tx += it.dx * (this.VW / (this.svgRect?.width || this.cssW || 1));
          this.ty += it.dy * (this.VH / (this.svgRect?.height || this.cssH || 1));
          this.gestureFrame();
          break;
        }
        case "pinch-start": {
          // docs/UX.md §7.1 rule 3: both pinch pointers captured on the
          // <svg> itself so replacing its children cannot orphan a pointer.
          for (const id of it.ids) this.capture(id);
          this.pinch = { m: this.toSvg({ clientX: it.mid[0], clientY: it.mid[1] }), k: this.k, tx0: this.tx, ty0: this.ty };
          break;
        }
        case "pinch": {
          if (!this.pinch) break;
          const nk = this.clampK(this.pinch.k * it.scale);
          const m = this.toSvg({ clientX: it.mid[0], clientY: it.mid[1] });
          // pinch.ts's pinchTransform, not the reference's live-tx formula --
          // see pinch.ts's doc comment for why (it compounds frame over frame).
          const { tx, ty } = pinchTransform(this.pinch, m, nk);
          this.tx = tx;
          this.ty = ty;
          this.k = nk;
          // Issue #51: a pinch frame previews (transform) rather than repaints.
          this.gestureFrame();
          break;
        }
        case "tap":
          this.clickAllowed = true;
          break;
        case "double-tap": {
          // The first tap's click already selected; this one's click is
          // swallowed so it neither undoes nor steps back that selection.
          this.clickAllowed = false;
          const [x, y] = this.toSvg({ clientX: it.x, clientY: it.y });
          this.zoomAbout(2, x, y);
          break;
        }
        case "cancel":
        case "end":
          this.pinch = null;
          this.svg.classList.remove("dragging");
          // Bug fix #2: no draw() call here. Redrawing on pointerup would
          // delete the very SVG element the upcoming click event is about to
          // be dispatched to, so the click's `data-k` walk (below) would find
          // nothing -- taps would silently stop selecting anything on touch.
          //
          // A settle timer left armed by THIS gesture's own last pointermove
          // is safe for the same reason: it fires later, on its own
          // setTimeout callback, and a timer callback cannot preempt the
          // synchronous pointerup -> click sequence the browser dispatches
          // for this event. A timer inherited from a PREVIOUS, unrelated
          // gesture is not safe -- touch click dispatch is not guaranteed to
          // land in that same task, so a stale one could fire in the gap and
          // delete the click's target. pointerDown() clears any inherited
          // timer the moment a new sequence starts, closing that window; if
          // this sequence turns out to be a genuine tap (nothing moved, so no
          // gestureFrame() ever ran to re-arm one), re-arm it here instead,
          // with a fresh SETTLE_MS -- comfortably longer than the gap between
          // this tap's own pointerup and its click, so it can't race that
          // click either, and the map still ends up painting for real
          // whatever preview transform (this gesture's own, or an inherited
          // one) is still outstanding.
          if (this.previewing || this.previewRaf != null) this.scheduleSettle();
          break;
      }
    }
  }

  /** docs/UX.md §7.1 rule 4: holds React's render() calls while any pointer
   * is down; once the last one is up, keeps holding for
   * QUIET_AFTER_GESTURE_MS, then applies the newest held state once.
   * click() releases early, right after it has handled the sequence's click:
   * the hold exists to protect the pointerup -> click gap, and once the
   * click has been dispatched there is nothing left to protect -- while
   * waiting out the full window would delay every tap's selection paint by
   * a third of a second. */
  private syncRenderHold() {
    if (this.gestures.active) {
      if (this.quietTimer != null) clearTimeout(this.quietTimer);
      this.quietTimer = null;
      this.holdRenders();
      return;
    }
    if (!this.wheelActive && this.animId == null && this.renderGate.held && this.quietTimer == null) {
      this.quietTimer = setTimeout(() => {
        this.quietTimer = null;
        this.releaseRenders();
      }, QUIET_AFTER_GESTURE_MS);
    }
  }

  private releaseRenders(streaming: "immediate" | "deferred" = "deferred"): boolean {
    if (this.quietTimer != null) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    const held = this.renderGate.release();
    if (held && held === this.streamedState) {
      // The final glide frame must consume the queued update in its own paint.
      if (streaming === "immediate") this.flushStreaming();
      else this.scheduleStreaming(true);
    } else if (held) this.applyRender(held);
    return held != null;
  }

  private holdRenders() {
    this.renderGate.hold();
    this.streaming.cancel();
    this.preparedStreaming = null;
    if (this.streamedState) this.renderGate.offer(this.streamedState);
  }

  // Issue #82 A1 scope item 7 (trackpad, noted rather than changed): a
  // native two-finger trackpad pinch is synthesized by the browser as a
  // wheel event with ctrlKey=true (there is no separate "pinch" DOM event on
  // the web platform), so it already zooms via this exact path with no
  // special-casing needed. A plain two-finger trackpad SCROLL (no ctrlKey)
  // also lands here and also zooms, which is what the spec asks NOT to
  // change unless trivial: distinguishing "scroll to pan" from "scroll to
  // zoom" isn't a `deltaMode`/`ctrlKey` one-liner (Chrome, Firefox and
  // Safari don't agree on deltaMode for a trackpad, and a mouse wheel with
  // no ctrlKey is expected to zoom too -- see this method's own history),
  // and reworking that boundary risks the exact class of bug this PR exists
  // to fix elsewhere. Left as-is; e.ctrlKey is not read at all here because
  // both cases already take the same branch.
  private wheel(e: WheelEvent) {
    e.preventDefault();
    if (!this.state) return;
    if (this.quietTimer != null) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    this.cancelGlide();
    this.wheelActive = true;
    this.holdRenders();
    const [x, y] = this.toSvg(e);
    const f = Math.exp(-e.deltaY * 0.0016);
    const nk = this.clampK(this.k * f);
    this.tx = x - (x - this.tx) * (nk / this.k);
    this.ty = y - (y - this.ty) * (nk / this.k);
    this.k = nk;
    // Issue #51: a wheel step is a gesture too -- most scroll wheels/trackpads
    // deliver a burst of small deltaY events, so this is the same
    // preview-then-settle treatment as drag and pinch, not a repaint per tick.
    this.gestureFrame();
    this.scheduleSettle();
  }

  // Bug fix #3: ONE delegated click listener reading a `data-k` attribute,
  // rather than a handler bound to each shape. Per-element handlers die on
  // every redraw (draw() clears svg.textContent every frame) and, on a
  // captured pointer, may never fire at all — a data attribute survives
  // both, because the browser resolves the click target itself and we just
  // read it back off whatever element (or its ancestor) is still there.
  private hasFileGeometry(file: number) {
    const state = this.state!;
    const loaded = state.pieces?.loaded;
    return !loaded || (loaded.has(D_(state.doc, file)) && (!state.doc.P || !!state.doc.P[file]));
  }

  private outlinesOnly(zoom: number) {
    const state = this.state;
    return !!state?.pieces && zoom <= 1.2 && state.sel == null && !state.route && !state.folderFiles;
  }

  /** Bug fix #3's own data-k walk, extended (perf follow-up, issue #82): a
   * BATCHED footprint (drawFootprintBatches) has no element
   * of its own to carry a data-k, and is pointer-events:none by design, so
   * the browser's hit-test for a click/hover over one keeps going to
   * whatever's underneath that DOES have pointer-events -- the district
   * polygon, which does have a data-k ("d:<id>"). Refine THAT specific case
   * (and the genuine no-hit-at-all case, `kk == null`) through the world-
   * space JS point-in-polygon index (footprints.ts's `hitTestFootprint`)
   * before trusting either.
   *
   * Refinement is gated on the RESOLVED ELEMENT's tag, not merely on the key
   * string starting with "d:" -- a district's NAME LABEL carries the exact
   * same "d:<id>" key as its polygon (placeDistrictLabels' own `put()`), and
   * a label tap is a deliberate, explicit "select this district" gesture
   * that must never be second-guessed: a label sits at the district's own
   * centroid, comfortably inside whatever footprint tiles that spot, so the
   * hit-test would ALWAYS find a file there and silently turn every label
   * tap into a file tap without this guard (a CI review finding:
   * checkViewerCards/checkDragThresholdNoSelect both pick an on-screen
   * district point specifically to avoid file-sized hit-target flakiness,
   * and both started failing when this refinement first shipped without the
   * guard). Only a bare `<path>` (the polygon itself, no label/badge on top)
   * is eligible for refinement -- that is specifically the "fell through a
   * batched fill, or a gutter, to the polygon underneath" case, which is
   * exactly what needs a second opinion from real geometry. A file that
   * already resolved to its own "f:i" via the plain DOM walk (an
   * individually-drawn, non-batched file -- large-on-screen district, or one
   * of the `alwaysDrawn` set) never reaches this branch at all, so this
   * changes nothing for maps without footprints or for large-on-screen
   * files. */
  private resolveKey(target: Element, clientX: number, clientY: number, allowBatchBoundary = false): string | null {
    let t: Element | null = target;
    while (t && t !== this.svg && t !== this.surface && !t.getAttribute?.("data-k")) t = t.parentNode as Element | null;
    const kk = t && t !== this.svg && t !== this.surface ? t.getAttribute?.("data-k") : null;
    const isBarePolygon = !!t && t !== this.svg && t.tagName?.toLowerCase() === "path" && !!kk?.startsWith("d:");
    if (this.hasFootprints && this.state?.geo !== "t" && this.state && !this.outlinesOnly(this.k / this.fitScale()) && (kk == null || isBarePolygon)) {
      const [sx, sy] = this.toSvg({ clientX, clientY });
      const wx = (sx - this.tx) / this.k;
      const wy = (sy - this.ty) / this.k;
      // Keep the tap tolerance for projected footprint outlines rounded
      // to 0.1 viewBox px, including where they meet exact world-space fills.
      const boundaryTolerance = allowBatchBoundary ? 0.08 / this.k : 0;
      const { doc } = this.state;
      const bounds: Bounds = [wx - boundaryTolerance, wy - boundaryTolerance, wx + boundaryTolerance, wy + boundaryTolerance];
      let exact: number | null = null;
      let near: number | null = null;
      for (const [d, box] of this.districtFootprintBounds) {
        if (this.unconnectedDistricts.has(d) || !boundsOverlap(box, bounds)) continue;
        let index = this.footprintIndexes.get(d);
        if (!index) {
          index = buildFootprintIndex(doc, this.districtFiles.get(d));
          this.footprintIndexes.set(d, index);
        }
        const hit = hitTestFootprint(doc, index, wx, wy);
        if (hit != null && (exact == null || hit < exact)) exact = hit;
        else if (exact == null && boundaryTolerance > 0) {
          const fringe = hitTestFootprint(doc, index, wx, wy, boundaryTolerance);
          if (fringe != null && (near == null || fringe < near)) near = fringe;
        }
      }
      const i = exact ?? near;
      if (i != null && this.hasFileGeometry(i)) return "f:" + i;
    }
    return kk;
  }

  private click(e: MouseEvent) {
    // Only the click that follows a recognised single tap selects: not the
    // one a drag, a pinch, a long press or a cancelled sequence ends with,
    // and not a double-tap's second click (gestures.ts decides; see
    // clickAllowed). Consumed here, so it can never leak to a later click.
    const allowed = this.clickAllowed;
    this.clickAllowed = false;
    if (allowed) this.handleTap(e);
    // The sequence's click has been dispatched: release React renders held
    // since its pointerdown (see syncRenderHold) rather than waiting out the
    // rest of the quiet window.
    const streamingPreview = this.streamedState && (this.previewing || this.previewRaf != null);
    if (!this.gestures.active && !this.wheelActive && this.animId == null && (allowed || !streamingPreview)) {
      this.releaseRenders();
    }
  }

  private handleTap(e: MouseEvent) {
    const kk = this.resolveKey(e.target as Element, e.clientX, e.clientY, true);
    if (!kk) {
      // Issue #82 A1 scope item 2: an empty tap no longer clears the whole
      // selection in one step. The renderer has no notion of "levels" --
      // that's URL/React state (MapView's sel/selSym/selD) -- so this
      // callback's NAME stays onClearSelection (its call sites, and its
      // meaning to every OTHER caller of this class, are unchanged); only
      // MapView's own handler now steps back one level (symbol -> file ->
      // district -> nothing) instead of jumping straight to nothing. See
      // MapView.tsx's stepBackSelection for the actual sequencing.
      //
      // A3 (issue #82): also dismisses a lingering road tap-card -- see the
      // `parts[0] === "r"` branch below, and the `this.hoverCard.hideCard()` right
      // before it, for the other half of "any other tap dismisses it."
      this.hoverCard.hideCard();
      this.callbacks.onClearSelection();
      return;
    }
    const parts = kk.split(":");
    // A3 (road tap, issue #82): "show the same explanation, but do NOT
    // change or clear the selection, and do not let the tap fall through to
    // the district underneath." The road's hit path sits above the district
    // polygon in paint order (drawRoads is called right after the district
    // loop, before the file-dot loop), so the browser's own hit-test already
    // resolves `t` to the road, never the district beneath it -- this
    // branch only has to avoid calling any of the onSelect*/onClearSelection
    // callbacks, which every other branch below does. Runs on desktop too
    // (harmless there: hovering already shows the same card via setHover),
    // not just touch, so there's one code path instead of a device check.
    // B4 scope item 4: "tapping a street ... shows the explanation without
    // clearing the selection" -- same as a road tap ("r", just above) and a
    // neighbourhood label tap ("n"), which the map has no independent
    // selection state for (a neighbourhood is not one of MapView's URL-
    // addressable selection kinds -- district/file/symbol only), so both
    // behave like a road tap: show the card, touch nothing else.
    if (parts[0] === "r" || parts[0] === "st" || parts[0] === "n" || parts[0] === "lh" || parts[0] === "ln") {
      const content = this.hoverContent(kk);
      // docs/UX.md §3.2: on a phone the explanation is sheet content, not a
      // card floating over the map (§3 "nothing else floats over the map").
      if (content && this.callbacks.onTapStructure?.(kk, cardLines(content))) {
        this.hoverCard.hideCard();
        return;
      }
      if (content) {
        this.hoverCard.showCard(content);
        this.ensureHoverKeys();
        this.hoverCard.positionCard(e.clientX, e.clientY, e.target as Element, this.keyElements);
      }
      return;
    }
    this.hoverCard.hideCard();
    if (parts[0] === "lc") {
      const target = this.state!.lensComparison?.changes[+parts[1]]?.targets[+parts[2]];
      if (target) this.callbacks.onSelectLensStop?.(target);
    }
    else if (parts[0] === "ls") {
      const target = this.state!.lens?.paths[+parts[1]]?.stops[+parts[2]]?.target;
      if (target) this.callbacks.onSelectLensStop?.(target);
    }
    else if (parts[0] === "d") this.callbacks.onSelectDistrict(+parts[1]);
    else if (parts[0] === "f") this.selectFileTwoStep(+parts[1]);
    else if (parts[0] === "s") this.callbacks.onSelectSymbol(+parts[1], +parts[2]);
    // Issue #82 C2 scope item 3: a symbol card always selects the symbol
    // directly, "setting all levels" -- it never goes through the two-step
    // district-first rule below, which only applies to a plain file tap.
    else if (parts[0] === "hs") this.callbacks.onSelectHierSymbol(+parts[1]);
    else if (parts[0] === "dir") this.callbacks.onSelectDirectory(kk.slice(4));
  }

  /** Issue #82 C2 scope item 3 (two-step tap, footprints tiling whole
   * districts): "A tap on a file in a district that is NOT the currently
   * selected district selects that district. A tap on a file inside the
   * selected district selects the file." Only in footprint mode -- a plain
   * dot is a small, precise target with no "you're already standing inside
   * this district's territory" implication the way a footprint tiling the
   * whole district has, so a dot-mode document keeps the old one-tap-selects
   * behaviour unchanged (checkLegacyMapWithoutFootprints and every other
   * dot-mode fixture are unaffected). "Currently selected district" is the
   * URL's explicit `d`, or the currently selected FILE's own district when
   * no bare district is selected -- so a second tap on a file already inside
   * the selected file's own district (not just a bare `?d=`) still resolves
   * to a direct file selection, one tap. Updated call sites, and why: see
   * check-view-stability.mjs's checkFileLabelTapSelects, checkViewerCards,
   * checkHubRingTap and checkFootprintCoordinateHitTest -- each used to
   * assert a single tap on a fresh page selected a file directly; each now
   * performs the district tap first (or asserts it) before the file tap. */
  private selectFileTwoStep(i: number): void {
    // The newest state React asked for, even if its paint is still held
    // (renderGate): the selection it carries is the one the user sees next.
    const state = this.renderGate.latest ?? this.state;
    if (state && this.hasFootprints && !this.directFileTaps) {
      const d = D_(state.doc, i);
      const currentD = state.selD ?? (state.sel != null ? D_(state.doc, state.sel) : null);
      if (currentD !== d) {
        this.callbacks.onSelectDistrict(d);
        return;
      }
    }
    this.callbacks.onSelectFile(i);
  }
}

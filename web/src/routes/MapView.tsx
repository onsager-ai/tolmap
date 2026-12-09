import { LensComparisonPanel, useLensComparison } from "@/lens/LensComparisonPanel";
import { LensPanel, useLenses } from "@/lens/LensPanel";
import { cutRoads, isDebtLens } from "@/lens/debt";
import { LensWalkthrough, walkthroughHop, walkthroughStep } from "@/lens/LensWalkthrough";
import type { LensTarget } from "@bindings/LensTarget";
import { ComparisonPanel, useComparison } from "@/comparison/ComparisonPanel";
import { Component, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useNavigate, useParams, useRouter, useSearch } from "@tanstack/react-router";
import { useCatalogue, useMapDocument, useDistrictSymbolsMap } from "@/data/queries";
import { usePersonalMap, usePersonalOverview } from "@/data/mapPieces";
import type { SymbolCardFile, SymbolCardRequest } from "@/data/symbolCardRequests";
import { retainDistricts, viewportRequests, type DistrictViewport } from "@/map/districtViewport";
import { personalWeb } from "@/host";
import { MapCanvas, type MapCanvasHandle } from "@/map/MapCanvas";
import type { FrameInsets, MapRendererCallbacks } from "@/map/MapRenderer";
import { buildAdj, findRoute, type Route } from "@/map/graph";
import { D_, districtClass, type Insets } from "@/map/geometry";
import type { SearchPick } from "@/map/searchResults";
import { dispatchDesktopKey, type DesktopFocusScope } from "@/map/desktopKeyboard";
import { LoadProgressIndicator } from "@/components/LoadProgressIndicator";
import { SnapshotFreshnessNote } from "@/components/SnapshotFreshnessNote";
import { DetailStatusNote } from "@/components/DetailStatusNote";
import { useEarlyMapJob } from "@/api/useEarlyMapJob";
import { DesktopChrome, DesktopPanel } from "@/components/DesktopChrome";
import { buildPackageLayout, buildPiecePackageLayout, EMPTY_PACKAGE_LAYOUT } from "@/map/packageLayout";
import { nextThemeChoice, useEffectiveTheme, useThemeChoice } from "@/lib/theme";
import type { MapSearch } from "@/routes/search";
import type { DistrictSymbols } from "@/types";
import { useLayoutProfile } from "@/hooks/useLayoutProfile";
import { usePhoneMetrics } from "@/hooks/usePhoneMetrics";
import { detentHeights, safeInsets, type Detent } from "@/map/phoneShell";
import {
  DESKTOP_GAP_PX,
  DESKTOP_GUTTER_PX,
  DESKTOP_PANEL_LEFT_PX,
  DESKTOP_PANEL_SAFE_GAP_PX,
  DESKTOP_PANEL_TOP_PX,
  DESKTOP_PANEL_WIDTH_PX,
  desktopControlSize,
  desktopSafeInsets,
  isPhoneShell,
  isTouchProfile,
  landscapeSafeInsets,
  SIDE_SHEET_WIDTH_PX,
  type SafeArea,
} from "@/map/layoutProfile";
import { closeOverlay, initBack, openOverlay, OVERLAY_MARKER, popTo, type BackState, type OverlayKind } from "@/map/backStack";
import { structureDetail } from "@/map/structureCard";
import { PhoneChrome } from "@/components/phone/PhoneChrome";
import { type PathPick, type StructureCardState } from "@/components/phone/SheetCards";
import { desktopPanelCrumbs, desktopPanelReducer, DESKTOP_PANEL_OVERVIEW, type DesktopPanelView } from "@/map/desktopPanel";
import { rowName } from "@/map/symbolCards";
import "@/reader/reader.css";

const SourceReader = lazy(() => import("@/reader/SourceReader").then(module => ({ default: module.SourceReader })));
const EMPTY_DEMAND = {
  districts: new Set<number>(),
  fullSymbols: new Set<number>(),
  symbolCards: new Map<number, readonly SymbolCardFile[]>(),
  centerDistrict: null as number | null,
  compactViewport: false,
};
const NO_CARD_FILES: readonly SymbolCardFile[] = [];

class SourceReaderBoundary extends Component<{ children: ReactNode; modal: boolean; onClose: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { modal, onClose } = this.props;
    return <section className="source-reader" data-source-reader role={modal ? "dialog" : "region"}
      aria-modal={modal || undefined} aria-label="Source reader" onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (modal && event.key === "Tab") event.preventDefault();
      }}>
      <header><button autoFocus onClick={onClose}>Return to map</button></header>
      <p className="m-3" role="alert">The source reader could not load.</p>
    </section>;
  }
}

function sameOrder(a: ReadonlySet<number>, b: ReadonlySet<number>) {
  const order = [...b];
  return a.size === b.size && [...a].every((id, index) => id === order[index]);
}

/** The /:owner/:repo page. The layout follows docs/UX.md §9's profiles
 * (map/layoutProfile.ts): the phone shell (components/phone/PhoneChrome.tsx)
 * or §5's full-bleed map with floating desktop/tablet chrome and one left
 * panel. The panel and phone sheet host the same cards (SheetCards.tsx's
 * SelectionCard, principle 10).
 * This component owns every piece of application state — selection, geo,
 * layer, route — either directly or via the URL; MapCanvas/MapRenderer only
 * ever receive it as props and report gestures back through callbacks. */
export function MapView() {
  const { owner, repo } = useParams({ strict: false }) as { owner: string; repo: string };
  return <RepositoryMap key={`${owner}/${repo}`} owner={owner} repo={repo} />;
}

function RepositoryMap({ owner, repo }: { owner: string; repo: string }) {
  const search = useSearch({ strict: false }) as MapSearch;
  const navigate = useNavigate();
  const sourceActionRef = useRef<HTMLButtonElement>(null);
  const sourceWasOpen = useRef(!!search.read);
  useEffect(() => {
    if (sourceWasOpen.current && !search.read) sourceActionRef.current?.focus({ preventScroll: true });
    sourceWasOpen.current = !!search.read;
  }, [search.read]);

  const { data: catalogue } = useCatalogue();
  // docs/UX.md §12: a map opened before its job's Detail phase finished
  // (`?job=`) is pinned to that job's commit, and asks for symbols only once
  // the job is done.
  const early = useEarlyMapJob(search.job);
  const [requested, setRequested] = useState<{ pin?: string } & typeof EMPTY_DEMAND>(EMPTY_DEMAND);
  const [hint, setHint] = useState<{ pin?: string; path: string; district: number }>();
  const [quality, setQuality] = useState(false);
  const [indexTab, setIndexTab] = useState<"districts" | "folders">("districts");
  const [pathPick, setPathPick] = useState<PathPick | null>(null);
  const pin = { commit: search.base ?? search.commit ?? early.commit, wait: early.waiting };
  const overview = usePersonalOverview(owner, repo, pin);
  const legacy = useMapDocument(owner, repo, pin);
  const snapshot = overview.data?.snapshot ?? undefined;
  const mapKey = personalWeb ? snapshot : legacy.mapSha256 ?? legacy.indexedCommit ?? pin.commit;
  const demand = requested.pin === mapKey ? requested : EMPTY_DEMAND;
  const updateDemand = useCallback((update: (current: typeof EMPTY_DEMAND) => typeof EMPTY_DEMAND) => {
    setRequested(previous => {
      const current = previous.pin === mapKey ? previous : EMPTY_DEMAND;
      const next = update(current);
      return next === current ? previous : { ...next, pin: mapKey };
    });
  }, [mapKey]);
  const requestDistrictDetail = useCallback((district: number) => {
    if (!personalWeb) return;
    updateDemand(current => current.districts.has(district) ? current : {
      ...current, districts: new Set(current.districts).add(district),
    });
  }, [updateDemand]);
  const onNeedSymbols = useCallback((district: number) => {
    updateDemand(current => current.fullSymbols.has(district) ? current : {
      ...current, fullSymbols: new Set(current.fullSymbols).add(district),
    });
  }, [updateDemand]);
  const full = search.layer !== "d" || !!(quality || indexTab === "folders" || pathPick || search.dir || search.lens || search.compare);
  const personal = usePersonalMap(overview, pin.wait, demand.districts, search.file, full, hint?.pin === mapKey ? hint : undefined);
  const { data: doc, isLoading, isError, error, source, indexedCommit, mapSha256, repositoryId } = personalWeb ? personal : legacy;
  const readOwner = snapshot ? "snapshot" : owner;
  const readRepo = snapshot ?? repo;
  const resolvedCommit = indexedCommit ?? pin.commit;
  const comparison = useComparison(readOwner, readRepo, {
    ...search,
    compare: search.compare && !search.lens_compare && (!personalWeb || !!snapshot),
  });
  const flows = personal.whole ? undefined : personal.overview?.flows;
  const summaries = !personal.whole ? personal.overview?.summaries : undefined;
  const pieces = useMemo(() => flows && personal.pieces ? {
    base: personal.pieces.base, adjacency: personal.pieces.adjacency,
    districts: personal.pieces.districts, loaded: personal.pieces.loaded, flows, summaries,
  } : undefined, [flows, personal.pieces, summaries]);
  const overviewDoc = pieces?.base ?? doc;
  const layer = personalWeb && full && !personal.whole ? "d" : search.layer;

  // Use the registration for display and keep the route's exact snapshot for reads.
  const routeSlug = `${owner}/${repo}`;
  const canvasKey = mapKey ?? routeSlug;
  const mapReady = !isLoading && !isError && !!doc && !!overviewDoc;
  const [paintedMapKey, setPaintedMapKey] = useState<string>();
  useLayoutEffect(() => setPaintedMapKey(undefined), [canvasKey, mapReady]);
  const mapContext = (personalWeb ? snapshot : mapSha256 ?? resolvedCommit) ?? routeSlug;
  const repoSlug = repositoryId && owner === "snapshot" ? `personal/${repositoryId}` : routeSlug;
  const repositoryLabel = owner === "personal" || owner === "snapshot"
    ? catalogue.find((entry) => entry.repository_id && entry.slug === repoSlug)?.label
    : undefined;
  const repoLabel = repositoryLabel ?? routeSlug;

  const completeMap = !!doc && !early.waiting && (!personalWeb || personal.whole);
  // The picker can list saved names on an overview. An active lens needs the
  // whole file and edge tables, even if its report is already in the cache.
  const lenses = useLenses(readOwner, readRepo, resolvedCommit, search.lens, search.lens ? completeMap : !!doc && !early.waiting);
  const lensComparison = useLensComparison(readOwner, readRepo, search, completeMap ? indexedCommit : undefined, mapSha256);
  // Issue #348: the debt lens draws only the finding chosen in the panel or
  // walkthrough (`path`); its suggested cuts recolour the roads instead.
  // Saved lenses keep every path.
  const lensReport = search.lens_compare ? undefined : lenses.data?.report;
  const debtLens = !!lensReport && isDebtLens(search.lens);
  const shownLens = useMemo(() => lensReport && debtLens ? { ...lensReport, paths: lensReport.paths.filter(path => path.name === search.path) } : lensReport, [lensReport, debtLens, search.path]);
  const lensRoads = useMemo(() => doc && lensReport && debtLens ? cutRoads(lensReport.paths, doc.F, file => D_(doc, file)) : undefined, [doc, lensReport, debtLens]);
  // Issue #248: walkthrough steps. `walkRef` is this render's step function
  // (set below, after the map is known); the keyboard and the one deep-link
  // restore call it, so neither moves the camera on lens selection alone.
  const walkRef = useRef<((name: string, step: number, anim?: boolean) => void) | null>(null);
  const walkRestored = useRef(false);
  useEffect(() => {
    if (walkRestored.current || !completeMap || !lenses.data || !search.path || !search.step || search.lens_compare) return;
    walkRestored.current = true;
    walkRef.current?.(search.path, search.step, false);
  }, [completeMap, lenses.data, search.path, search.step, search.lens_compare]);

  // Embedded symbols also satisfy an explicit full-district request.
  const fallbackDistricts = [...demand.fullSymbols].filter(d =>
    !pieces || pieces.loaded.has(d) || personal.unavailable.has(d));
  const profile = useLayoutProfile();
  // `narrow` is the phone shell, in either orientation.
  const narrow = isPhoneShell(profile);
  const centerDistrict = demand.centerDistrict;
  const { map: districtSymbolsMap, loading: symbolsLoadingDistricts } = useDistrictSymbolsMap(
    readOwner,
    readRepo,
    source,
    fallbackDistricts,
    { commit: resolvedCommit, ready: !early.waiting && !early.detailPending },
    {
      districts: demand.symbolCards,
      centerDistrict,
      centerLoading: !!pieces && centerDistrict != null &&
        (demand.districts.has(centerDistrict) || personal.detailId === centerDistrict) &&
        !pieces.loaded.has(centerDistrict) && !personal.unavailable.has(centerDistrict),
      compact: narrow || demand.compactViewport,
    },
    personal.symbols?.size ? personal.symbols : undefined,
  );
  function onNeedSymbolCards(requests: SymbolCardRequest[]) {
    updateDemand(current => {
      if (source === "static") {
        const fullSymbols = new Set(current.fullSymbols);
        for (const { district } of requests) fullSymbols.add(district);
        return fullSymbols.size === current.fullSymbols.size ? current : { ...current, fullSymbols };
      }

      const retained = new Map(requests.map(({ district, files }) => [district, files]));
      for (const district of current.symbolCards.keys()) {
        if (!retained.has(district)) retained.set(district, NO_CARD_FILES);
      }
      return { ...current, symbolCards: retained };
    });
  }
  // The job ended: the map's URL is the plain one again (a shared link
  // should not watch a finished job), while the commit stays pinned.
  useEffect(() => {
    if (search.job && early.settled) updateSearch({ job: undefined, commit: early.commit });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.job, early.settled]);

  const canvasRef = useRef<MapCanvasHandle>(null);
  const mapAreaRef = useRef<HTMLDivElement>(null);
  const [route, setRoute] = useState<Route | null>(null);
  const [previewDirectory, setPreviewDirectory] = useState<{ repo: string; path: string } | null>(null);

  // ---------- the layout profile (docs/UX.md §9) ----------
  const landscape = profile === "landscape";
  const touch = isTouchProfile(profile);
  // §9: the landscape side sheet is open (360) or collapsed (0).
  const [sideOpen, setSideOpen] = useState(true);
  // §5/§9: the floating panel starts open above 900 px, hidden below.
  const [desktopPanelOpen, setDesktopPanelOpen] = useState(() => typeof window === "undefined" || window.innerWidth >= 900);
  const [desktopTrail, dispatchDesktopView] = useReducer(desktopPanelReducer, DESKTOP_PANEL_OVERVIEW);
  const [desktopSearchOpen, setDesktopSearchOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const desktopIndexFocusRef = useRef<HTMLElement | null>(null);
  const [themeChoice, setThemeChoice] = useThemeChoice();

  // ---------- the phone shell (docs/UX.md §3) ----------
  const router = useRouter();
  const metrics = usePhoneMetrics(mapAreaRef, doc && !isLoading && !isError ? profile : null);
  const safeArea: SafeArea = { top: metrics.safeTop, right: metrics.safeRight ?? 0, bottom: metrics.safeBottom, left: metrics.safeLeft ?? 0 };
  const mapSafeAreaStyle = { "--map-safe-top": `${metrics.safeTop}px` } as CSSProperties;
  const previousDesktopWidth = useRef(metrics.width);
  useEffect(() => {
    const previous = previousDesktopWidth.current;
    if ((previous < 900 && metrics.width >= 900) || (previous >= 900 && metrics.width < 900)) {
      setDesktopPanelOpen(metrics.width >= 900);
    }
    previousDesktopWidth.current = metrics.width;
  }, [metrics.width]);
  const heights = detentHeights(metrics);
  const [detent, setDetentState] = useState<Detent>("peek");
  const comparisonDetentRef = useRef<Detent>("half");
  const restoreComparisonRef = useRef(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [reposOpen, setReposOpen] = useState(false);
  const [structure, setStructure] = useState<StructureCardState | null>(null);
  const [pathEnds, setPathEnds] = useState<[number, number] | null>(null);
  // Issue #82 A1 scope item 5 (fullscreen), desktop and tablet only (§3: no
  // fullscreen on phones). Declared here because the frame below depends on
  // it; the rest is further down.
  const [isFullscreen, setIsFullscreen] = useState(false);
  // docs/UX.md §3.3 and §5: the safe rectangle from the real chrome.
  //  - Phone portrait: `frame` is pill + Peek; `safe` follows the sheet.
  //  - Phone landscape (§9): the map right of the side sheet; `frame` with
  //    the sheet open, `safe` as it is (collapsed widens it).
  //  - Desktop and tablet (§5): the full-bleed map minus the command row,
  //    the panel when open and the floating controls.
  const peekInsets = safeInsets(metrics, heights.peek);
  const desktopInsets = (): Insets => desktopSafeInsets({ profile, panelOpen: desktopPanelOpen, safe: safeArea });
  /** The insets a selection lands in: the sheet at Peek, the side sheet
   * open, or the desktop panel. */
  const selectionInsets = (): FrameInsets =>
    !narrow
      ? { frame: desktopInsets(), safe: desktopInsets(), centreInSafe: true }
      : landscape
        ? { frame: landscapeSafeInsets(true, safeArea), safe: landscapeSafeInsets(true, safeArea), centreInSafe: true }
        : { frame: peekInsets, safe: peekInsets, centreInSafe: true };
  /** Before a camera move made together with a selection (which lands the
   * sheet at Peek, §3.2, opens the side sheet, or uses the desktop panel): the
   * renderer frames into that rect now, not after React commits. */
  function framePeekNow() {
    canvasRef.current?.setInsets(selectionInsets());
  }
  const effectiveTheme = useEffectiveTheme();
  const districtPieces = pieces?.districts;
  const districtGeometry = pieces?.base.districts;
  const pieceLayout = useMemo(
    () => districtPieces && districtPieces.size > 0 && districtGeometry ? buildPiecePackageLayout(districtPieces, districtGeometry) : undefined,
    [districtPieces, districtGeometry],
  );
  // The directory and quality cards can open while the whole map is loading.
  const layoutDocument = !pieces || search.dir || quality ? doc : undefined;
  const layoutDistricts = layoutDocument ? pieces?.loaded : undefined;
  // effectiveTheme invalidates the resolved package colours.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const wholeLayout = useMemo(() => layoutDocument ? buildPackageLayout(layoutDocument, layoutDistricts) : undefined, [layoutDocument, layoutDistricts, effectiveTheme]);
  const packageLayout = wholeLayout ?? pieceLayout ?? EMPTY_PACKAGE_LAYOUT;

  // Fullscreen targets the whole desktop shell so its floating command bar,
  // actions, panel and controls stay present in both the API and CSS paths.

  useEffect(() => {
    function onFsChange() {
      setIsFullscreen(!!document.fullscreenElement && document.fullscreenElement === mapAreaRef.current);
    }
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  async function exitFullscreen() {
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        /* already exiting, or the browser refused -- state is set below either way */
      }
    }
    setIsFullscreen(false);
  }
  async function enterFullscreen() {
    const el = mapAreaRef.current;
    if (el?.requestFullscreen) {
      try {
        await el.requestFullscreen();
        return; // onFsChange (above) flips isFullscreen once the browser confirms
      } catch {
        // iPhone Safari has no element Fullscreen API at all (requestFullscreen
        // is undefined there, so this branch is never reached on it) -- this
        // catch is for a DESKTOP browser that has the API but refuses the
        // call (e.g. not called from a direct user gesture). Either way, fall
        // through to the CSS-only mode rather than doing nothing.
      }
    }
    setIsFullscreen(true);
  }
  function toggleFullscreen() {
    if (isFullscreen) void exitFullscreen();
    else void enterFullscreen();
  }

  // radj (imported-by) is new here: SelectionPanel's "links" line and
  // MapRenderer's own selection-links feature both need it, and buildAdj
  // already computes both from one pass over doc.E -- discarding radj and
  // having MapRenderer separately rebuild it (it does, for the map surface
  // itself) would be a second identical scan of doc.E on this side too.
  const { adj, radj } = useMemo(() => pieces?.adjacency ?? (doc ? buildAdj(doc) : { adj: new Map(), radj: new Map() }), [doc, pieces]);
  const { maxCh, maxCx } = useMemo(() => {
    if (!doc || (layer === "d" && !layersOpen)) return { maxCh: 1, maxCx: 1 };
    return {
      maxCh: doc.N.reduce((max, row) => Math.max(max, row[5]), 1),
      maxCx: doc.N.reduce((max, row) => Math.max(max, row[4]), 1),
    };
  }, [doc, layer, layersOpen]);

  // Desktop used to auto-select the top landmark on load (the reference did
  // this too: `if(R.L.length && !NARROW()) select(R.L[0][0],true)`), landing
  // every fresh /:owner/:repo view with something already highlighted; a
  // phone never did (that was the whole point of the NARROW() check).
  // Removed (review finding on the readable-overview PR): once selection
  // started dimming non-neighbour files (that PR's own change), the
  // auto-select made a FRESH desktop load of django/django open with 685 of
  // 851 dots dimmed -- the overview auto-obstructing itself before a reader
  // had asked for anything. The reference could afford landing on a
  // landmark because selection had no visual cost there; it does now, so
  // desktop opens unobstructed the same as phone always has. A `?file=`
  // deep link is unaffected -- it's an explicit selection, and dimming is
  // the correct, requested behaviour for one.
  const sel = doc && search.file ? (() => { const i = doc.F.indexOf(search.file!); return i >= 0 ? i : null; })() : null;
  const selSym = sel != null && search.sym != null ? search.sym : null;
  // Issue #82 C2: `hsym`, a GLOBAL hierarchical-symbol index -- a separate
  // URL param and index space from `sym` above (search.ts's own doc
  // comment). Both can be present in the URL at once only transiently (a
  // stale link); selHSym is read independently and a card selection always
  // clears `sym` (selectHierSymbol below), so the two never compete for
  // what the breadcrumb/sidebar actually show.
  const selHSym = sel != null && search.hsym != null ? search.hsym : null;
  // A walkthrough can select a flat symbol before its district symbols load.
  // Once they arrive, use the matching hierarchical selection for rendering
  // without changing the selected card, URL, or camera.
  const walkStop = !search.lens_compare ? walkthroughStep(lenses.data?.report, search.path, search.step)?.stop.target : undefined;
  const flatSymbol = sel != null && selSym != null ? doc?.S[String(sel)]?.[selSym] : undefined;
  const walkSymbols = walkStop && walkStop.file === sel && flatSymbol && walkStop.symbol
    && flatSymbol[0] === walkStop.symbol.name && flatSymbol[2] === walkStop.symbol.start
    ? districtSymbolsMap.get(walkStop.district) : undefined;
  const walkLocal = walkSymbols?.symbols.findIndex(row => row[0] === walkStop!.file
    && (row[1] === walkStop!.symbol!.name || walkStop!.symbol!.name.endsWith(`.${row[1]}`))
    && row[3] === walkStop!.symbol!.start) ?? -1;
  const renderHSym = selHSym ?? (walkSymbols && walkLocal >= 0 ? walkSymbols.symbol_indices[walkLocal] : null);
  const selectedHierarchy = sel != null && selHSym != null && doc ? districtSymbolsMap.get(D_(doc, sel)) : undefined;
  const selectedHierRow = selHSym == null ? undefined : selectedHierarchy?.symbols[selectedHierarchy.symbol_indices.indexOf(selHSym)];
  const selectedSymbolLabel = selHSym == null ? flatSymbol?.[0] : selectedHierRow && rowName(selectedHierRow);
  // A symbol name can arrive after its selection. Update the crumb without replacing the trail.
  const desktopViews = useMemo(() => selectedSymbolLabel ? desktopTrail.map(view =>
    view.type === "symbol" && view.file === sel && view.hierarchicalSymbol === (selHSym ?? undefined) &&
      (selHSym != null || view.symbol === (selSym ?? undefined)) ? { ...view, label: selectedSymbolLabel } : view,
  ) : desktopTrail, [desktopTrail, sel, selHSym, selSym, selectedSymbolLabel]);
  const desktopReaderEntry = useRef(false);
  function sourceRange(file: number, symbol?: number | null, hierarchical?: number | null) {
    const h = doc && hierarchical != null ? districtSymbolsMap.get(D_(doc, file)) : undefined;
    const row = h && hierarchical != null ? h.symbols[h.symbol_indices.indexOf(hierarchical)] : undefined;
    const flat = symbol == null ? undefined : doc?.S[String(file)]?.[symbol];
    const line = row?.[3] ?? flat?.[2] ?? 1;
    const end = row?.[4] ?? flat?.[3] ?? line;
    return { line, end };
  }
  function openSource() {
    if (sel == null || !doc) return;
    const { line, end } = sourceRange(sel, selSym, selHSym);
    if (narrow) { pushOverlay("reader"); updateSearch({ read: true, line, end, commit: indexedCommit ?? search.commit }); }
    else { desktopReaderEntry.current = true; navigate({ to: ".", search: (prev: Record<string, unknown>) => ({ ...prev, read: true, line, end, commit: indexedCommit ?? search.commit }), state: true }); }
  }
  function closeSource() {
    if (narrow) { dropOverlay("reader"); updateSearch({ read: undefined }); }
    else if (desktopReaderEntry.current) { desktopReaderEntry.current = false; router.history.back(); }
    else updateSearch({ read: undefined });
  }
  const selD = sel == null && search.d != null ? search.d : null;
  const previousDesktopPanelOpen = useRef(desktopPanelOpen);
  useEffect(() => {
    const wasOpen = previousDesktopPanelOpen.current;
    previousDesktopPanelOpen.current = desktopPanelOpen;
    if (narrow || wasOpen || !desktopPanelOpen || !doc) return;
    if (sel != null && districtClass(doc.districts[String(doc.N[sel][0])]) !== "unconnected") canvasRef.current?.panTo(sel);
    else if (selD != null) canvasRef.current?.panToDistrict(selD);
  }, [desktopPanelOpen, narrow, doc, sel, selD]);
  const lastLoadedFile = useRef<number | null>(null);
  useEffect(() => {
    if (!personalWeb || !doc) return;
    if (sel != null && sel !== lastLoadedFile.current && districtClass(doc.districts[String(D_(doc, sel))]) !== "unconnected") {
      canvasRef.current?.panTo(sel);
    }
    lastLoadedFile.current = sel;
  }, [doc, sel]);
  // At Full the phone sheet covers the map up to the pill, leaving no rect
  // to frame into; a camera move made then (Zoom to district from the card)
  // frames as at Half, so it lands where the map shows again once the sheet
  // comes down.
  const frameInsets: FrameInsets = !narrow
    ? { frame: desktopInsets(), safe: desktopInsets(), centreInSafe: true }
    : landscape
      ? { frame: landscapeSafeInsets(true, safeArea), safe: landscapeSafeInsets(sideOpen, safeArea), centreInSafe: true }
      : { frame: peekInsets, safe: safeInsets(metrics, heights[detent === "full" ? "half" : detent]), centreInSafe: true };

  // The selected FILE's district symbols, decoded once per fetch -- what
  // SelectionPanel's outline tree/external references and the breadcrumb's
  // class/method chain both read. `undefined` (not yet fetched, or this map
  // has no symbols sibling at all) degrades silently: every reader below
  // just sees `null` and renders what it would have before this feature.
  const selFileDistrict = doc && sel != null ? D_(doc, sel) : null;
  const rawSelSymbolsDoc = selFileDistrict != null ? districtSymbolsMap.get(selFileDistrict) : undefined;
  const selSymbolsDoc = sel != null && rawSelSymbolsDoc?.files.includes(sel) ? rawSelSymbolsDoc : undefined;

  const selSymbolsLoading = selFileDistrict != null && !selSymbolsDoc && (
    (pieces && !pieces.loaded.has(selFileDistrict) && !personal.unavailable.has(selFileDistrict)) ||
    !demand.fullSymbols.has(selFileDistrict) || symbolsLoadingDistricts.has(selFileDistrict)
  );

  // A selected file's district bypasses the viewport budget so its detail is
  // available for the file card. A plain district selection stays at overview.
  useEffect(() => {
    if (personal.detailId != null) requestDistrictDetail(personal.detailId);
  }, [personal.detailId, requestDistrictDetail]);
  useEffect(() => {
    if (selFileDistrict != null) onNeedSymbols(selFileDistrict);
  }, [selFileDistrict, onNeedSymbols]);

  function onDistrictViewport(view: DistrictViewport) {
    const pinned = new Set(view.protected);
    if (search.d != null) pinned.add(search.d);
    if (personal.detailId != null) pinned.add(personal.detailId);
    const road = flows?.find(({ a, b }) => structure?.key === `r:${a}:${b}`);
    if (road) {
      pinned.add(road.a);
      pinned.add(road.b);
    }
    const viewport = { ...view, protected: pinned, overview: view.overview && pinned.size === 0 && !search.file };
    const settled = new Set([...(personal.loaded ?? []), ...personal.unavailable]);
    updateDemand(current => {
      const requests = viewportRequests(viewport, current.districts, settled);
      const districts = retainDistricts(requests, viewport);
      const fullSymbols = retainDistricts(current.fullSymbols, viewport);
      const retainedCards = retainDistricts(new Set(current.symbolCards.keys()), viewport);
      if (pieces) {
        for (const ids of [fullSymbols, retainedCards]) {
          for (const id of ids) if (!districts.has(id) && !pinned.has(id)) ids.delete(id);
        }
      }
      // Preserve the renderer's card priority while dropping evicted districts.
      const symbolCards = retainedCards.size === current.symbolCards.size ? current.symbolCards
        : new Map([...current.symbolCards].filter(([id]) => retainedCards.has(id)));
      const compactViewport = view.limit <= 2;
      return sameOrder(current.districts, districts) && sameOrder(current.fullSymbols, fullSymbols) &&
        symbolCards === current.symbolCards && current.centerDistrict === view.centerDistrict && current.compactViewport === compactViewport
        ? current : { districts, fullSymbols, symbolCards, centerDistrict: view.centerDistrict, compactViewport };
    });
  }

  function selectHierSymbol(global: number) {
    if (!doc) return;
    // A tap reports a global ID from a loaded district. Search the existing
    // index on demand, keeping symbol arrivals off this React hot path.
    let match: DistrictSymbols["symbols"][number] | undefined;
    for (const raw of districtSymbolsMap.values()) {
      const local = raw.symbol_indices.indexOf(global);
      if (local !== -1) {
        match = raw.symbols[local];
        break;
      }
    }
    if (!match) return;
    const fileIdx = match[0];
    if (!narrow) {
      const district = D_(doc, fileIdx);
      dispatchDesktopView({ type: "map-symbol", district, file: fileIdx, label: rowName(match), hierarchicalSymbol: global });
    }
    // Scope item 3: "setting all levels" -- file, symbol, and dropping
    // whatever else (a bare district, a directory highlight, the old `sym`)
    // was selected, in one URL update.
    updateSearch({ file: doc.F[fileIdx], sym: undefined, hsym: global, d: undefined, dir: undefined, ...(search.read ? sourceRange(fileIdx, null, global) : { line: undefined, end: undefined }) });
    framePeekNow();
    if (districtClass(doc.districts[String(D_(doc, fileIdx))]) !== "unconnected") canvasRef.current?.panTo(fileIdx);
  }

  function updateSearch(patch: Partial<typeof search>) {
    navigate({
      to: ".",
      search: (prev: Record<string, unknown>) => ({ ...prev, sel: undefined, ...patch }),
      replace: true,
      // docs/UX.md §3.4: a selection change replaces the URL of whatever
      // entry is on top -- possibly one the back stack pushed. Keeping its
      // history state keeps its overlay marker (map/backStack.ts).
      state: true,
    });
  }

  // Issue #82 A1 scope item 1 ("selecting never moves the map"): there is no
  // more `fly` option. Every selection path -- a map tap, a sidebar pick, a
  // search result, a deep link, a breadcrumb segment -- goes through
  // panTo/panToDistrict now (MapRenderer's own pan-only methods), which are
  // no-ops when the target is already on screen. A map tap's target is
  // always already on screen by construction, so calling panTo
  // unconditionally here is exactly equivalent to the old "fly: false" for
  // that case, and correctly brings an off-screen sidebar/search/deep-link
  // target into view (at the CURRENT zoom) for the others -- one function,
  // no flag to thread through every caller.
  function selectFile(i: number, opts: { symbol?: number } = {}) {
    if (!doc?.N[i]) return;
    if (personalWeb) {
      const district = D_(doc, i);
      setHint({ pin: mapKey, path: doc.F[i], district });
      requestDistrictDetail(district);
    }
    if (!narrow) {
      const district = D_(doc, i);
      if (opts.symbol != null) {
        const label = doc.S?.[String(i)]?.[opts.symbol]?.[0] ?? "Symbol";
        dispatchDesktopView({ type: "map-symbol", district, file: i, label, symbol: opts.symbol });
      } else {
        dispatchDesktopView({ type: "map-file", district, file: i });
      }
    }
    updateSearch({ file: doc.F[i], sym: opts.symbol, hsym: undefined, d: undefined, dir: undefined, ...(search.read ? sourceRange(i, opts.symbol) : { line: undefined, end: undefined }) });
    framePeekNow();
    if (districtClass(doc.districts[String(doc.N[i][0])]) !== "unconnected") canvasRef.current?.panTo(i);
  }
  // selectDistrict deliberately never pans on its own: it's reused by the
  // map's own district-polygon tap (already on screen), by SelectionPanel's
  // internal "near" neighbour and breadcrumb links (selecting a level that
  // was already reachable from the current card, so there's nothing new to
  // bring into view), and by the breadcrumb's own district segment, all of
  // which the spec requires to move the view NOT AT ALL, not "pan if
  // needed." The sidebar's district row is the one caller that DOES need
  // panning (its target can be genuinely off screen) -- see the dedicated
  // wrapper passed to <Sidebar> below, which calls this and then pans.
  function selectDistrict(d: number) {
    if (!narrow) dispatchDesktopView({ type: "map-district", district: d });
    updateSearch({ file: undefined, sym: undefined, d, dir: undefined });
    if (!narrow) {
      framePeekNow();
      canvasRef.current?.panToDistrict(d);
    }
  }
  // Jumps straight to "nothing selected" -- the breadcrumb's own repo
  // segment, a card's close button, Esc, and an empty-map tap (§3.5).
  function clearAll() {
    if (!narrow) dispatchDesktopView({ type: "overview" });
    setQuality(false);
    updateSearch({ file: undefined, sym: undefined, hsym: undefined, d: undefined, dir: undefined });
  }
  // Issue #82 A1 scope item 2 made an empty map tap step back one level at
  // a time (symbol -> its file -> the file's district -> nothing), and
  // docs/UX.md phase 2 kept that on desktop while the phone cleared in one
  // tap (its departure 6). §7.1 rule 5 ("Tap on empty map clears the
  // selection (§3.5)") is an interaction rule for both profiles, so phase 5
  // applies it everywhere: one tap, one step -- the selection clears; the
  // camera stays. Stepping up a level is the breadcrumb's job (each segment
  // selects its level without moving the view).

  /** docs/UX.md §4.8: a search result selects its district, file or
   * symbol and brings it into view (framed above the sheet at Peek on a
   * phone); a district pans like a District index row, a file or symbol
   * like any other selection (pan only if off screen, issue #82 A1). */
  function pickSearchResult(pick: SearchPick) {
    if (pathPick && !pathEnds && pick.kind === "file") {
      completePath(pick.i);
      return;
    }
    if (pick.kind === "district") {
      selectDistrict(pick.d);
      framePeekNow();
      canvasRef.current?.panToDistrict(pick.d);
    } else if (pick.path && pick.district != null && !doc?.N[pick.i]) {
      setHint({ pin: mapKey, path: pick.path, district: pick.district });
      requestDistrictDetail(pick.district);
      updateSearch({ file: pick.path, sym: pick.kind === "symbol" ? pick.s : undefined, hsym: undefined, d: undefined, dir: undefined });
    } else {
      selectFile(pick.i, pick.kind === "symbol" ? { symbol: pick.s } : {});
    }
  }

  function selectDirectory(path?: string) {
    setPreviewDirectory(null);
    setRoute(null);
    updateSearch({ file: undefined, sym: undefined, d: undefined, dir: path });
  }

  // ---------- phone: back stack (docs/UX.md §3.4, map/backStack.ts) ----------
  // Opening an overlay pushes one history entry through the ROUTER's own
  // history (so TanStack's `__TSR_index` stays the one index both sides
  // count with); OS back pops them last-opened-first. Selection changes keep
  // replacing the URL (updateSearch), so after a back the URL is
  // reconciled to the selection that is actually live: an entry pushed
  // earlier still carries the URL it was pushed with, and landing on it must
  // not resurrect an older selection (back is not a selection-history
  // scrubber). Only a popped `sel` entry clears the selection.
  const backRef = useRef<BackState | null>(null);
  // True while a back press is being carried past dead entries (skipBack):
  // the entries it passes through carry older URLs, and the page must
  // neither adopt their selection as the live one nor push a new entry for
  // it mid-traversal (a push there would cut the traversal short).
  const skippingRef = useRef(false);
  const liveSearchRef = useRef(search);
  if (!skippingRef.current) liveSearchRef.current = search;
  const mapPathRef = useRef(router.history.location.pathname);
  mapPathRef.current = router.history.location.pathname;
  const historyIndex = () => Number((router.history.location.state as unknown as Record<string, unknown>).__TSR_index ?? 0);
  function pushOverlay(kind: OverlayKind) {
    if (!narrow) return;
    const cur = backRef.current ?? initBack(historyIndex(), null, false);
    const { state, push } = openOverlay(cur, kind, historyIndex());
    backRef.current = state;
    if (push) {
      router.history.push(router.history.location.href, { [OVERLAY_MARKER]: kind } as never);
      // TanStack batches same-task pushes into one native history entry.
      // Selection + reader deep links require two real entries, also on reload.
      router.history.flush();
    }
  }
  function dropOverlay(kind: OverlayKind) {
    if (backRef.current) backRef.current = closeOverlay(backRef.current, kind);
  }
  function changeDetent(d: Detent) {
    if (d === detent) return;
    if (d === "peek") dropOverlay("sheet");
    else pushOverlay("sheet");
    setDetentState(d);
  }
  function openSearch() {
    pushOverlay("search");
    setSearchOpen(true);
  }
  function closeSearch() {
    dropOverlay("search");
    setSearchOpen(false);
  }
  function openLayers() {
    pushOverlay("layers");
    setLayersOpen(true);
  }
  function closeLayers() {
    dropOverlay("layers");
    setLayersOpen(false);
  }
  function openRepos() {
    pushOverlay("repos");
    setReposOpen(true);
  }
  function closeRepos() {
    dropOverlay("repos");
    setReposOpen(false);
  }
  function clearPath() {
    setPathPick(null);
    setPathEnds(null);
    setRoute(null);
  }

  function applyDesktopPanelView(view: DesktopPanelView) {
    if (view.type === "overview") {
      setQuality(false);
      clearPath();
      clearAll();
    } else if (view.type === "district") {
      setQuality(false);
      clearPath();
      selectDistrict(view.district);
    } else if (view.type === "file") {
      setQuality(false);
      clearPath();
      selectFile(view.file);
    } else if (view.type === "symbol") {
      setQuality(false);
      clearPath();
      if (view.hierarchicalSymbol != null) selectHierSymbol(view.hierarchicalSymbol);
      else selectFile(view.file, view.symbol == null ? {} : { symbol: view.symbol });
    } else if (view.type === "quality") {
      setQuality(true);
    }
  }

  function desktopBack() {
    if (desktopViews.length <= 1) return false;
    const current = desktopViews[desktopViews.length - 1];
    const previous = desktopViews[desktopViews.length - 2];
    dispatchDesktopView({ type: "pop" });
    if (current.type === "quality") setQuality(false);
    if (current.type === "path") clearPath();
    if (previous) applyDesktopPanelView(previous);
    return true;
  }

  function desktopJump(index: number) {
    const target = desktopViews[index];
    if (!target) return;
    dispatchDesktopView({ type: "jump", index });
    applyDesktopPanelView(target);
  }

  function openDesktopQuality() {
    setQuality(true);
    dispatchDesktopView({ type: "push", view: { type: "quality" } });
  }

  function desktopOverviewRows(): HTMLElement[] {
    const panel = mapAreaRef.current?.querySelector<HTMLElement>("[data-desktop-panel]");
    if (!panel || !desktopPanelOpen || desktopViews.at(-1)?.type !== "overview") return [];
    return Array.from(panel.querySelectorAll<HTMLElement>(
      "[data-district-index-row], [data-overview-district-row], [data-overview-file], [data-package-overview-row]",
    )).filter((row) => row.getClientRects().length > 0);
  }

  function moveDesktopOverviewIndex(direction: -1 | 1) {
    const rows = desktopOverviewRows();
    if (!rows.length) return;
    const current = rows.indexOf(document.activeElement as HTMLElement);
    const index = current < 0 ? (direction > 0 ? 0 : rows.length - 1) : (current + direction + rows.length) % rows.length;
    const row = rows[index];
    desktopIndexFocusRef.current = row;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }

  function activateDesktopOverviewIndex() {
    const rows = desktopOverviewRows();
    const active = document.activeElement as HTMLElement;
    const row = rows.includes(active) ? active : desktopIndexFocusRef.current && rows.includes(desktopIndexFocusRef.current) ? desktopIndexFocusRef.current : null;
    row?.click();
  }
  const undoRef = useRef<(kind: OverlayKind) => void>(() => {});
  undoRef.current = (kind) => {
    if (kind === "repos") setReposOpen(false);
    else if (kind === "search") setSearchOpen(false);
    else if (kind === "layers") setLayersOpen(false);
    else if (kind === "reader") updateSearch({ read: undefined });
    else if (kind === "sheet") setDetentState("peek");
    else {
      // The URL half of clearing the selection is the reconcile below.
      setStructure(null);
      clearPath();
    }
  };
  const phoneHasSelection = sel != null || selD != null || (!!search.file && (personal.selectionPending || !!personal.selectionError)) || !!search.dir || !!structure || !!pathPick;
  // Source can finish loading before the map. Establish deep-link history
  // from its URL immediately, including files absent from the map document.
  const phoneHistorySelection = phoneHasSelection || (!!search.file && (!doc || !!search.read));
  const phoneHasSelectionRef = useRef(phoneHasSelection);
  phoneHasSelectionRef.current = phoneHasSelection;
  // Mount, and every repository switch (a new map is a new stack): adopt the
  // entry the page is on -- after a reload, possibly one of ours.
  useEffect(() => {
    if (!narrow) return;
    skippingRef.current = false;
    const st = router.history.location.state as unknown as Record<string, unknown>;
    backRef.current = initBack(historyIndex(), st[OVERLAY_MARKER], phoneHasSelectionRef.current || !!liveSearchRef.current.file, !!liveSearchRef.current.read);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow, owner, repo]);
  // A selection (a deep link included) is one entry: back clears it before
  // it leaves the map. Walkthrough steps replace the current entry instead
  // of pushing a selection entry for the card opened by the first step.
  const phoneWalkthrough = !!search.lens && !!search.path && !!search.step && !search.lens_compare;
  useEffect(() => {
    if (!narrow || skippingRef.current) return;
    if (!phoneHistorySelection) dropOverlay("sel");
    else if (!phoneWalkthrough) pushOverlay("sel");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phoneHistorySelection, phoneWalkthrough, narrow]);
  // Establish the selected map entry before reading, including slow deep links.
  useEffect(() => {
    if (narrow && search.read && !skippingRef.current) pushOverlay("reader");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow, search.read, phoneHistorySelection]);

  useEffect(() => {
    if (!narrow) return;
    return router.history.subscribe(({ location, action }) => {
      if (action.type !== "BACK" && action.type !== "FORWARD" && action.type !== "GO") return;
      if (location.pathname !== mapPathRef.current) {
        skippingRef.current = false;
        return;
      }
      const st = location.state as unknown as Record<string, unknown>;
      const idx = Number(st.__TSR_index ?? 0);
      const cur = backRef.current ?? initBack(idx, null, false);
      const res = popTo(cur, idx, st[OVERLAY_MARKER], phoneHasSelectionRef.current);
      backRef.current = res.state;
      for (const kind of res.undo) undoRef.current(kind);
      const live = res.undo.includes("reader") ? { ...liveSearchRef.current, read: undefined } : liveSearchRef.current;
      const desired = res.undo.includes("sel")
        ? { ...live, file: undefined, sym: undefined, hsym: undefined, d: undefined, dir: undefined }
        : live;
      // A second pop can arrive (skipBack) before React re-renders.
      liveSearchRef.current = desired;
      // Skipping on: the entry this press finally lands on reconciles (and
      // if that is the previous page, there is nothing of ours to fix).
      skippingRef.current = res.skipBack;
      if (res.skipBack) router.history.back();
      else navigate({ to: ".", search: desired, replace: true, state: true });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow]);

  // A desktop reader may follow new map selections while it stays open.
  // Back closes reading at the live selection, rather than restoring the
  // file that happened to be selected when its history entry was pushed.
  useEffect(() => {
    if (narrow) return;
    return router.history.subscribe(({ location, action }) => {
      if (action.type !== "BACK" && action.type !== "GO") return;
      if (location.pathname !== mapPathRef.current || !liveSearchRef.current.read) return;
      desktopReaderEntry.current = false;
      const desired = { ...liveSearchRef.current, read: undefined };
      liveSearchRef.current = desired;
      navigate({ to: ".", search: desired, replace: true, state: true });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow]);

  // docs/UX.md §3.2: every phone selection opens the sheet at Peek, never
  // higher, and replaces whatever card (a road, map quality) was showing.
  // Landscape also opens its collapsed side sheet (§9). Desktop selections
  // restart the panel trail below.
  const selKey = `${sel}|${selSym}|${selHSym}|${selD}|${search.dir ?? ""}`;
  const previousSelection = useRef<{ key: string; map: string } | null>(null);
  useEffect(() => {
    if (!doc) return;
    const previous = previousSelection.current;
    const changed = previous?.key !== selKey;
    previousSelection.current = { key: selKey, map: mapContext };
    if (!narrow) {
      // Pieces and the whole map share a selection. Keep the view pushed above it.
      if (!changed && previous?.map === mapContext) return;
      if (sel != null && selHSym != null) {
        const d = D_(doc, sel);
        dispatchDesktopView({ type: "map-symbol", district: d, file: sel, label: selectedSymbolLabel ?? "Symbol", hierarchicalSymbol: selHSym });
      } else if (sel != null && selSym != null) {
        const d = D_(doc, sel);
        dispatchDesktopView({ type: "map-symbol", district: d, file: sel, label: selectedSymbolLabel ?? "Symbol", symbol: selSym });
      } else if (sel != null) {
        dispatchDesktopView({ type: "map-file", district: D_(doc, sel), file: sel });
      } else if (selD != null) {
        dispatchDesktopView({ type: "map-district", district: selD });
      } else {
        dispatchDesktopView({ type: "overview" });
      }
      setQuality(false);
      clearPath();
      return;
    }
    if (!previous || !changed) return;
    setQuality(false);
    setStructure(null);
    if (restoreComparisonRef.current) {
      restoreComparisonRef.current = false;
      changeDetent(comparisonDetentRef.current);
    } else {
      changeDetent("peek");
    }
    if (sel != null || selD != null) setSideOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, mapContext, doc]);
  // Map quality is a Full-sheet view on a phone; the sheet leaving
  // Half/Full ends it. The desktop view stack owns its own card history.
  useEffect(() => {
    if (narrow && detent === "peek") setQuality(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detent]);
  // docs/UX.md §3.3: raising the sheet eases the camera only if the
  // selection would otherwise be covered (panTo is a no-op when it is in
  // the new safe rect). Runs after MapCanvas has applied the new insets
  // (a child's layout effect runs before this parent's effect).
  const prevDetentRef = useRef(detent);
  useEffect(() => {
    const prev = prevDetentRef.current;
    prevDetentRef.current = detent;
    // Only on the way up to Half: at Full the map is covered, and moving it
    // there (into a rect that no longer exists) would only leave it
    // displaced when the sheet comes back down.
    // Landscape: the side sheet's box does not change with its detent (§9).
    if (!narrow || landscape || !doc || detent !== "half" || prev !== "peek") return;
    if (sel != null) {
      if (districtClass(doc.districts[String(D_(doc, sel))]) !== "unconnected") canvasRef.current?.panTo(sel);
    } else if (selD != null) canvasRef.current?.panToDistrict(selD);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detent]);
  // docs/UX.md §4.7: while a path waits for its other end, a file tap picks
  // that file directly.
  useEffect(() => {
    canvasRef.current?.setDirectFileTaps(!!pathPick && !pathEnds);
  }, [pathPick, pathEnds]);
  // Leaving the phone layout (a resize) closes phone overlays. (A phone
  // turned sideways stays in the phone shell, §9, and keeps them.)
  useEffect(() => {
    if (narrow) return;
    setSearchOpen(false);
    setLayersOpen(false);
    setReposOpen(false);
    setDetentState("peek");
    setStructure(null);
    setPathPick(null);
    setPathEnds(null);
  }, [narrow]);

  /** §4.7: the second file of a path. */
  function completePath(i: number) {
    if (!doc || !pathPick || i === pathPick.anchor || (personalWeb && !personal.whole)) return;
    const ends: [number, number] = pathPick.dir === "from" ? [pathPick.anchor, i] : [i, pathPick.anchor];
    setPathEnds(ends);
    setRoute(findRoute(doc, adj, ends[0], ends[1]));
  }
  /** docs/UX.md §3.5 and §7.1 rule 5, every profile: a tap on empty map
   * clears the selection (one tap, one step -- no zoom), and returns the
   * phone's sheet to Peek or the desktop panel to its overview. A road card, the
   * map-quality card or a path waiting for its end are the step it takes
   * first. */
  function emptyTap() {
    if (narrow && pathPick && !pathEnds) return;
    if (structure) {
      setStructure(null);
      return;
    }
    if (sel != null || selD != null || search.dir || pathPick) {
      clearPath();
      clearAll();
      return;
    }
    if (!narrow) {
      setQuality(false);
      dispatchDesktopView({ type: "overview" });
    }
    else changeDetent("peek");
  }
  // docs/UX.md §5.2: one pure dispatcher routes page shortcuts; fields,
  // menus and dialogs keep their own keyboard behaviour.
  const walkKeys = !search.lens_compare && !!search.path && !!search.step && !!lenses.data;
  useEffect(() => {
    if (narrow) return;
    function onKey(e: KeyboardEvent) {
      if (search.read) return;
      if (e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (e.key === "Enter" && t?.closest("a[href], button, summary")) return;
      const focus: DesktopFocusScope = t?.closest("[data-desktop-search], [data-search-palette]")
        ? "palette"
        : t?.closest('[role="menu"]')
          ? "menu"
          : t?.closest('dialog, [role="dialog"]')
            ? "dialog"
            : t?.isContentEditable || t?.closest("input, textarea, select, [contenteditable]")
              ? "text"
              : "page";
      const action = dispatchDesktopKey({
        key: e.key,
        focus,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        overviewOpen: desktopPanelOpen && desktopViews.at(-1)?.type === "overview",
        walkthrough: walkKeys,
      });
      if (action.type === "none" || action.type === "search") return; // SearchChrome owns focus capture.
      e.preventDefault();
      if (action.type === "toggle-panel") setDesktopPanelOpen((open) => !open);
      else if (action.type === "layer") updateSearch({ layer: action.layer });
      else if (action.type === "zoom-in") canvasRef.current?.zoomBy(1.6);
      else if (action.type === "zoom-out") canvasRef.current?.zoomBy(1 / 1.6);
      else if (action.type === "fit") canvasRef.current?.fit(true);
      else if (action.type === "zoom-selection") {
        if (selD != null) canvasRef.current?.zoomDistrict(selD);
        else if (doc && sel != null) canvasRef.current?.zoomDistrict(D_(doc, sel));
      } else if (action.type === "cycle-theme") setThemeChoice(nextThemeChoice(themeChoice));
      else if (action.type === "keyboard-list") setKeyboardOpen(true);
      else if (action.type === "overview-move") moveDesktopOverviewIndex(action.direction);
      else if (action.type === "overview-activate") activateDesktopOverviewIndex();
      else if (action.type === "walk-step") {
        const stops = lenses.data?.report.paths.find((path) => path.name === search.path)?.stops.length ?? 0;
        const next = search.step! + action.direction;
        if (next >= 1 && next <= stops) walkRef.current?.(search.path!, next);
      }
      else if (action.type === "escape") {
        if (desktopSearchOpen) setDesktopSearchOpen(false);
        else if (keyboardOpen) setKeyboardOpen(false);
        else if (!desktopBack() && isFullscreen) void exitFullscreen();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [narrow, desktopPanelOpen, desktopViews, desktopSearchOpen, keyboardOpen, isFullscreen, selD, sel, doc, themeChoice, search.read, walkKeys, search.path, search.step, lenses.data]);

  const rendererCallbacks: MapRendererCallbacks = {
    onSelectFile: (i) => (pathPick && !pathEnds ? completePath(i) : selectFile(i)),
    onSelectSymbol: (i, s) => selectFile(i, { symbol: s }),
    onSelectHierSymbol: (g) => selectHierSymbol(g),
    onSelectDistrict: (d) => {
      if (pathPick && !pathEnds) return; // a path's end is a file
      selectDistrict(d);
    },
    // docs/UX.md §3.5 / §7.1 rule 5: an empty tap clears, on every profile.
    onClearSelection: () => emptyTap(),
    // §7.1 rule 7: a road card never stays put while the map moves.
    onDragStart: () => {
      if (narrow) setStructure(null);
    },
    onPanDismiss: () => {
      if (narrow && detent !== "peek") changeDetent("peek");
    },
    // Road, street and neighborhood cards are sheet content on a phone
    // (§3.2); desktop and tablet keep the renderer's own hover card, which
    // a tap pins (hover stays as it is, §5).
    onTapStructure: (key, lines) => {
      if (!narrow || !doc) return false;
      const detail = structureDetail(doc, key) ?? (key.startsWith("lh:") || key.startsWith("ln:") ? { kind: "lens" as const, pairs: [], pairTotal: 0, files: [], district: null } : null);
      if (!detail) return false;
      const flow = flows?.find(({ a, b }) => key === `r:${a}:${b}`);
      if (flow && !personal.whole && !personal.loaded?.has(flow.a) && !personal.loaded?.has(flow.b)) {
        requestDistrictDetail(flow.a);
      }
      setStructure({ key, lines, detail });
      changeDetent("peek");
      return true;
    },
    onSelectDirectory: (path) => selectDirectory(path),
    onPreviewDirectory: (path) => setPreviewDirectory(path && doc ? { repo: doc.repo, path } : null),
    onNeedSymbols,
    onNeedSymbolCards,
    onDistrictViewport,
  };

  // Keep chrome actions stable across streamed map updates while using the
  // current route and selection when the user invokes them.
  const desktopActionsRef = useRef({ updateSearch, pickSearchResult, openDesktopQuality, toggleFullscreen, selectDistrict });
  desktopActionsRef.current = { updateSearch, pickSearchResult, openDesktopQuality, toggleFullscreen, selectDistrict };
  const desktopActions = useMemo(() => ({
    onLayer: (layer: MapSearch["layer"]) => desktopActionsRef.current.updateSearch({ layer }),
    onSearchPick: (pick: SearchPick) => desktopActionsRef.current.pickSearchResult(pick),
    onOpenQuality: () => desktopActionsRef.current.openDesktopQuality(),
    onToggleFullscreen: () => desktopActionsRef.current.toggleFullscreen(),
    onSelectDistrict: (district: number) => desktopActionsRef.current.selectDistrict(district),
    onHighlightDistricts: (districts: readonly number[] | null) => canvasRef.current?.highlightDistricts(districts),
    onOpenSearch: () => setDesktopSearchOpen(true),
    onCloseSearch: () => setDesktopSearchOpen(false),
    onZoomIn: () => canvasRef.current?.zoomBy(1.6),
    onZoomOut: () => canvasRef.current?.zoomBy(1 / 1.6),
    onFit: () => canvasRef.current?.fit(true),
  }), []);

  const comparisonChrome = search.lens_compare ? <LensComparisonPanel search={search} result={lensComparison} list={lenses.list.data} update={updateSearch} pick={pickLensStop} embedded={narrow} expanded={!narrow || landscape || detent !== "peek"} onExpand={() => changeDetent("half")} /> : search.compare ? <ComparisonPanel search={search} data={comparison.data} pending={comparison.isPending} refreshing={comparison.isFetching && !!comparison.data} error={comparison.error} retry={() => { void comparison.refetch(); }} update={updateSearch} read={(file, commit) => { if (narrow) { pushOverlay("reader"); updateSearch({file, source_commit: commit, read: true, line: 1, end: 1}); } else { desktopReaderEntry.current = true; navigate({to: ".", search: (prev: Record<string, unknown>) => ({...prev, file, source_commit: commit, read: true, line: 1, end: 1}), state: true}); } }} pick={(file, d) => { updateSearch({file, d, read: undefined, source_commit: undefined}); if (d != null) canvasRef.current?.panToDistrict(d); else if (file) { const i = doc?.F.indexOf(file) ?? -1; if (i >= 0) canvasRef.current?.panTo(i); } }} /> : <button className="impact-launch" onClick={() => updateSearch({compare: true})}>Compare commits</button>;
  if (isLoading) {
    return (
      <div role="status" data-map-progress className="flex h-full items-center justify-center bg-[var(--chrome)] text-small text-[var(--dim)]">
        <LoadProgressIndicator progressKey={`map:${routeSlug}`} label={routeSlug} />
      </div>
    );
  }
  if (isError || !doc || !overviewDoc) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-[var(--chrome)] p-6 text-center text-small text-[var(--link-out)]">
        {comparisonChrome}
        <p>couldn't load {owner}/{repo}.</p>
        <p className="text-[var(--dim)]">{error instanceof Error ? error.message : "not in the catalogue"}</p>
      </div>
    );
  }

  // Keep the label centered over the shell until MapCanvas paints the opening frame.
  const startupProgress = paintedMapKey !== canvasKey && (
    <div role="status" data-map-progress className="absolute inset-0 z-[80] flex items-center justify-center bg-[var(--chrome)] text-small text-[var(--dim)]">
      <LoadProgressIndicator progressKey={`map:${routeSlug}`} label={routeSlug} />
    </div>
  );

  const packageDepth = Math.max(
    packageLayout.minDepth,
    Math.min(packageLayout.maxDepth, search.depth ?? packageLayout.autoDepth),
  );
  const packageGrouping = packageLayout.groupings.get(packageDepth)!;
  const activeDirectory = search.dir && packageLayout.filesByDirectory.has(search.dir) ? search.dir : undefined;
  const previewPath = previewDirectory?.repo === doc.repo ? previewDirectory.path : undefined;
  const highlightedPath = previewPath ?? activeDirectory;
  const folderFiles = highlightedPath ? (packageLayout.filesByDirectory.get(highlightedPath) ?? null) : null;
  const folderOnlyIslands = highlightedPath ? packageLayout.islandOnlyDirectories.has(highlightedPath) : false;

  function pickLensStop(target: LensTarget) {
    if (!doc) return;
    if (narrow && layersOpen) closeLayers();
    if (narrow && search.lens_compare && (detent === "half" || detent === "full")) comparisonDetentRef.current = detent;
    if (target.symbol) {
      const raw = districtSymbolsMap.get(target.district);
      const local = raw?.symbols.findIndex(row => row[0] === target.file
        && (row[1] === target.symbol!.name || target.symbol!.name.endsWith(`.${row[1]}`))
        && row[3] === target.symbol!.start) ?? -1;
      // A walkthrough symbol needs the same hierarchical selection the
      // renderer's card pass uses. The legacy per-file `sym` selection opens
      // its sidebar card but leaves the lens marker subject to label culling.
      if (raw && local >= 0) { selectHierSymbol(raw.symbol_indices[local]); return; }
    }
    const symbol = target.symbol ? doc.S[String(target.file)]?.findIndex(row => row[0] === target.symbol!.name && row[2] === target.symbol!.start) : undefined;
    selectFile(target.file, { symbol: symbol != null && symbol >= 0 ? symbol : undefined });
  }
  function chooseLens(lens?: string) {
    updateSearch({ lens, lens_compare: undefined, other_lens: undefined, path: undefined, step: undefined });
    if (narrow) {
      closeLayers();
      changeDetent("peek");
    }
  }
  const compareLens = () => { if (narrow) { if (layersOpen) closeLayers(); changeDetent("half"); } updateSearch({ lens_compare: true, compare: true, base: search.base ?? indexedCommit, head: search.head }); };
  /** Issue #248: one explicit walkthrough step. It opens the stop's card and
   * frames the stop and its arriving hop under the stop gates; an unresolved
   * stop clears the card and leaves the camera where it is. The URL is
   * replaced, so Back never walks back through steps (docs/UX.md §3.4). */
  function goStep(name: string, step: number, anim = true) {
    const current = walkthroughStep(lenses.data?.report, name, step);
    if (!completeMap || !doc || !current) return;
    walkRestored.current = true;
    const { path, index, stop } = current;
    if (stop.target) {
      pickLensStop(stop.target);
      if (!narrow) {
        // A restored walkthrough opens its card even on a collapsed tablet.
        // Apply the destination panel inset synchronously: waiting for React
        // (or a preview click) frames file-only stops behind the later panel.
        setDesktopPanelOpen(true);
        const inset = desktopSafeInsets({ profile, panelOpen: true, safe: safeArea });
        canvasRef.current?.setInsets({ frame: inset, safe: inset, centreInSafe: true });
      }
      if (districtClass(doc.districts[String(stop.target.district)]) !== "unconnected") {
        canvasRef.current?.frameLensStep(stop.target, walkthroughHop(path, index, doc.F, (file) => D_(doc, file)), anim);
      }
    } else if (sel != null || selD != null || search.dir) clearAll();
    updateSearch({ path: name, step: index + 1 });
  }
  walkRef.current = goStep;
  const walk = !search.lens_compare && search.path && search.step && lenses.data ? { name: search.path, step: search.step } : null;
  const walkthrough = walk && lenses.data ? <LensWalkthrough report={lenses.data.report} name={walk.name} step={walk.step} go={(step) => goStep(walk.name, step)} exit={() => updateSearch({ path: undefined, step: undefined })} keyboard={!narrow && !touch} /> : null;
  // Issue #348: choosing a debt finding only sets `path`; it never moves the camera.
  const showPath = debtLens ? (path?: string) => updateSearch({ path, step: undefined }) : undefined;
  const lensPanel = <LensPanel compare={compareLens} lenses={lenses} name={search.lens} select={chooseLens} pick={pickLensStop} walk={narrow || search.lens_compare ? undefined : (path) => goStep(path, 1)} focus={search.path} show={showPath} mode={narrow ? "picker" : "full"} />;
  const activeLens = search.lens ? <LensPanel compare={compareLens} lenses={lenses} name={search.lens} select={chooseLens} pick={pickLensStop} walk={search.lens_compare ? undefined : (path) => goStep(path, 1)} focus={search.path} show={showPath} mode="sheet" details={detent === "peek" ? () => changeDetent("half") : undefined} /> : undefined;

  const sourceCommit = search.source_commit ?? resolvedCommit;
  const otherSnapshot = !!search.source_commit && search.source_commit !== resolvedCommit;
  const sourceRepository = otherSnapshot && snapshot ? repositoryId : undefined;
  const sourceOwner = sourceRepository ? "personal" : readOwner;
  const sourceRepo = sourceRepository ?? readRepo;
  const sourceReader = search.read && search.file ? (
    <SourceReaderBoundary key={JSON.stringify([sourceOwner, sourceRepo, sourceCommit, search.file, search.line, search.end])} modal={narrow} onClose={closeSource}>
      <Suspense fallback={null}>
        <SourceReader modal={narrow} owner={sourceOwner} repo={sourceRepo} repositoryLabel={repositoryLabel} path={search.file} commit={sourceCommit} start={search.line} end={search.end} onClose={closeSource} />
      </Suspense>
    </SourceReaderBoundary>
  ) : null;
  const sourceAction = !search.read && sel != null && (!search.compare || search.lens_compare) ? <button ref={sourceActionRef} className={`source-action${narrow ? " source-action-sheet" : ""}`} onClick={openSource}>Read selected source</button> : null;

  const mapInsets = search.compare
    ? {
        ...frameInsets,
        frame: { ...frameInsets.frame, right: narrow ? frameInsets.frame.right : 380 },
        safe: {
          ...frameInsets.safe,
          right: narrow ? frameInsets.safe.right : 380,
          top: narrow
            ? frameInsets.safe.top + Math.min(metrics.height * (landscape ? 0.36 : 0.28), landscape ? 150 : 236) + 8
            : frameInsets.safe.top,
        },
      }
    : frameInsets;

  const road = flows?.find(({ a, b }) => structure?.key === `r:${a}:${b}`);
  let visibleStructure = structure;
  if (structure && road && !personal.whole) {
    const detail = structureDetail(doc, structure.key) ?? structure.detail;
    const ready = personal.loaded?.has(road.a) || personal.loaded?.has(road.b);
    const status = !ready && (
      <DetailStatusNote inline narrow={narrow} pending={!personal.unavailable.has(road.a)}
        failed="imports" pendingText="Loading imports…" failedText="Saved imports unavailable."
        retry={() => void personal.retryDistrict(road.a)} />
    );
    visibleStructure = { ...structure, detail: { ...detail, pairTotal: road.total }, status };
  }
  const wholeNote = (personal.wholeError || personal.wholePending) && (
    <DetailStatusNote inline narrow={narrow} pending={personal.wholePending} failed="map"
      pendingText="Loading map data…" failedText="Map data unavailable."
      retry={() => void personal.retryWhole()} />
  );
  const detailStatus = (personal.selectionError || personal.selectionPending) ? (
    <DetailStatusNote inline narrow={narrow} pending={personal.selectionPending} failed="file"
      pendingText="Loading file detail…" failedText="Saved file detail unavailable."
      retry={() => void personal.retrySelection()} />
  ) : undefined;
  const districtDetailStatus = summaries && selD != null && !personal.loaded?.has(selD) ? (
    <DetailStatusNote inline narrow={narrow} pending={!personal.unavailable.has(selD)} failed="district"
      pendingText="Loading district detail…" failedText="Saved district detail unavailable."
      retry={() => void personal.retryDistrict(selD)} />
  ) : undefined;
  const activeDesktopView = desktopViews.at(-1);
  const panelTabLabel = narrow ? "" : activeDesktopView?.type === "overview"
    ? `Districts ${Object.values(doc.districts).filter((district) => districtClass(district) === "mainland").length.toLocaleString("en-US")}`
    : desktopPanelCrumbs(desktopViews, doc, repoLabel)[desktopViews.length - 1]?.label ?? "Map details";
  const mapCanvas = (
    <MapCanvas
      key={canvasKey}
      doc={doc}
      pieces={pieces}
      impactFiles={!comparison.isFetching && !comparison.error ? comparison.data?.report.files.map(f => f.base_path ?? f.path) : undefined}
      impactDistricts={!comparison.isFetching && !comparison.error ? comparison.data?.report.districts.map(d => d.id) : undefined}
      geo={search.geo}
      layer={layer}
      sel={sel}
      selSym={selSym}
      selD={selD}
      route={route}
      lens={shownLens}
      lensRoads={lensRoads}
      lensComparison={!lensComparison.isFetching && !lensComparison.error ? lensComparison.data : undefined}
      packageGrouping={packageGrouping}
      districtPaths={packageLayout.districtPaths}
      folderFiles={folderFiles}
      folderOnlyIslands={folderOnlyIslands}
      folderLabels={packageLayout.folderLabels}
      activeDirectory={activeDirectory}
      districtSymbols={districtSymbolsMap}
      unavailableCenterDistrict={centerDistrict != null && personal.unavailable.has(centerDistrict) ? centerDistrict : undefined}
      selHSym={renderHSym}
      insets={mapInsets}
      chromeLayoutKey={JSON.stringify([
        profile, isFullscreen, effectiveTheme, repoLabel, desktopPanelOpen, activeDesktopView?.type, panelTabLabel,
        desktopSearchOpen, keyboardOpen, layer, packageDepth, indexTab, detent, sideOpen,
        searchOpen, layersOpen, reposOpen, !!search.read, !!search.lens_compare,
        sel, selD, quality, structure?.key, activeDirectory, search.dir, search.lens, search.path, route, pathPick,
      ])}
      callbacks={{ ...rendererCallbacks, onSelectLensStop: pickLensStop }}
      onFirstPaint={() => setPaintedMapKey(canvasKey)}
      handleRef={canvasRef}
    />
  );

  if (narrow) {
    const mapLeft = landscape && sideOpen ? `${SIDE_SHEET_WIDTH_PX}px + env(safe-area-inset-left, 0px)` : "env(safe-area-inset-left, 0px)";
    // docs/UX.md §3: the map is full screen; everything else floats over it
    // or lives in the one sheet. No fullscreen mode on phones (§3).
    return (
      <div className="relative h-full overflow-clip bg-[var(--canvas)]" data-phone-shell data-profile={profile} data-touch="" style={mapSafeAreaStyle}>
        <div ref={mapAreaRef} className="absolute inset-0">
          {mapCanvas}
        </div>
        {sourceReader}
        <div className="pointer-events-none absolute z-20 flex flex-col gap-2" data-map-status-notes
          style={{ left: `calc(${mapLeft} + 12px)`, right: "calc(68px + env(safe-area-inset-right, 0px))",
            top: `calc(${early.detailPending || early.detailFailed ? 72 : 122}px + var(--map-safe-top))` }}>
          <DetailStatusNote pending={early.detailPending} failed={early.detailFailed} narrow mapLeft={mapLeft} inline />
          {wholeNote}
          <SnapshotFreshnessNote owner={readOwner} repo={readRepo} commit={indexedCommit} immutable={source === "static"} narrow mapLeft={mapLeft} inline />
        </div>
        {!search.lens_compare && comparisonChrome}
        <PhoneChrome
          comparison={search.lens_compare ? comparisonChrome : undefined}
          walkthrough={walkthrough}
          lenses={lensPanel}
          activeLens={activeLens}
          sourceAction={sourceAction}
          doc={doc}
          overviewDoc={overviewDoc}
          mapPath={personal.mapPath}
          summaries={summaries}
          detailStatus={detailStatus}
          pendingFile={search.file}
          districtDetailStatus={districtDetailStatus}
          onRequestDistrictDetail={summaries ? requestDistrictDetail : undefined}
          packageLayout={packageLayout}
          packageGrouping={packageGrouping}
          landscape={landscape}
          sideOpen={sideOpen}
          onToggleSide={() => setSideOpen((v) => !v)}
          catalogue={catalogue}
          repoSlug={repoSlug}
          repoLabel={repoLabel}
          registeredRepository={repositoryLabel != null}
          layer={layer}
          depthAuto={search.depth == null}
          maxCh={maxCh}
          maxCx={maxCx}
          sel={sel}
          selSym={selSym}
          selD={selD}
          selHSym={selHSym}
          symbolsDoc={selSymbolsDoc}
          symbolsLoading={selSymbolsLoading}
          adj={adj}
          radj={radj}
          activeDirectory={activeDirectory}
          heights={heights}
          viewportHeight={metrics.height}
          safeTop={metrics.safeTop}
          detent={detent}
          onDetent={changeDetent}
          searchOpen={searchOpen}
          onOpenSearch={openSearch}
          onCloseSearch={closeSearch}
          onSearchPick={(pick: SearchPick) => {
            closeSearch();
            clearPath();
            // Picking what is already selected still lands the sheet at
            // Peek (§4.8), which the selection-change effect alone would not.
            changeDetent("peek");
            pickSearchResult(pick);
          }}
          layersOpen={layersOpen}
          onOpenLayers={openLayers}
          onCloseLayers={closeLayers}
          reposOpen={reposOpen}
          onOpenRepos={openRepos}
          onCloseRepos={closeRepos}
          quality={quality}
          onQuality={(open) => {
            setQuality(open);
            changeDetent(open ? "full" : "peek");
          }}
          indexTab={personalWeb && !personal.whole ? "districts" : activeDirectory ? "folders" : indexTab}
          onIndexTab={(t) => {
            setIndexTab(t);
            if (detent === "peek") changeDetent("half");
          }}
          structure={visibleStructure}
          onCloseStructure={() => setStructure(null)}
          pathPick={pathPick}
          pathEnds={pathEnds}
          route={route}
          onPath={(i, dir) => {
            setRoute(null);
            setPathEnds(null);
            setPathPick({ anchor: i, dir });
            changeDetent("peek");
          }}
          onPathCancel={clearPath}
          onZoomIn={() => canvasRef.current?.zoomBy(1.6)}
          onZoomOut={() => canvasRef.current?.zoomBy(1 / 1.6)}
          onFit={() => canvasRef.current?.fit(true)}
          onLayer={(l) => updateSearch({ layer: l })}
          onDepth={(depth) => updateSearch({ depth: depth === packageLayout.autoDepth ? undefined : depth })}
          onClearSelection={() => {
            if (search.lens_compare) restoreComparisonRef.current = true;
            clearPath();
            clearAll();
          }}
          onSelectFile={(i) => selectFile(i)}
          onSelectSymbol={(i, s) => selectFile(i, { symbol: s })}
          onSelectHierSymbol={selectHierSymbol}
          onSelectDistrict={selectDistrict}
          onPickDistrict={(d) => {
            selectDistrict(d);
            framePeekNow();
            canvasRef.current?.panToDistrict(d);
          }}
          onPickKeyFile={(i) => selectFile(i)}
          onFrameDistricts={(districts) => canvasRef.current?.frameDistricts(districts)}
          onZoomDistrict={(d) => canvasRef.current?.zoomDistrict(d)}
          onSelectDirectory={selectDirectory}
          onBreadcrumbRepo={clearAll}
          onBreadcrumbFile={(i) => updateSearch({ file: doc.F[i], sym: undefined, hsym: undefined, d: undefined, dir: undefined })}
        />
        {startupProgress}
      </div>
    );
  }

  // ---------- desktop and tablet (docs/UX.md §5, §9) ----------
  const cardProps = {
    doc,
    detailStatus,
    pendingFile: search.file,
    districtDetailStatus,
    districtSummary: selD == null ? undefined : summaries?.[selD],
    onRequestDistrictDetail: summaries ? requestDistrictDetail : undefined,
    packageLayout,
    sel,
    selSym,
    selD,
    selHSym,
    symbolsDoc: selSymbolsDoc,
    symbolsLoading: selSymbolsLoading,
    adj,
    radj,
    detent: "full" as const,
    onDetent: (_d: Detent) => {},
    compactRows: profile === "desktop",
    quality,
    onCloseQuality: () => setQuality(false),
    structure: visibleStructure,
    onCloseStructure: () => setStructure(null),
    pathPick,
    pathEnds,
    route,
    onPath: (i: number, dir: "from" | "to") => {
      setRoute(null);
      setPathEnds(null);
      setPathPick({ anchor: i, dir });
      dispatchDesktopView({ type: "push", view: { type: "path" } });
    },
    onPathCancel: desktopBack,
    onClearSelection: () => {
      clearPath();
      clearAll();
    },
    onSelectFile: (i: number) => selectFile(i),
    onSelectSymbol: (i: number, sy: number) => selectFile(i, { symbol: sy }),
    onSelectHierSymbol: selectHierSymbol,
    onHoverHierSymbol: (g: number | null) => canvasRef.current?.hoverSymbol(g),
    onSelectDistrict: selectDistrict,
    onZoomDistrict: (d: number) => canvasRef.current?.zoomDistrict(d),
    onSelectDirectory: selectDirectory,
    onBreadcrumbRepo: clearAll,
    onBreadcrumbFile: (i: number) => updateSearch({ file: doc.F[i], sym: undefined, hsym: undefined, d: undefined, dir: undefined }),
  };
  const desktopNotesLeft = DESKTOP_PANEL_LEFT_PX + DESKTOP_PANEL_WIDTH_PX + DESKTOP_PANEL_SAFE_GAP_PX;
  const desktopNotesRight = DESKTOP_GUTTER_PX + desktopControlSize(profile) + DESKTOP_GAP_PX;
  return (
    <div
      ref={mapAreaRef}
      data-map-area
      data-desktop-shell
      data-profile={profile}
      data-touch={touch ? "" : undefined}
      style={mapSafeAreaStyle}
      className={`h-full overflow-hidden bg-[var(--canvas)] ${isFullscreen ? "fixed inset-0 z-50" : "relative"}`}
    >
      {mapCanvas}
      {sourceReader}
      <div
        className="pointer-events-none absolute z-20 flex min-w-0 flex-col gap-2"
        data-map-status-notes
        style={{
          left: `calc(${desktopNotesLeft}px + env(safe-area-inset-left, 0px))`,
          top: `calc(${DESKTOP_PANEL_TOP_PX}px + var(--map-safe-top))`,
          width: `min(380px, calc(100% - ${desktopNotesLeft + desktopNotesRight}px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)))`,
        }}
      >
        <DetailStatusNote pending={early.detailPending} failed={early.detailFailed} narrow={false} inline />
        {wholeNote}
          <SnapshotFreshnessNote owner={readOwner} repo={readRepo} commit={indexedCommit} immutable={source === "static"} narrow={false} inline />
      </div>
      {comparisonChrome}
      {!narrow && sourceAction}
      <DesktopChrome
        catalogue={catalogue}
        overviewDoc={overviewDoc}
        mapPath={personal.mapPath}
        repoSlug={repoSlug}
        repoLabel={repoLabel}
        layer={layer}
        onLayer={desktopActions.onLayer}
        touch={touch}
        panelTabLabel={panelTabLabel}
        onOpenSearch={desktopActions.onOpenSearch}
        searchOpen={desktopSearchOpen}
        onCloseSearch={desktopActions.onCloseSearch}
        onSearchPick={desktopActions.onSearchPick}
        pathMode={!!pathPick && !pathEnds}
        pathEnd={pathPick?.dir === "to" ? "start" : "destination"}
        panelOpen={desktopPanelOpen}
        onPanelOpen={setDesktopPanelOpen}
        onOpenQuality={desktopActions.onOpenQuality}
        keyboardOpen={keyboardOpen}
        onKeyboardOpen={setKeyboardOpen}
        onZoomIn={desktopActions.onZoomIn}
        onZoomOut={desktopActions.onZoomOut}
        onFit={desktopActions.onFit}
        isFullscreen={isFullscreen}
        onToggleFullscreen={desktopActions.onToggleFullscreen}
      />
      <DesktopPanel
        walkthrough={walkthrough}
        lenses={lensPanel}
        overviewDoc={overviewDoc}
        mapContext={mapContext}
        summaries={summaries}
        repoLabel={repoLabel}
        registeredRepository={repositoryLabel != null}
        packageLayout={packageLayout}
        packageGrouping={packageGrouping}
        touch={touch}
        panelOpen={desktopPanelOpen}
        panelTabLabel={panelTabLabel}
        views={desktopViews}
        layer={layer}
        indexTab={personalWeb && !personal.whole ? "districts" : activeDirectory ? "folders" : indexTab}
        activeDirectory={activeDirectory}
        onIndexTab={setIndexTab}
        onPanelOpen={setDesktopPanelOpen}
        onBack={desktopBack}
        onJump={desktopJump}
        onOpenQuality={desktopActions.onOpenQuality}
        onSelectDistrict={desktopActions.onSelectDistrict}
        onHighlightDistricts={desktopActions.onHighlightDistricts}
        onFrameDistricts={(districts) => canvasRef.current?.frameDistricts(districts)}
        onSelectDirectory={selectDirectory}
        onDepth={(depth) => updateSearch({ depth: depth === packageLayout.autoDepth ? undefined : depth })}
        packageAuto={search.depth == null}
        cardProps={cardProps}
      />
      {startupProgress}
    </div>
  );
}

import type { LensComparison } from "@bindings/LensComparison";
import type { CutRoad } from "@/lens/debt";
import type { LensReport } from "@bindings/LensReport";
import type { LensTarget } from "@bindings/LensTarget";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import type { DistrictSymbols, MapDocument } from "@/types";
import { MapRenderer, type FrameInsets, type MapRenderState, type MapRendererCallbacks } from "./MapRenderer";
import type { Geo, Layer } from "./constants";
import type { Route } from "./graph";
import type { FolderLabel, PackageGrouping, PackageLayout } from "./packageLayout";

export interface MapCanvasHandle {
  fit(anim?: boolean): void;
  /** Pan-only selection (issue #82 A1): never changes k, and does nothing at
   * all if `i` is already on screen. Replaces the old flyTo/flyToDetail,
   * which used to zoom in on every sidebar pick, search result and deep
   * link -- see MapRenderer.panTo's own doc comment. */
  panTo(i: number, anim?: boolean): void;
  panToDistrict(d: number, anim?: boolean): void;
  /** Frame several districts together (Package overview row). */
  frameDistricts(districts: readonly number[]): void;
  /** Issue #248: frame one lens walkthrough step under the stop gates. */
  frameLensStep(target: LensTarget, hop: readonly LensTarget[], anim?: boolean): void;
  /** Apply the panel's transient multi-district hover through the renderer. */
  highlightDistricts(districts: readonly number[] | null): void;
  /** Still a real zoom -- the one thing selecting is still allowed to do,
   * because it's the user explicitly asking via the ⤢ button. */
  zoomDistrict(d: number): void;
  zoomBy(f: number): void;
  /** Issue #82 C2 scope item 5: SelectionPanel's outline tree hovers a row ->
   * highlight its card on the map, without a full repaint (see
   * MapRenderer.hoverSymbol's own doc comment). `null` clears it. */
  hoverSymbol(global: number | null): void;
  /** docs/UX.md §3.3: apply new chrome insets NOW, before a camera move in
   * the same event handler (the `insets` prop only reaches the renderer
   * after React commits). Never moves the camera. */
  setInsets(insets: FrameInsets): void;
  /** docs/UX.md §4.7: path mode's "next file tap picks the other end". */
  setDirectFileTaps(on: boolean): void;
}

interface MapCanvasProps {
  doc: MapDocument;
  pieces?: MapRenderState["pieces"];
  lens?: LensReport;
  lensRoads?: readonly CutRoad[];
  lensComparison?: LensComparison;
  impactFiles?: readonly string[];
  impactDistricts?: readonly number[];
  geo: Geo;
  layer: Layer;
  sel: number | null;
  selSym: number | null;
  selD: number | null;
  route: Route | null;
  packageGrouping: PackageGrouping;
  districtPaths: PackageLayout["districtPaths"];
  folderFiles: ReadonlySet<number> | null;
  folderOnlyIslands: boolean;
  folderLabels: readonly FolderLabel[];
  activeDirectory?: string;
  /** Issue #82 C2: every district's symbols document React currently has --
   * see data/queries.ts's useDistrictSymbolsMap. */
  districtSymbols: ReadonlyMap<number, DistrictSymbols>;
  selHSym: number | null;
  /** docs/UX.md §3.3: the real chrome around the map (MapRenderer's
   * FrameInsets doc comment). */
  insets: FrameInsets;
  chromeLayoutKey?: string;
  callbacks: MapRendererCallbacks;
  handleRef?: React.Ref<MapCanvasHandle>;
}

/** The one non-React piece of the map, held behind a ref exactly as
 * docs/ARCHITECTURE.md specifies: React owns this component's props (all
 * application state), but the SVG inside it is drawn by MapRenderer, an
 * imperative class that never re-renders through React's reconciler. At
 * ~1000 files and several thousand symbols, diffing that as JSX on every
 * pan frame is the thing this split avoids. */
export function MapCanvas({
  doc,
  pieces,
  lens,
  lensRoads,
  lensComparison,
  impactFiles,
  impactDistricts,
  geo,
  layer,
  sel,
  selSym,
  selD,
  route,
  packageGrouping,
  districtPaths,
  folderFiles,
  folderOnlyIslands,
  folderLabels,
  activeDirectory,
  districtSymbols,
  selHSym,
  insets,
  chromeLayoutKey = "",
  callbacks,
  handleRef,
}: MapCanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<MapRenderer | null>(null);
  // Callbacks close over React state/URL setters that change every render;
  // stash the latest in a ref so the renderer (constructed once) always
  // calls the current version without needing to be torn down and rebuilt.
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  useLayoutEffect(() => {
    if (!svgRef.current || !wrapRef.current) return;
    const stableCallbacks: MapRendererCallbacks = {
      onSelectLensStop: (target) => callbacksRef.current.onSelectLensStop?.(target),
      onSelectDistrict: (d) => callbacksRef.current.onSelectDistrict(d),
      onSelectFile: (i) => callbacksRef.current.onSelectFile(i),
      onSelectSymbol: (i, s) => callbacksRef.current.onSelectSymbol(i, s),
      onSelectHierSymbol: (g) => callbacksRef.current.onSelectHierSymbol(g),
      onClearSelection: () => callbacksRef.current.onClearSelection(),
      onSelectDirectory: (path) => callbacksRef.current.onSelectDirectory(path),
      onPreviewDirectory: (path) => callbacksRef.current.onPreviewDirectory(path),
      onDistrictViewport: (view) => callbacksRef.current.onDistrictViewport?.(view),
      onNeedSymbols: (d) => callbacksRef.current.onNeedSymbols(d),
      onNeedSymbolCards: callbacksRef.current.onNeedSymbolCards
        ? (requests) => callbacksRef.current.onNeedSymbolCards?.(requests)
        : undefined,
      onDragStart: () => callbacksRef.current.onDragStart?.(),
      onPanDismiss: () => callbacksRef.current.onPanDismiss?.(),
      onTapStructure: (key, lines) => callbacksRef.current.onTapStructure?.(key, lines) ?? false,
    };
    const renderer = new MapRenderer(svgRef.current, stableCallbacks, wrapRef.current);
    rendererRef.current = renderer;
    return () => {
      renderer.destroy();
      rendererRef.current = null;
    };
  }, []);

  useImperativeHandle(
    handleRef,
    () => ({
      fit: (anim = true) => rendererRef.current?.fit(anim),
      panTo: (i, anim = true) => rendererRef.current?.panTo(i, anim),
      panToDistrict: (d, anim = true) => rendererRef.current?.panToDistrict(d, anim),
      frameDistricts: (districts) => rendererRef.current?.frameDistricts(districts),
      frameLensStep: (target, hop, anim = true) => rendererRef.current?.frameLensStep(target, hop, anim),
      highlightDistricts: (districts) => rendererRef.current?.highlightDistricts(districts),
      zoomDistrict: (d) => rendererRef.current?.zoomDistrict(d),
      zoomBy: (f) => rendererRef.current?.zoomBy(f),
      hoverSymbol: (g) => rendererRef.current?.hoverSymbol(g),
      setInsets: (next) => rendererRef.current?.setInsets(next),
      setDirectFileTaps: (on) => rendererRef.current?.setDirectFileTaps(on),
    }),
    [],
  );

  // Repo changed: reset derived indices and fit before the first paint of
  // the new document, so the map never flashes the old repo's zoom level.
  // fit() below is passed this render's state explicitly rather than relying
  // on the state-render effect further down to have set it first: layout
  // effects run in the order they're declared, so at this point
  // rendererRef.current's own `state` field still holds the PREVIOUS repo's
  // document (that effect hasn't run yet this commit) -- frameBounds() would
  // fit the wrong document's bounds otherwise. See MapRenderer.fit()'s doc
  // comment for the full story and why this used to work by accident.
  //
  // Issue #51: justFittedRef flags that the fit() call below just baked this
  // exact (doc, geo, layer, sel, selSym, selD, route) into the
  // DOM, so the state-render effect immediately following it in this SAME
  // commit (React runs a component's layout effects in declaration order,
  // and repoKey changing always also changes `doc`, which is in that
  // effect's own dep array) would otherwise call render() a second time
  // with a byte-identical state -- a full second paint of exactly what fit()
  // already drew, on every repo load and every repo switch. Measured as
  // draw #2 of 5 on load (see the PR description); this is what collapses it
  // back to one. The flag is scoped to "the very next state-render effect
  // run", not "every run after a repoKey change": it's cleared the first
  // time that effect sees it, so a later real state change in the same
  // render pass this component happens to also pick up still repaints.
  const justFittedRef = useRef(false);
  const insetsRef = useRef(insets);
  insetsRef.current = insets;
  const repoKey = doc.repo;
  useLayoutEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer || !wrapRef.current) return;
    renderer.loadDocument(doc, pieces);
    const r = wrapRef.current.getBoundingClientRect();
    renderer.resize(r.width, r.height);
    // Before fit(): the opening frame is measured against the real chrome.
    renderer.setInsets(insetsRef.current);
    const state: MapRenderState = {
      doc,
      pieces,
      lens,
      lensRoads,
      lensComparison,
      impactFiles,
      impactDistricts,
      geo,
      layer,
      sel,
      selSym,
      selD,
      route,
      packageGrouping,
      districtPaths,
      folderFiles,
      folderOnlyIslands,
      folderLabels,
      activeDirectory,
      districtSymbols,
      selHSym,
    };
    renderer.fit(false, state);
    // Issue #82 A1: a `?file=`/`?d=` deep link must land with its target
    // panned into view (never zoomed -- "selecting never moves the map"
    // applies to a fresh load exactly as much as a later click), but fit()
    // above already frames every mainland file, so this is a no-op except
    // for a deep link into an ISLAND district (outside mainlandBounds, see
    // MapRenderer.fit's own doc comment) or one otherwise placed outside the
    // opening frame. `anim=false` to match fit()'s own instant (non-glide)
    // first paint -- animating a pan immediately after an instant fit would
    // read as two separate view changes instead of one settled opening view.
    if (sel != null) renderer.panTo(sel, false);
    else if (selD != null) renderer.panToDistrict(selD, false);
    justFittedRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoKey]);

  useLayoutEffect(() => {
    rendererRef.current?.invalidateChromeBounds();
  }, [chromeLayoutKey]);

  useLayoutEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    if (justFittedRef.current) {
      justFittedRef.current = false;
      return;
    }
    const state: MapRenderState = {
      doc,
      pieces,
      lens,
      lensRoads,
      lensComparison,
      impactFiles,
      impactDistricts,
      geo,
      layer,
      sel,
      selSym,
      selD,
      route,
      packageGrouping,
      districtPaths,
      folderFiles,
      folderOnlyIslands,
      folderLabels,
      activeDirectory,
      districtSymbols,
      selHSym,
    };
    renderer.render(state);
  }, [doc, pieces, lens, lensRoads, lensComparison, impactFiles, impactDistricts, geo, layer, sel, selSym, selD, route, packageGrouping, districtPaths, folderFiles, folderOnlyIslands, folderLabels, activeDirectory, districtSymbols, selHSym, chromeLayoutKey]);

  // docs/UX.md §3.3: new chrome insets (a sheet detent, a resize) reach the
  // renderer without moving the camera -- MapView decides when a move is
  // owed (a raised sheet covering the selection) and asks for it itself.
  const insetsKey = JSON.stringify(insets);
  useLayoutEffect(() => {
    rendererRef.current?.setInsets(insetsRef.current);
  }, [insetsKey]);

  // The wrapper's box, watched once for the component's life. Selection,
  // layer, geo and route changes must never touch this subscription: the
  // wrapper's size doesn't depend on any of them, and this effect used to
  // re-subscribe on every one of those prop changes so it could read fresh
  // values out of its own closure. That was the bug (see MapRenderer.resize's
  // comment) — ResizeObserver.observe() always delivers one synchronous
  // "initial size" callback on subscribe, size unchanged or not, so tapping a
  // file dot, tapping it away, or switching layers each re-subscribed and
  // each delivered a same-size callback that snapped the view back to fit.
  // Reading the current size and comparing against the last one actually
  // observed (below) is what makes this safe to subscribe once: a real
  // resize (rotation, the phone URL bar, the sidebar opening) still reaches
  // resize(), an initial or spurious same-size callback does not.
  const lastSizeRef = useRef<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => {
      const r = wrap.getBoundingClientRect();
      const last = lastSizeRef.current;
      if (last && last.w === r.width && last.h === r.height) return;
      lastSizeRef.current = { w: r.width, h: r.height };
      rendererRef.current?.resize(r.width, r.height);
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={wrapRef}
      className="map-surface absolute inset-0"
      // Read by the viewer checks (check-view-stability.mjs) so they assert
      // against the insets the app actually framed with, not a copy of them.
      data-fit-insets={`${insets.frame.left},${insets.frame.top},${insets.frame.right},${insets.frame.bottom}`}
      data-safe-insets={`${insets.safe.left},${insets.safe.top},${insets.safe.right},${insets.safe.bottom}`}
    >
      <svg
        ref={svgRef}
        className="map-svg"
        role="img"
        aria-label="Pannable, zoomable map of a source repository with computed districts and import routes"
      />
    </div>
  );
}

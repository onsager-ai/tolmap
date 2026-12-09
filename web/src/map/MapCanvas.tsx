import type { LensComparison } from "@bindings/LensComparison";
import type { CutRoad } from "@/lens/debt";
import type { LensReport } from "@bindings/LensReport";
import type { LensTarget } from "@bindings/LensTarget";
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from "react";
import type { DistrictSymbols, MapDocument } from "@/types";
import { MapRenderer, type FrameInsets, type MapRenderState, type MapRendererCallbacks } from "./MapRenderer";
import type { Geo, Layer } from "./constants";
import type { Route } from "./graph";
import type { FolderLabel, PackageGrouping, PackageLayout } from "./packageLayout";
import { isStreamingUpdate, StreamingRender } from "./streamingRender";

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
  unavailableCenterDistrict?: number;
  selHSym: number | null;
  /** docs/UX.md §3.3: the real chrome around the map (MapRenderer's
   * FrameInsets doc comment). */
  insets: FrameInsets;
  chromeLayoutKey?: string;
  callbacks: MapRendererCallbacks;
  onFirstPaint?: () => void;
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
  unavailableCenterDistrict,
  selHSym,
  insets,
  chromeLayoutKey = "",
  callbacks,
  onFirstPaint,
  handleRef,
}: MapCanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<MapRenderer | null>(null);
  const openingMoves = useRef<Array<(renderer: MapRenderer) => void> | null>(null);
  const streaming = useMemo(() => new StreamingRender(), []);
  // Callbacks close over React state/URL setters that change every render;
  // stash the latest in a ref so the renderer (constructed once) always
  // calls the current version without needing to be torn down and rebuilt.
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  useLayoutEffect(() => {
    if (!svgRef.current || !wrapRef.current || !layerRef.current) return;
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
    const renderer = new MapRenderer(svgRef.current, stableCallbacks, wrapRef.current, layerRef.current);
    rendererRef.current = renderer;
    return () => {
      renderer.destroy();
      rendererRef.current = null;
    };
  }, []);

  const state = useMemo<MapRenderState>(() => ({
    doc, pieces, lens, lensRoads, lensComparison, impactFiles, impactDistricts, geo, layer,
    sel, selSym, selD, route, packageGrouping, districtPaths, folderFiles, folderOnlyIslands,
    folderLabels, activeDirectory, districtSymbols, unavailableCenterDistrict, selHSym,
  }), [doc, pieces, lens, lensRoads, lensComparison, impactFiles, impactDistricts, geo, layer,
    sel, selSym, selD, route, packageGrouping, districtPaths, folderFiles, folderOnlyIslands,
    folderLabels, activeDirectory, districtSymbols, unavailableCenterDistrict, selHSym]);
  const latest = useRef({ state, chromeLayoutKey, onFirstPaint });
  latest.current = { state, chromeLayoutKey, onFirstPaint };
  const rendered = useRef<{ state: MapRenderState; chromeLayoutKey: string } | null>(null);
  const lastSizeRef = useRef<{ w: number; h: number } | null>(null);
  const insetsRef = useRef(insets);
  insetsRef.current = insets;

  // Commit the shell first, then index and paint the latest document on
  // the next frame. Deep-link camera moves can arrive before that frame.
  const repoKey = doc.repo;
  useLayoutEffect(() => {
    const renderer = rendererRef.current;
    const wrap = wrapRef.current;
    if (!renderer || !wrap) return;
    const moves: Array<(renderer: MapRenderer) => void> = [];
    openingMoves.current = moves;
    const open = () => {
      openingMoves.current = null;
      const { state: next, chromeLayoutKey, onFirstPaint } = latest.current;
      renderer.loadDocument(next.doc, next.pieces);
      const size = lastSizeRef.current;
      if (size) {
        renderer.resize(size.w, size.h);
      } else {
        const { width, height } = wrap.getBoundingClientRect();
        renderer.resize(width, height);
      }
      renderer.fit(false, next);
      // Deep links keep the opening scale while bringing an offscreen target into view.
      if (next.sel != null) renderer.panTo(next.sel, false);
      else if (next.selD != null) renderer.panToDistrict(next.selD, false);
      rendered.current = { state: next, chromeLayoutKey };
      for (const move of moves) move(renderer);
      onFirstPaint?.();
    };
    const frame = requestAnimationFrame(open);
    return () => {
      cancelAnimationFrame(frame);
      streaming.cancel();
      openingMoves.current = null;
      rendered.current = null;
    };
  }, [repoKey, streaming]);

  // Chrome insets reach the renderer without moving the camera. MapView
  // decides when a move is owed (for instance when a sheet covers a stop).
  const insetsKey = JSON.stringify(insets);
  useLayoutEffect(() => {
    rendererRef.current?.setInsets(insetsRef.current);
  }, [insetsKey]);

  useLayoutEffect(() => {
    rendererRef.current?.invalidateChromeBounds();
  }, [chromeLayoutKey]);

  useLayoutEffect(() => {
    const renderer = rendererRef.current;
    const previous = rendered.current;
    if (!renderer || !previous) return;
    const render = () => {
      renderer.render(state);
      rendered.current = { state, chromeLayoutKey };
    };
    if (previous.chromeLayoutKey === chromeLayoutKey && isStreamingUpdate(previous.state, state)) {
      streaming.schedule(render);
    } else {
      streaming.cancel();
      render();
    }
  }, [state, chromeLayoutKey, streaming]);

  useImperativeHandle(
    handleRef,
    (): MapCanvasHandle => {
      const camera = (move: (renderer: MapRenderer) => void, fitting = false) => {
        if (openingMoves.current) {
          openingMoves.current.push(move);
          return;
        }
        const renderer = rendererRef.current;
        if (!renderer) return;
        if (!fitting) streaming.flush();
        move(renderer);
        // The fit glide holds this update, so it can release detail
        // before applying a pending piece or symbol arrival.
        if (fitting) streaming.flush();
      };
      return {
        fit: (anim = true) => camera(renderer => renderer.fit(anim), anim),
        panTo: (i, anim = true) => camera(renderer => renderer.panTo(i, anim)),
        panToDistrict: (d, anim = true) => camera(renderer => renderer.panToDistrict(d, anim)),
        frameDistricts: (districts) => camera(renderer => renderer.frameDistricts(districts)),
        frameLensStep: (target, hop, anim = true) => camera(renderer => renderer.frameLensStep(target, hop, anim)),
        highlightDistricts: (districts) => rendererRef.current?.highlightDistricts(districts),
        zoomDistrict: (d) => camera(renderer => renderer.zoomDistrict(d)),
        zoomBy: (f) => camera(renderer => renderer.zoomBy(f)),
        hoverSymbol: (g) => rendererRef.current?.hoverSymbol(g),
        setInsets: (next) => rendererRef.current?.setInsets(next),
        setDirectFileTaps: (on) => rendererRef.current?.setDirectFileTaps(on),
      };
    },
    [streaming],
  );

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
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(([entry]) => {
      const r = entry.contentRect;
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
      <div className="map-layer" ref={layerRef}>
        <svg
          ref={svgRef}
          className="map-svg"
          role="img"
          aria-label="Pannable, zoomable map of a source repository with computed districts and import routes"
        />
      </div>
    </div>
  );
}

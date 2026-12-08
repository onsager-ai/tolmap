// docs/UX.md §3.4: the phone's back stack, as a pure reducer so
// web/scripts/check-phone-shell.ts can test it without a browser.
//
// Opening an overlay pushes exactly one history entry, so OS back (Android
// back, the iOS edge swipe, the browser button) closes overlays before it
// leaves the map. The UI opens them in a nesting order (a selection, then the
// sheet raised, then layers or search on top), so popping last-opened-first
// gives §3.4's order: the repository sheet, search, layers, sheet height,
// selection, then the previous page. The repository sheet (opened from the
// pill; owner, 2026-09-28: "no way to go back or switch repos") is modal
// over everything but search, and search covers the pill that opens it, so
// it is always the last opened and back always closes it first.
//
// Entries are identified by the router's own history index (TanStack's
// `__TSR_index`), not by a count kept here: a `replace` keeps the index, so a
// selection change that replaces the URL on top of a pushed entry leaves the
// bookkeeping intact. Each entry also carries a marker in its history state
// (OVERLAY_MARKER), so after a reload the page can tell an overlay entry from
// an ordinary one: overlays themselves are in-memory and start closed, so a
// reload or a shared link never lands in one.
//
// Closing an overlay from the UI (its close button, picking a search result,
// a tap on empty map) does not touch history: it drops the live entry, and a
// later back that closes nothing but dead entries goes back once more, so
// the person never presses back for nothing. (The prototype skips only when
// it LANDS on a dead entry; popping a dead entry onto a live one then did
// nothing visible. Here that press carries on to the live one.)

export type OverlayKind = "repos" | "search" | "layers" | "sheet" | "sel" | "reader";

/** Key in history.state that marks an entry this module pushed. */
export const OVERLAY_MARKER = "tolmapOverlay";

export interface BackEntry {
  kind: OverlayKind;
  /** The history index the entry lives at. */
  index: number;
}

export interface BackState {
  /** The history index the page is at. */
  index: number;
  entries: readonly BackEntry[];
  /** The current history entry was pushed for an overlay. */
  overlay: boolean;
  /** Ignore closed selection markers while backing through this visit. */
  closedSelectionThrough?: number;
}

export function isOverlayKind(value: unknown): value is OverlayKind {
  return value === "reader" || value === "repos" || value === "search" || value === "layers" || value === "sheet" || value === "sel";
}

/** The page just loaded at `index`. `marker` is that entry's OVERLAY_MARKER,
 * if any: a reload inside the stack. A `sel` entry with a selection still in
 * the URL is adopted as live (back will clear it); any other marked entry
 * is dead, because its overlay did not survive the reload. */
export function initBack(index: number, marker: unknown, hasSelection: boolean, hasReader = false): BackState {
  const overlay = isOverlayKind(marker);
  if (marker === "reader" && hasReader && hasSelection) {
    return { index, overlay, entries: [{ kind: "sel", index: index - 1 }, { kind: "reader", index }] };
  }
  const entries: BackEntry[] = (marker === "sel" && hasSelection) || (marker === "reader" && hasReader)
    ? [{ kind: marker, index }] : [];
  return { index, overlay, entries };
}

/** An overlay opened at history index `index`. Returns `push: true` when the
 * caller must push one history entry; opening an overlay that is already
 * open pushes nothing. */
export function openOverlay(state: BackState, kind: OverlayKind, index: number): { state: BackState; push: boolean } {
  if (state.entries.some((e) => e.kind === kind)) return { state: { ...state, index }, push: false };
  // A push discards forward history, and with it any entry above `index`.
  const kept = state.entries.filter((e) => e.index <= index);
  const closedSelectionThrough = state.closedSelectionThrough == null
    ? undefined : Math.min(state.closedSelectionThrough, index);
  return { state: { index: index + 1, overlay: true, closedSelectionThrough, entries: [...kept, { kind, index: index + 1 }] }, push: true };
}

/** An overlay closed from the UI stays marked in browser history. */
export function closeOverlay(state: BackState, kind: OverlayKind): BackState {
  const entry = state.entries.find((e) => e.kind === kind);
  if (!entry) return state;
  return {
    ...state,
    entries: state.entries.filter((e) => e !== entry),
    closedSelectionThrough: kind === "sel" ? entry.index : state.closedSelectionThrough,
  };
}

export interface PopResult {
  state: BackState;
  /** Live overlays the history move closed, most recent first: the caller
   * closes each. */
  undo: OverlayKind[];
  /** The move went back and closed nothing (it popped or landed on dead
   * entries only): go back once more. */
  skipBack: boolean;
}

/** History moved to `index` (popstate: back, forward or go). `marker` is the
 * landed entry's OVERLAY_MARKER; `hasSelection` is whether a selection is
 * still live once `undo` has been applied (a landed `sel` entry is adopted
 * as live only then). */
export function popTo(state: BackState, index: number, marker: unknown, hasSelection: boolean): PopResult {
  const back = index < state.index;
  const popped = state.entries.filter((e) => e.index > index).sort((a, b) => b.index - a.index);
  const undo = popped.map((e) => e.kind);
  const entries = state.entries.filter((e) => e.index <= index);
  const overlay = isOverlayKind(marker);
  const liveSel = marker === "sel" && hasSelection && !undo.includes("sel") &&
    !entries.some((e) => e.kind === "sel") && index > (state.closedSelectionThrough ?? -1);
  if (liveSel) entries.push({ kind: "sel", index });
  // After a UI close, the history marker is enough to skip the old entry.
  // Remember the marker of the page we left as well, in case the page we
  // land on is live or has no marker.
  const landedDead = overlay && !entries.some((e) => e.index === index);
  const skipBack = back && undo.length === 0 && (state.overlay || landedDead);
  return { state: { ...state, index, overlay, entries }, undo, skipBack };
}

/** Whether any overlay is live -- i.e. whether back stays on the map. */
export function hasLiveOverlay(state: BackState): boolean {
  return state.entries.length > 0;
}

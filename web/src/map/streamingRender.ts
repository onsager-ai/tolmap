import type { MapRenderState } from "./MapRenderer";

const STREAM_INTERVAL_MS = 200;

export function isStreamingUpdate(before: MapRenderState, after: MapRenderState): boolean {
  const piecesChanged = before.pieces !== after.pieces;
  const samePieceBase = piecesChanged && !!after.pieces && after.pieces.base === before.pieces?.base;
  return (piecesChanged || before.districtSymbols !== after.districtSymbols) &&
    (Object.keys(after) as (keyof MapRenderState)[]).every(key =>
      key === "pieces" || key === "districtSymbols" ||
      (samePieceBase && (key === "doc" || key === "districtPaths" || key === "folderLabels")) ||
      before[key] === after[key]);
}

/** Paint the first arrival on the next frame and merge the rest of the burst
 * into one pending frame. Incoming batches never restart the timer. */
export class StreamingRender {
  private lastRender = -Infinity;
  private pending: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private frame: number | undefined;

  schedule(render: () => void, settling = false) {
    this.pending = render;
    if (this.timer !== undefined || this.frame !== undefined) return;
    const nextFrame = () => {
      this.timer = undefined;
      this.frame = requestAnimationFrame(() => this.flush());
    };
    const delay = STREAM_INTERVAL_MS - (performance.now() - this.lastRender);
    if (delay > 0 && !settling) this.timer = setTimeout(nextFrame, delay);
    else nextFrame();
  }

  flush() {
    const render = this.pending;
    this.cancel();
    if (render) {
      render();
      this.lastRender = performance.now();
    }
  }

  cancel() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.timer = undefined;
    this.frame = undefined;
    this.pending = undefined;
  }
}

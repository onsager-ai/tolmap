export type LabelBox = readonly [x: number, y: number, width: number, height: number];

const CELL_PX = 64;
const MAX_CELLS = 64;
// Two biased 20-bit coordinates fit exactly in a JavaScript number.
const CELL_KEY_BIAS = 0x80000;
const CELL_KEY_STRIDE = 2 * CELL_KEY_BIAS;

function outsideKeyRange(left: number, top: number, right: number, bottom: number): boolean {
  return left < -CELL_KEY_BIAS || top < -CELL_KEY_BIAS || right >= CELL_KEY_BIAS || bottom >= CELL_KEY_BIAS;
}

function intersectsAny(x: number, y: number, right: number, bottom: number, boxes: LabelBox[]): boolean {
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    const rx = box[0], ry = box[1];
    if (!(right < rx || rx + box[2] < x || bottom < ry || ry + box[3] < y)) return true;
  }
  return false;
}

/** Greedy placement still visits candidates in priority order. Boxes that
 * touch at a cell boundary collide, just as in the original overlap test. */
export class LabelCollisionGrid {
  private grid = new Map<number, LabelBox[]>();
  private boxes: LabelBox[] = [];
  // A large projected parcel can cover many screens at maximum zoom.
  private large: LabelBox[] = [];

  // A box already clipped to the viewport can be indexed even if it spans
  // more than MAX_CELLS. That keeps it out of every unrelated overlap test.
  add(box: LabelBox, viewportBounded = false) {
    this.boxes.push(box);
    const [x, y, w, h] = box;
    const left = Math.floor(x / CELL_PX), top = Math.floor(y / CELL_PX);
    const right = Math.floor((x + w) / CELL_PX), bottom = Math.floor((y + h) / CELL_PX);
    if (outsideKeyRange(left, top, right, bottom) ||
      (!viewportBounded && (right - left + 1) * (bottom - top + 1) > MAX_CELLS)) {
      this.large.push(box);
      return;
    }
    for (let cx = left; cx <= right; cx++) {
      const column = (cx + CELL_KEY_BIAS) * CELL_KEY_STRIDE + CELL_KEY_BIAS;
      for (let cy = top; cy <= bottom; cy++) {
        const key = column + cy;
        const cell = this.grid.get(key);
        if (cell) cell.push(box);
        else this.grid.set(key, [box]);
      }
    }
  }

  overlaps(box: LabelBox): boolean {
    const [x, y, w, h] = box;
    const edgeX = x + w, edgeY = y + h;
    const left = Math.floor(x / CELL_PX), top = Math.floor(y / CELL_PX);
    const right = Math.floor(edgeX / CELL_PX), bottom = Math.floor(edgeY / CELL_PX);
    if (outsideKeyRange(left, top, right, bottom) || (right - left + 1) * (bottom - top + 1) > MAX_CELLS) {
      return intersectsAny(x, y, edgeX, edgeY, this.boxes);
    }
    if (this.large.length && intersectsAny(x, y, edgeX, edgeY, this.large)) return true;
    for (let cx = left; cx <= right; cx++) {
      const column = (cx + CELL_KEY_BIAS) * CELL_KEY_STRIDE + CELL_KEY_BIAS;
      for (let cy = top; cy <= bottom; cy++) {
        const cell = this.grid.get(column + cy);
        if (cell && intersectsAny(x, y, edgeX, edgeY, cell)) return true;
      }
    }
    return false;
  }
}

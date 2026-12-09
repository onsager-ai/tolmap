export type LabelBox = readonly [x: number, y: number, width: number, height: number];

const CELL_PX = 64;
const MAX_CELLS = 64;

function cells([x, y, w, h]: LabelBox) {
  return [Math.floor(x / CELL_PX), Math.floor(y / CELL_PX),
    Math.floor((x + w) / CELL_PX), Math.floor((y + h) / CELL_PX)] as const;
}

function intersects([x, y, w, h]: LabelBox, [rx, ry, rw, rh]: LabelBox): boolean {
  return !(x + w < rx || x > rx + rw || y + h < ry || y > ry + rh);
}

/** Greedy placement still visits candidates in priority order. Boxes that
 * touch at a cell boundary collide, just as in the original overlap test. */
export class LabelCollisionGrid {
  private grid = new Map<string, LabelBox[]>();
  private boxes: LabelBox[] = [];
  // A large projected parcel can cover many screens at maximum zoom.
  private large: LabelBox[] = [];

  add(box: LabelBox) {
    this.boxes.push(box);
    const [left, top, right, bottom] = cells(box);
    if ((right - left + 1) * (bottom - top + 1) > MAX_CELLS) {
      this.large.push(box);
      return;
    }
    for (let x = left; x <= right; x++) for (let y = top; y <= bottom; y++) {
      const key = `${x},${y}`;
      const cell = this.grid.get(key);
      if (cell) cell.push(box);
      else this.grid.set(key, [box]);
    }
  }

  overlaps(box: LabelBox): boolean {
    const [left, top, right, bottom] = cells(box);
    if ((right - left + 1) * (bottom - top + 1) > MAX_CELLS) {
      return this.boxes.some(other => intersects(box, other));
    }
    if (this.large.some(other => intersects(box, other))) return true;
    for (let x = left; x <= right; x++) for (let y = top; y <= bottom; y++) {
      if (this.grid.get(`${x},${y}`)?.some(other => intersects(box, other))) return true;
    }
    return false;
  }
}

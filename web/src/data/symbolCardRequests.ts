import type { DistrictSymbols } from "@/types";
import type { DistrictSymbolData } from "./symbolCardsMerge";

export type SymbolCardDepth = "top" | "full";

export interface SymbolCardFile {
  file: number;
  depth: SymbolCardDepth;
  distanceSquared: number;
}

export interface SymbolCardRequest {
  district: number;
  files: readonly SymbolCardFile[];
}

export interface SymbolCardBatch {
  files: readonly number[];
  depth: SymbolCardDepth;
}

export interface SymbolCardDemand {
  // Ordered by viewport priority. Empty entries retain already loaded data.
  districts: ReadonlyMap<number, readonly SymbolCardFile[]>;
  centerDistrict: number | null;
  centerLoading: boolean;
  compact: boolean;
}

export function compareSymbolCardFiles(a: SymbolCardFile, b: SymbolCardFile): number {
  return a.distanceSquared - b.distanceSquared || a.file - b.file;
}

export function symbolCardKey(file: number, depth: SymbolCardDepth): string {
  return `${file}:${depth}`;
}

export function hasSymbolCard(entry: DistrictSymbolData | undefined, file: number, depth: SymbolCardDepth): boolean {
  return !!(entry?.hasFull || entry?.fullFiles.has(file) || (depth === "top" && entry?.topFiles.has(file)));
}

export function scheduleSymbolCards(
  demand: SymbolCardDemand,
  active: ReadonlyMap<number, SymbolCardBatch>,
  entries: ReadonlyMap<number, DistrictSymbolData>,
  failed: ReadonlyMap<number, ReadonlySet<string>>,
  embedded?: ReadonlyMap<number, DistrictSymbols>,
): Map<number, SymbolCardBatch> {
  const { districts, centerDistrict, centerLoading, compact } = demand;
  const next = new Map(active);
  const concurrent = compact ? 1 : 2;
  const batchSize = compact ? 12 : 48;
  const order = [...districts.keys()].sort((a, b) => Number(b === centerDistrict) - Number(a === centerDistrict));
  for (const district of order) {
    if (next.size >= concurrent) break;
    if (next.has(district) || embedded?.has(district) || (centerLoading && district !== centerDistrict)) continue;
    const entry = entries.get(district);
    if (entry?.hasFull) continue;
    const failedFiles = failed.get(district);
    const missing = districts.get(district)!.filter(({ file, depth }) =>
      !hasSymbolCard(entry, file, depth) && !failedFiles?.has(symbolCardKey(file, depth))).sort(compareSymbolCardFiles);
    const depth = missing[0]?.depth;
    if (depth) {
      const files = missing.filter(candidate => candidate.depth === depth).slice(0, batchSize).map(({ file }) => file);
      next.set(district, { files, depth });
    }
  }
  return next;
}

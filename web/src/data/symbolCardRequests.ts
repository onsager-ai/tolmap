import { MAX_SYMBOL_CARD_FILES } from "@/api/client";
import type { DistrictSymbols } from "@/types";
import type { DistrictSymbolData } from "./symbolCardsMerge";

export interface SymbolCardRequest {
  district: number;
  files: number[];
}

export interface SymbolCardDemand {
  // Ordered by viewport priority. Empty entries retain already loaded data.
  districts: ReadonlyMap<number, readonly number[]>;
  centerDistrict: number | null;
  centerLoading: boolean;
  compact: boolean;
}

export function scheduleSymbolCards(
  demand: SymbolCardDemand,
  active: ReadonlyMap<number, readonly number[]>,
  entries: ReadonlyMap<number, DistrictSymbolData>,
  failed: ReadonlyMap<number, ReadonlySet<number>>,
  embedded?: ReadonlyMap<number, DistrictSymbols>,
): Map<number, readonly number[]> {
  const { districts, centerDistrict, centerLoading, compact } = demand;
  const next = new Map(active);
  const cap = compact ? 1 : 2;
  const order = [...districts.keys()].sort((a, b) => Number(b === centerDistrict) - Number(a === centerDistrict));
  for (const district of order) {
    if (next.size >= cap) break;
    if (next.has(district) || embedded?.has(district) || (centerLoading && district !== centerDistrict)) continue;
    const entry = entries.get(district);
    if (entry?.hasFull) continue;
    const files = districts.get(district)!.filter(file =>
      !entry?.loadedFiles.has(file) && !failed.get(district)?.has(file)).slice(0, MAX_SYMBOL_CARD_FILES);
    if (files.length) next.set(district, files);
  }
  return next;
}

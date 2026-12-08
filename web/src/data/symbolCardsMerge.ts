import type { DistrictSymbols } from "@/types";

export function mergeDistrictSymbols(
  existing: DistrictSymbols | undefined,
  incoming: DistrictSymbols,
  incomingIsFull: boolean,
): DistrictSymbols {
  if (!existing || incomingIsFull) return incoming;

  const symbols = [...existing.symbols];
  const symbolIndices = [...existing.symbol_indices];
  const seen = new Set(symbolIndices);
  const symbolRings = existing.symbol_rings || incoming.symbol_rings
    ? symbols.map((_, index) => existing.symbol_rings?.[index] ?? null)
    : undefined;
  incoming.symbol_indices.forEach((global, local) => {
    if (seen.has(global)) return;
    seen.add(global);
    symbolIndices.push(global);
    symbols.push(incoming.symbols[local]);
    symbolRings?.push(incoming.symbol_rings?.[local] ?? null);
  });

  return {
    district: existing.district,
    files: [...new Set([...existing.files, ...incoming.files])].sort((a, b) => a - b),
    symbols,
    symbol_indices: symbolIndices,
    edges: existing.edges.length ? existing.edges : incoming.edges,
    kinds: existing.kinds,
    module_code_lines: { ...existing.module_code_lines, ...incoming.module_code_lines },
    module_rings: existing.module_rings || incoming.module_rings
      ? { ...existing.module_rings, ...incoming.module_rings } : undefined,
    symbol_rings: symbolRings,
    header_rings: existing.header_rings || incoming.header_rings
      ? { ...existing.header_rings, ...incoming.header_rings } : undefined,
  };
}

export interface DistrictSymbolData {
  doc: DistrictSymbols;
  loadedFiles: ReadonlySet<number>;
  hasFull: boolean;
}

export function receiveDistrictSymbols(
  existing: DistrictSymbolData | undefined,
  incoming: DistrictSymbols,
  requestedFiles?: readonly number[],
): DistrictSymbolData {
  if (existing?.hasFull && requestedFiles) return existing;
  const requested = requestedFiles && new Set(requestedFiles);
  // Older services and fixtures may ignore the card filter.
  const hasFull = !requested || incoming.edges.length > 0 || incoming.files.some(file => !requested.has(file));
  const doc = mergeDistrictSymbols(existing?.doc, incoming, hasFull);
  return { doc, hasFull, loadedFiles: new Set(doc.files) };
}

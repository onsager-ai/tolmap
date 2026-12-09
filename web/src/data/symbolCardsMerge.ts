import type { DistrictSymbols } from "@/types";
import type { SymbolCardDepth } from "./symbolCardRequests";

export function mergeDistrictSymbols(
  existing: DistrictSymbols | undefined,
  incoming: DistrictSymbols,
  incomingIsFull: boolean,
  upgradedFiles: ReadonlySet<number> = new Set(),
  protectedFiles: ReadonlySet<number> = new Set(),
): DistrictSymbols {
  if (!existing || incomingIsFull) return incoming;

  const symbols = [...existing.symbols];
  const symbolIndices = [...existing.symbol_indices];
  const localByGlobal = new Map(symbolIndices.map((global, local) => [global, local]));
  const symbolRings = existing.symbol_rings || incoming.symbol_rings
    ? symbols.map((_, index) => existing.symbol_rings?.[index] ?? null)
    : undefined;
  const headerRings = existing.header_rings || incoming.header_rings ? { ...existing.header_rings } : undefined;
  incoming.symbol_indices.forEach((global, local) => {
    const row = incoming.symbols[local];
    if (protectedFiles.has(row[0])) return;
    const previous = localByGlobal.get(global);
    if (previous == null) {
      symbolIndices.push(global);
      symbols.push(row);
      symbolRings?.push(incoming.symbol_rings?.[local] ?? null);
    } else if (upgradedFiles.has(row[0])) {
      symbols[previous] = row;
      const ring = incoming.symbol_rings?.[local];
      if (symbolRings && ring != null) symbolRings[previous] = ring;
    }
    const header = incoming.header_rings?.[global];
    if (headerRings && header != null) headerRings[global] = header;
  });

  const moduleCodeLines = { ...existing.module_code_lines };
  const moduleRings = existing.module_rings || incoming.module_rings ? { ...existing.module_rings } : undefined;
  for (const file of incoming.files) {
    if (protectedFiles.has(file)) continue;
    const codeLines = incoming.module_code_lines[file];
    if (codeLines != null) moduleCodeLines[file] = codeLines;
    const ring = incoming.module_rings?.[file];
    if (moduleRings && ring != null) moduleRings[file] = ring;
  }

  return {
    district: existing.district,
    files: [...new Set([...existing.files, ...incoming.files])].sort((a, b) => a - b),
    symbols,
    symbol_indices: symbolIndices,
    edges: existing.edges.length ? existing.edges : incoming.edges,
    kinds: existing.kinds,
    module_code_lines: moduleCodeLines,
    module_rings: moduleRings,
    symbol_rings: symbolRings,
    header_rings: headerRings,
  };
}

export interface DistrictSymbolData {
  doc: DistrictSymbols;
  topFiles: ReadonlySet<number>;
  fullFiles: ReadonlySet<number>;
  hasFull: boolean;
}

export function receiveDistrictSymbols(
  existing: DistrictSymbolData | undefined,
  incoming: DistrictSymbols,
  requestedFiles?: readonly number[],
  depth: SymbolCardDepth = "full",
): DistrictSymbolData {
  if (existing?.hasFull && requestedFiles) return existing;
  const requested = requestedFiles && new Set(requestedFiles);
  // Older services and fixtures may ignore the card filter.
  const hasFull = !requested || incoming.edges.length > 0 || incoming.files.some(file => !requested.has(file));
  if (hasFull) return { doc: incoming, hasFull, topFiles: new Set(), fullFiles: new Set(incoming.files) };

  // A service that ignored depth can return members or class headers for
  // only some of the files. Treat those files as full individually.
  const upgraded = new Set<number>();
  if (depth === "full") {
    for (const file of incoming.files) upgraded.add(file);
  } else {
    incoming.symbols.forEach((row, index) => {
      if (row[5] >= 0 || incoming.header_rings?.[incoming.symbol_indices[index]] != null) upgraded.add(row[0]);
    });
  }
  const topFiles = new Set(existing?.topFiles);
  const fullFiles = new Set(existing?.fullFiles);
  const protectedFiles = new Set<number>();
  for (const file of incoming.files) {
    if (upgraded.has(file)) {
      fullFiles.add(file);
      topFiles.delete(file);
    } else if (fullFiles.has(file)) {
      protectedFiles.add(file);
    } else {
      topFiles.add(file);
    }
  }
  const doc = mergeDistrictSymbols(existing?.doc, incoming, false, upgraded, protectedFiles);
  return { doc, hasFull, topFiles, fullFiles };
}

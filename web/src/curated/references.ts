import { decodeDistrictSymbols, subtreeOf, type DecodedDistrictSymbols } from "@/map/symbolCards";
import type { DistrictSymbols } from "@/types";

export const BUNDLE_VERSION = 3;

export type CuratedDistrict = DistrictSymbols & {
  bundle_version: number;
  incoming: Record<number, number[]>;
};

function decodeReferences(data: DistrictSymbols): DecodedDistrictSymbols {
  return decodeDistrictSymbols({ ...data, symbol_rings: null, header_rings: null, module_rings: null });
}

/** Selecting a class also draws references to its hidden members. */
export function incomingSources(data: CuratedDistrict, global: number): Set<number> {
  const decoded = decodeReferences(data);
  const local = decoded.globalToLocal.get(global);
  const sources = new Set<number>();
  if (local != null) {
    for (const index of subtreeOf(decoded, local)) {
      for (const source of data.incoming[data.symbol_indices[index]] ?? []) sources.add(source);
    }
  }
  return sources;
}

/** Build the renderer's view of edges touching a district from loaded
 * canonical sources. Shards and their edge rows remain immutable. */
export function districtReferenceReader(districts: ReadonlyMap<number, CuratedDistrict>) {
  const cache = new Map<number, DecodedDistrictSymbols>();
  return (district: number): DecodedDistrictSymbols | undefined => {
    const current = districts.get(district);
    if (!current) return undefined;
    const cached = cache.get(district);
    if (cached) return cached;
    const edges = [...current.edges];
    const rows = new Map(current.symbol_indices.map((id, i) => [id, current.symbols[i]]));
    const targets = new Set(Object.keys(current.incoming).map(Number));
    const sources = new Set(Object.values(current.incoming).flat());
    for (const sourceDistrict of sources) {
      const source = districts.get(sourceDistrict);
      if (!source) continue;
      const sourceRows = new Map(source.symbol_indices.map((id, i) => [id, source.symbols[i]]));
      for (const edge of source.edges) {
        const [from, to] = edge;
        if (!targets.has(to)) continue;
        edges.push(edge);
        rows.set(from, sourceRows.get(from)!);
      }
    }
    edges.sort(([a, b, c, d], [w, x, y, z]) => a - w || b - x || c - y || d - z);
    const symbol_indices = [...rows.keys()].sort((a, b) => a - b);
    const decoded = decodeReferences({
      ...current, edges, symbol_indices, symbols: symbol_indices.map((id) => rows.get(id)!),
    });
    cache.set(district, decoded);
    return decoded;
  };
}

import { useId, useMemo } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MapOverview } from "@bindings/MapOverview";
import type { MapDistrictDetail } from "@bindings/MapDistrictDetail";
import type { MapFileDetail } from "@bindings/MapFileDetail";
import type { DistrictSymbols, MapDocument } from "@/types";
import { getMapPiece, getServiceMapSnapshot } from "@/api/client";
import { personalWeb } from "@/host";
import { buildPieceAdjacency } from "@/map/graph";
import { useEvictUnobservedMapQueries } from "./queries";

let nextPieceId = 0;
const pieceRows = new WeakMap<MapDistrictDetail, { identity: number; files: [number, MapFileDetail][] }>();

function rowsForPiece(piece: MapDistrictDetail) {
  let rows = pieceRows.get(piece);
  if (!rows) {
    rows = { identity: nextPieceId++, files: Object.entries(piece.files).map(([id, file]) => [Number(id), file]) };
    pieceRows.set(piece, rows);
  }
  return rows;
}

function assemble(overview: MapOverview, districts: readonly MapDistrictDetail[]): MapDocument {
  let documentEdges: MapDocument["E"] | undefined;
  const doc: MapDocument = {
    repo: overview.repo,
    q: overview.q,
    lang: overview.lang,
    names: overview.names,
    districts: overview.districts,
    coverage: overview.coverage,
    excluded_tests: overview.excluded_tests,
    L: overview.landmarks,
    roads: overview.roads,
    // Holes are districts the reader hasn't opened. Keeping snapshot indices
    // lets imports, anchors, symbols and existing deep links refer to one ID.
    F: new Array(overview.file_count),
    N: new Array(overview.file_count),
    C: [],
    P: overview.has_parcels ? {} : null,
    footprint_centroids: [],
    file_neighbourhoods: [],
    neighbourhoods: {},
    // Streets and routes still read the flat list. Ordinary streaming only
    // needs individual adjacency lookups, so merge edges at first use.
    get E() {
      if (!documentEdges) {
        const edges = new Map<number, [number, number]>();
        for (const district of districts) {
          // File IDs are below file_count; the pair stays exact at the 100,000-file cap.
          for (const edge of district.edges) edges.set(edge[0] * overview.file_count + edge[1], edge);
        }
        documentEdges = [...edges.values()];
      }
      return documentEdges;
    },
    S: {}, U: {},
  };
  const tests = new Set<number>();
  function add(id: number, row: MapFileDetail) {
    if (row.is_test) tests.add(id);
    doc.F[id] = row.path;
    doc.N[id] = row.node;
    if (row.code_lines != null) doc.C![id] = row.code_lines;
    if (row.parcel) (doc.P ??= {})[id] = row.parcel;
    if (row.centroid) doc.footprint_centroids![id] = row.centroid;
    if (row.neighbourhood != null) doc.file_neighbourhoods![id] = row.neighbourhood;
    if (row.symbols.length) doc.S[id] = row.symbols;
  }
  for (const [id, row] of Object.entries(overview.files)) add(Number(id), row);
  for (const district of districts) {
    for (const [id, row] of rowsForPiece(district).files) add(id, row);
    Object.assign(doc.U, district.uses);
    Object.assign(doc.neighbourhoods!, district.neighbourhoods);
  }
  if (tests.size) doc.test_files = [...tests];
  return doc;
}

export function useMapPieceSearch(mapPath: string | undefined, input: string) {
  const q = input.trim();
  return useQuery({
    queryKey: ["map-piece", mapPath, "search", q],
    queryFn: ({ signal }) => getMapPiece<"search">(mapPath!, { kind: "search", q }, signal),
    enabled: !!mapPath && q !== "",
    staleTime: Infinity,
    retry: false,
  });
}

export function usePersonalOverview(owner: string, repo: string, pin: { commit?: string; wait?: boolean }) {
  const visit = useId();
  const client = useQueryClient();
  const route = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const key = (commit?: string) => ["map-piece", owner, repo, "overview", commit, owner === "personal" ? visit : undefined];
  const unpinned = client.getQueryData<Awaited<ReturnType<typeof getMapPiece<"overview">>>>(key());
  // Writing the already resolved commit into the URL keeps this visit's
  // snapshot. A fresh lookup by commit could find a newer build of the same code.
  const commit = unpinned?.indexedCommit === pin.commit ? undefined : pin.commit;
  return useQuery({
    queryKey: key(commit),
    queryFn: ({ signal }) => getMapPiece<"overview">(route, { kind: "overview", commit }, signal),
    enabled: personalWeb && !!owner && !!repo && !pin.wait,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function usePersonalMap(
  overview: ReturnType<typeof usePersonalOverview>,
  waiting: boolean,
  wanted: ReadonlySet<number>,
  file: string | undefined,
  full: boolean,
  hint: { path: string; district: number } | undefined,
) {
  const snapshot = overview.data?.snapshot;
  const mapPath = snapshot ? `snapshot/${encodeURIComponent(snapshot)}` : undefined;
  const whole = useQuery({
    queryKey: ["map-piece", mapPath, "whole"],
    queryFn: () => getServiceMapSnapshot("snapshot", snapshot!),
    enabled: !!snapshot && full,
    staleTime: Infinity,
    retry: false,
  });
  const landmark = file ? Object.values(overview.data?.data.files ?? {}).find(row => row.path === file) : undefined;
  const hintedDistrict = file === hint?.path ? hint?.district : landmark?.node[0];
  const find = useMapPieceSearch(mapPath, hintedDistrict == null && !whole.data ? file ?? "" : "");
  const detailId = file
    ? hintedDistrict ?? find.data?.data.find(hit => hit.path === file && hit.symbol_index == null)?.district
    : undefined;
  const orderedIds = [...new Set([detailId, ...wanted])]
    .filter((id): id is number => id != null);
  const keys = orderedIds.map(d => ["map-piece", mapPath, "district", d]);
  const details = useQueries({
    queries: orderedIds.map((d, i) => ({
      queryKey: keys[i],
      queryFn: ({ signal }: { signal: AbortSignal }) => getMapPiece<"district">(mapPath!, { kind: "district", district: d }, signal),
      enabled: !!mapPath && !whole.data,
      gcTime: 0,
      staleTime: Infinity,
      retry: false,
    })),
  });
  useEvictUnobservedMapQueries(keys);
  const documents = details.flatMap(detail => detail.data ? [detail.data.data] : []).sort((a, b) => a.district - b.district);
  const key = documents.map(detail => rowsForPiece(detail).identity).join(",");
  const base = useMemo(() => overview.data && assemble(overview.data.data, []), [overview.data]);
  const pieces = useMemo(() => {
    if (!base || !overview.data) return undefined;
    const document = documents.length ? assemble(overview.data.data, documents) : base;
    const symbols = new Map<number, DistrictSymbols>();
    const districts = new Map<number, MapDistrictDetail>();
    for (const detail of documents) {
      districts.set(detail.district, detail);
      if (detail.symbols) symbols.set(detail.district, detail.symbols);
    }
    return { base, document, adjacency: buildPieceAdjacency(documents), symbols, districts, loaded: new Set(districts.keys()) };
    // The key tracks the ordered identities of the immutable piece objects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, key]);
  const detail = detailId == null ? undefined : details[orderedIds.indexOf(detailId)];
  return {
    data: whole.data?.document ?? pieces?.document,
    isLoading: overview.isLoading || waiting,
    isError: overview.isError,
    error: overview.error,
    wholePending: full && whole.isFetching,
    wholeError: full ? whole.error : null,
    retryWhole: whole.refetch,
    indexedCommit: overview.data?.indexedCommit,
    repositoryId: overview.data?.repositoryId,
    mapSha256: overview.data?.data.map_sha256,
    source: overview.data ? "service" as const : undefined,
    mapPath,
    overview: overview.data?.data,
    pieces,
    loaded: pieces?.loaded,
    detailId,
    unavailable: new Set(orderedIds.filter((_, index) => details[index].isError && !details[index].isFetching)),
    retryDistrict: (district: number) => details[orderedIds.indexOf(district)]?.refetch(),
    retrySelection: detail?.refetch ?? find.refetch,
    symbols: pieces?.symbols,
    selectionPending: !whole.data && !!file && (find.isFetching || detail?.isFetching === true),
    selectionError: whole.data ? null : detail?.error ?? find.error,
    whole: !!whole.data,
  };
}

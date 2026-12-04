import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { MapOverview } from "@bindings/MapOverview";
import type { MapDistrictDetail } from "@bindings/MapDistrictDetail";
import type { MapFileDetail } from "@bindings/MapFileDetail";
import type { DistrictSymbols, MapDocument } from "@/types";
import { getMapPiece, getServiceMapSnapshot } from "@/api/client";
import { personalWeb } from "@/host";

function assemble(overview: MapOverview, districts: readonly MapDistrictDetail[]): MapDocument {
  const doc: MapDocument = {
    ...overview.document,
    // Holes are districts the reader hasn't opened. Keeping snapshot indices
    // lets imports, anchors, symbols and existing deep links refer to one ID.
    F: new Array(overview.file_count),
    N: new Array(overview.file_count),
    C: [],
    P: overview.document.P ? {} : null,
    footprint_centroids: [],
    file_neighbourhoods: [],
    neighbourhoods: {},
    E: [], S: {}, U: {},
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
  const edges = new Map<string, [number, number]>();
  for (const district of districts) {
    for (const [id, row] of Object.entries(district.files)) add(Number(id), row);
    for (const edge of district.edges) edges.set(edge.join(":"), edge);
    Object.assign(doc.U, district.uses);
    Object.assign(doc.neighbourhoods!, district.neighbourhoods);
  }
  doc.E = [...edges.values()];
  if (tests.size) doc.test_files = [...tests];
  return doc;
}

export function useMapPieceSearch(mapPath: string | undefined, input: string) {
  const q = input.trim().toLowerCase();
  return useQuery({
    queryKey: ["map-piece", mapPath, "search", q],
    queryFn: ({ signal }) => getMapPiece<"search">(mapPath!, { kind: "search", q }, signal),
    enabled: !!mapPath && q !== "",
    staleTime: Infinity,
    retry: false,
  });
}

export function usePersonalMap(
  owner: string,
  repo: string,
  pin: { commit?: string; wait?: boolean },
  wanted: ReadonlySet<number>,
  file: string | undefined,
  district: number | undefined,
  full: boolean,
) {
  const overview = useQuery({
    queryKey: ["map-piece", owner, repo, "overview", pin.commit],
    queryFn: ({ signal }) => getMapPiece<"overview">(
      `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { kind: "overview", commit: pin.commit }, signal),
    enabled: personalWeb && !!owner && !!repo && !pin.wait,
    staleTime: owner === "snapshot" ? Infinity : 15_000,
    retry: false,
  });
  const snapshot = overview.data?.snapshot;
  const mapPath = snapshot ? `snapshot/${encodeURIComponent(snapshot)}` : undefined;
  const find = useMapPieceSearch(mapPath, file ?? "");
  const detailId = file
    ? find.data?.data.find(hit => hit.path === file && hit.symbol_index == null)?.district
    : district;
  const ids = [...new Set(detailId == null ? wanted : [detailId, ...wanted])].sort((a, b) => a - b);
  const details = useQueries({
    queries: ids.map(d => ({
      queryKey: ["map-piece", mapPath, "district", d],
      queryFn: ({ signal }: { signal: AbortSignal }) => getMapPiece<"district">(mapPath!, { kind: "district", district: d }, signal),
      enabled: !!mapPath,
      staleTime: Infinity,
      retry: false,
    })),
  });
  const documents = details.flatMap(detail => detail.data ? [detail.data.data] : []);
  const key = `${snapshot}|${documents.map(detail => detail.district).join(",")}`;
  const pieces = useMemo(() => {
    if (!overview.data) return undefined;
    const symbols = new Map<number, DistrictSymbols>();
    for (const detail of documents) if (detail.symbols) symbols.set(detail.district, detail.symbols);
    return { document: assemble(overview.data.data, documents), symbols };
    // A loaded district is immutable within its snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overview.data, key]);
  const whole = useQuery({
    queryKey: ["map-piece", mapPath, "whole"],
    queryFn: () => getServiceMapSnapshot("snapshot", snapshot!),
    enabled: !!snapshot && full,
    staleTime: Infinity,
    retry: false,
  });
  const detail = detailId == null ? undefined : details[ids.indexOf(detailId)];
  return {
    data: full && whole.data ? whole.data.document : pieces?.document,
    isLoading: overview.isLoading || !!pin.wait || (full && whole.isLoading),
    isError: overview.isError || (full && whole.isError),
    error: overview.error ?? whole.error,
    indexedCommit: overview.data?.indexedCommit,
    repositoryId: overview.data?.repositoryId,
    mapSha256: overview.data?.data.map_sha256,
    source: overview.data ? "service" as const : undefined,
    mapPath,
    snapshot,
    flows: overview.data?.data.flows,
    loaded: new Set(documents.map(detail => detail.district)),
    symbols: pieces?.symbols,
    selectionPending: !full && !!(file || district != null) && (file ? find.isLoading || detail?.isLoading : detail?.isLoading),
    selectionError: full ? null : detail?.error ?? find.error,
    whole: full && !!whole.data,
  };
}

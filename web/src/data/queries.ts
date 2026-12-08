import { useEffect, useMemo, useRef } from "react";
import { hashKey, useQueries, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { CatalogueEntry, DistrictSymbols, MapDocument } from "@/types";
import {
  getServiceCatalogue,
  getServiceDistrictSymbols,
  getServiceMapSnapshot,
  pingService,
  type ServiceCatalogueEntry,
} from "@/api/client";
import { fetchJsonTracked } from "@/api/streaming";
import { hostProfile, personalWeb } from "@/host";

// The catalogue index is small (one row per repo) -- no streaming/worker
// parse needed. The map document and district symbols below are the two
// documents that can be large enough for that to matter, so only they go
// through fetchJsonTracked (src/api/streaming.ts), for both the service and
// the static path -- a static build serves the exact same JSON shape, and
// the reader doesn't know or care which source produced the bytes it's
// waiting on.
function fetchStaticCatalogue(): Promise<CatalogueEntry[]> {
  if (hostProfile?.private) return Promise.resolve([]);
  return fetch("/maps/index.json").then((res) => {
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`/maps/index.json: ${res.status} ${res.statusText}`);
    return res.json() as Promise<CatalogueEntry[]>;
  });
}

function fetchStaticMap(owner: string, repo: string): Promise<MapDocument> {
  return fetchJsonTracked<MapDocument>(`/maps/${owner}/${repo}.json`, `map:${owner}/${repo}`, (res) => {
    if (!res.ok) throw new Error(`/maps/${owner}/${repo}.json: ${res.status} ${res.statusText}`);
  });
}

/** docs/API.md: "Static map collection copies this directory to
 * /maps/<owner>/<repo>.symbols/, so a static client can fetch one district
 * at /maps/<owner>/<repo>.symbols/<district>.json." */
function fetchStaticDistrictSymbols(owner: string, repo: string, district: number, signal?: AbortSignal): Promise<DistrictSymbols> {
  return fetchJsonTracked<DistrictSymbols>(
    `/maps/${owner}/${repo}.symbols/${district}.json`,
    `symbols:${owner}/${repo}:${district}`,
    (res) => {
      if (!res.ok) throw new Error(`/maps/${owner}/${repo}.symbols/${district}.json: ${res.status} ${res.statusText}`);
    },
    signal,
  );
}

function toCatalogueEntry(m: ServiceCatalogueEntry): CatalogueEntry {
  if (m.repository_id) return { ...m, file: "", source: "service" };
  return {
    slug: m.slug, label: m.label, owner: m.owner, repo: m.repo,
    file: "", files: m.files, districts: m.districts,
    modularity: m.modularity, lang: m.lang, source: "service", commit: m.commit,
  };
}

/** Data-source resolution (milestone brief, "Data source resolution"): the
 * app discovers whether the job/index service is reachable, with no build
 * config beyond VITE_API_BASE, and picks per-query below. staleTime is
 * short — a service that comes up mid-session (or the reverse) should be
 * noticed on the next navigation, not require a reload. */
export function useServiceAvailable() {
  return useQuery({
    queryKey: ["service-available"],
    queryFn: () => pingService(),
    staleTime: 15_000,
    retry: false,
    refetchOnWindowFocus: true,
  });
}

/** Merges the two catalogues, service entries winning on a slug collision
 * because the service copy is the fresher one (it's keyed by (repo,
 * commit_sha) and re-indexes on demand; the static set is fixed at build
 * time). Sorted the way scripts/collect-maps.mjs sorts its own output. */
function mergeCatalogues(
  staticEntries: CatalogueEntry[] | undefined,
  serviceEntries: ServiceCatalogueEntry[] | undefined,
): CatalogueEntry[] {
  // Preserve legacy map catalogue resolution; grouping is a host opt-in.
  if (![...(staticEntries ?? []), ...(serviceEntries ?? [])].some(entry => entry.repository_id)) {
    const legacy = new Map<string, CatalogueEntry>();
    for (const entry of staticEntries ?? []) legacy.set(entry.slug, entry);
    for (const entry of serviceEntries ?? []) legacy.set(entry.slug, toCatalogueEntry(entry));
    return [...legacy.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }
  const bySlug = new Map<string, CatalogueEntry>();
  for (const e of staticEntries ?? []) bySlug.set(e.slug, e);
  for (const entry of serviceEntries ?? []) {
    const previous = bySlug.get(entry.slug);
    if (previous?.source !== "service" || (entry.indexed_at ?? "") >= (previous.indexed_at ?? "")) {
      bySlug.set(entry.slug, toCatalogueEntry(entry));
    }
  }
  const repositories = new Map<string, CatalogueEntry>();
  for (const entry of bySlug.values()) {
    const key = entry.repository_id ?? entry.slug;
    const previous = repositories.get(key);
    if (!previous || (entry.indexed_at ?? "") > (previous.indexed_at ?? "")) repositories.set(key, entry);
  }
  return [...repositories.values()].sort((a, b) =>
    a.repository_id && b.repository_id
      ? (b.indexed_at ?? "").localeCompare(a.indexed_at ?? "") || a.slug.localeCompare(b.slug)
      : a.slug.localeCompare(b.slug));
}

export function useCatalogue() {
  const availableQuery = useServiceAvailable();
  const available = availableQuery.data;
  const checkingService = availableQuery.isLoading;

  const staticQuery = useQuery({
    queryKey: ["catalogue", "static"],
    queryFn: fetchStaticCatalogue,
    staleTime: Infinity,
    retry: false,
  });
  const serviceQuery = useQuery({
    queryKey: ["catalogue", "service"],
    queryFn: getServiceCatalogue,
    enabled: available === true,
    staleTime: personalWeb ? 0 : 15_000,
    refetchInterval: personalWeb ? query => query.state.data?.some(repo => repo.status?.kind === "indexing") ? 2000 : 30_000 : false,
    retry: false,
  });

  const data = mergeCatalogues(staticQuery.data, serviceQuery.data);
  const haveAnyData = staticQuery.data !== undefined || serviceQuery.data !== undefined;
  // Loading only while we have nothing at all to show yet — a slow or
  // absent service must never block the bundled catalogue from rendering.
  const isLoading = !haveAnyData && (checkingService || staticQuery.isLoading || (available === true && serviceQuery.isFetching));
  // Error only when every source that could have answered has failed.
  const isError = hostProfile?.private
    ? available === false || serviceQuery.isError
    : !haveAnyData && staticQuery.isError && (available === false || serviceQuery.isError);

  // Home's "service unavailable" retry (docs/UX.md §4.9): re-probes
  // reachability and both catalogue sources, since a real outage is
  // transient (the state's own copy says so) and shouldn't need a page
  // reload to recover from.
  function refetch() {
    void availableQuery.refetch();
    void staticQuery.refetch();
    if (available === true) void serviceQuery.refetch();
  }

  return {
    data,
    isLoading,
    isError,
    error: staticQuery.error ?? serviceQuery.error,
    serviceAvailable: available === true,
    refetch,
  };
}

/** docs/UX.md §12: a map opened before its job's Detail phase finished is
 * fetched at that job's commit (`commit`), which the service serves early
 * while the latest map may still be an older commit's. `wait` holds the
 * fetch until the job's first snapshot names the commit. */
export interface MapDocumentPin {
  commit?: string;
  wait?: boolean;
}

export function useMapDocument(owner: string, repo: string, pin: MapDocumentPin = {}) {
  const { data: available, isLoading: checkingService } = useServiceAvailable();

  const serviceQuery = useQuery({
    queryKey: pin.commit ? ["map", "service", owner, repo, pin.commit] : ["map", "service", owner, repo],
    queryFn: () => getServiceMapSnapshot(owner, repo, pin.commit),
    enabled: !personalWeb && available === true && !!owner && !!repo && !pin.wait,
    staleTime: 15_000,
    // A 404 from the service just means this repo hasn't been indexed there
    // yet — fall through to the static copy, don't retry a request that
    // will fail the same way three more times.
    retry: false,
  });

  // Any service failure (404 - not indexed there yet, or a real error) falls
  // through to the static copy rather than surfacing as this map's error.
  const serviceMiss = available === false || (available === true && serviceQuery.isError);

  const staticQuery = useQuery({
    queryKey: ["map", "static", owner, repo],
    queryFn: () => fetchStaticMap(owner, repo),
    enabled: !pin.commit && !hostProfile?.private && serviceMiss && !!owner && !!repo,
    staleTime: Infinity,
    retry: false,
  });

  const doc = serviceQuery.data?.document ?? (!pin.commit ? staticQuery.data : undefined);
  const isLoading =
    !doc &&
    (checkingService || !!pin.wait || (available === true && serviceQuery.isFetching) || (serviceMiss && staticQuery.isFetching));
  const isError = !doc && serviceMiss && (!!pin.commit || hostProfile?.private || staticQuery.isError);

  return {
    data: doc,
    indexedCommit: serviceQuery.data?.indexedCommit,
    mapSha256: serviceQuery.data?.mapSha256,
    repositoryId: serviceQuery.data?.repositoryId,
    isLoading,
    isError,
    error: staticQuery.error ?? serviceQuery.error,
    source: serviceQuery.data ? ("service" as const) : staticQuery.data ? ("static" as const) : undefined,
  };
}

/** Issue #82 C2 scope item 1: "Fetch a district only when one of its files
 * crosses the symbol gate, or when a file in it is selected." `districts` is
 * the caller's (MapView's) `wantedDistricts` set -- MapRenderer decides WHEN
 * a district becomes wanted (it alone knows the current zoom/viewport) and
 * reports it up through `onNeedSymbols`; this hook only fetches and caches
 * whatever it's told. `useQueries` (a dynamic-length array, unlike
 * `useQuery`) is the one hook in this file that can do that without calling
 * a hook conditionally.
 *
 * `staleTime: Infinity` + `retry: false`: a district's symbols never change
 * within one loaded map (same doc, same commit), and a map with NO symbols
 * sibling at all (any repo built before #85, or one still without the
 * static `.symbols/` collection) 404s once per requested district and
 * degrades silently rather than retrying a request that will 404 the same
 * way three more times (same reasoning as useMapDocument's own retry:false). */
export interface DistrictSymbolsMap {
  map: Map<number, DistrictSymbols>;
  /** Districts whose symbols fetch is currently in flight (query enabled,
   * no data or error settled yet). Issue #82 C2 follow-up: SelectionPanel's
   * file card uses this to show a single "loading symbols…" line instead of
   * flashing its old flat list while the hierarchical outline is still on
   * the way. */
  loading: Set<number>;
}

/** docs/UX.md §12: symbols for a map opened early are not requested until
 * its job is done (`ready`), and then at the job's commit -- the latest
 * commit's symbols would belong to a different map. */
export interface SymbolsPin {
  commit?: string;
  ready?: boolean;
}

/** Drop the old pieces after useQueries has detached their observers.
 * An independently mounted viewer can keep its own active observation. */
export function useEvictUnobservedMapQueries(keys: readonly QueryKey[]) {
  const client = useQueryClient();
  const previous = useRef<Map<string, QueryKey>>(new Map());
  useEffect(() => {
    const current = new Map(keys.map(key => [hashKey(key), key]));
    for (const [hash, key] of previous.current) {
      if (!current.has(hash)) client.removeQueries({ queryKey: key, exact: true, type: "inactive" });
    }
    previous.current = current;
  });
}

export function useDistrictSymbolsMap(
  owner: string,
  repo: string,
  source: "static" | "service" | undefined,
  districts: readonly number[],
  pin: SymbolsPin = {},
): DistrictSymbolsMap {
  const ready = pin.ready ?? true;
  const keys = districts.map(d => pin.commit ? ["symbols", source, owner, repo, d, pin.commit] : ["symbols", source, owner, repo, d]);
  const queries = useQueries({
    queries: districts.map((d, i) => ({
      queryKey: keys[i],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        source === "service"
          ? getServiceDistrictSymbols(owner, repo, d, pin.commit, signal)
          : fetchStaticDistrictSymbols(owner, repo, d, signal),
      enabled: !!source && !!owner && !!repo && ready,
      staleTime: Infinity,
      gcTime: 0,
      retry: false,
    })),
  });
  useEvictUnobservedMapQueries(keys);
  // Start/settle of a fetch only affects the card's loading indicator.
  // Keep the renderer's map identity until there is symbol data to change.
  const loaded = queries.flatMap((query, i) => query.data ? [[districts[i], query.data] as const] : []);
  const signature = hashKey([source, owner, repo, pin.commit,
    ...queries.flatMap((query, i) => query.data ? [[districts[i], query.dataUpdatedAt]] : []).sort((a, b) => a[0] - b[0])]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const map = useMemo(() => new Map<number, DistrictSymbols>(loaded), [signature]);
  return { map, loading: new Set(districts.filter((_, i) => queries[i].isLoading)) };
}

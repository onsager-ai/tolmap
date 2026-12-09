import type { MapPiece } from "@bindings/MapPiece";
// The one module with the API base and every request the site makes to the
// job/index service. See docs/ARCHITECTURE.md, "MVP: a site that maps any
// public repository" and the API contract in the milestone brief.
//
// Base resolution: VITE_API_BASE overrides everything; the default is
// same-origin `/api`, with the dev server proxying that to the service on
// 127.0.0.1 (vite.config.ts). Nothing here ever points at a public origin —
// there is no third option.
import type { DistrictSymbols, JobSnapshot, MapDocument } from "@/types";
import { fetchJsonTracked } from "./streaming";

export const API_BASE = (import.meta.env?.VITE_API_BASE as string | undefined)?.replace(/\/$/, "") || "/api";

export interface IndexAccepted {
  job_id: string;
  slug: string;
  status: "queued";
}

export interface IndexCached {
  job_id: null;
  slug: string;
  status: "done";
  commit: string;
}

export type IndexResponse = IndexAccepted | IndexCached;

export interface ApiError {
  error: string;
  message: string;
}

export type { CatalogueEntry as ServiceCatalogueEntry } from "@bindings/CatalogueEntry";
import type { CatalogueEntry as ServiceCatalogueEntry } from "@bindings/CatalogueEntry";

/** Thrown for any non-2xx response. `code` is the contract's `error` field
 * when the body parsed as one; `tooLarge` is set when the service's own
 * size-limit refusal is recognisable (see the `isTooLarge` heuristic below)
 * so callers can show that as its own state rather than a generic failure
 * (docs/ARCHITECTURE.md's "Limits" paragraph, and the milestone brief). */
export class ApiRequestError extends Error {
  status: number;
  code: string | null;
  tooLarge: boolean;
  /** Seconds from a `Retry-After` header, or null.
   * busy page's "Try again" waits this long. */
  retryAfterS: number | null;
  constructor(status: number, body: Partial<ApiError> | null, fallbackMessage: string, retryAfterS: number | null = null) {
    super(body?.message ?? fallbackMessage);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = body?.error ?? null;
    this.retryAfterS = retryAfterS;
    // The contract does not name the exact `error` code for a repository
    // that is over the hosted limits — recognise it by the common code
    // spellings and, failing that, by the response status a size refusal
    // would plausibly use (413 Payload Too Large) or the message itself
    // naming a limit. This is a heuristic, not part of the contract; noted
    // in the handback as something to firm up once the real service exists.
    const code = (body?.error ?? "").toLowerCase();
    const message = (body?.message ?? "").toLowerCase();
    this.tooLarge =
      code.includes("too_large") ||
      code.includes("too-large") ||
      code.includes("size_limit") ||
      status === 413 ||
      /too large|size limit|exceeds.*(limit|cap)/.test(message);
  }
}

async function parseErrorBody(res: Response): Promise<Partial<ApiError> | null> {
  try {
    const body = await res.json();
    if (body && typeof body === "object") return body as Partial<ApiError>;
  } catch {
    /* not JSON, or empty body */
  }
  return null;
}

/** `Retry-After` in seconds; the HTTP-date form is read too. */
function retryAfterSeconds(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, Math.round((at - Date.now()) / 1000)) : null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, init);
  if (!res.ok) {
    const body = await parseErrorBody(res);
    throw new ApiRequestError(res.status, body, `${path}: ${res.status} ${res.statusText}`, retryAfterSeconds(res));
  }
  return res.json() as Promise<T>;
}

/** Same non-2xx handling as `request`, but for the two big documents
 * (map, district symbols) that are worth streaming + parsing off the main
 * thread instead of one `res.json()` (src/api/streaming.ts). */
async function requestTracked<T>(path: string, progressKey: string, observe?: (response: Response) => void | Promise<void>, signal?: AbortSignal): Promise<T> {
  return fetchJsonTracked<T>(`${API_BASE}${path}`, progressKey, async (res) => {
    await observe?.(res);
    if (!res.ok) {
      const body = await parseErrorBody(res);
      throw new ApiRequestError(res.status, body, `${path}: ${res.status} ${res.statusText}`);
    }
  }, signal);
}

/** POST /api/index. `input` is exactly the contract's union — a bare
 * `owner/name`, an https URL, or (unused by this client; service-local
 * only) a filesystem path. */
export function postIndexJob(input: { repo: string }): Promise<IndexResponse> {
  return request<IndexResponse>("/index", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function getJob(jobId: string): Promise<JobSnapshot> {
  return request<JobSnapshot>(`/jobs/${encodeURIComponent(jobId)}`);
}

/** POST /api/jobs/{id}/cancel (docs/API.md). Returns the job's current
 * (now-terminal, or already-terminal if this races the job finishing on its
 * own) snapshot -- the caller doesn't need to do anything with the return
 * value beyond that; useJobProgress's SSE/poll loop delivers the same
 * terminal snapshot right behind it either way. */
export function cancelJob(jobId: string): Promise<JobSnapshot> {
  return request<JobSnapshot>(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", headers: { "Content-Type": "application/json" } });
}

/** POST /api/jobs/{id}/retry in personal web mode. Use the shared request
 * handling so callers receive the service message, error code and
 * Retry-After value on failure. */
export function retryPersonalJob(jobId: string): Promise<import("@bindings/BatchIndexResponse").BatchIndexResponse> {
  return request<import("@bindings/BatchIndexResponse").BatchIndexResponse>(`/jobs/${encodeURIComponent(jobId)}/retry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
}

export function getServiceCatalogue(): Promise<ServiceCatalogueEntry[]> {
  return request<ServiceCatalogueEntry[]>("/maps");
}

export function getServiceMapDocument(owner: string, repo: string, commit?: string): Promise<MapDocument> {
  const qs = commit ? `?commit=${encodeURIComponent(commit)}` : "";
  return requestTracked<MapDocument>(
    `/maps/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${qs}`,
    `map:${owner}/${repo}`,
  );
}

/** GET /api/maps/{owner}/{repo}/symbols?district=<id> (docs/API.md) -- one
 * district's slice of the hierarchical symbols sibling document, fetched
 * lazily per district (issue #82 C2 scope item 1). `commit` is threaded
 * through for parity with getServiceMapDocument, though the viewer only
 * ever requests the latest commit today. */
export function getServiceDistrictSymbols(
  owner: string,
  repo: string,
  district: number,
  commit?: string,
  signal?: AbortSignal,
  options: { files?: readonly number[]; view?: "cards"; depth?: "top" } = {},
): Promise<DistrictSymbols> {
  const qs = new URLSearchParams({ district: String(district) });
  if (commit) qs.set("commit", commit);
  if (options.files?.length) {
    const files = [...new Set(options.files)].sort((a, b) => a - b).slice(0, MAX_SYMBOL_CARD_FILES);
    qs.set("files", files.join(","));
  }
  if (options.view) qs.set("view", options.view);
  if (options.depth) qs.set("depth", options.depth);
  return requestTracked<DistrictSymbols>(
    `/maps/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/symbols?${qs}`,
    `symbols:${owner}/${repo}:${district}${options.view === "cards" ? ":cards" : ""}`,
    undefined,
    signal,
  );
}

// Matches the service's parse_file_filter limit.
export const MAX_SYMBOL_CARD_FILES = 256;

/** Reachability probe used to pick a data source (see src/data/queries.ts).
 * A short timeout matters here: with no service running, same-origin `/api`
 * either 404s immediately (no proxy) or hangs until the proxy's own timeout
 * (proxy configured, nothing listening) — either way the UI should not sit
 * on a fallback decision for long. */
export async function pingService(timeoutMs = 2500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE}/healthz`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function jobEventsUrl(jobId: string): string {
  return `${API_BASE}/jobs/${encodeURIComponent(jobId)}/events`;
}

export async function getServiceMapSnapshot(owner: string, repo: string, commit?: string) {
  let indexedCommit = commit;
  let repositoryId: string | undefined;
  let mapSha256: string | undefined;
  const qs = commit ? `?commit=${encodeURIComponent(commit)}` : "";
  const document = await requestTracked<MapDocument>(
    `/maps/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${qs}`, `map:${owner}/${repo}`,
    async (response) => {
      indexedCommit = response.headers.get("x-tolmap-commit") ?? commit;
      if (response.ok) {
        repositoryId = response.headers.get("x-tolmap-repository-id") ?? undefined;
        // crypto.subtle exists only in secure contexts (HTTPS or localhost);
        // `tolmap web` reached over plain HTTP supplies the digest itself.
        mapSha256 = response.headers.get("x-tolmap-map-sha256") ?? undefined;
        if (!mapSha256 && globalThis.crypto?.subtle) {
          const digest = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
          mapSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
        }
      }
    },
  );
  return { document, indexedCommit, mapSha256, repositoryId };
}

export function getSnapshotFreshness(owner: string, repo: string, commit: string) {
  return request<import("@bindings/SnapshotFreshness").SnapshotFreshness>(
    `/maps/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/freshness?commit=${encodeURIComponent(commit)}`,
  );
}

type MapPieceData<K extends MapPiece["kind"]> = Extract<MapPiece, { kind: K }>["data"];

export type MapPieceRequest =
  | { kind: "overview"; commit?: string }
  | { kind: "search"; q: string }
  | { kind: "district"; district: number };

export async function getMapPiece<K extends MapPieceRequest["kind"]>(
  mapPath: string,
  request: Extract<MapPieceRequest, { kind: K }>,
  signal?: AbortSignal,
): Promise<{
  data: MapPieceData<K>;
  snapshot: string | null;
  indexedCommit?: string;
  repositoryId?: string;
}> {
  const params = new URLSearchParams({ kind: request.kind });
  if ("commit" in request && request.commit) params.set("commit", request.commit);
  if ("q" in request) params.set("q", request.q);
  if ("district" in request) params.set("district", String(request.district));
  const url = `${API_BASE}/maps/${mapPath}/query?${params}`;
  let headers = new Headers();
  const observe = async (response: Response) => {
    if (!response.ok) throw new ApiRequestError(response.status, await parseErrorBody(response), "Saved map query failed");
    headers = response.headers;
  };
  let piece: MapPiece;
  if (request.kind === "search") {
    const response = await fetch(url, { signal });
    await observe(response);
    piece = await response.json() as MapPiece;
  } else {
    const progressKey = request.kind === "overview" ? `map:${decodeURIComponent(mapPath)}`
      : `map-piece:${mapPath}:${params.get("district")}`;
    const minWorkerBytes = globalThis.matchMedia?.("(max-width: 639px)").matches === false
      ? 1024 * 1024
      : undefined;
    piece = await fetchJsonTracked<MapPiece>(url, progressKey, observe, signal, minWorkerBytes);
  }
  if (piece.kind !== request.kind) throw new Error("Unexpected saved map query response");
  return {
    data: piece.data as MapPieceData<K>,
    snapshot: headers.get("x-tolmap-snapshot"),
    indexedCommit: headers.get("x-tolmap-commit") ?? undefined,
    repositoryId: headers.get("x-tolmap-repository-id") ?? undefined,
  };
}

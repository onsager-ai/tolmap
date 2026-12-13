// Read decoded bytes for the progress indicator and to keep small JSON
// parses in the current isolate. Large maps and symbol payloads share a
// worker for concurrent parses, then release its isolate when idle.
import { compactMap } from "../map/layoutProfile";
import { clearLoadProgress, setLoadProgress } from "./loadProgress";

export interface StreamProgress {
  receivedBytes: number;
  totalBytes: number | null;
}

async function readBodyText(response: Response, onProgress?: (progress: StreamProgress) => void): Promise<{ text: string; receivedBytes: number }> {
  const encoding = response.headers.get("content-encoding");
  const lengthHeader = response.headers.get("content-length");
  // A compressed body's Content-Length is the wire size, not the decoded
  // size this function returns -- see loadProgress.ts's own comment.
  const totalBytes = encoding && encoding !== "identity" ? null : lengthHeader ? Number(lengthHeader) : null;
  const reader = response.body?.getReader();
  if (!reader) {
    // No streaming body support (older Safari) -- fall back to the whole
    // thing at once, still reporting one progress frame so a caller's
    // indicator has something to show rather than nothing at all.
    const text = await response.text();
    const receivedBytes = new TextEncoder().encode(text).byteLength;
    onProgress?.({ receivedBytes, totalBytes });
    return { text, receivedBytes };
  }
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    text += decoder.decode(value, { stream: true });
    onProgress?.({ receivedBytes: received, totalBytes });
  }
  text += decoder.decode();
  return { text, receivedBytes: received };
}

const WORKER_MIN_BYTES = 400 * 1024;
const WORKER_IDLE_MS = 15_000;
const COMPACT_WORKER_IDLE_MS = 500;
let worker: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let releaseWhenIdle = false;
let nextRequestId = 0;
const pending = new Map<number, {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}>();

/** Release the idle isolate immediately. In-flight parses may belong to
 * another query, so let them finish or be cancelled by their own signal. */
export function terminateJsonWorker(): void {
  if (idleTimer !== undefined) clearTimeout(idleTimer);
  idleTimer = undefined;
  releaseWhenIdle = pending.size > 0;
  if (releaseWhenIdle) return;
  worker?.terminate();
  worker = undefined;
}

function releaseAfterParse(): void {
  if (pending.size || !worker) return;
  if (releaseWhenIdle) terminateJsonWorker();
  else {
    const compact = typeof window !== "undefined" && compactMap(window.innerWidth, window.innerHeight);
    idleTimer = setTimeout(terminateJsonWorker, compact ? COMPACT_WORKER_IDLE_MS : WORKER_IDLE_MS);
  }
}

interface ParseSuccess {
  id: number;
  ok: true;
  data: unknown;
}
interface ParseFailure {
  id: number;
  ok: false;
  error: string;
}

function getWorker(): Worker {
  if (worker) return worker;
  const parser = new Worker(new URL("../workers/jsonParse.worker.ts", import.meta.url), { type: "module" });
  worker = parser;
  parser.addEventListener("message", (event: MessageEvent<ParseSuccess | ParseFailure>) => {
    const entry = pending.get(event.data.id);
    if (!entry) return;
    entry.cleanup();
    if (event.data.ok) entry.resolve(event.data.data);
    else entry.reject(new Error(event.data.error));
    releaseAfterParse();
  });
  const fail = () => {
    if (worker !== parser) return;
    for (const entry of pending.values()) {
      entry.cleanup();
      entry.reject(new Error("JSON worker failed"));
    }
    terminateJsonWorker();
  };
  parser.addEventListener("error", fail);
  parser.addEventListener("messageerror", fail);
  return parser;
}

function parseJsonInWorker<T>(text: string, signal?: AbortSignal): Promise<T> {
  const id = nextRequestId++;
  const parser = getWorker();
  if (idleTimer !== undefined) clearTimeout(idleTimer);
  idleTimer = undefined;
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      pending.delete(id);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason);
      releaseAfterParse();
    };
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, cleanup });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      parser.postMessage({ id, text });
    } catch (error) {
      cleanup();
      reject(error);
      releaseAfterParse();
    }
  });
}

/** Fetches `url`, reporting download (and then parse) progress under
 * `progressKey` (src/api/loadProgress.ts). `onResponse` is called once headers arrive, before the
 * body is read -- callers that need to turn a non-2xx response into their
 * own error type (ApiRequestError, in src/api/client.ts) do that there
 * rather than this module needing to know about that shape. */
export async function fetchJsonTracked<T>(
  url: string,
  progressKey: string,
  onResponse?: (response: Response) => void | Promise<void>,
  signal?: AbortSignal,
  minWorkerBytes = WORKER_MIN_BYTES,
): Promise<T> {
  try {
    const response = await fetch(url, { signal });
    if (onResponse) await onResponse(response);
    setLoadProgress(progressKey, { phase: "downloading", receivedBytes: 0, totalBytes: null });
    const { text, receivedBytes } = await readBodyText(response, (progress) =>
      setLoadProgress(progressKey, { phase: "downloading", ...progress }),
    );
    setLoadProgress(progressKey, { phase: "parsing", receivedBytes, totalBytes: receivedBytes });
    signal?.throwIfAborted();
    return receivedBytes < minWorkerBytes
      ? JSON.parse(text) as T
      : await parseJsonInWorker<T>(text, signal);
  } finally {
    clearLoadProgress(progressKey);
  }
}

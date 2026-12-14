import { useQuery } from "@tanstack/react-query";
import { ApiRequestError, getSnapshotFreshness } from "@/api/client";
import type { SnapshotFreshness } from "@bindings/SnapshotFreshness";
import { DESKTOP_PANEL_LEFT_PX, DESKTOP_PANEL_TOP_PX, DESKTOP_PANEL_WIDTH_PX } from "@/map/layoutProfile";

export function FreshnessStatus({ value }: { value: SnapshotFreshness }) {
  const indexed = value.indexed_commit?.slice(0, 10);
  const messages = {
    queued: "Indexing is queued. The saved snapshot stays available.",
    indexing: "Indexing. The saved snapshot stays available.",
    failed: `Indexing failed. ${value.failure_reason ?? ""} `,
    stale: "The current revision differs from this snapshot.",
    complete: null,
    unknown: value.snapshot_age_seconds === undefined
      ? "Current revision unavailable."
      : `Current revision unavailable. Snapshot age: ${value.snapshot_age_seconds}s.`,
  };
  return <div role="status" data-snapshot-state={value.state}>
    <span>{indexed ? `Viewing ${indexed}. ` : "No complete snapshot. "}</span>
    {messages[value.state] && <span>{messages[value.state]}</span>}
    {value.state === "failed" && value.retryable && <a className="underline" href="/">Retry indexing</a>}
  </div>;
}

export function SnapshotFreshnessNote({ owner, repo, commit, immutable = false, narrow, mapLeft = "env(safe-area-inset-left, 0px)", inline = false }: {
  owner: string; repo: string; commit?: string; narrow: boolean;
  mapLeft?: string; inline?: boolean; immutable?: boolean;
}) {
  const pinned = owner === "snapshot";
  const { data } = useQuery({
    queryKey: ["snapshot-freshness", owner, repo, commit],
    queryFn: () => getSnapshotFreshness(owner, repo, commit!),
    enabled: !!commit && !immutable,
    retry: false,
    staleTime: pinned ? Infinity : 0,
    refetchInterval: ({ state: { data, error } }) => {
      if (error instanceof ApiRequestError && error.status === 404) return false;
      return data?.state === "queued" || data?.state === "indexing" ? 5000 : false;
    },
  });
  if (!data) return null;
  const desktopLeft = DESKTOP_PANEL_LEFT_PX + DESKTOP_PANEL_WIDTH_PX + 12;
  const position = inline ? undefined : narrow ? {
    left: `calc(${mapLeft} + 12px)`, right: "calc(68px + env(safe-area-inset-right, 0px))",
    top: "calc(122px + env(safe-area-inset-top, 0px))",
  } : {
    left: `calc(${desktopLeft}px + env(safe-area-inset-left, 0px))`,
    top: `calc(${DESKTOP_PANEL_TOP_PX}px + env(safe-area-inset-top, 0px))`,
    width: `min(380px, calc(100% - ${desktopLeft + 12}px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)))`,
  };
  return <div data-snapshot-freshness-note className={`pointer-events-auto min-w-0 rounded-md border border-[var(--rule)] bg-[var(--chrome2)] p-2 text-small text-[var(--on)] ${inline ? "" : "absolute z-20"}`}
    style={position}>
    <FreshnessStatus value={data} />
  </div>;
}

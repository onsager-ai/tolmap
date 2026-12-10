import { useQuery } from "@tanstack/react-query";
import { ApiRequestError, getSnapshotFreshness } from "@/api/client";
import type { SnapshotFreshness } from "@bindings/SnapshotFreshness";
import { DESKTOP_PANEL_LEFT_PX, DESKTOP_PANEL_TOP_PX, DESKTOP_PANEL_WIDTH_PX } from "@/map/layoutProfile";

export function FreshnessStatus({ value }: { value: SnapshotFreshness }) {
  const indexed = value.indexed_commit?.slice(0, 10);
  const requested = value.requested_commit?.slice(0, 10);
  const behind = value.commits_behind;
  const age = value.snapshot_age_seconds;
  let ageText: string | null = null;
  if (age != null) {
    if (age < 60) ageText = "<1 min";
    else if (age < 3600) ageText = `${Math.floor(age / 60)} min`;
    else if (age < 86400) ageText = `${Math.floor(age / 3600)} hr`;
    else ageText = `${Math.floor(age / 86400)} d`;
  }
  return <div role="status" data-snapshot-state={value.state}>
    <span>{indexed ? `Viewing ${indexed}. ` : "No complete snapshot. "}</span>
    {value.state === "queued" && <span>Indexing is queued. The saved snapshot stays available.</span>}
    {value.state === "indexing" && <span>Indexing is in progress. The saved snapshot stays available.</span>}
    {value.state === "failed" && <span>Indexing failed. {value.failure_reason} </span>}
    {value.state === "stale" && <span>{requested ? `Current revision ${requested} differs. ` : "Checkout revision unavailable. "}{behind == null
      ? "Commits behind unknown. "
      : `${behind} ${behind === 1 ? "commit" : "commits"} behind. `}</span>}
    {value.state === "unknown" && <span>Current GitHub revision unavailable. {value.failure_reason} </span>}
    {ageText !== null && <span>Snapshot age {ageText}. </span>}
    {value.retryable && <a className="underline" href="/">Retry indexing</a>}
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
    staleTime: pinned ? 15_000 : 0,
    refetchOnMount: "always",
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

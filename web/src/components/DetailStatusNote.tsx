import { useState } from "react";

/** For a saved detail request, callers supply the existing note with retry copy.
 *
 * docs/UX.md §12: a map opened before its job's Detail phase finished says
 * so, once, in plain words -- zooming in shows no classes or functions until
 * they land, and without a word that reads as a broken map. It goes away by
 * itself when the Detail phase lands. A Detail phase that failed says that
 * instead, until dismissed: the map itself is fine.
 *
 * Transient chrome over the map, which §3 otherwise keeps clear: it exists
 * only for the minutes between the handover and the job's end. */
export function DetailStatusNote({
  pending,
  failed,
  narrow,
  mapLeft = "env(safe-area-inset-left, 0px)",
  inline = false,
  pendingText = "Classes and functions are still being read. They appear at close zoom when ready.",
  failedText = "Classes and functions couldn't be read for this map.",
  retry,
}: {
  pending: boolean;
  failed: string | null;
  narrow: boolean;
  /** Phone shell: where the map starts on the left (§9: beside the side
   * sheet in landscape), the same edge the search pill floats from. */
  mapLeft?: string;
  inline?: boolean;
  pendingText?: string;
  failedText?: string;
  retry?(): void;
}) {
  const [dismissed, setDismissed] = useState(false);
  if (!pending && (failed == null || dismissed)) return null;
  // Phone: below the 48 px pill (12 px from the top safe inset), clear of the
  // 44 px control column on the right. Desktop: centred at the map's top.
  const position = narrow ? "" : "left-1/2 top-2.5 w-max max-w-[min(380px,max(200px,calc(100%-600px)))] -translate-x-1/2";
  const style = narrow
    ? {
        top: "calc(72px + env(safe-area-inset-top, 0px))",
        left: `calc(${mapLeft} + 12px)`,
        right: "calc(68px + env(safe-area-inset-right, 0px))",
      }
    : undefined;
  return (
    <div
      role="status"
      data-detail-status={pending ? "pending" : "failed"}
      style={inline ? undefined : style}
      className={`pointer-events-auto flex min-w-0 items-center gap-2.5 rounded-[12px] border border-[var(--rule)] bg-[var(--chrome2)] px-3 py-2 text-small text-[var(--on)] shadow-md ${inline ? "" : `absolute z-20 ${position}`}`}
    >
      {pending ? (
        <>
          <span aria-hidden className="relative h-4 w-4 flex-none rounded-full border-2 border-[var(--rule)]">
            <span className="tolmap-spin absolute -inset-[2px] rounded-full border-2 border-transparent border-t-[var(--accent)]" />
          </span>
          <span>{pendingText}</span>
        </>
      ) : (
        <>
          <span className="min-w-0">{failedText}</span>
          <button
            type="button"
            onClick={retry ?? (() => setDismissed(true))}
            aria-label={retry ? "Retry" : "Dismiss"}
            className={`-my-2 -mr-2 inline-flex h-11 flex-none items-center justify-center rounded-[10px] text-[var(--dim)] hover:bg-[color-mix(in_srgb,var(--on)_8%,transparent)] ${retry ? "min-w-11 px-2" : "w-11"}`}
          >
            {retry ? "Retry" : "×"}
          </button>
        </>
      )}
    </div>
  );
}

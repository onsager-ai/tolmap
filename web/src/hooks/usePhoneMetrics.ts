import { useLayoutEffect, useState, type RefObject } from "react";
import type { LayoutProfile } from "@/map/layoutProfile";
import type { PhoneMetrics } from "@/map/phoneShell";

// docs/UX.md §3.1: the phone shell's heights come from the VISIBLE viewport
// (§9: and every profile's chrome clears the safe-area insets on all four
// sides, so all four are measured here)
// (window.visualViewport) and the real safe-area insets, never from `vh`.
// env(safe-area-inset-*) has no JS API, so it is read the one way the
// platform allows: a throwaway element sized by it.

function readInset(side: "top" | "bottom" | "left" | "right"): number {
  const probe = document.createElement("div");
  probe.style.cssText = `position:fixed;left:0;top:0;width:1px;visibility:hidden;pointer-events:none;height:env(safe-area-inset-${side},0px)`;
  document.body.appendChild(probe);
  const h = probe.offsetHeight;
  probe.remove();
  return h;
}

function measure(area?: HTMLElement | null): PhoneMetrics {
  const vv = window.visualViewport;
  const top = area?.getBoundingClientRect().top ?? 0;
  return {
    width: vv?.width ?? window.innerWidth,
    height: (vv?.height ?? window.innerHeight) - top,
    // The map opens below the shared header. Measure any remaining inset
    // once the box mounts, including when it moves over the header in fullscreen.
    safeTop: area ? Math.max(0, readInset("top") - top) : 0,
    safeBottom: readInset("bottom"),
    safeLeft: readInset("left"),
    safeRight: readInset("right"),
  };
}

function same(a: PhoneMetrics, b: PhoneMetrics) {
  return a.width === b.width && a.height === b.height && a.safeTop === b.safeTop && a.safeBottom === b.safeBottom && a.safeLeft === b.safeLeft && a.safeRight === b.safeRight;
}

/** Measure the visible map box and its remaining safe area once it mounts. */
export function usePhoneMetrics(areaRef: RefObject<HTMLElement>, profile: LayoutProfile | null): PhoneMetrics {
  const [metrics, setMetrics] = useState<PhoneMetrics>(() => measure());
  useLayoutEffect(() => {
    const area = profile ? areaRef.current : null;
    const update = () => {
      const next = measure(area);
      setMetrics((prev) => (same(prev, next) ? prev : next));
    };
    const observer = new ResizeObserver(update);
    if (area) observer.observe(area);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    update();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [areaRef, profile]);
  return metrics;
}

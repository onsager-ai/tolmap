import { useLayoutEffect, useState, type RefObject } from "react";
import type { LayoutProfile } from "@/map/layoutProfile";
import type { PhoneMetrics } from "@/map/phoneShell";

// docs/UX.md §3.1: the phone shell's heights come from the VISIBLE viewport
// (§9: and every profile's chrome clears the safe-area insets on all four
// sides, so all four are measured here)
// (window.visualViewport) and the real safe-area insets, never from `vh`.
// env(safe-area-inset-*) has no JS API, so it is read the one way the
// platform allows: a throwaway element sized by it.

function measure(area?: HTMLElement | null): PhoneMetrics {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;" +
    "padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) " +
    "env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)";
  document.body.appendChild(probe);
  const { paddingTop, paddingRight, paddingBottom, paddingLeft } = getComputedStyle(probe);
  const vv = window.visualViewport;
  const top = area?.getBoundingClientRect().top ?? 0;
  probe.remove();
  return {
    width: vv?.width ?? window.innerWidth,
    height: (vv?.height ?? window.innerHeight) - top,
    // The map opens below the shared header. Measure any remaining inset
    // once the box mounts, including when it moves over the header in fullscreen.
    safeTop: area ? Math.max(0, parseFloat(paddingTop) - top) : 0,
    safeBottom: parseFloat(paddingBottom),
    safeLeft: parseFloat(paddingLeft),
    safeRight: parseFloat(paddingRight),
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
    if (area) {
      observer.observe(area);
      update();
    }
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [areaRef, profile]);
  return metrics;
}

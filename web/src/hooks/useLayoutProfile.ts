import { useSyncExternalStore } from "react";
import { layoutProfile, type LayoutProfile } from "@/map/layoutProfile";

// docs/UX.md §9: the layout follows the available box -- the layout
// viewport's width AND height (map/layoutProfile.ts has the rules and why).
// This replaces useIsNarrow's single `(max-width: 820px)` query, which was
// width alone. innerWidth/innerHeight, not visualViewport: the on-screen
// keyboard and pinch zoom shrink the visual viewport, and neither should
// swap the page's layout under a person typing in search.

function readProfile(): LayoutProfile {
  return typeof window === "undefined" ? "desktop" : layoutProfile(window.innerWidth, window.innerHeight);
}

let current = readProfile();
const listeners = new Set<() => void>();

function updateProfile() {
  const next = readProfile();
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", updateProfile);
  window.addEventListener("orientationchange", updateProfile);
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function getSnapshot(): LayoutProfile {
  return current;
}

export function useLayoutProfile(): LayoutProfile {
  return useSyncExternalStore(subscribe, getSnapshot, () => "desktop");
}

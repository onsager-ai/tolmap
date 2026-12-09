type Drag = {
  source: "pointer" | "touch";
  id: number;
  startY: number;
  threshold: number;
  lastY: number;
  lastAt: number;
  velocity: number;
  moved: boolean;
};

const backgroundLocks = new WeakMap<HTMLElement, { count: number; overflowY: string; top: number }>();

export function lockModalSheetBackground() {
  const scrollers = [document.documentElement, document.querySelector<HTMLElement>("[data-ui-shell] > main")]
    .filter(element => element !== null);
  for (const element of scrollers) {
    const lock = backgroundLocks.get(element);
    if (lock) lock.count++;
    else {
      backgroundLocks.set(element, { count: 1, overflowY: element.style.overflowY, top: element.scrollTop });
      element.style.overflowY = "hidden";
    }
  }
  return () => {
    for (const element of scrollers) {
      const lock = backgroundLocks.get(element)!;
      if (--lock.count > 0) continue;
      backgroundLocks.delete(element);
      element.style.overflowY = lock.overflowY;
      element.scrollTo({ top: lock.top, behavior: "instant" });
    }
  };
}

function suppressReleaseClick() {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const timer = window.setTimeout(clear, 400);
  function clear() {
    window.clearTimeout(timer);
    controller.abort();
  }
  // Dismissal can remove the dialog before the browser dispatches the click.
  window.addEventListener("click", event => {
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    clear();
  }, options);
  window.addEventListener("pointerdown", clear, options);
  window.addEventListener("touchstart", clear, options);
}

export function bindModalSheetGestures(panel: HTMLElement, {
  scrollBodySelector,
  onClose,
  canDrag,
  active = () => true,
  scrim,
}: {
  scrollBodySelector: string;
  onClose: () => void;
  canDrag: () => boolean;
  active?: () => boolean;
  scrim?: HTMLElement;
}) {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const scrollOptions = { ...options, passive: false };
  let drag: Drag | undefined;
  let touchPan: { id: number; lastY: number } | undefined;
  let snapTimer: number | undefined;

  function resetPosition() {
    window.clearTimeout(snapTimer);
    panel.style.transform = "";
    panel.style.transition = "";
  }

  function scrollBody(target: EventTarget | null) {
    return target instanceof Element ? target.closest<HTMLElement>(scrollBodySelector) : null;
  }

  function blockScroll(event: Event, dy: number) {
    const body = scrollBody(event.target);
    if (!body || (dy < 0 && body.scrollTop <= 0) ||
        (dy > 0 && body.scrollHeight - body.clientHeight - body.scrollTop <= 1)) {
      event.preventDefault();
    }
  }

  function start(source: Drag["source"], id: number, y: number, at: number, target: EventTarget | null) {
    if (!active() || !canDrag() || !(target instanceof Element)) return;
    const body = scrollBody(target);
    const handle = target.closest("[data-ui-sheet-handle]");
    const header = target.closest("[data-ui-sheet-header]");
    const control = target.closest("button, input, a, select, textarea, summary");
    if (body ? body.scrollTop > 0 : !handle && (!header || control)) return;

    resetPosition();
    const threshold = Math.min(132, Math.max(56, panel.getBoundingClientRect().height * 0.4));
    drag = { source, id, startY: y, threshold, lastY: y, lastAt: at, velocity: 0, moved: false };
  }

  function move(source: Drag["source"], id: number, y: number, at: number) {
    if (drag?.source !== source || drag.id !== id || !active() || !canDrag()) return false;
    const dy = y - drag.startY;
    if (y !== drag.lastY) {
      drag.velocity = (y - drag.lastY) / Math.max(1, at - drag.lastAt);
      drag.lastY = y;
      drag.lastAt = at;
    }
    if (!drag.moved && dy < 4) return false;
    drag.moved = true;
    panel.style.transition = "none";
    panel.style.transform = `translateY(${Math.max(0, dy)}px)`;
    return true;
  }

  function finish(source: Drag["source"], id: number, y: number | null, at: number) {
    if (drag?.source !== source || drag.id !== id) return;
    const released = drag;
    drag = undefined;
    if (!released.moved) return;

    if (y !== null) {
      suppressReleaseClick();
      const dy = y - released.startY;
      const elapsed = at - released.lastAt;
      const velocity = y === released.lastY
        ? (elapsed <= 80 ? released.velocity : 0)
        : (y - released.lastY) / Math.max(1, elapsed);
      if (active() && canDrag() && (dy >= released.threshold || (dy >= 40 && velocity >= 0.5))) {
        onClose();
        return;
      }
    }
    if (reducedMotion.matches) {
      resetPosition();
    } else {
      panel.style.transition = "transform 160ms ease-out";
      panel.style.transform = "translateY(0)";
      snapTimer = window.setTimeout(resetPosition, 180);
    }
  }

  panel.addEventListener("pointerdown", event => {
    if (!drag && !touchPan && event.isPrimary && event.button === 0) {
      start("pointer", event.pointerId, event.clientY, event.timeStamp, event.target);
    }
  }, options);
  window.addEventListener("pointermove", event => {
    if (event.pointerType === "mouse" && event.buttons === 0) {
      finish("pointer", event.pointerId, null, event.timeStamp);
      return;
    }
    if (move("pointer", event.pointerId, event.clientY, event.timeStamp) && event.isTrusted &&
        !panel.hasPointerCapture(event.pointerId)) {
      panel.setPointerCapture(event.pointerId);
    }
  }, options);
  window.addEventListener("pointerup", event => finish("pointer", event.pointerId, event.clientY, event.timeStamp), options);
  window.addEventListener("pointercancel", event => finish("pointer", event.pointerId, null, event.timeStamp), options);
  panel.addEventListener("lostpointercapture", event => finish("pointer", event.pointerId, null, event.timeStamp), options);

  function startTouch(event: TouchEvent) {
    if (!active() || touchPan || event.touches.length !== 1) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    touchPan = { id: touch.identifier, lastY: touch.clientY };
    // One finger can send both event types. Touch Events keep tracking it
    // even if native list scrolling cancels its pointer.
    if (drag?.source === "pointer") drag = undefined;
    if (event.currentTarget === panel) {
      start("touch", touch.identifier, touch.clientY, event.timeStamp, event.target);
    }
  }

  function moveTouch(event: TouchEvent) {
    if (!active()) return;
    const pan = touchPan;
    const touch = pan && Array.from(event.changedTouches).find(touch => touch.identifier === pan.id);
    const dy = touch && pan ? pan.lastY - touch.clientY : 0;
    if (touch && pan) pan.lastY = touch.clientY;
    if (touch && move("touch", touch.identifier, touch.clientY, event.timeStamp)) event.preventDefault();
    else blockScroll(event, dy);
  }

  function endTouch(event: TouchEvent) {
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === touchPan?.id);
    if (!touch) return;
    touchPan = undefined;
    finish("touch", touch.identifier, event.type === "touchcancel" ? null : touch.clientY, event.timeStamp);
  }

  for (const surface of scrim ? [panel, scrim] : [panel]) {
    surface.addEventListener("touchstart", startTouch, options);
    surface.addEventListener("touchmove", moveTouch, scrollOptions);
    surface.addEventListener("touchend", endTouch, options);
    surface.addEventListener("touchcancel", endTouch, options);
    surface.addEventListener("wheel", event => {
      if (active()) blockScroll(event, event.deltaY);
    }, scrollOptions);
  }
  panel.addEventListener("transitionend", event => {
    if (event.target === panel && event.propertyName === "transform" && !drag) resetPosition();
  }, options);

  return () => {
    listeners.abort();
    resetPosition();
  };
}

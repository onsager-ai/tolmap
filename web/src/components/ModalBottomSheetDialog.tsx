import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from "react";

type SheetProps = Omit<ComponentPropsWithoutRef<"dialog">, "onClose"> & {
  pending: boolean;
  onClose: () => void;
};

type Drag = {
  source: "pointer" | "touch";
  id: number;
  startY: number;
  threshold: number;
  moved: boolean;
};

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

export function ModalBottomSheetDialog({ children, pending, onClose, ...props }: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const current = useRef({ pending, onClose });
  useLayoutEffect(() => {
    current.current = { pending, onClose };
  }, [pending, onClose]);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const mobile = window.matchMedia("(max-width: 639px)");
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const scrollers = [document.documentElement, document.querySelector<HTMLElement>("[data-ui-shell] > main")];
    const saved = scrollers.flatMap(element => element
      ? [{ element, overflowY: element.style.overflowY, top: element.scrollTop }]
      : []);
    for (const { element } of saved) element.style.overflowY = "hidden";
    dialog.showModal();

    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let drag: Drag | undefined;
    let touchPan: { id: number; lastY: number } | undefined;
    let snapTimer: number | undefined;

    function resetPosition() {
      window.clearTimeout(snapTimer);
      dialog.style.transform = "";
      dialog.style.transition = "";
    }

    function scrollBody(target: EventTarget | null) {
      return target instanceof Element ? target.closest<HTMLElement>(".offered-repositories") : null;
    }

    function blockScroll(event: Event, dy: number) {
      const body = scrollBody(event.target);
      if (!body || (dy < 0 && body.scrollTop <= 0) ||
          (dy > 0 && body.scrollHeight - body.clientHeight - body.scrollTop <= 1)) {
        event.preventDefault();
      }
    }

    function start(source: Drag["source"], id: number, y: number, target: EventTarget | null) {
      if (!mobile.matches || current.current.pending || !(target instanceof Element)) return;
      const body = scrollBody(target);
      const handle = target.closest("[data-ui-sheet-handle]");
      const header = target.closest("[data-ui-sheet-header]");
      const control = target.closest("button, input, a");
      if (body ? body.scrollTop > 0 : !handle && (!header || control)) return;

      resetPosition();
      const threshold = Math.min(132, Math.max(56, Math.round(dialog.getBoundingClientRect().height * 0.4)));
      drag = { source, id, startY: y, threshold, moved: false };
    }

    function move(source: Drag["source"], id: number, y: number) {
      if (drag?.source !== source || drag.id !== id || !mobile.matches || current.current.pending) return false;
      const dy = y - drag.startY;
      if (!drag.moved && dy < 4) return false;
      drag.moved = true;
      dialog.style.transition = "none";
      dialog.style.transform = `translateY(${Math.max(0, dy)}px)`;
      return true;
    }

    function finish(source: Drag["source"], id: number, y: number | null) {
      if (drag?.source !== source || drag.id !== id) return;
      const released = drag;
      drag = undefined;
      if (!released.moved) return;

      if (y !== null) {
        suppressReleaseClick();
        if (mobile.matches && !current.current.pending && y - released.startY >= released.threshold) {
          current.current.onClose();
          return;
        }
      }
      if (reducedMotion.matches) {
        resetPosition();
      } else {
        dialog.style.transition = "transform 160ms ease-out";
        dialog.style.transform = "translateY(0)";
        snapTimer = window.setTimeout(resetPosition, 180);
      }
    }

    dialog.addEventListener("pointerdown", event => {
      if (!drag && event.isPrimary && event.button === 0) {
        start("pointer", event.pointerId, event.clientY, event.target);
      }
    }, options);
    dialog.addEventListener("pointermove", event => {
      if (move("pointer", event.pointerId, event.clientY) && event.isTrusted &&
          !dialog.hasPointerCapture(event.pointerId)) {
        dialog.setPointerCapture(event.pointerId);
      }
    }, options);
    dialog.addEventListener("pointerup", event => finish("pointer", event.pointerId, event.clientY), options);
    dialog.addEventListener("pointercancel", event => finish("pointer", event.pointerId, null), options);

    dialog.addEventListener("touchstart", event => {
      if (!mobile.matches || touchPan || event.touches.length !== 1) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      // Browsers can deliver both event types for one finger. Touch Events
      // track that finger even if native list scrolling cancels its pointer.
      if (drag?.source === "pointer") drag = undefined;
      touchPan = { id: touch.identifier, lastY: touch.clientY };
      start("touch", touch.identifier, touch.clientY, event.target);
    }, options);
    dialog.addEventListener("touchmove", event => {
      if (!mobile.matches || !touchPan) return;
      const touch = Array.from(event.changedTouches).find(touch => touch.identifier === touchPan?.id);
      if (!touch) return;
      const dy = touchPan.lastY - touch.clientY;
      touchPan.lastY = touch.clientY;
      if (move("touch", touch.identifier, touch.clientY)) event.preventDefault();
      else blockScroll(event, dy);
    }, { ...options, passive: false });

    function endTouch(event: TouchEvent) {
      const touch = Array.from(event.changedTouches).find(touch => touch.identifier === touchPan?.id);
      if (!touch) return;
      touchPan = undefined;
      finish("touch", touch.identifier, event.type === "touchcancel" ? null : touch.clientY);
    }

    dialog.addEventListener("touchend", endTouch, options);
    dialog.addEventListener("touchcancel", endTouch, options);
    dialog.addEventListener("wheel", event => {
      if (mobile.matches) blockScroll(event, event.deltaY);
    }, { ...options, passive: false });
    dialog.addEventListener("transitionend", event => {
      if (event.target === dialog && event.propertyName === "transform" && !drag) resetPosition();
    }, options);

    return () => {
      listeners.abort();
      resetPosition();
      dialog.close();
      for (const { element, overflowY, top } of saved) {
        element.style.overflowY = overflowY;
        element.scrollTo({ top, behavior: "instant" });
      }
    };
  }, []);

  return <dialog {...props} ref={ref} className="add-repository-dialog"
    onCancel={event => {
      event.preventDefault();
      if (!pending) onClose();
    }}
    onClose={event => {
      if (!event.currentTarget.open) onClose();
    }}
    onClick={event => {
      if (pending || event.target !== event.currentTarget) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
    }}>
    <div data-ui-sheet-handle className="add-repository-handle" aria-hidden="true"><span /></div>
    {children}
  </dialog>;
}

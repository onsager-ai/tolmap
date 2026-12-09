import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from "react";
import { bindModalSheetGestures, lockModalSheetBackground } from "./modalSheetInteractions";

type SheetProps = Omit<ComponentPropsWithoutRef<"dialog">, "onClose"> & {
  pending: boolean;
  onClose: () => void;
};

export function ModalBottomSheetDialog({ children, pending, onClose, ...props }: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const current = useRef({ pending, onClose });
  useLayoutEffect(() => {
    current.current = { pending, onClose };
  }, [pending, onClose]);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const mobile = window.matchMedia("(max-width: 639px)");
    const unlock = lockModalSheetBackground();
    dialog.showModal();
    const unbind = bindModalSheetGestures(dialog, {
      scrollBodySelector: ".offered-repositories",
      active: () => mobile.matches,
      canDrag: () => !current.current.pending,
      onClose: () => current.current.onClose(),
    });

    return () => {
      unbind();
      dialog.close();
      unlock();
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

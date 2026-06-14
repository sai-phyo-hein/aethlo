import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react";

export interface ContextMenuState {
  x: number;
  y: number;
  sessionId: string;
}

interface SessionContextMenuProps {
  menu: ContextMenuState | null;
  onDelete: (id: string) => void;
  onClose: () => void;
}

// Portal-rendered so the parent's overflow-y-auto never clips the menu, and so
// it can sit above everything at the cursor. position: fixed + viewport clamp
// keeps it on screen when right-clicked near an edge.
export const SessionContextMenu = ({
  menu,
  onDelete,
  onClose,
}: SessionContextMenuProps) => {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);

  // Close on outside mousedown, Escape, or any scroll/resize (the cursor
  // position is then stale). One effect, keyed on the menu being open.
  useEffect(() => {
    if (!menu) return;
    const handlePointerDown = (e: globalThis.MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("resize", onClose);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const MENU_W = 128;
  const MENU_H = 40;
  const left = Math.min(menu.x, window.innerWidth - MENU_W - 8);
  const top = Math.min(menu.y, window.innerHeight - MENU_H - 8);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      style={{ left, top }}
      className="fixed z-50 min-w-[8rem] rounded-md border border-zinc-200 bg-white py-1 shadow-md dark:border-zinc-700 dark:bg-zinc-800"
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => onDelete(menu.sessionId)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950"
      >
        <Trash2 className="h-4 w-4" />
        <span>{t("sidebar.delete")}</span>
      </button>
    </div>,
    document.body
  );
};

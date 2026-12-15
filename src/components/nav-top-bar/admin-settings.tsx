import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, Settings, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ManageUsersDialog } from "@/components/manage-users";
import { ProjectBackupsDialog } from "@/components/project-backups";

/**
 * Admin-only settings menu at the far right of the top bar. Same look and
 * behaviour as the LanguageSwitcher dropdown. Render it only for admins
 * (NavTopBar checks useAuthUser().isAdmin); the backend checks again.
 */
export const AdminSettings = () => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [manageUsers, setManageUsers] = useState(false);
  const [backups, setBackups] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  // Close the dropdown when clicking outside it
  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  return (
    <div className="relative" ref={wrapperRef}>
      <Button
        onClick={() => setOpen((v) => !v)}
        size="icon"
        variant="ghost"
        aria-label={t("admin.settings")}
        title={t("admin.settings")}
        aria-expanded={open}
        className="h-9 w-9 hover:bg-zinc-100 text-zinc-600 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        <Settings className="h-4 w-4" />
      </Button>

      {open && (
        <div className="absolute right-0 mt-2 w-44 rounded-lg border border-zinc-200 bg-white shadow-lg z-50 dark:bg-zinc-900 dark:border-zinc-700 overflow-hidden">
          <button
            onClick={() => {
              setOpen(false);
              setManageUsers(true);
            }}
            className="flex items-center gap-2 w-full px-3 py-2 text-sm text-left transition-colors text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <Users className="h-4 w-4" />
            <span className="flex-1">{t("admin.manageUsers")}</span>
          </button>
          <button
            onClick={() => {
              setOpen(false);
              setBackups(true);
            }}
            className="flex items-center gap-2 w-full px-3 py-2 text-sm text-left transition-colors text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <Archive className="h-4 w-4" />
            <span className="flex-1">{t("backups.menu")}</span>
          </button>
        </div>
      )}

      {manageUsers && <ManageUsersDialog onClose={() => setManageUsers(false)} />}
      {backups && <ProjectBackupsDialog onClose={() => setBackups(false)} />}
    </div>
  );
};

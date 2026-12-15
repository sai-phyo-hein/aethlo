import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { SessionItem } from "./session-item";
import { NewChatButton } from "./new-chat-button";
import { SessionContextMenu, ContextMenuState } from "./session-context-menu";
import { useChatStore } from "@/store/useChatStore";

interface SessionBarProps {
  isCollapsed: boolean;
  onToggleCollapse: () => void;
  /** Phones: a thinner folded rail (the open list keeps its width). */
  compact?: boolean;
}

export const SessionBar = ({ isCollapsed, onToggleCollapse, compact = false }: SessionBarProps) => {
  const { t } = useTranslation();
  const sessions = useChatStore((s) => s.sessions);
  const currentSessionId = useChatStore((s) => s.currentSessionId);
  const selectSession = useChatStore((s) => s.selectSession);
  const refreshSessions = useChatStore((s) => s.refreshSessions);
  const deleteSession = useChatStore((s) => s.deleteSession);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  // Load the past sessions (from DynamoDB) once on mount.
  useEffect(() => {
    refreshSessions();
  }, [refreshSessions]);

  return (
    <aside
      className={`flex flex-col h-full transition-all duration-300 ease-in-out overflow-hidden bg-zinc-50 border-r border-zinc-200 dark:bg-zinc-900 dark:border-zinc-800 ${
        isCollapsed ? (compact ? "w-10" : "w-16") : "w-64"
      }`}
    >
      {/* Header with toggle button */}
      <div className={`flex flex-row items-center flex-shrink-0 ${compact && isCollapsed ? "justify-center px-1 py-3" : "justify-between p-3"} border-zinc-200 dark:border-zinc-800`}>
        {!isCollapsed && (
          <h3 className="text-sm font-medium text-zinc-600 dark:text-zinc-400">
            <span className="whitespace-nowrap">{t("sidebar.chats")}</span>
          </h3>
        )}
        <Button
          onClick={onToggleCollapse}
          size="icon"
          variant="ghost"
          className="h-8 w-8 rounded-md hover:bg-zinc-200 text-zinc-600 dark:hover:bg-zinc-800 dark:text-zinc-400"
          aria-label={isCollapsed ? t("sidebar.expand") : t("sidebar.collapse")}
          title={isCollapsed ? t("sidebar.expand") : t("sidebar.collapse")}
        >
          {isCollapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
        </Button>
      </div>

      {/* New Chat Button */}
      {!isCollapsed && <NewChatButton />}

      {/* Sessions list */}
      {!isCollapsed && (
        <div className="flex flex-col flex-1 overflow-y-auto px-2 py-2 gap-1 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-zinc-300/60 dark:[&::-webkit-scrollbar-thumb]:bg-zinc-700/60 hover:[&::-webkit-scrollbar-thumb]:bg-zinc-400/70 dark:hover:[&::-webkit-scrollbar-thumb]:bg-zinc-600/70">
          {sessions.map((session) => (
            <SessionItem
              key={session.id}
              session={session}
              isSelected={currentSessionId === session.id}
              onSelect={selectSession}
              onContextMenu={(e, target) => {
                e.preventDefault();
                setCtxMenu({ x: e.clientX, y: e.clientY, sessionId: target.id });
              }}
            />
          ))}
        </div>
      )}

      <SessionContextMenu
        menu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        onDelete={(id) => {
          void deleteSession(id);
          setCtxMenu(null);
        }}
      />
    </aside>
  );
};

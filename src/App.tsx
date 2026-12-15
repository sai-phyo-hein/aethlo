import { NavTopBar } from "./components/nav-top-bar";
import { SessionBar } from "./components/session-bar";
import { ChatInterface } from "./components/chat-section";
import { PlanPanel } from "./components/plan-panel";
import { useChatStore } from "./store/useChatStore";
import { useMediaQuery, MOBILE_QUERY } from "./hooks/useMediaQuery";
import { useState } from "react";
import "./App.css";

function App() {
  const isMobile = useMediaQuery(MOBILE_QUERY);
  // Phones start with the chat list folded away.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(isMobile);
  const currentSessionId = useChatStore((s) => s.currentSessionId);

  // On a phone the open chat list lies over the chat: fold it away once a
  // chat is picked or started, and when the screen turns narrow (adjusted
  // during render, React's pattern for state that follows other values).
  const foldKey = `${isMobile}|${currentSessionId}`;
  const [lastFoldKey, setLastFoldKey] = useState(foldKey);
  if (foldKey !== lastFoldKey) {
    setLastFoldKey(foldKey);
    if (isMobile) setSidebarCollapsed(true);
  }

  const sidebar = (
    <SessionBar
      isCollapsed={sidebarCollapsed}
      onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
      compact={isMobile}
    />
  );

  return (
    <div className="app-container bg-white dark:bg-zinc-900">
      <NavTopBar />
      <div className="app-layout relative">
        {isMobile ? (
          // The folded rail keeps its place; opened, the list overlays the chat.
          <div className="relative h-full w-10 shrink-0">
            <div className={`absolute inset-y-0 left-0 z-40 ${sidebarCollapsed ? "" : "shadow-2xl"}`}>{sidebar}</div>
          </div>
        ) : (
          sidebar
        )}
        {isMobile && !sidebarCollapsed && (
          <div className="absolute inset-0 z-30 bg-black/40" onClick={() => setSidebarCollapsed(true)} aria-hidden="true" />
        )}
        <main className="main-content bg-white dark:bg-zinc-900">
          {/* Chat on the left, Plan mode's plan panel on the right. */}
          <div className="flex h-full min-h-0">
            <div className="flex min-w-0 flex-1 flex-col">
              <ChatInterface />
            </div>
            <PlanPanel />
          </div>
        </main>
      </div>
    </div>
  );
}

export default App;

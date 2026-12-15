import { NavTopBar } from "./components/nav-top-bar";
import { SessionBar } from "./components/session-bar";
import { ChatInterface } from "./components/chat-section";
import { PlanPanel } from "./components/plan-panel";
import { useState } from "react";
import "./App.css";

function App() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  return (
    <div className="app-container bg-white dark:bg-zinc-900">
      <NavTopBar />
      <div className="app-layout">
        <SessionBar 
          isCollapsed={sidebarCollapsed} 
          onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
        />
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

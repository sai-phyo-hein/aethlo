import { NavTopBar } from "./components/nav-top-bar";
import { SessionBar } from "./components/session-bar";
import { ChatInterface } from "./components/chat-section";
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
          <ChatInterface />
        </main>
      </div>
    </div>
  );
}

export default App;

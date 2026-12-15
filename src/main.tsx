import React from "react";
import ReactDOM from "react-dom/client";
import { Amplify } from "aws-amplify";
import App from "./App.tsx";
import "./index.css";
import "./i18n";
import { ThemeProvider } from "./contexts/ThemeContext";
import { AuthGate } from "./components/sign-in/auth-gate";
import { useChatStore } from "./store/useChatStore";
import { followKeyboard } from "./lib/keyboard-viewport";

// Phones: keep the chat input above the on-screen keyboard.
followKeyboard();

// The Cognito user pool made from the CLI (manual.md). Set both in .env.local
// (and in the Amplify Hosting environment variables for builds).
Amplify.configure({
  Auth: {
    Cognito: {
      userPoolId: import.meta.env.VITE_USER_POOL_ID,
      userPoolClientId: import.meta.env.VITE_USER_POOL_CLIENT_ID,
      loginWith: { email: true },
    },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider>
      {/* Clear the previous user's chats from memory when they sign out. */}
      <AuthGate onSignedOut={() => useChatStore.getState().resetForSignOut()}>
        <App />
      </AuthGate>
    </ThemeProvider>
  </React.StrictMode>
);

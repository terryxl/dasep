import { useState } from "react";
import Layout from "./pages/Layout";
import Home from "./pages/Home";
import Chat from "./pages/Chat";
import Settings from "./pages/Settings";

export default function App() {
  const [page, setPage] = useState<"home" | "settings" | "chat">("home");
  const [session, setSession] = useState<string | null>(null);

  const openChat = (title?: string) => {
    setSession(title ?? null);
    setPage("chat");
  };

  const openHome = () => setPage("home");

  if (page === "settings") {
    return <Settings onBack={() => setPage("home")} />;
  }
  return (
    <Layout
      onOpenSettings={() => setPage("settings")}
      onOpenChat={openChat}
      onOpenHome={openHome}
    >
      {page === "chat" ? <Chat session={session} /> : <Home />}
    </Layout>
  );
}
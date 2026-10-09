import { useState } from "react";
import Layout from "./pages/Layout";
import Home from "./pages/Home";
import Chat from "./pages/Chat";
import SettingsModal from "./components/setting/SettingsModal";

export default function App() {
  const [page, setPage] = useState<"home" | "chat">("home");
  const [session, setSession] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const openChat = (title?: string) => {
    setSession(title ?? null);
    setPage("chat");
  };

  const openHome = () => setPage("home");

  return (
    <>
      <Layout
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenChat={openChat}
        onOpenHome={openHome}
      >
        {page === "chat" ? <Chat session={session} /> : <Home />}
      </Layout>
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
    </>
  );
}

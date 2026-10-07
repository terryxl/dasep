import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/**
 * DASE Desktop 空壳首页。
 * 纯前端模式（pnpm dev:web）下 invoke 会失败并提示，这是预期行为；
 * 完整运行（pnpm dev）时由 Tauri 后端返回 greet 结果。
 */
function App() {
  const [name, setName] = useState("DASE");
  const [greeting, setGreeting] = useState("正在连接 Tauri 后端…");

  useEffect(() => {
    invoke<string>("greet", { name })
      .then(setGreeting)
      .catch(() =>
        setGreeting("未检测到 Tauri 运行时（当前为纯前端预览，运行 pnpm dev 后由 Rust 后端应答）"),
      );
  }, [name]);

  return (
    <main className="shell">
      <h1>DASE Desktop</h1>
      <p className="subtitle">UI 空壳已就绪 · React 19 + Vite + TypeScript</p>
      <div className="panel">
        <label htmlFor="name">称呼</label>
        <input id="name" value={name} onChange={(e) => setName(e.target.value)} />
        <p className="greet">{greeting}</p>
      </div>
    </main>
  );
}

export default App;

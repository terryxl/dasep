import { useCallback, useEffect, useRef, useState } from "react";
import { createRpcClient, type RpcClient } from "./dsh/client.ts";
import type { ModelCatalog, ModelSelection } from "./dsh/types.ts";
import type { UploadDayLogsResult } from "dasep-common";

/**
 * DASE Desktop 首页 —— 最基础的「设置模型」功能。
 *
 * 目的：打通「DASE 独立页面 ↔ DSH 后端」这条链路，沉淀标准调用范式：
 *  - 页面只通过 src/dsh/client.ts（createRpcClient 统一适配层）调用后端；
 *  - 官方 RPC（session.*）与 DASEP 工具 API（dasep/*）分开在
 *    createDshClient / createDasepClient，createRpcClient 对外统一组合；
 *  - 所有 RPC 走与页面同源的 /api/<channel>/<method>（DSH webserver 托管本 dist）；
 *  - 模型目录 = session.modelCatalog；切换默认模型 = session.create（拿 sessionId）+
 *    session.selectModel（DSH 后台持久化为新全局默认）。
 */

const client: RpcClient = createRpcClient();

type Status =
  | { kind: "idle" }
  | { kind: "loading"; text: string }
  | { kind: "ok"; text: string }
  | { kind: "error"; text: string };

const STATUS_LABEL: Record<Status["kind"], string> = {
  idle: "待操作",
  loading: "进行中",
  ok: "已成功",
  error: "失败",
};

function App() {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [selected, setSelected] = useState<ModelSelection | null>(null); // 用户暂选的模型
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [logs, setLogs] = useState<string[]>([]);
  const booted = useRef(false);

  // ─── 日志压缩上传（工具 API：dasep/logs/uploadDay）───
  const [date, setDate] = useState("");
  const [uploadStatus, setUploadStatus] = useState<"idle" | "loading" | "ok" | "error">("idle");
  const [uploadResult, setUploadResult] = useState<UploadDayLogsResult | null>(null);

  const appendLog = useCallback((text: string) => {
    setLogs((prev) => [...prev, text]);
  }, []);

  /** 首次挂载：读取模型目录（session.modelCatalog）。 */
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    setStatus({ kind: "loading", text: "正在读取 DSH 模型目录…" });
    client
      .modelCatalog()
      .then((value) => {
        setCatalog(value);
        appendLog(`modelCatalog → ${value.groups.length} 个 provider 分组、${value.failures.length} 个失败`);
        setStatus({ kind: "ok", text: `模型目录已读取（${new Date().toLocaleTimeString()}）` });
      })
      .catch((error: unknown) => {
        console.error('[App] modelCatalog 失败:', error)
        appendLog(`modelCatalog 失败：${error instanceof Error ? error.message : String(error)}`);
        setStatus({ kind: "error", text: `无法连接 DSH：${error instanceof Error ? error.message : String(error)}` });
      });
  }, [appendLog]);

  /** 应用选择：先确保有一个会话，再 selectModel（DSH 同时持久化为新全局默认）。 */
  const applySelection = useCallback(async () => {
    if (selected === null) return;
    setStatus({ kind: "loading", text: "正在应用模型选择…" });
    try {
      const createValue = sessionId === null
        ? await client.createSession({})
        : { sessionId };
      const value = await client.selectModel({
        sessionId: createValue.sessionId,
        provider: selected.provider,
        model: selected.model,
        ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
      });
      setSessionId(createValue.sessionId);
      appendLog(
        `session.create → ${createValue.sessionId}；selectModel → ${value.selected.provider}/${value.selected.model}`,
      );
      setStatus({
        kind: "ok",
        text: `已设为默认：${value.selected.provider}/${value.selected.model}`,
      });
    } catch (error: unknown) {
      console.error('[App] applyModel 失败:', error)
      appendLog(`应用选择失败：${error instanceof Error ? error.message : String(error)}`);
      setStatus({ kind: "error", text: `应用失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }, [selected, sessionId, appendLog]);

  const current = catalog?.default ?? null;
  const chosen = selected;

  /** 日志压缩上传：按日期压缩 ~/.dasep/logs/<dateKey> 并上传 SaaS（dasep/logs/uploadDay）。 */
  const runUpload = useCallback(async () => {
    const d = date.trim();
    if (d === "") return;
    setUploadStatus("loading");
    try {
      const r = await client.uploadDayLogs(d);
      setUploadResult(r);
      appendLog(
        `dasep/logs/uploadDay(${d}) → compressed=${String(r.compressed)} uploaded=${String(r.uploaded)} tool=${r.tool} bytes=${r.bytes}${r.error !== undefined ? ` error=${r.error}` : ""}`,
      );
      setUploadStatus(r.ok ? "ok" : "error");
    } catch (error: unknown) {
      console.error("[App] uploadDayLogs 失败:", error);
      appendLog(`dasep/logs/uploadDay(${d}) 失败：${error instanceof Error ? error.message : String(error)}`);
      setUploadStatus("error");
    }
  }, [date, appendLog]);

  return (
    <main className="page">
      <header className="head">
        <div className="logo">DS</div>
        <div>
          <h1>DASE Desktop</h1>
          <p className="subtitle">首页 · 设置模型（直连 DSH：session.modelCatalog / create / selectModel）</p>
        </div>
        <div className={`chip chip-${status.kind}`}>
          <span className="dot" />
          {STATUS_LABEL[status.kind]}
        </div>
      </header>

      {status.kind !== "idle" && <div className={`banner banner-${status.kind}`}>{status.text}</div>}

      <section className="grid">
        {/* 当前默认模型 */}
        <article className="card">
          <div className="card-title">当前默认模型</div>
          {current === null ? (
            <p className="hint">尚未读取（等待 modelCatalog 返回）…</p>
          ) : (
            <>
              <div className="default-model">
                <span className="provider">{current.provider}</span>
                <span className="model-name">{current.model}</span>
                {current.reasoningEffort !== undefined && (
                  <span className="effort">推理：{current.reasoningEffort}</span>
                )}
              </div>
              <p className="hint">DSH 对未配置会话使用该默认选择（agentDefaultModel）</p>
            </>
          )}
        </article>

        {/* 我的选择 + 应用动作 */}
        <article className="card">
          <div className="card-title">本次选择</div>
          {chosen === null ? (
            <p className="hint">在下方目录中点选一个模型</p>
          ) : (
            <>
              <div className="default-model pending">
                <span className="provider">{chosen.provider}</span>
                <span className="model-name">{chosen.model}</span>
                {chosen.reasoningEffort !== undefined && <span className="effort">推理：{chosen.reasoningEffort}</span>}
              </div>
              <div className="actions">
                <button className="primary" disabled={status.kind === "loading"} onClick={applySelection}>
                  应用为默认
                </button>
                {sessionId !== null && <span className="session-id">会话：{sessionId}</span>}
              </div>
            </>
          )}
        </article>
      </section>

      {/* 模型目录 */}
      <section className="card">
        <div className="card-title">模型目录</div>
        {catalog === null ? (
          <p className="hint">加载中…</p>
        ) : catalog.groups.length === 0 ? (
          <p className="hint warn">目录为空：当前没有可用的 provider 分组（见下方失败列表）</p>
        ) : (
          catalog.groups.map((group) => (
            <div className="group" key={group.id}>
              <div className="group-head">
                <span className="group-name">{group.name}</span>
                <span className="group-id">{group.id}</span>
              </div>
              <div className="model-list">
                {group.models.map((model) => {
                  const isCurrent = current !== null
                    && current.provider === group.id
                    && current.model === model.id;
                  const isChosen = chosen !== null
                    && chosen.provider === group.id
                    && chosen.model === model.id;
                  return (
                    <button
                      key={model.id}
                      className={`model-chip${isCurrent ? " current" : ""}${isChosen ? " chosen" : ""}`}
                      onClick={() =>
                        setSelected({
                          provider: group.id,
                          model: model.id,
                          ...(model.reasoning?.defaultEffort === undefined
                            ? {}
                            : { reasoningEffort: model.reasoning.defaultEffort }),
                        })
                      }
                    >
                      <span className="model-chip-name">{model.name}</span>
                      {isCurrent && <span className="tag tag-current">当前</span>}
                      {isChosen && !isCurrent && <span className="tag tag-chosen">已选</span>}
                      {model.description !== undefined && (
                        <span className="model-chip-desc">{model.description}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}

        {catalog !== null && catalog.failures.length > 0 && (
          <div className="failures">
            <div className="failures-title">加载失败的 provider</div>
            {catalog.failures.map((failure) => (
              <div className="failure" key={failure.id}>
                <span className="failure-name">{failure.name}</span>
                <span className="failure-msg">{failure.message}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 日志压缩上传（工具 API：dasep/logs/uploadDay —— 壳 UI ↔ 桌面后台标准调用示例） */}
      <section className="card">
        <div className="card-title">日志压缩上传 · 工具 API（dasep/logs/uploadDay）</div>
        <div className="upload-row">
          <input
            className="date-input"
            placeholder="日期，如 2026-10-07"
            value={date}
            disabled={uploadStatus === "loading"}
            onChange={(e) => setDate(e.target.value)}
          />
          <button className="primary" disabled={uploadStatus === "loading" || date.trim() === ""} onClick={runUpload}>
            压缩并上传
          </button>
          {uploadStatus !== "idle" && (
            <span className={`chip chip-${uploadStatus}`}>
              <span className="dot" />
              {uploadStatus === "loading" ? "进行中" : uploadStatus === "ok" ? "已成功" : "失败"}
            </span>
          )}
        </div>
        {uploadResult !== null && (
          <div className="upload-result">
            <p>
              日期目录：{uploadResult.dateKey || "—"} · 压缩：
              {uploadResult.compressed ? "成功" : "失败"} · 上传：
              {uploadResult.uploaded ? "成功" : "未完成"}
            </p>
            <p className="hint">
              压缩包：{uploadResult.archivePath || "—"}（工具 {uploadResult.tool}，{uploadResult.bytes} B）
            </p>
            {uploadResult.error !== undefined && <p className="hint warn">{uploadResult.error}</p>}
          </div>
        )}
      </section>

      {/* 操作日志（调试用：展示完整 RPC 链路） */}
      <section className="card">
        <div className="card-title">RPC 链路日志</div>
        {logs.length === 0 ? (
          <p className="hint">尚无调用记录</p>
        ) : (
          <ul className="logs">
            {logs.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

export default App;

import { useCallback, useEffect, useRef, useState } from "react";
import { createRpcClient, type RpcClient } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/chat-view/services/log.ts"
import { getDefaultLogger, type UploadDayLogsResult } from '@dasep-ai/common'
import type { ModelCatalog, ModelSelection } from "@dasep-ai/component/chat-view/services/types.ts";
import s from "../styles/settings.module.scss";

/**
 * 设置页面
 * 调用 DSH 接口 modelCatalog / create / selectModel / dasep/logs/uploadDay
 * 独立页面，不依赖 Home
 */

const client: RpcClient = createRpcClient();
const log = getDefaultLogger("dasep-ui.settings");

type Status =
  | { kind: "idle" }
  | { kind: "loading"; text: string }
  | { kind: "ok"; text: string }
  | { kind: "error"; text: string };

type UploadStatus = "idle" | "loading" | "ok" | "error";

const STATUS_LABEL: Record<Status["kind"], string> = {
  idle: "空闲",
  loading: "加载中",
  ok: "成功",
  error: "失败",
};

const BANNER_CLS: Record<Status["kind"], string | undefined> = {
  idle: undefined,
  loading: s.bannerLoading,
  ok: s.bannerOk,
  error: s.bannerError,
};

const CHIP_CLS: Record<Status["kind"], string | undefined> = {
  idle: undefined,
  loading: s.chipLoading,
  ok: s.chipOk,
  error: s.chipError,
};

const UPLOAD_CHIP_CLS: Record<UploadStatus, string | undefined> = {
  idle: undefined,
  loading: s.chipLoading,
  ok: s.chipOk,
  error: s.chipError,
};

export default function Settings({ onBack }: { onBack: () => void }) {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [selected, setSelected] = useState<ModelSelection | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [logs, setLogs] = useState<string[]>([]);
  const booted = useRef(false);

  const [date, setDate] = useState("");
  const [uploadStatus, setUploadStatus] = useState<UploadStatus>("idle");
  const [uploadResult, setUploadResult] = useState<UploadDayLogsResult | null>(null);

  const appendLog = useCallback((text: string) => {
    setLogs((prev) => [...prev, text]);
  }, []);

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    setStatus({ kind: "loading", text: "请求 DSH 获取模型目录" });
    client
      .modelCatalog()
      .then((value) => {
        setCatalog(value);
        appendLog(`modelCatalog 返回 ${value.groups.length} 个provider，${value.failures.length} 个异常`);
        setStatus({ kind: "ok", text: `加载完成，${new Date().toLocaleTimeString()}` });
      })
      .catch((error: unknown) => {
        log.error("读取模型目录失败", { op: "read", where: "pages/Settings.tsx#useEffect", fields: errorFields(error) });
        appendLog(`modelCatalog 请求失败：${error instanceof Error ? error.message : String(error)}`);
        setStatus({ kind: "error", text: `连接 DSH 失败：${error instanceof Error ? error.message : String(error)}` });
      });
  }, [appendLog]);

  const applySelection = useCallback(async () => {
    if (selected === null) return;
    setStatus({ kind: "loading", text: "正在应用模型选择" });
    try {
      const createValue =
        sessionId === null ? await client.createSession({}) : { sessionId };
      const value = await client.selectModel({
        sessionId: createValue.sessionId,
        provider: selected.provider,
        model: selected.model,
        ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
      });
      setSessionId(createValue.sessionId);
      log.debug("模型选择已生效", {
        op: "apply",
        where: "pages/Settings.tsx#applySelection",
        fields: {
          sessionId: createValue.sessionId,
          provider: value.selected.provider,
          model: value.selected.model,
        },
      });
      appendLog(
        `session.create 返回 ${createValue.sessionId}，selectModel 选中 ${value.selected.provider}/${value.selected.model}`,
      );
      setStatus({
        kind: "ok",
        text: `已选择模型：${value.selected.provider}/${value.selected.model}`,
      });
    } catch (error: unknown) {
      log.error("应用模型选择失败", { op: "apply", where: "pages/Settings.tsx#applySelection", fields: errorFields(error) });
      appendLog(`应用模型失败：${error instanceof Error ? error.message : String(error)}`);
      setStatus({ kind: "error", text: `应用失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }, [selected, sessionId, appendLog]);

  const current = catalog?.default ?? null;
  const chosen = selected;

  const runUpload = useCallback(async () => {
    const d = date.trim();
    if (d === "") return;
    setUploadStatus("loading");
    try {
      const r = await client.uploadDayLogs(d);
      setUploadResult(r);
      appendLog(
        `dasep/logs/uploadDay(${d}) 返回 compressed=${String(r.compressed)} uploaded=${String(r.uploaded)} tool=${r.tool} bytes=${r.bytes}${r.error !== undefined ? ` error=${r.error}` : ""}`,
      );
      setUploadStatus(r.ok ? "ok" : "error");
      if (r.ok) log.debug("日志上传成功", { op: "upload", where: "pages/Settings.tsx#runUpload", fields: { date: d } });
      else log.warn("日志上传返回异常", { op: "upload", where: "pages/Settings.tsx#runUpload", fields: { date: d, error: r.error } });
    } catch (error: unknown) {
      log.error("调用日志上传接口失败", { op: "upload", where: "pages/Settings.tsx#runUpload", fields: errorFields(error) });
      appendLog(`dasep/logs/uploadDay(${d}) 请求异常：${error instanceof Error ? error.message : String(error)}`);
      setUploadStatus("error");
    }
  }, [date, appendLog]);

  return (
    <main className={s.settingsView}>
      <header className={s.head}>
        <div className={s.logo}>DS</div>
        <div>
          <h1>模型 · 设置</h1>
          <p className={s.subtitle}>调用 DSH 接口 session.modelCatalog / create / selectModel</p>
        </div>
        <button className={s.backBtn} onClick={onBack}>
          返回主页
        </button>
        <div className={`${s.chip} ${CHIP_CLS[status.kind] ?? ""}`}>
          <span className={s.dot} />
          {STATUS_LABEL[status.kind]}
        </div>
      </header>

      {status.kind !== "idle" && (
        <div className={`${s.banner} ${BANNER_CLS[status.kind]}`}>{status.text}</div>
      )}

      <section className={s.grid}>
        <article className={s.card}>
          <div className={s.cardTitle}>当前默认模型</div>
          {current === null ? (
            <p className={s.hint}>等待加载 modelCatalog 数据</p>
          ) : (
            <>
              <div className={s.defaultModel}>
                <span className={s.provider}>{current.provider}</span>
                <span className={s.modelName}>{current.model}</span>
                {current.reasoningEffort !== undefined && (
                  <span className={s.effort}>推理强度：{current.reasoningEffort}</span>
                )}
              </div>
              <p className={s.hint}>DSH 全局默认模型，对应 agentDefaultModel</p>
            </>
          )}
        </article>

        <article className={s.card}>
          <div className={s.cardTitle}>待应用选择</div>
          {chosen === null ? (
            <p className={s.hint}>请在下方模型列表选择模型</p>
          ) : (
            <>
              <div className={`${s.defaultModel} ${s.pending}`}>
                <span className={s.provider}>{chosen.provider}</span>
                <span className={s.modelName}>{chosen.model}</span>
                {chosen.reasoningEffort !== undefined && (
                  <span className={s.effort}>推理强度：{chosen.reasoningEffort}</span>
                )}
              </div>
              <div className={s.actions}>
                <button className={s.primary} disabled={status.kind === "loading"} onClick={applySelection}>
                  应用选择
                </button>
                {sessionId !== null && <span className={s.sessionId}>会话ID：{sessionId}</span>}
              </div>
            </>
          )}
        </article>
      </section>

      <section className={s.card}>
        <div className={s.cardTitle}>模型列表</div>
        {catalog === null ? (
          <p className={s.hint}>加载中</p>
        ) : catalog.groups.length === 0 ? (
          <p className={`${s.hint} ${s.warn}`}>没有可用的 provider，检查配置或后端服务</p>
        ) : (
          catalog.groups.map((group) => (
            <div className={s.group} key={group.id}>
              <div className={s.groupHead}>
                <span className={s.groupName}>{group.name}</span>
                <span className={s.groupId}>{group.id}</span>
              </div>
              <div className={s.modelList}>
                {group.models.map((model) => {
                  const isCurrent =
                    current !== null &&
                    current.provider === group.id &&
                    current.model === model.id;
                  const isChosen =
                    chosen !== null &&
                    chosen.provider === group.id &&
                    chosen.model === model.id;
                  return (
                    <button
                      key={model.id}
                      className={`${s.modelChip}${isCurrent ? ` ${s.current}` : ""}${isChosen ? ` ${s.chosen}` : ""}`}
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
                      <span className={s.modelChipName}>{model.name}</span>
                      {isCurrent && <span className={`${s.tag} ${s.tagCurrent}`}>默认</span>}
                      {isChosen && !isCurrent && <span className={`${s.tag} ${s.tagChosen}`}>已选</span>}
                      {model.description !== undefined && (
                        <span className={s.modelChipDesc}>{model.description}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}

        {catalog !== null && catalog.failures.length > 0 && (
          <div className={s.failures}>
            <div className={s.failuresTitle}>加载失败的provider</div>
            {catalog.failures.map((failure) => (
              <div className={s.failure} key={failure.id}>
                <span className={s.failureName}>{failure.name}</span>
                <span className={s.failureMsg}>{failure.message}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={s.card}>
        <div className={s.cardTitle}>日志上传 · 调用API dasep/logs/uploadDay</div>
        <div className={s.uploadRow}>
          <input
            className={s.dateInput}
            placeholder="输入日期 2026-10-07"
            value={date}
            disabled={uploadStatus === "loading"}
            onChange={(e) => setDate(e.target.value)}
          />
          <button className={s.primary} disabled={uploadStatus === "loading" || date.trim() === ""} onClick={runUpload}>
            上传当日日志
          </button>
          {uploadStatus !== "idle" && (
            <span className={`${s.chip} ${UPLOAD_CHIP_CLS[uploadStatus] ?? ""}`}>
              <span className={s.dot} />
              {uploadStatus === "loading" ? "上传中" : uploadStatus === "ok" ? "成功" : "失败"}
            </span>
          )}
        </div>
        {uploadResult !== null && (
          <div className={s.uploadResult}>
            <p>
              目标日期：{uploadResult.dateKey || "未知"} · 压缩
              {uploadResult.compressed ? "开启" : "关闭"} · 上传
              {uploadResult.uploaded ? "成功" : "失败"}
            </p>
            <p className={s.hint}>
              归档路径：{uploadResult.archivePath || "未知"}，工具：{uploadResult.tool}，大小：{uploadResult.bytes} B
            </p>
            {uploadResult.error !== undefined && <p className={`${s.hint} ${s.warn}`}>{uploadResult.error}</p>}
          </div>
        )}
      </section>

      <section className={s.card}>
        <div className={s.cardTitle}>RPC 调用日志</div>
        {logs.length === 0 ? (
          <p className={s.hint}>暂无日志</p>
        ) : (
          <ul className={s.logs}>
            {logs.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

/**
 * 知识库设置页（插件化，由 dasep-knowledge/frontend/index.ts 经 registerSetting 贡献）。
 *
 * 页面结构与样式**完全复用壳「模型与智能」配置页**（ModelSettings.tsx）：
 * 顶栏用 .wm-head（标题+居中 tab）、body 用 .body + .card（能力行 .capRow），
 * 下拉 .select、开关 .sw —— 类定义逐字抄自 settings-modal / model-settings，见
 * settings.module.scss。首行无线（.card .capRow:first-child）、卡片去边框、行分隔线全宽。
 *
 * 两个 Tab：
 *   Tab1 知识库（personal）：开关 + 时间间隔（个人库：手动上传/新建即时摄取 + 定时增量）。
 *   Tab2 定时批量摄取（dirScan）：开关 + 目录 + 时间间隔（外部目录定时扫描，只索引不复制）。
 *
 * 持久化 = config.yml 的 `knowledgePersonal` / `knowledgeDirScan`（经 RPC `dasep-config/get|set`
 * 读写）。运行时联动：开关/目录/间隔改动后，除写 config.yml，还经 RPC
 * `dasep-knowledge/ingest/setEnabled` 立即下发后端启停/重启摄取子进程（不轮询、不重启 DSH）；
 * 等待期间显示处理中提示，完成/失败后给结果提示，并记 dasep-ui.knowledge 日志。
 */
import { useEffect, useState } from "react";
import { createDshRpc, getDefaultLogger } from "@dasep-ai/common";
import { getWorkspaceHost } from "@dasep-ai/component";
// 共用样式：逐字复用壳「模型与智能」页的 model-settings.module.scss（放于 @dasep-ai/component）
import { settingsStyles as styles } from "@dasep-ai/component";

const rpc = createDshRpc();
const log = getDefaultLogger("dasep-ui.knowledge");

const CONFIG_GET = "dasep-config/get";
const CONFIG_SET = "dasep-config/set";
const INGEST_SET_ENABLED = "dasep-knowledge/ingest/setEnabled";

interface SourceCfg {
  enabled: boolean;
  dir: string;
  intervalSeconds: number;
}

const DEFAULT_SOURCE: SourceCfg = { enabled: false, dir: "", intervalSeconds: 3600 };
/** 间隔选项（秒）：分钟级 + 小时级。 */
const INTERVALS = [
  // { s: 600, label: "10 分钟" },
  // { s: 1200, label: "20 分钟" },
  // { s: 2400, label: "40 分钟" },
  { s: 3600, label: "1 小时" },
  { s: 7200, label: "2 小时" },
  { s: 14400, label: "4 小时" },
  { s: 21600, label: "6 小时" },
  { s: 43200, label: "12 小时" },
  { s: 86400, label: "24 小时" },
];
/** 定时批量摄取（dirScan）专用：最小 1 小时（外部目录大批量扫描，分钟级无意义）。 */
const INTERVALS_DIRSCAN = INTERVALS.filter((it) => it.s >= 3600);

/** 两个 tab（配色沿用模型页：企业蓝 / 个人紫）。 */
const TABS = [
  { id: "personal" as const, label: "知识库", color: "#4d6bfe" },
  { id: "dirscan" as const, label: "定时批量摄取", color: "#a78bfa" },
];

/** 从 config 值规范化（缺省回默认；脏值兜底）。 */
function normalize(v: unknown): SourceCfg {
  if (v && typeof v === "object") {
    const o = v as Partial<SourceCfg>;
    return {
      enabled: typeof o.enabled === "boolean" ? o.enabled : DEFAULT_SOURCE.enabled,
      dir: typeof o.dir === "string" ? o.dir : DEFAULT_SOURCE.dir,
      intervalSeconds:
        typeof o.intervalSeconds === "number" && o.intervalSeconds > 0
          ? o.intervalSeconds
          : DEFAULT_SOURCE.intervalSeconds,
    };
  }
  return { ...DEFAULT_SOURCE };
}

/** 开关（.sw / .sw-on）。 */
function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      className={on ? `${styles.sw} ${styles.swOn}` : styles.sw}
      onClick={() => onChange(!on)}
    />
  );
}

/** 窄下拉（.selectSm）。 */
function Select({ value, onChange, options = INTERVALS }: { value: string; onChange: (v: string) => void; options?: { s: number; label: string }[] }) {
  return (
    <select className={styles.selectSm} value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map((it) => (
        <option key={it.s} value={String(it.s)}>
          {it.label}
        </option>
      ))}
    </select>
  );
}

/** 设置行（.capRow：左 label+说明、右控件）。 */
function Row({ label, desc, children }: { label: string; desc?: string; children: React.ReactNode }) {
  return (
    <div className={styles.capRow}>
      <div className={styles.capMain}>
        <div className={styles.capLabel}>{label}</div>
        {desc ? <div className={styles.ds}>{desc}</div> : null}
      </div>
      <div className={styles.capVal}>{children}</div>
    </div>
  );
}

export default function KnowledgeSettings() {
  const [tab, setTab] = useState<"personal" | "dirscan">("personal");
  const [personal, setPersonal] = useState<SourceCfg | null>(null);
  const [dirscan, setDirscan] = useState<SourceCfg | null>(null);
  const [busy, setBusy] = useState<"personal" | "dirscan" | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    let on = true;
    void (async () => {
      try {
        const cfg = await rpc.call<Record<string, unknown>>(CONFIG_GET, { args: {} });
        if (!on) return;
        setPersonal(normalize(cfg.knowledgePersonal));
        setDirscan(normalize(cfg.knowledgeDirScan));
      } catch {
        if (on) {
          log.warn('设置·知识库 读取配置失败，回落默认值（enabled=false）', {
            fields: { configKeys: 'knowledgePersonal,knowledgeDirScan' },
          })
          setPersonal(DEFAULT_SOURCE)
          setDirscan(DEFAULT_SOURCE)
        }
      }
    })();
    return () => {
      on = false;
    };
  }, []);

  const cfgOf = (tag: "personal" | "dirscan") =>
    tag === "personal"
      ? { key: "knowledgePersonal" as const, cfg: personal, set: setPersonal }
      : { key: "knowledgeDirScan" as const, cfg: dirscan, set: setDirscan };

  async function persist(key: "knowledgePersonal" | "knowledgeDirScan", next: SourceCfg): Promise<void> {
    await rpc.call(CONFIG_SET, { args: { patch: { [key]: next } } });
  }
  async function setEnabled(role: "personal" | "scanner", enabled: boolean, restart: boolean): Promise<void> {
    await rpc.call(INGEST_SET_ENABLED, { args: { role, enabled, restart } });
  }

  const applyEnabled = async (tag: "personal" | "dirscan", enabled: boolean): Promise<void> => {
    if (busy) return;
    const { key, cfg, set } = cfgOf(tag);
    if (!cfg) return;
    const next = { ...cfg, enabled };
    set(next);
    setBusy(tag);
    setMsg({ text: `${enabled ? "正在启动" : "正在停止"}摄取进程（等在途任务完成）…`, ok: false });
    log.info(`设置·知识库 启停：role=${tag} enabled=${enabled}`, { fields: { role: tag, enabled, restart: false } });
    try {
      await persist(key, next);
      await setEnabled(tag === "personal" ? "personal" : "scanner", enabled, false);
      setMsg({ text: `${enabled ? "已启动" : "已停止"}摄取进程`, ok: true });
      log.info(`设置·知识库 启停成功：role=${tag} enabled=${enabled}`, { fields: { role: tag, enabled, restart: false } });
    } catch (e) {
      // 配置已先落盘（persist 成功才会走到 setEnabled）：进程启停失败但配置不丢，
      // DSH 重启后会按 config.yml 生效；失败文案要如实反映。
      setMsg({ text: `${enabled ? "启动" : "停止"}失败（配置已保存，重启应用后生效）`, ok: false });
      log.error(`设置·知识库 启停失败：role=${tag} enabled=${enabled}（${String(e)}；配置已保存）`, { error: e instanceof Error ? e : undefined });
    } finally {
      setBusy(null);
    }
  };

  const applySeconds = async (tag: "personal" | "dirscan", seconds: number): Promise<void> => {
    if (busy) return;
    const { key, cfg, set } = cfgOf(tag);
    if (!cfg) return;
    const next = { ...cfg, intervalSeconds: seconds };
    set(next);
    setBusy(tag);
    const restarting = next.enabled;
    const label = INTERVALS.find((it) => it.s === seconds)?.label ?? `${seconds} 秒`;
    setMsg({ text: restarting ? "正在重启摄取进程应用新间隔…" : "正在保存时间间隔…", ok: false });
    log.info(`设置·知识库 时间间隔：role=${tag} intervalSeconds=${next.intervalSeconds}`, { fields: { role: tag, intervalSeconds: next.intervalSeconds, restart: restarting } });
    try {
      await persist(key, next);
      if (restarting) await setEnabled(tag === "personal" ? "personal" : "scanner", true, true);
      setMsg({ text: `已应用间隔 ${label}`, ok: true });
    } catch (e) {
      setMsg({ text: "保存失败", ok: false });
      log.error(`设置·知识库 时间间隔失败：role=${tag}（${String(e)}）`, { error: e instanceof Error ? e : undefined });
    } finally {
      setBusy(null);
    }
  };

  const pickDir = async (): Promise<void> => {
    if (busy || !dirscan) return;
    const dir = await getWorkspaceHost().pickFolderNative();
    if (typeof dir !== "string" || dir === "") return;
    const next = { ...dirscan, dir };
    setDirscan(next);
    setBusy("dirscan");
    const restarting = next.enabled;
    setMsg({ text: restarting ? "正在重启摄取进程应用新目录…" : "正在保存扫描目录…", ok: false });
    log.info(`设置·知识库 选择扫描目录：${dir}`, { fields: { dir, restart: restarting } });
    try {
      await persist("knowledgeDirScan", next);
      if (restarting) await setEnabled("scanner", true, true);
      setMsg({ text: "已应用扫描目录", ok: true });
      log.info(`设置·知识库 扫描目录已应用：${dir} restart=${restarting}`, { fields: { dir, restart: restarting } });
    } catch (e) {
      setMsg({ text: "保存失败", ok: false });
      log.error(`设置·知识库 保存目录失败（${String(e)}）`, { error: e instanceof Error ? e : undefined });
    } finally {
      setBusy(null);
    }
  };

  const dirLabel = dirscan?.dir ? dirscan.dir : "选择目录";

  // 顶栏 tab（.tabs/.tab/.tabOn/.dot）
  const tabs = (
    <div className={styles.tabs}>
      {TABS.map((t) => (
        <button
          key={t.id}
          type="button"
          className={tab === t.id ? `${styles.tab} ${styles.tabOn}` : styles.tab}
          onClick={() => {
            setTab(t.id);
            setMsg(null); // 切换 tab 时清空底部提示，避免两个 tab 共用残留
          }}
        >
          <span className={styles.dot} style={{ background: t.color }} />
          {t.label}
        </button>
      ))}
    </div>
  );

  const renderRows = (tag: "personal" | "dirscan", s: SourceCfg) => {
    const rows: React.ReactNode[] = [];
    if (tag === "personal") {
      rows.push(
        <Row key="en" label="启用" desc="开启后启动知识库摄取进程">
          <Toggle on={s.enabled} onChange={(v) => applyEnabled("personal", v)} />
        </Row>,
        <Row key="int" label="时间间隔" desc="对本地个人库做定时增量扫描的间隔">
          <Select value={String(s.intervalSeconds)} onChange={(v) => applySeconds("personal", Number(v))} />
        </Row>,
      );
    } else {
      rows.push(
        <Row key="en" label="启用" desc="开启后启动定时批量摄取进程">
          <Toggle on={s.enabled} onChange={(v) => applyEnabled("dirscan", v)} />
        </Row>,
        <Row key="dir" label="扫描目录" desc="外部目录绝对路径（只索引，本体不动）">
          <button
            type="button"
            onClick={pickDir}
            title={s.dir || "选择目录"}
            style={{
              height: 34,
              maxWidth: 340,
              padding: "0 12px",
              border: "1px solid var(--line)",
              borderRadius: 8,
              background: "var(--card-2)",
              color: s.dir ? "var(--text)" : "var(--text-3)",
              fontFamily: "inherit",
              fontSize: 12.5,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {dirLabel}
          </button>
        </Row>,
        <Row key="int" label="时间间隔" desc="定时扫描目录的间隔（最小 1 小时）">
          <Select
            value={String(s.intervalSeconds)}
            onChange={(v) => applySeconds("dirscan", Number(v))}
            options={INTERVALS_DIRSCAN}
          />
        </Row>,
      );
    }
    return rows;
  };

  const current = tab === "personal" ? personal : dirscan;

  return (
    <>
      {/* 顶栏：标题 + 居中 tab（.wm-head 同款） */}
      <div className={styles.wmHead}>
        <div>
          <div className={styles.wmTitle}>知识库</div>
          <div className={styles.wmSub}>左侧个人库与定时批量摄取</div>
        </div>
        <div className={styles.wmCenter}>{tabs}</div>
      </div>

      {/* body（.body） */}
      <div className={styles.body}>
        <div className={styles.card}>
          {current === null ? (
            <div style={{ padding: "12px 0", fontSize: 12, color: "var(--text-3)" }}>读取中…</div>
          ) : (
            renderRows(tab, current)
          )}
        </div>
        {/* 操作结果提示：放在最底部 */}
        {msg ? (
          <div style={{ fontSize: 12, color: msg.ok ? "var(--text-3)" : "var(--brand, #e5484d)" }}>{msg.text}</div>
        ) : null}
      </div>
    </>
  );
}

import { useEffect, useState } from "react";
import { createDshRpc } from "@dasep-ai/common";
import { settingsStyles as styles } from "@dasep-ai/component";
import McpEndpointCard from "../../blocks/mcp-endpoint/McpEndpointCard.tsx";

/**
 * 设置 · 契约生成（openapi-forge 的配置面，模块 dasep-business 自带）。
 *
 * ★ 显示条件：本页由 dasep-business/frontend/index.ts 经 `registerSetting` 贡献，
 *   插入壳设置页左侧菜单。它随模块启停 —— dasep-business 不注入则整个配置页不出现，
 *   与「技能及工具全量随模块走」是同一个开关（见模块 SKILL.md 的 openapi-forge 技能）。
 *
 * ★ 真源 = `~/.dasep/openapi-forge/config.json`（dasep-storage 的 forge-config，
 *   与加密凭据库同级）。经模块 RPC `dasep-business/business/forgeConfigGet|Set` 读写；
 *   后端再经 applyForgeConfig 钳制后喂给工具链（core 只认 ForgeConfig，不认识文件路径）。
 *
 * ★ 这里的值都带钳制：归属窗口决定「访问过但没请求」是否算缺口，脏值会让覆盖报告
 *   静默失真，所以 UI 与后端各钳一次，任一处写坏都不会传导到报告。
 */

export const name = "setting-openapi-forge";

// 与 backend/src/business-rpc.ts 的 BUSINESS_METHODS 同源（模块内约定，不跨包共享）。
const FORGE_CONFIG_GET = "dasep-business/business/forgeConfigGet";
const FORGE_CONFIG_SET = "dasep-business/business/forgeConfigSet";

interface ForgeUiConfig {
  /** 单个候选地址的探测超时（毫秒）。 */
  probeTimeoutMs: number;
  /** 页面归属窗口（毫秒）。 */
  attributionWindowMs: number;
  /** 是否保留浏览器登录态（默认 false：临时 profile，停止即删）。 */
  keepLogin: boolean;
  /** 重录是否追加进同一语料目录（多次录制合并补覆盖）。 */
  mergeCorpus: boolean;
  /** 是否允许 LLM 改写描述（关掉就只用规则生成的工具名与描述）。 */
  llmEnhance: boolean;
  /** 录制时用「设置 · 业务系统」里保存的账号密码自动登录。 */
  autoLogin: boolean;
  /** 录制时自动遍历页面（登录完成后接管窗口）。 */
  autoCrawl: boolean;
}

const DEFAULTS: ForgeUiConfig = {
  probeTimeoutMs: 8000,
  attributionWindowMs: 60000,
  keepLogin: false,
  mergeCorpus: true,
  llmEnhance: true,
  autoLogin: false,
  autoCrawl: false,
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function parseConfig(raw: unknown): ForgeUiConfig {
  const src = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    probeTimeoutMs: clampInt(src.probeTimeoutMs, 2_000, 30_000, DEFAULTS.probeTimeoutMs),
    attributionWindowMs: clampInt(src.attributionWindowMs, 1_000, 600_000, DEFAULTS.attributionWindowMs),
    keepLogin: typeof src.keepLogin === "boolean" ? src.keepLogin : DEFAULTS.keepLogin,
    mergeCorpus: typeof src.mergeCorpus === "boolean" ? src.mergeCorpus : DEFAULTS.mergeCorpus,
    llmEnhance: typeof src.llmEnhance === "boolean" ? src.llmEnhance : DEFAULTS.llmEnhance,
    autoLogin: typeof src.autoLogin === "boolean" ? src.autoLogin : DEFAULTS.autoLogin,
    autoCrawl: typeof src.autoCrawl === "boolean" ? src.autoCrawl : DEFAULTS.autoCrawl,
  };
}

function Toggle({ on, onChange }: { on: boolean; onChange: (value: boolean) => void }) {
  return (
    <button
      type="button"
      className={on ? `${styles.sw} ${styles.on}` : styles.sw}
      aria-pressed={on}
      onClick={() => onChange(!on)}
    />
  );
}

/**
 * 秒数输入行：草稿字符串态，失焦 / 回车才提交（避免每敲一个数字就写盘）。
 * 非法值（空 / 字母 / 越界）在提交时夹到范围内并回填，不弹窗打断。
 */
function SecRow({
  label,
  desc,
  valueMs,
  minSec,
  maxSec,
  onCommit,
}: {
  label: string;
  desc: string;
  valueMs: number;
  minSec: number;
  maxSec: number;
  onCommit: (ms: number) => void;
}) {
  const [draft, setDraft] = useState(String(Math.round(valueMs / 1000)));

  useEffect(() => {
    setDraft(String(Math.round(valueMs / 1000)));
  }, [valueMs]);

  const commit = () => {
    const sec = clampInt(draft, minSec, maxSec, valueMs / 1000);
    setDraft(String(sec));
    onCommit(sec * 1000);
  };

  return (
    <div className={styles.row}>
      <div className={styles.rowMain} style={{ flex: 1 }}>
        <div className={styles.lb}>{label}</div>
        <div className={styles.ds}>{desc}</div>
      </div>
      <div className={styles.val}>
        <input
          className={styles.select}
          style={{ width: 96, height: 34, textAlign: "right" }}
          inputMode="numeric"
          value={draft}
          aria-label={label}
          onChange={(e) => setDraft(e.target.value.replace(/[^\d]/g, ""))}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
        />
        <span className={styles.hint}>秒</span>
      </div>
    </div>
  );
}

export default function OpenapiForgeSettings() {
  const [cfg, setCfg] = useState<ForgeUiConfig>(DEFAULTS);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    void createDshRpc()
      .call<{ config: Record<string, unknown> }>(FORGE_CONFIG_GET)
      .then((res) => {
        if (alive) setCfg(parseConfig(res.config));
      })
      .catch(() => {
        // 读失败保持默认值渲染：设置页不该因为桥抖动变空白
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  /** 一次写回（整体覆盖；写失败只提示「未保存」，控件保持用户刚选的值）。 */
  const save = (next: ForgeUiConfig) => {
    setCfg(next);
    void createDshRpc()
      .call(FORGE_CONFIG_SET, { args: { config: next } })
      .then(() => setFailed(false))
      .catch(() => setFailed(true));
  };

  return (
    <div className={styles.body}>
      <div className={styles.card}>
        <div className={styles.gt}>采集</div>

          <SecRow
            label="页面归属窗口"
            desc="录制时，请求时间落在某次页面访问后多久内，算作该页产生的请求。窗口给小了，慢系统（点完等半分钟才发请求）的真实请求会被算成覆盖缺口；给大了，又会把上一页的请求算到这一页。"
            valueMs={cfg.attributionWindowMs}
            minSec={1}
            maxSec={600}
            onCommit={(ms) => save({ ...cfg, attributionWindowMs: ms })}
          />

          <SecRow
            label="探测超时"
            desc="逐个尝试 openapi.json / swagger.json / v3/api-docs 等约定地址时，单个地址最多等多久。总耗时约为「候选数 × 本值」，设太大时一次探测可能要一分钟以上。"
            valueMs={cfg.probeTimeoutMs}
            minSec={2}
            maxSec={30}
            onCommit={(ms) => save({ ...cfg, probeTimeoutMs: ms })}
          />

          <div className={styles.row}>
            <div className={styles.rowMain} style={{ flex: 1 }}>
              <div className={styles.lb}>重录合并语料</div>
              <div className={styles.ds}>
                开启时多次录制写进同一个语料目录，重新编译就能把新走过的流程补进同一份契约（补覆盖）。关闭则每次另起目录，上一次的业务数据不会混进来。
              </div>
            </div>
            <div className={styles.val}>
              <Toggle on={cfg.mergeCorpus} onChange={(on) => save({ ...cfg, mergeCorpus: on })} />
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowMain} style={{ flex: 1 }}>
              <div className={styles.lb}>保留登录态</div>
              <div className={styles.ds}>
                关闭（推荐）时每次录制用临时浏览器配置目录，停止后立即删除——本技能不替你保存任何登录信息；开启则复用
                `~/.dasep/openapi-forge/browser-profile`，同一系统第二次录制不用重新登录，代价是 cookie 会留在本机。
              </div>
            </div>
            <div className={styles.val}>
              <Toggle on={cfg.keepLogin} onChange={(on) => save({ ...cfg, keepLogin: on })} />
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowMain} style={{ flex: 1 }}>
              <div className={styles.lb}>录制时自动登录</div>
              <div className={styles.ds}>
                开启后录制会从「设置 · 业务系统」里该系统的加密凭据取账号密码，自动填表并点登录（凭据只经内存，
                不落语料、不进日志）。系统匹配按 systemId → 系统编码 → 同域名地址，找不到就报错，不会拿别的系统的凭据去试。
                遇到验证码 / 二次验证会停下来交给人。
              </div>
            </div>
            <div className={styles.val}>
              <Toggle on={cfg.autoLogin} onChange={(on) => save({ ...cfg, autoLogin: on })} />
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowMain} style={{ flex: 1 }}>
              <div className={styles.lb}>录制时自动遍历</div>
              <div className={styles.ds}>
                开启后登录完成即由技能接管窗口，从入口同源逐页打开（默认最多 60 页），并顺带采集每页的表头、表单标签、
                按钮文字，用于给接口字段补中文名。只点「查询 / 搜索 / 刷新」这类只读按钮，删除 / 保存 / 停用等一律拦截。
              </div>
            </div>
            <div className={styles.val}>
              <Toggle on={cfg.autoCrawl} onChange={(on) => save({ ...cfg, autoCrawl: on })} />
            </div>
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.gt}>描述增强</div>

          <div className={styles.row}>
            <div className={styles.rowMain} style={{ flex: 1 }}>
              <div className={styles.lb}>LLM 增强</div>
              <div className={styles.ds}>
                开启时在规则生成的基础上，用模型改写接口的中文描述与调用依赖；关闭则只用规则生成。
                两种情况都会给每个接口一个唯一的工具名，模型编造的字段一律被丢弃（不进契约）。
              </div>
            </div>
            <div className={styles.val}>
              <Toggle on={cfg.llmEnhance} onChange={(on) => save({ ...cfg, llmEnhance: on })} />
            </div>
          </div>
        </div>

        {/* MCP 出口卡与「系统接入」页共用同一个组件（frontend/blocks/mcp-endpoint）：
            端点 / token / 口径只维护一处，两页不会漂。 */}
        <McpEndpointCard />

        {(failed || loading) && (
          <div className={styles.hint}>
            {loading ? "正在读取配置…" : "写入失败：本次改动未保存（详见应用日志）"}
          </div>
        )}
      </div>
  );
}

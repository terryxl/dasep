/**
 * 数字员工模块设置页（插件化）。
 * 由 dasep-employee/frontend/index.ts 经 registerSetting 贡献，插入壳设置弹窗左栏。
 *
 * 版式与「系统管理 · 参数配置」（dasep-desktop/src/pages/setting/ParameterSettings.tsx）
 * **完全同源**：顶部标题条（壳 settingsStyles.wmHead）+ 左竖列子菜单 + 右内容区
 * （标题 / 副标题 / 右侧自动保存状态 + 错条 + 分组二级标题 + 行式配置项）。
 * 行控件复用公共 `settingsStyles`（与其 Toggle / Segmented 组件同一套类名与 `.on` 态）。
 *
 * 保存模型（2026-10-31 用户口径）：
 *   **没有「保存 / 撤销改动」按钮**——任一项值一变就自动落盘该项所在的整份配置，
 *   标题右侧只显示状态（保存中… / 已自动保存 / 保存失败 + 错误条）。
 *   数字项在 blur / Enter 时提交（输入过程不写盘），开关与分段点击即存。
 *   连续改动会合并：300ms 防抖 + 串行队列（同一时刻只有一个写请求，落盘以最后一次为准）。
 *
 * 数据链路（与「任务并发阀门 / 默认工作空间」同一条桥、同一个文件）：
 *   读 = `client.getDesktopConfig()` 取顶层 `employeeModule` → `parseEmployeeModuleSettings`
 *        合并代码默认（缺哪个字段用哪个默认，脏值逐字段回落）；
 *   写 = `client.setDesktopConfig({ employeeModule: {...} })`（schema 校验 + 深合并 + 原子落盘
 *        到 `~/.dasep/dasep-desktop/config.yml`）。
 * 类型 + 代码级默认值在 `@domain/employee-settings`（后端消费同一份，改默认只改那里）。
 *
 * ⚠️ 三个已踩过的坑（改这个文件时别踩回去）：
 *  1. CSS Modules 里 `.sw.on` / `.segItem.on` 的 `on` 是**被哈希过的类名**，必须写
 *     `styles.on`；写字面量 `" on"` 永远不命中 → 开关看着点不动、分段永远不高亮
 *     （=用户嘴里的「设置不了值」）。壳的 Toggle.tsx / Segmented.tsx 就是 `styles.on`。
 *  2. 数字输入框**不能**用受控 `type=number` + `Number(e.target.value)` 直写：
 *     输入 "0." 会被 Number 吃掉小数点（权重类 0~1 小数根本打不进去），清空又变 0。
 *     这里一律「草稿字符串 + blur/Enter 提交 + 越界夹取」，输入过程不写配置。
 *  3. 读配置失败时**不能开启自动保存**：视图里只有代码默认值，一改就落盘会把用户
 *     config.yml 里的真实设置整份覆盖掉。故 `loaded=false` 时不写盘，只给「重试读取」。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ICONS, createRpcClient, getWorkspaceHost, settingsStyles as styles, toast } from "@dasep-ai/component";
import { createDshRpc } from "@dasep-ai/common";
import {
  DEFAULT_EMPLOYEE_MODULE_SETTINGS,
  parseEmployeeModuleSettings,
  type EmployeeModuleSettings,
} from "@domain/index";
import { useGroupedModelOptions } from "../employees/shared";
import s from "./settings-page.module.scss";

const client = createRpcClient();
const dshRpc = createDshRpc();

/** 后端 `employee/effectivePaths` 的返回（生效路径由后端算，前端只回显）。 */
interface EffectivePaths {
  defaultRoot: string;
  root: string;
  isCustom: boolean;
  stateRoot: string;
  workspacesRoot: string;
}

/** 读生效路径：后端没起来 / 模块未装配 → null（页面按「读取中」兜住，不影响其他 tab）。 */
async function fetchEffectivePaths(): Promise<EffectivePaths | null> {
  try {
    return await dshRpc.call<EffectivePaths>("dasep-employee/employee/effectivePaths", { args: {} });
  } catch {
    return null;
  }
}

/* ── P1-4 记忆管理：RPC 类型与取数 ────────────────────────────────────────── */

type MemoryEntrySource = "distill" | "projection" | "manual";
type MemoryGovernDomain = "self" | "team" | "team-member";

interface MemoryEntryView {
  index: number;
  text: string;
  source: MemoryEntrySource;
  section: string;
}
interface MemoryDomainView {
  filePath: string;
  locked: boolean;
  lockedAt: string | null;
  lockReason: string | null;
  entries: MemoryEntryView[];
}
interface MemoryListResult {
  self: MemoryDomainView;
  team: MemoryDomainView | null;
  teamMember: MemoryDomainView | null;
}
interface EmployeeLite {
  id: string;
  name: string;
}
interface TeamLite {
  id: string;
  name: string;
}

/** 拉员工 / 团队下拉选项（失败回空，页面按空态兜住，不炸其它 tab）。 */
async function fetchEmployees(): Promise<EmployeeLite[]> {
  try {
    const list = await dshRpc.call<Array<{ id: string; name: string }>>("dasep-employee/employee/list", { args: {} });
    return (list ?? []).map((e) => ({ id: e.id, name: e.name }));
  } catch {
    return [];
  }
}
async function fetchTeams(): Promise<TeamLite[]> {
  try {
    const list = await dshRpc.call<Array<{ id: string; name: string }>>("dasep-employee/employee/teamList", { args: {} });
    return (list ?? []).map((t) => ({ id: t.id, name: t.name }));
  } catch {
    return [];
  }
}

/** 改动合并窗口：连续调数字 / 连点开关时只在停手后写一次盘。 */
const SAVE_DEBOUNCE_MS = 300;

/* ── 左栏子菜单（标题 + 副标题与右栏同用一份） ──────────────────────────── */

const TABS = [
  {
    id: "assign",
    label: "派发与意图",
    title: "派发与意图",
    sub: "决定 管家 一次能派多少活、群里的消息多久内必须被判给某个人、以及 @ / 叫昵称能喊到谁。日常最常调的是单次派单上限与兜底超时。",
  },
  {
    id: "sla",
    label: "助理",  //SLA 看门狗
    title: "助理",
    sub: "给任务设「多久没动静就该催、多久算超时」的尺子，外加群聊看门狗 Router 的模型与严格模式。阈值调小 → 更早发现问题但噪声多；调大 → 安静但可能拖到很晚才发现卡死。",
  },
  {
    id: "review",
    label: "交付验收",
    title: "交付验收",
    sub: "员工说「做完了」之后，要不要有人点头才算完。打开后任务停在「待验收」，通过才结算和解锁后继任务；人忘了还有超时兜底。这是唯一一处把「员工说完了」和「活真完了」分开的地方。",
  },
  {
    id: "fault",
    label: "容错与审批",
    title: "容错与审批",
    sub: "员工跑活失败时重试几次才放弃，以及哪些低危授权允许 管家 代批。影响的是「出错后能不能自己爬起来」和「要不要一直等人点确认」。",
  },
  {
    id: "match",
    label: "选人匹配",
    title: "选人匹配",
    sub: "不点名（或目标描述模糊）时，系统按这四项打分挑人。权重是相对关系，加总不必等于 1；想让某类因素主导就把它调大。",
  },
  {
    id: "meeting",
    label: "会议",
    title: "会议",
    sub: "创建会议时如果没显式指定策略，就用这里的缺省值：最多聊几轮、至少几人同意算共识、允不允许正式表决。",
  },
  {
    id: "session",
    label: "会话",
    title: "会话",
    sub: "员工单聊主线会话的定期重构：聊得够久就重开一条新会话并交接上下文，避免反复压缩后「摘要的摘要」越来越糊。默认关闭，任务会话不受影响。",
  },
  {
    id: "longconv",
    label: "长会话",
    title: "长会话",
    sub: "统一长会话分层模型的配置面：滑动窗口 / 历史摘要 / 长期记忆 / 群聊投喂截断与长消息兜底的开关与阈值。与主程序「设置-通用 · 长会话」同构但独立持久化；默认值沿用调研结论（compaction 0.8 / retain 0.16 / 投喂截断 400）。滑动窗口注入、群聊历史摘要、投喂截断与长消息兜底已接线（P0-2/P0-3），长期记忆检索待 P1 落地。",
  },
  {
    id: "memory",
    label: "记忆管理",
    title: "记忆管理",
    sub: "查看和治理数字员工的长期记忆（SELF.md / TEAM.md / 群内成员 md）里的条目：哪些是模型自动蒸馏、哪些是任务板投影、哪些是人手写。可以新增 / 编辑 / 删除 / 清空蒸馏段；做过编辑 / 删除 / 清空后该文件会被「锁定」，模型蒸馏不会再覆盖你改的内容，解锁后恢复（手动新增写进人手段，不影响蒸馏）。",
  },
  {
    id: "routine",
    label: "常驻职责",
    title: "常驻职责",
    sub: "员工不用等人发话也能自己开工的两条路：按点（每天/每周几点）和按事（任务完成、任务被叫停、会议收会）。这里只管两类职责的总闸与限流，具体「谁负责什么」在员工详情里逐条建。",
  },
  {
    id: "storage",
    label: "资源目录",
    title: "资源目录",
    sub: "数字员工产生的文件放哪：长期记忆 md、默认工作目录、任务产物全在这里。默认放在 .dasep 下；换到自选目录后目录结构不变，只影响之后新产生的文件，旧文件留在原处不迁移。",
  },
] as const;

type TabId = (typeof TABS)[number]["id"];

/* ── 行控件（复用 settingsStyles 的 .row/.lb/.ds/.sw/.seg/.segItem/.on） ──── */

/** 分组二级标题 + 一句总述（说明这组管什么、什么时候该动）。 */
function Group(props: { title: string; hint?: string }) {
  return (
    <>
      <div className={styles.gt}>{props.title}</div>
      {props.hint !== undefined ? <div className={s.gtHint}>{props.hint}</div> : null}
    </>
  );
}

/** 数字行：草稿字符串态 → blur/Enter 才提交，避免「小数点打不进去」「清空变 0」。 */
function NumRow(props: {
  label: string
  desc: string
  value: number
  min: number
  max: number
  /** 小数位（不传 = 整数，提交时四舍五入）。 */
  decimals?: number
  /** 行尾标记（如「未接线」）。 */
  tag?: string
  onChange: (v: number) => void
}) {
  const { value, min, max, decimals, onChange } = props;
  const [draft, setDraft] = useState<string>(() => String(value));
  const [bad, setBad] = useState(false);
  const badTimer = useRef<number | null>(null);

  // 外部值变化（挂载回填 / 回读归一）→ 同步草稿。输入过程中 value 不变，故不会打断输入。
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  useEffect(
    () => () => {
      if (badTimer.current !== null) window.clearTimeout(badTimer.current);
    },
    [],
  );

  const commit = (): void => {
    const text = draft.trim();
    const n = text === "" ? Number.NaN : Number(text);
    if (!Number.isFinite(n)) {
      // 空 / 非法：回退到已生效值，绝不把脏值写进配置
      setDraft(String(value));
      return;
    }
    const rounded = decimals === undefined ? Math.round(n) : Math.round(n * 10 ** decimals) / 10 ** decimals;
    const clamped = Math.min(max, Math.max(min, rounded));
    if (clamped !== value) onChange(clamped);
    setDraft(String(clamped));
    if (clamped !== rounded) {
      setBad(true);
      if (badTimer.current !== null) window.clearTimeout(badTimer.current);
      badTimer.current = window.setTimeout(() => setBad(false), 900);
    }
  };

  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.lb}>
          {props.label}
          {props.tag !== undefined ? <span className={s.todoTag}>{props.tag}</span> : null}
        </div>
        <div className={styles.ds}>{props.desc}</div>
      </div>
      <input
        className={bad ? `${s.num} ${s.numBad}` : s.num}
        type="text"
        inputMode={decimals === undefined ? "numeric" : "decimal"}
        value={draft}
        aria-label={props.label}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit();
            e.currentTarget.blur();
          } else if (e.key === "Escape") {
            setDraft(String(value));
            e.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

function ToggleRow(props: { label: string; desc: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.lb}>{props.label}</div>
        <div className={styles.ds}>{props.desc}</div>
      </div>
      {/* 与壳 Toggle.tsx 完全一致的类组合：styles.on 才是被哈希的开启态 */}
      <button
        type="button"
        role="switch"
        aria-checked={props.value}
        aria-label={props.label}
        className={props.value ? `${styles.sw} ${styles.on}` : styles.sw}
        onClick={() => props.onChange(!props.value)}
      />
    </div>
  );
}

function SegRow(props: {
  label: string
  desc: string
  value: string
  options: readonly { value: string; label: string }[]
  onChange: (v: string) => void
}) {
  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.lb}>{props.label}</div>
        <div className={styles.ds}>{props.desc}</div>
      </div>
      <div className={styles.seg}>
        {props.options.map((o) => (
          <button
            key={o.value}
            type="button"
            className={o.value === props.value ? `${styles.segItem} ${styles.on}` : styles.segItem}
            onClick={() => props.onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ── P1-4 记忆管理页（只读列表 + 治理操作；不套用自动落盘模型） ──────────── */

const SOURCE_LABEL: Record<MemoryEntrySource, string> = {
  distill: "蒸馏",
  projection: "投影",
  manual: "手动",
};

function MemoryManager() {
  const [employees, setEmployees] = useState<EmployeeLite[]>([]);
  const [teams, setTeams] = useState<TeamLite[]>([]);
  const [employeeId, setEmployeeId] = useState("");
  const [teamId, setTeamId] = useState("");
  const [scope, setScope] = useState<MemoryGovernDomain>("self");
  const [data, setData] = useState<MemoryListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [addDraft, setAddDraft] = useState("");

  useEffect(() => {
    void (async () => {
      const [emps, tms] = await Promise.all([fetchEmployees(), fetchTeams()]);
      setEmployees(emps);
      setTeams(tms);
      if (emps.length > 0) setEmployeeId(emps[0]!.id);
      if (tms.length > 0) setTeamId(tms[0]!.id);
    })();
  }, []);

  const load = useCallback(async () => {
    if (employeeId === "") return;
    setLoading(true);
    try {
      const res = await dshRpc.call<MemoryListResult>("dasep-employee/employee/memoryList", {
        args: { employeeId, teamId: teamId || undefined },
      });
      setData(res);
    } catch (e) {
      toast(`读取记忆失败：${e instanceof Error ? e.message : String(e)}`, { kind: "error" });
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [employeeId, teamId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 当前作用域对应的视图（self 总有；team/team-member 需选了团队才有）。 */
  const current: MemoryDomainView | null =
    data === null
      ? null
      : scope === "self"
        ? data.self
        : scope === "team"
          ? data.team
          : data.teamMember;

  const run = async (method: string, args: Record<string, unknown>) => {
    setBusy(true);
    try {
      await dshRpc.call(method, { args: { employeeId, teamId: teamId || undefined, ...args } });
      await load();
    } catch (e) {
      toast(`操作失败：${e instanceof Error ? e.message : String(e)}`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (entry: MemoryEntryView) => {
    setEditingIndex(entry.index);
    setEditDraft(entry.text);
  };
  const commitEdit = async () => {
    if (editingIndex === null) return;
    await run("dasep-employee/employee/memoryEditEntry", { domain: scope, index: editingIndex, text: editDraft });
    setEditingIndex(null);
    setEditDraft("");
  };
  /** 人工新增一条：写进人手段「决策与约定」，不锁蒸馏段（见后端 appendDomainEntry 注释）。 */
  const commitAdd = async () => {
    const text = addDraft.trim();
    if (text === "") return;
    await run("dasep-employee/employee/memoryAddEntry", { domain: scope, text });
    setAddDraft("");
  };

  return (
    <>
      <Group
        title="作用域"
        hint="选一个员工，再选一个团队（团队共享 / 群内成员视角需要团队）。条目按来源标注：蒸馏=模型自动总结、投影=任务板自动生成、手动=人写。"
      />
      <div className={styles.row}>
        <div className={styles.rowMain}>
          <div className={styles.lb}>员工</div>
          <div className={styles.ds}>选要看哪个员工的长期记忆。</div>
        </div>
        <select
          className={s.modelSel}
          value={employeeId}
          onChange={(e) => setEmployeeId(e.target.value)}
        >
          {employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
      </div>
      <div className={styles.row}>
        <div className={styles.rowMain}>
          <div className={styles.lb}>团队</div>
          <div className={styles.ds}>看「团队共享」或「群内成员」视角时需要。</div>
        </div>
        <select className={s.modelSel} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
          <option value="">（不选团队）</option>
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </div>
      <SegRow
        label="记忆域"
        desc="员工私有 SELF.md（跨团队个人状态）/ 团队共享 TEAM.md（全队看）/ 群内成员视角（该员工在这个群里的上下文）。"
        value={scope}
        options={[
          { value: "self", label: "员工私有 SELF" },
          { value: "team", label: "团队共享 TEAM" },
          { value: "team-member", label: "群内成员视角" },
        ]}
        onChange={(v) => setScope(v as MemoryGovernDomain)}
      />

      <Group title="记忆条目" hint="做过人工编辑 / 删除 / 清空后，该文件会被锁定，模型蒸馏不再覆盖；点「解锁」恢复。" />

      <div className={s.addRow}>
        <textarea
          className={s.editArea}
          value={addDraft}
          onChange={(ev) => setAddDraft(ev.target.value)}
          placeholder="手动添加一条记忆（写进「决策与约定」，模型蒸馏不会覆盖）"
          rows={2}
          aria-label="新增记忆条目"
        />
        <button
          type="button"
          className={`${s.dirBtn} ${s.dirBtnPrimary}`}
          disabled={busy || addDraft.trim() === ""}
          onClick={() => void commitAdd()}
        >
          新增
        </button>
      </div>

      {current !== null && current.locked && (
        <div className={s.lockBanner} role="status">
          <span>
            已人工锁定（{current.lockReason ?? "人工改动"}
            {current.lockedAt ? `，${current.lockedAt.slice(0, 16).replace("T", " ")}` : ""}）：模型蒸馏不会再覆盖本段，你改的内容不会被复活。
          </span>
          <button
            type="button"
            className={`${s.dirBtn} ${s.dirBtnPrimary}`}
            disabled={busy}
            onClick={() => void run("dasep-employee/employee/memoryUnlock", { domain: scope })}
          >
            解锁
          </button>
        </div>
      )}

      {current !== null && current.filePath !== "" && (
        <div className={s.filePathLine}>
          原文文件：<code>{current.filePath}</code>
        </div>
      )}

      {loading ? (
        <div className={styles.ds}>读取中…</div>
      ) : current === null || current.entries.length === 0 ? (
        <div className={styles.ds}>该作用域暂时没有记忆条目。</div>
      ) : (
        <div className={s.entryList}>
          {current.entries.map((e) => (
            <div key={e.index} className={s.entryRow}>
              <div className={s.entryHead}>
                <span className={`${s.srcBadge} ${s[`src_${e.source}`]}`}>{SOURCE_LABEL[e.source]}</span>
                <span className={s.entrySection}>{e.section}</span>
                <span className={s.entryOps}>
                  {editingIndex === e.index ? (
                    <>
                      <button type="button" className={s.opBtn} onClick={() => void commitEdit()} disabled={busy}>
                        保存
                      </button>
                      <button
                        type="button"
                        className={s.opBtn}
                        onClick={() => {
                          setEditingIndex(null);
                          setEditDraft("");
                        }}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" className={s.opBtn} onClick={() => startEdit(e)} disabled={busy}>
                        编辑
                      </button>
                      <button
                        type="button"
                        className={`${s.opBtn} ${s.opDanger}`}
                        onClick={() => void run("dasep-employee/employee/memoryDeleteEntry", { domain: scope, index: e.index })}
                        disabled={busy}
                      >
                        删除
                      </button>
                    </>
                  )}
                </span>
              </div>
              {editingIndex === e.index ? (
                <textarea
                  className={s.editArea}
                  value={editDraft}
                  onChange={(ev) => setEditDraft(ev.target.value)}
                  rows={2}
                />
              ) : (
                <div className={s.entryText}>{e.text}</div>
              )}
            </div>
          ))}
        </div>
      )}

      {current !== null && current.entries.some((e) => e.source === "distill") && (
        <div className={s.entryFoot}>
          <button
            type="button"
            className={`${s.dirBtn} ${s.opDanger}`}
            disabled={busy}
            onClick={() => {
              if (window.confirm("清空本域「自动蒸馏」整段？清空后模型蒸馏将被锁定，不再覆盖。")) {
                void run("dasep-employee/employee/memoryClearDistill", { domain: scope });
              }
            }}
          >
            清空蒸馏段
          </button>
        </div>
      )}
    </>
  );
}

/* ── 页面 ───────────────────────────────────────────────────────────────── */

type SaveState = "idle" | "saving" | "saved" | "error";

export default function EmployeeSettings() {
  const [tab, setTab] = useState<TabId>("assign");
  const [values, setValues] = useState<EmployeeModuleSettings>(DEFAULT_EMPLOYEE_MODULE_SETTINGS);
  // Router 模型下拉选项（与员工表单「模型」下拉同源：只列用户真实配置过的 LLM）。
  const modelGroups = useGroupedModelOptions();
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [err, setErr] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  /* 自动保存的运行态（都用 ref，避免闭包拿到旧值 / 触发额外渲染） */
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const loadedRef = useRef(false); // 只有成功读到过配置才允许写盘（防覆盖用户真实配置）
  const savedJsonRef = useRef(""); // 上次成功落盘的快照，用于「没变就不写」
  const savingRef = useRef(false); // 串行闸门：同一时刻只有一个写请求
  const queuedRef = useRef(false); // 写盘期间又改了 → 落盘后再补一轮
  const timerRef = useRef<number | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const cfg = (await client.getDesktopConfig()) as Record<string, unknown>;
      const parsed = parseEmployeeModuleSettings(cfg.employeeModule);
      valuesRef.current = parsed;
      savedJsonRef.current = JSON.stringify(parsed);
      loadedRef.current = true;
      setValues(parsed);
      setLoadFailed(false);
      setErr(null);
      setSaveState("idle");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      loadedRef.current = false;
      setLoadFailed(true);
      setErr(`读取配置失败，当前显示代码默认值（此状态下改动不会保存）：${msg}`);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** 把当前表单写盘；写完若期间又有改动则继续写，直到内存与磁盘一致。 */
  const runSave = useCallback(async (): Promise<void> => {
    if (!loadedRef.current) return;
    if (savingRef.current) {
      queuedRef.current = true;
      return;
    }
    savingRef.current = true;
    try {
      for (;;) {
        const payload = valuesRef.current;
        const json = JSON.stringify(payload);
        if (json === savedJsonRef.current) break;
        setSaveState("saving");
        setErr(null);
        try {
          await client.setDesktopConfig({ employeeModule: payload });
          savedJsonRef.current = json;
          setSaveState("saved");
          // 通知已打开的模块界面重读设置（群聊 @ 弹层的「花名册范围」、侧栏资源根等）。
          // 只派发事件不传值：消费方各自按需拉 config，避免这里成了隐式的第二真源。
          window.dispatchEvent(new Event("dasep:employee-settings"));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          setSaveState("error");
          setErr(`自动保存失败：${msg}`);
          toast(`自动保存失败：${msg}`, { kind: "error" });
          break;
        }
        if (!queuedRef.current) break;
        queuedRef.current = false;
      }
    } finally {
      savingRef.current = false;
    }
  }, []);

  /** 任一控件改动 → 立刻更新本地值 + 防抖落盘（这就是「改哪个存哪个」）。 */
  const patch = useCallback(
    (fn: (v: EmployeeModuleSettings) => EmployeeModuleSettings) => {
      setValues((prev) => {
        const next = fn(prev);
        valuesRef.current = next;
        return next;
      });
      if (!loadedRef.current) return;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void runSave();
      }, SAVE_DEBOUNCE_MS);
    },
    [runSave],
  );

  // 卸载（关设置弹窗 / 切页）时若还有一笔防抖中的改动，立刻补写，别丢掉最后一下。
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
        void runSave();
      }
    },
    [runSave],
  );

  const cur = useMemo(() => TABS.find((t) => t.id === tab) ?? TABS[0], [tab]);

  /* ── 资源目录（2026-11-01）───────────────────────────────────────────────
   * 真源仍是 config.yml 的 `employeeModule.storage.resourceRoot`（走同一个 patch/自动保存）；
   * 这里额外从后端回读「生效路径」——默认根带真实用户名（`C:\Users\xx\.dasep`），后端还会
   * 把非法值判回默认，前端自己拼不出可信的值。
   */
  const [paths, setPaths] = useState<EffectivePaths | null>(null);
  const [picking, setPicking] = useState(false);

  const refreshPaths = useCallback(async (): Promise<void> => {
    setPaths(await fetchEffectivePaths());
  }, []);

  useEffect(() => {
    void refreshPaths();
  }, [refreshPaths]);

  /** 写盘是 300ms 防抖 + 一次 RPC，回读留 600ms 余量（早读会拿到旧值的缓存）。 */
  const applyRoot = useCallback(
    (dir: string) => {
      patch((p) => ({ ...p, storage: { ...p.storage, resourceRoot: dir } }));
      window.setTimeout(() => void refreshPaths(), 600);
      // 壳侧按 cwd 识别「员工/团队会话」的规则要跟着换根（useSidebarSessions 监听这个事件）。
      window.dispatchEvent(new CustomEvent("dasep:employee-resource-root"));
    },
    [patch, refreshPaths],
  );

  const chooseDir = useCallback(async (): Promise<void> => {
    if (picking) return;
    setPicking(true);
    try {
      const picked = await getWorkspaceHost().pickFolderNative();
      if (picked === undefined) {
        // 浏览器开发环境 / 壳未注册 dialog 插件：没有系统选择框，别静默什么都不做。
        toast("当前环境打不开系统文件夹选择框（请在桌面端设置）", { kind: "error" });
        return;
      }
      if (picked === null || picked.trim() === "") return;
      applyRoot(picked.trim());
    } catch (e) {
      toast(`选择目录失败：${e instanceof Error ? e.message : String(e)}`, { kind: "error" });
    } finally {
      setPicking(false);
    }
  }, [applyRoot, picking]);

  const statusText =
    saveState === "saving"
      ? "保存中…"
      : saveState === "saved"
        ? "已自动保存"
        : saveState === "error"
          ? "保存失败"
          : "改动即自动保存";

  return (
    <>
      {/* 顶部标题条：与壳 SettingsHeader（settings-modal .wm-head）同一套样式值 */}
      <div className={styles.wmHead}>
        <div>
          <div className={styles.wmTitle}>数字员工</div>
          <div className={styles.wmSub}>派单 / SLA / 容错 / 匹配 / 会议 · 改动即时生效，后端下一轮巡检即按新值执行</div>
        </div>
      </div>

      <div className={s.root}>
        <nav className={s.subNav}>
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={tab === t.id ? `${s.subItem} ${s.subOn}` : s.subItem}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>

        <div className={s.pane}>
          <div className={s.paneHead}>
            <div>
              <div className={s.paneTitle}>{cur.title}</div>
              <div className={s.paneSub}>{cur.sub}</div>
            </div>
            <div
              className={
                saveState === "error"
                  ? `${s.autoSave} ${s.autoError}`
                  : saveState === "saved"
                    ? `${s.autoSave} ${s.autoSaved}`
                    : saveState === "saving"
                      ? `${s.autoSave} ${s.autoSaving}`
                      : s.autoSave
              }
              role="status"
              aria-live="polite"
            >
              {statusText}
            </div>
          </div>

          {err !== null && (
            <div className={s.errorBar} role="alert">
              {ICONS["alert"]}
              <span>{err}</span>
              {loadFailed ? (
                <button type="button" className={s.retryBtn} onClick={() => void load()}>
                  重试读取
                </button>
              ) : null}
            </div>
          )}

          {tab === "assign" && (
            <>
              <Group
                title="任务派发"
                hint="管 管家 自己动手派活时的边界。任务板被一次性刷满、或 管家 拆得太碎，都从这一组调。"
              />
              {/* 派发确认（2026-11-01 落地）：这两个配置位此前是「零消费者」的占位，
                  现在背后真的有闸了（`dasep_task.dispatch_state` + claim 守卫），才放出来给用户改。 */}
              <SegRow
                label="派发确认"
                desc="开启（默认）：Lead 用 task_assign 拆出来的任务先停在「待派发」，你在任务板（或左栏头像右下角角标）点头后才会认领并叫醒执行员工；关掉：派完即开工，与旧行为一致。只拦 管家 派活 —— @员工、人工发布任务不经过这道闸（那些本来就是你自己发起的）。"
                value={values.assign.assignReviewEnabled ? "confirm" : "auto"}
                options={[
                  { value: "confirm", label: "需真人确认" },
                  { value: "auto", label: "派完即开工" },
                ]}
                onChange={(v) =>
                  patch((p) => ({ ...p, assign: { ...p.assign, assignReviewEnabled: v === "confirm" } }))
                }
              />
              {values.assign.assignReviewEnabled && (
                <>
                  <SegRow
                    label="派发确认超时"
                    desc="草案挂着一直没人处理时怎么办。默认「一直等」—— 把「该不该派这活」替你决定，比让任务多等两天糟糕得多；选自动放行/自动驳回才会计时，且回执与播报都会标明是系统按设置做的（不伪装成人工点头）。"
                    value={values.assign.reviewTimeoutAction}
                    options={[
                      { value: "escalate", label: "一直等（默认）" },
                      { value: "auto-approve", label: "到点自动放行" },
                      { value: "reject", label: "到点自动驳回" },
                    ]}
                    onChange={(v) =>
                      patch((p) => ({
                        ...p,
                        assign: {
                          ...p.assign,
                          reviewTimeoutAction: v as EmployeeModuleSettings["assign"]["reviewTimeoutAction"],
                        },
                      }))
                    }
                  />
                  {values.assign.reviewTimeoutAction !== "escalate" && (
                    <NumRow
                      label="确认超时（分钟）"
                      desc="超过这个时长仍未确认，就按上面的动作处理。注意兜底由 60 秒一轮的巡检判定，实际生效精度是「设置值向上取整到整分钟」。"
                      value={values.assign.reviewTimeoutMinutes}
                      min={1}
                      max={1440}
                      onChange={(v) =>
                        patch((p) => ({ ...p, assign: { ...p.assign, reviewTimeoutMinutes: v } }))
                      }
                    />
                  )}
                </>
              )}
              <NumRow
                label="单次派单上限（条）"
                desc="管家 在一次 task_assign 调用里最多能创建多少个任务。调大 = 一次能拆更多子任务，但也更容易一口气刷满任务板、让员工同时被塞一堆活；调小则需多轮调用，节奏更稳。建议 5~10。"
                value={values.assign.maxItemsPerCall}
                min={1}
                max={32}
                onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, maxItemsPerCall: v } }))}
              />

              <Group
                title="管家 意图链"
                hint="真人（或外部 IM）发来的一句话，要先被 管家 判定「这是给谁的活、还是只是闲聊」，这一组管的就是这条判定链的时限、重试与可命中范围。"
              />
              <NumRow
                label="兜底超时（秒）"
                desc="消息投喂给 管家 后，超过这个时长还没有给出判定，就视为放弃：往聊天室回一条系统回执，并把这条意图置为终态，避免它永远挂在「等待判定」把后续消息堵住。群聊里出现「发了没人接」多半与这里有关。注意兜底由 60 秒一轮的巡检判定，实际生效精度是「设置值向上取整到整分钟」。建议 180~300 秒：意图没有「处理中」态，Lead 拆任务 + 调工具（本地模型常见 60 秒以上）期间也计在超时里，设得太短会把正在干活的意图误判成失败。"
                value={values.assign.intentAwaitingTimeoutSeconds}
                min={5}
                max={3600}
                onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, intentAwaitingTimeoutSeconds: v } }))}
              />
              <NumRow
                label="消费重试上限（次）"
                desc="意图处理过程中失败（模型报错、超时、工具异常）会自动退回队列重试；连续失败达到这个次数就置为 failed 终态、不再重试，避免一条坏消息反复失败卡住整个队列。调大 = 更耐抖但更慢暴露问题。"
                value={values.assign.intentMaxAttempts}
                min={1}
                max={10}
                onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, intentMaxAttempts: v } }))}
              />
              <SegRow
                label="花名册范围"
                desc="决定群聊里 @ 或直接叫昵称时，能匹配到哪些员工，**同时决定输入框 @ 弹层列出哪些人**（前端与后端同一口径）：选「群聊成员 ∪ 全库」= 任何在职员工被叫到都能响应，弹层里群外的人会标「群外」，首次被 @ 会**自动把他拉进本群**；选「仅本群聊」= 只认当前群聊的人，弹层也只列本群成员，群外的人叫了不会有任何反应。这一范围同时约束 管家 解析 @ 的结果。"
                value={values.assign.intentRosterMode}
                options={[
                  { value: "team-and-all", label: "群聊成员 ∪ 全库" },
                  { value: "team-only", label: "仅本群聊" },
                ]}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    assign: { ...p.assign, intentRosterMode: v as EmployeeModuleSettings["assign"]["intentRosterMode"] },
                  }))
                }
              />
              <NumRow
                label="长文本拆分阈值（字）"
                desc="一段目标太长时会按分隔符（换行、分号、序号）拆成多个子任务；单段超过这个字数就整段保留、不再硬切，防止把一句话切成两半导致语义残缺。调小 = 拆得更碎更多任务，调大 = 更倾向一个任务装完整段。"
                value={values.assign.goalSplitMaxChars}
                min={20}
                max={2000}
                onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, goalSplitMaxChars: v } }))}
              />
              <NumRow
                label="意图合并窗口（秒）"
                desc="真人在群里连发几条短消息时，这段时间内且 管家 还没回复的，会合并成同一条意图，只让 管家 判一次；Lead 已经回复过、或超出窗口，则照常新建。0 = 关闭合并（每条消息各判一次）。调大 = 更省轮次，但首条要等更久才和后续消息一起送来。"
                value={values.assign.intentMergeWindowSeconds}
                min={0}
                max={600}
                onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, intentMergeWindowSeconds: v } }))}
              />
            </>
          )}

          {tab === "sla" && (
            <>
              <Group
                title="停滞与超时阈值（分钟）"
                hint="看门狗每 60 秒巡检一轮，拿任务的最近更新时间跟这四个值比（实际触发精度 ±1 分钟）。判定顺序是：先命中「停滞」记一次 stale 并催办，累计到「升级」就标 overdue，最后总时限到点也标 overdue。"
              />
              <NumRow
                label="产出停滞"
                desc="任务的产出（文件 / 交付物）超过这么久没有新增，就判为产出停滞，记 stale 并提醒负责人推进。适合盯「一直在说、但一直不出东西」的活。"
                value={values.sla.outputStallMinutes}
                min={1}
                max={1440}
                onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, outputStallMinutes: v } }))}
              />
              <NumRow
                label="进度停滞"
                desc="任务的进度更新超过这么久没有变化，就判为进度停滞，记 stale 并催办。比「产出停滞」更敏感，用来发现「人还在、但已经卡住不动」的状态。"
                value={values.sla.progressStallMinutes}
                min={1}
                max={1440}
                onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, progressStallMinutes: v } }))}
              />
              <NumRow
                label="升级阈值"
                desc="停滞状态累计超过这么久，就把任务升级为 overdue（超时），不再只是提示，而是进入处置流程（配合下面的自动回收）。建议为停滞阈值的 2~3 倍。"
                value={values.sla.escalateMinutes}
                min={1}
                max={1440}
                onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, escalateMinutes: v } }))}
              />
              <NumRow
                label="总时限"
                desc="任务从进入执行起算的总生存时间，超过就直接判 overdue，不管中间有没有进度更新。这是兜底的一条硬线，防止长期挂着、一直有零星动静却永远做不完。"
                value={values.sla.deadlineMinutes}
                min={5}
                max={10080}
                onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, deadlineMinutes: v } }))}
              />

              <Group title="超时处置" hint="只影响判定为 overdue 之后做什么，不影响上面的判定阈值。" />
              <ToggleRow
                label="overdue 自动回收"
                desc="开启 = 超时任务自动释放、退回待认领，并通知 管家 重新安排人（适合无人值守跑批）；关闭 = 只催办、标记超时但不动任务本身，交给人决定是否重派（适合关键任务，怕被误回收）。"
                value={values.sla.autoRecycle}
                onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, autoRecycle: v } }))}
              />
              <NumRow
                label="回收后冷却（分钟）"
                desc="任务被超时回收后，原负责人在这段时间内不能再认领同一个任务（换人接手不受限）。不加冷却会出现「认领 → 超时 → 回收 → 立刻又认领」的死循环，看门狗等于白做。0 = 不冷却。"
                value={values.sla.reclaimCooldownMinutes}
                min={0}
                max={1440}
                onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, reclaimCooldownMinutes: v } }))}
              />
              <NumRow
                label="回收次数上限"
                desc="同一个任务被回收这么多次还没做完，就停止自动重派、标记为需要人工介入（任务板上会带失败原因）。靠反复重派解决不了的问题，越早交给人越好。0 = 不设上限（只冷却，不升级）。"
                value={values.sla.maxReclaims}
                min={0}
                max={20}
                onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, maxReclaims: v } }))}
              />

              <Group
                title="群聊路由（看门狗 Router）"
                hint="群里没人 @ 时由谁接话：助理先按代码规则判（@ / 引用 / 昵称 / 状态问句），判不出再问 Router 模型。这里是全体团队共用的唯一一份配置（员工表单里没有 Router 字段）。"
              />
              <div className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.lb}>Router 模型（便宜模型）</div>
                  <div className={styles.ds}>
                    群聊归属判定每次都要烧一次模型调用，用主模型太贵 —— 选一个最便宜够用的（留空 = 跟随全局默认模型）。
                  </div>
                </div>
                <select
                  className={s.modelSel}
                  value={values.router.model}
                  onChange={(e) => patch((p) => ({ ...p, router: { ...p.router, model: e.target.value } }))}
                >
                  <option value="">默认（跟随全局）</option>
                  {modelGroups.map((g) => (
                    <optgroup key={g.provider} label={g.provider}>
                      {g.options.map((o) => (
                        <option key={o.key} value={o.key}>
                          {o.model}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
              <ToggleRow
                label="严格模式"
                desc="关闭（推荐）=「进度 / 好了吗」这类状态短句、以及「在不在」「收到」这类日常用语，由助理直接回答，零模型开销；其余消息交团队管家。开启 = 没有闲聊过滤，所有消息（含寒暄）一律交给团队管家走大模型判断，管家忙时自动排队追加。注意：状态类短句（问进度 / 好了吗）是助理的固定职责，仍由助理直答，不受此开关影响。Router 模型只在管家不可用 / 投喂失败时兜底判一次归属，不占用即时反馈。"
                value={values.router.strictMode}
                onChange={(v) => patch((p) => ({ ...p, router: { ...p.router, strictMode: v } }))}
              />
            </>
          )}

          {tab === "review" && (
            <>
              <Group
                title="交付验收"
                hint="员工用 task_complete 交付时，是「直接算完成」还是「停下来等人点头」。打开后任务会停在「待验收」——它仍是执行中（所以 SLA 不会去催员工），只是多了一道人的闸门。"
              />
              <SegRow
                label="交付后是否需要验收"
                desc="需要验收 = 员工交完之后任务停在「待验收」，任务板上出现「通过 / 打回」，通过才结算、才解锁后继任务；打回必须写原因，原因会直接投到员工的任务会话里。打勾即完成 = 回到旧行为（员工说完了就算完）。验收是唯一一个「员工说完了 ≠ 活真的完了」的落地，关掉后这一层保护就没了。"
                value={values.task.reviewMode}
                options={[
                  { value: "on", label: "需要验收" },
                  { value: "off", label: "打勾即完成" },
                ]}
                onChange={(v) => patch((p) => ({ ...p, task: { ...p.task, reviewMode: v === "off" ? "off" : "on" } }))}
              />
              <NumRow
                label="超时自动通过（小时）"
                {...(values.task.autoAcceptHours === 0 ? { tag: "不自动" } : {})}
                desc="待验收超过这么久还没人点头，就自动通过（留痕为「系统（超时自动通过）」，面板上能与人工点头区分开）。设这个值的原因很实在：验收是人的动作，人一忙就忘，没有兜底时任务会永久挂在待验收，看板越堆越多、最后没人再看它。0 = 不自动通过（适合必须人工过目的场景，但要接受任务可能一直挂着）。"
                value={values.task.autoAcceptHours}
                min={0}
                max={720}
                onChange={(v) => patch((p) => ({ ...p, task: { ...p.task, autoAcceptHours: v } }))}
              />
              <Group
                title="求助等待"
                hint="员工执行中卡住（缺信息、方案拿不准）会用 task_ask 把任务挂起，问题投给团队 Lead；挂起期间 SLA 暂停 —— 他确实在等人回话，催他等于催一个正在等指示的人。代价是没人答就一直停着，所以需要下面这条兜底。"
              />
              <NumRow
                label="求助无人答复超时（小时）"
                {...(values.task.askTimeoutHours === 0 ? { tag: "一直等" } : {})}
                desc="挂起超过这么久还没人答复，就恢复任务并如实告诉他「一直没人回复，请你自己按最合理的方式推进」，让他把判断写进回报。最坏结果是员工自己做了个可复盘的决定，而不是任务静默死在任务板上。0 = 不兜底（只在「任务板天天有人看」的部署下这么设）。"
                value={values.task.askTimeoutHours}
                min={0}
                max={720}
                onChange={(v) => patch((p) => ({ ...p, task: { ...p.task, askTimeoutHours: v } }))}
              />
              <Group
                title="与 SLA 的关系"
                hint="待验收不进 SLA 扫描：那时候 worker 已经把活交了，再去催他是催错人。打回之后会重新进扫描（返工中 = 员工在干活，该盯），且责任时钟从打回那一刻重算——否则跑了两小时的任务打回后会立刻被判超时。"
              />
              <Group
                title="待办提醒"
                hint="前面这些闸门都有同一个毛病：它们只是「停住等人」，本身不会告诉任何人。员工在无界面会话里干活，交付、卡住求助、请求授权都不会触发前端回调——所以这里加了一条主动提醒。"
              />
              <ToggleRow
                label="待办增加时提醒我"
                desc="待确认派发 / 等你答复的求助 / 待授权动作 / 待验收交付，这四类只要数量增加，就在应用内提示一次（人不在应用里时另发系统通知）。只有增加才提醒：减少静默（那是你刚点的），持平也静默（一直不处理就一直不催——催办是 SLA 的事，重复弹同一句只会让人把提醒关掉）。关掉后只剩数字员工页头像上的角标，人不打开那个页面就完全不知道有人在等他。"
                value={values.task.notifyPending}
                onChange={(v) => patch((p) => ({ ...p, task: { ...p.task, notifyPending: v } }))}
              />
            </>
          )}

          {tab === "fault" && (
            <>
              <Group
                title="容错闭环"
                hint="员工跑活遇到瞬态故障时，是自己再试几次，还是直接抛给人。"
              />
              <NumRow
                label="瞬态失败重试上限（次）"
                desc="瞬态故障（调用超时、网络抖动、接口限流）会自动退回重试；达到这个上限就转死信、留给人工处理，避免一个永远失败的活无限重试把配额烧光。填 0 = 不自动重试，失败即转人工。"
                value={values.fault.maxRetries}
                min={0}
                max={20}
                onChange={(v) => patch((p) => ({ ...p, fault: { ...p.fault, maxRetries: v } }))}
              />

              <Group
                title="审批"
                hint="员工做敏感操作（改沙箱外文件、执行高危命令等）需要授权。这一组决定授权能不能由 管家 代批，以及请求能等多久。"
              />
              <ToggleRow
                label="允许 管家 代批"
                desc="开启 = 低危授权（如沙箱内改文件）允许 管家 直接代批，流程不用等人，适合长时间无人盯的场景；关闭 = 一律等真人在任务板点确认，安全但会卡住等待。高危操作始终需要真人，不受本开关影响。"
                value={values.fault.leadProxyEnabled}
                onChange={(v) => patch((p) => ({ ...p, fault: { ...p.fault, leadProxyEnabled: v } }))}
              />
              <NumRow
                label="授权请求存活（分钟）"
                desc="员工的授权请求最多留这么久，超时即按「拒绝」结案（fail-closed），任务随之失败，不会一直干等。调大 = 给真人/管家 更多反应时间，调小 = 卡住的操作更快失败、不占队列。任务板与 管家 看到的倒计时同此值。"
                value={values.fault.approvalTimeoutMinutes}
                min={1}
                max={1440}
                onChange={(v) => patch((p) => ({ ...p, fault: { ...p.fault, approvalTimeoutMinutes: v } }))}
              />
            </>
          )}

          {tab === "match" && (
            <>
              <Group
                title="打分权重（0 ~ 1）"
                hint="没人被点名时，系统给每个候选员工算一个总分再挑最高的。总分 = 标签 × 权重 + 关键词 × 权重 + 负载 × 权重 + 成功率 × 权重；权重是相对关系，不必凑成 1。想让「对口」更主导就调高前两项，想让「谁闲谁上」更主导就调高负载项。"
              />
              <NumRow
                label="语义标签命中"
                desc="员工的技能/领域标签与任务描述的语义相似度。调高 = 更偏向「专业对口」的人，即使他手上活多；调低 = 标签不匹配也能靠其他因素补上。建议 0.3~0.5。"
                decimals={2}
                value={values.match.weightTags}
                min={0}
                max={1}
                onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightTags: v } }))}
              />
              <NumRow
                label="职责/人设关键词"
                desc="任务文本是否字面命中员工的职责与人设关键词（如「招聘」「排班」「周报」）。比语义标签更硬：命中就是命中，适合职责边界很清楚的群聊。建议 0.2~0.4。"
                decimals={2}
                value={values.match.weightKeyword}
                min={0}
                max={1}
                onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightKeyword: v } }))}
              />
              <NumRow
                label="当前负载"
                desc="员工手上在办任务越少得分越高，用来把活摊匀、避免全压给同一个人。调高 = 更倾向「谁闲谁做」，代价是可能的专长错配。建议 0.1~0.3。"
                decimals={2}
                value={values.match.weightLoad}
                min={0}
                max={1}
                onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightLoad: v } }))}
              />
              <NumRow
                label="近期成功率"
                desc="该员工最近完成任务的成功率，用来把反复失败的员工往后排。成功率接近时这项影响很小；只有明显掉队才会起作用。建议 0.1~0.2。"
                decimals={2}
                value={values.match.weightSuccess}
                min={0}
                max={1}
                onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightSuccess: v } }))}
              />

              <Group title="负载基准" hint="负载分怎么算出来的基准线，只影响「当前负载」这一项。" />
              <NumRow
                label="负载满分（个在办任务）"
                desc="员工在办任务数达到这个量，负载项就得 0 分（视为已满）；一个都没在办则是满分。填小了会把活迅速摊给更多人，填大了更愿意让同一个人连着做。群聊级还可以在群聊的 routingPolicy 里按策略进一步收窄。"
                value={values.match.loadFull}
                min={1}
                max={100}
                onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, loadFull: v } }))}
              />
            </>
          )}

          {tab === "meeting" && (
            <>
              <Group
                title="会议默认策略"
                hint="只在「创建会议时没有显式传策略」的情况下生效；显式传了参数就以参数为准。"
              />
              <NumRow
                label="轮次上限"
                desc="一场会议最多允许发言几轮，达到上限就必须收会出结论，防止几个人来回客套停不下来。轮次是「每人各说一轮」计一轮。建议 3~5。"
                value={values.meeting.maxRounds}
                min={1}
                max={20}
                onChange={(v) => patch((p) => ({ ...p, meeting: { ...p.meeting, maxRounds: v } }))}
              />
              <NumRow
                label="共识最少同意人数"
                desc="至少多少名参会者明确同意，才算达成共识并结束会议。填得比实际参会人数还多会导致永远无法达成、只能靠轮次上限硬收会，所以别超过群聊里通常会到会的人数。"
                value={values.meeting.minAgree}
                min={1}
                max={64}
                onChange={(v) => patch((p) => ({ ...p, meeting: { ...p.meeting, minAgree: v } }))}
              />
              <ToggleRow
                label="允许表决"
                desc="开启 = 会议里可以发起正式表决（按票数定结论，适合有明确分歧的选型/决策会）；关闭 = 只能讨论到共识，不投票（适合只是同步信息、对齐口径的会）。"
                value={values.meeting.allowVote}
                onChange={(v) => patch((p) => ({ ...p, meeting: { ...p.meeting, allowVote: v } }))}
              />
            </>
          )}

          {tab === "session" && (
            <>
              <Group
                title="执行中追加消息"
                hint="员工正在执行（模型思考 / 工具调用）时，你（单聊 / 群聊 @）再发一条消息的处理方式：打断 = 让员工在当前步骤停下，先处理这条（人发消息的语义）；排队 = 不打断，消息排进队列，当前工作结束后自动接续。群聊消息永不因「有人在跑」被拦截，这里只决定后台投喂给运行中员工时是打断还是排队。"
              />
              <SegRow
                label="追加消息模式"
                desc="默认打断：你发消息 = 让员工停下手上活先处理这条，适合追加修正/紧急需求；想保护正在跑的长任务不被插话就改成「排队」——消息后台自动入队，当前轮结束后按序处理（本轮模型读不到它）。与主程序「设置-通用 · 执行中追加消息」相互独立，各管各的。"
                value={values.chat.followupMode}
                options={[
                  { value: "steer", label: "打断" },
                  { value: "queue", label: "排队" },
                ]}
                onChange={(v) =>
                  patch((p) => ({ ...p, chat: { ...p.chat, followupMode: v as EmployeeModuleSettings["chat"]["followupMode"] } }))
                }
              />
              <Group
                title="定期重构"
                hint="只作用于员工单聊的主线会话：聊得够久就重开一条新会话、附一段交接说明，让上下文重新变干净。任务会话（一任务一条）永不重构，被叫停的会话不重构。"
              />
              <ToggleRow
                label="启用自动重构"
                desc="DSH 本身已有自动压缩（上下文到 80% 即压一次），本项解决的是反复压缩后「摘要的摘要」质量衰减：重开新会话 + 交接说明。代价是重开瞬间会丢失当前对话的细节上下文。默认关闭，观察确有质量下滑再开。"
                value={values.session.rebuildEnabled}
                onChange={(v) => patch((p) => ({ ...p, session: { ...p.session, rebuildEnabled: v } }))}
              />
              <SegRow
                label="触发维度"
                desc="决定「够久」怎么量：按轮次 = 对话来回合数累计；按任务数 = 这条主线会话期间完成的任务数累计。干杂活多、单轮长的员工适合按任务数，陪聊式长对话适合按轮次。"
                value={values.session.rebuildTrigger}
                options={[
                  { value: "turns", label: "按轮次" },
                  { value: "tasks", label: "按任务数" },
                ]}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    session: { ...p.session, rebuildTrigger: v as EmployeeModuleSettings["session"]["rebuildTrigger"] },
                  }))
                }
              />
              <NumRow
                label="轮次阈值（轮）"
                desc="触发维度选「按轮次」时生效：累计对话达到该轮数就重开会话。调小 = 更频繁重开、上下文更干净但交接更频繁；调大 = 上下文更连贯但更容易糊。"
                value={values.session.rebuildAfterTurns}
                min={5}
                max={1000}
                onChange={(v) => patch((p) => ({ ...p, session: { ...p.session, rebuildAfterTurns: v } }))}
              />
              <NumRow
                label="任务数阈值（个）"
                desc="触发维度选「按任务数」时生效：这条主线会话期间完成的任务数达到该值就重开会话。适合以任务为主、对话很短的员工。"
                value={values.session.rebuildAfterTasks}
                min={1}
                max={500}
                onChange={(v) => patch((p) => ({ ...p, session: { ...p.session, rebuildAfterTasks: v } }))}
              />
              <ToggleRow
                label="重建交接摘要"
                desc="开启后，重开会话时先用模型通读旧会话的档案消息，生成一段中文交接摘要附在交接说明最前面（关闭时只给确定性锚点，不读旧消息、不调模型）。模型未注入或调用失败时自动回退为纯锚点，不阻断重开。需要先打开上面的「启用自动重构」。"
                value={values.session.rebuildSummaryEnabled}
                onChange={(v) => patch((p) => ({ ...p, session: { ...p.session, rebuildSummaryEnabled: v } }))}
              />
              <NumRow
                label="摘要字符预算（字）"
                desc="交接摘要最多保留多少字：模型返回超过就截断。太小会丢掉关键上下文，太大则交接说明很长。范围 200~4000。"
                value={values.session.rebuildSummaryMaxChars}
                min={200}
                max={4000}
                onChange={(v) => patch((p) => ({ ...p, session: { ...p.session, rebuildSummaryMaxChars: v } }))}
              />
              <div className={styles.ds}>
                DSH 自动压缩始终生效，与本开关互不影响：本开关只是在此之上再做一次「换新会话」，不是替代压缩。
              </div>
            </>
          )}

          {tab === "longconv" && (
            <>
              <Group
                title="统一长会话（P0-1 骨架）"
                hint="这里管数字员工（单聊 / 群聊 / 任务）的投喂上限、历史摘要、长期记忆与检索注入；与主程序「设置-通用 · 长会话」同构但独立持久化（此处落 employeeModule.longConversation，主程序落顶层 longConversation，互不影响）。"
              />
              <Group
                title="群聊摘要触发"
                hint="只影响「群聊投喂时要不要为超窗历史花一次 LLM 生成摘要」。DSH 自己的上下文压缩阈值属会话层配置（vendor compaction），本模块不控制、也不在这里调。"
              />
              <NumRow
                label="摘要触发阈值（0 ~ 1）"
                desc="窗口外历史字符量 ≥ 本比例 × 窗口字符量 时，才花一次模型调用把历史压成摘要；低于阈值直接附原文（更接近旧行为、零模型成本）。默认 0.8。调小 = 更早摘要、更省窗口但更容易丢细节；调大 = 更多原文、更吃上下文。"
                decimals={2}
                value={values.longConversation.dialog.slidingWindow.compactionThresholdRatio}
                min={0.5}
                max={0.95}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: {
                      ...p.longConversation,
                      dialog: {
                        ...p.longConversation.dialog,
                        slidingWindow: {
                          ...p.longConversation.dialog.slidingWindow,
                          compactionThresholdRatio: v,
                        },
                      },
                    },
                  }))
                }
              />
              <div className={styles.ds}>
                「保留原文尾部比例」（0.16）是 DSH 压缩层参数，数字员工侧无消费者，故不在此页提供 —— 群聊窗口固定为最近 8 条原文。
              </div>
              <Group
                title="群聊投喂"
                hint="真人消息 @ 或投喂团队 管家 时，单条消息最多转交多少字（P0-3 参数化）。默认 400，与参数化前硬截断行为一致；改小 → 更省上下文，改大 → 更少丢后半段。@ 解析始终用原文，不受本上限影响。"
              />
              <NumRow
                label="投喂单条字数上限"
                desc="超过上限的消息截断前 N 字投喂，并在聊天室回执提示。默认 400。"
                value={values.longConversation.dialog.feedTruncateChars}
                min={100}
                max={4000}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: {
                      ...p.longConversation,
                      dialog: { ...p.longConversation.dialog, feedTruncateChars: v },
                    },
                  }))
                }
              />
              <NumRow
                label="聊天室消息字数上限"
                desc="群聊聊天室单条消息入库上限（P1-1 参数化）。默认 2000，与参数化前 dasep_chat_message.content 约束一致；改小 → 更省库容，改大 → 允许更长消息入群。"
                value={values.longConversation.dialog.chatMessageMaxChars}
                min={200}
                max={8000}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: {
                      ...p.longConversation,
                      dialog: { ...p.longConversation.dialog, chatMessageMaxChars: v },
                    },
                  }))
                }
              />
              <Group title="历史摘要" hint="DSH 自动压缩本就带 LLM 摘要（8 段结构）；本组是统一控制位与上限。" />
              <ToggleRow
                label="启用历史摘要"
                desc="对话历史过旧时由模型总结成摘要替换旧消息（P0-2 接线；现状由 DSH compaction 兜底）。默认开启。"
                value={values.longConversation.summary.enabled}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: { ...p.longConversation, summary: { ...p.longConversation.summary, enabled: v } },
                  }))
                }
              />
              <NumRow
                label="摘要段字数上限"
                desc="单段摘要的最大字符数，防止反复压缩后「摘要的摘要」无限膨胀。默认 1200。"
                value={values.longConversation.summary.maxChars}
                min={200}
                max={8000}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: { ...p.longConversation, summary: { ...p.longConversation.summary, maxChars: v } },
                  }))
                }
              />
              <ToggleRow
                label="长消息摘要兜底"
                desc="单条群聊消息超过「投喂单条字数上限」时，由模型提炼要点替代硬截断（P0-3b 接线）。默认关闭 = 现状硬截断行为；开启后 LLM 失败自动回落硬截断，不阻断投喂。"
                value={values.longConversation.summary.longMessageFallback}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: { ...p.longConversation, summary: { ...p.longConversation.summary, longMessageFallback: v } },
                  }))
                }
              />
              <Group
                title="长期记忆"
                hint="SELF.md / TEAM.md / 群内成员 md 的注入总闸与预算。这里关掉 = 全体员工都不注入（不改员工个人开关，也不删文件）。"
              />
              <ToggleRow
                label="启用长期记忆"
                desc="模块级总闸，与员工表单里的「长期记忆」是「与」关系：两个都开才注入（SELF.md / TEAM.md / 群内成员 md）。关掉 = 本轮提示词不带记忆段，也不注入检索段，但**不删除**已有 md（随时开回来即恢复）；员工级开关仍然单独控制个人。"
                value={values.longConversation.memory.enabled}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: { ...p.longConversation, memory: { ...p.longConversation.memory, enabled: v } },
                  }))
                }
              />
              <NumRow
                label="注入字符预算（字）"
                desc="单段记忆注入提示词的字符上限（SELF.md / TEAM.md / 群内成员 md 各自计算）。默认 4000；调小 = 更省上下文但可能截掉长状态，调大 = 状态更完整但更吃窗口。"
                value={values.longConversation.memory.sectionCharBudget}
                min={500}
                max={16000}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: { ...p.longConversation, memory: { ...p.longConversation.memory, sectionCharBudget: v } },
                  }))
                }
              />
              <Group
                title="历史检索注入"
                hint="P1-2 接线：按当前会话主题用 FTS5 检索相关历史消息（会话维度 + 群聊聊天室），作为「检索记忆段」补充注入提示词。默认关闭 = 与落地前行为完全一致（全量注入不变）；开启后每次装配额外带一段相关历史（LLM 失败不影响，纯 SQL 检索无额外模型调用）。"
              />
              <ToggleRow
                label="启用历史检索注入"
                desc="开启后会话装配时注入「检索记忆段」（topK 条相关历史消息 + 字符预算截断）。默认关 = 等价现状全量注入。"
                value={values.longConversation.memory.retrieval.enabled}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: {
                      ...p.longConversation,
                      memory: { ...p.longConversation.memory, retrieval: { ...p.longConversation.memory.retrieval, enabled: v } },
                    },
                  }))
                }
              />
              <NumRow
                label="检索条数（topK）"
                desc="每次装配召回的相关历史消息条数。默认 5，上限 20。"
                value={values.longConversation.memory.retrieval.topK}
                min={1}
                max={20}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: {
                      ...p.longConversation,
                      memory: { ...p.longConversation.memory, retrieval: { ...p.longConversation.memory.retrieval, topK: v } },
                    },
                  }))
                }
              />
              <NumRow
                label="检索段字符预算（字）"
                desc="「检索记忆段」注入提示词的字符上限（超预算截断标注）。默认 1200。"
                value={values.longConversation.memory.retrieval.charBudget}
                min={200}
                max={4000}
                onChange={(v) =>
                  patch((p) => ({
                    ...p,
                    longConversation: {
                      ...p.longConversation,
                      memory: { ...p.longConversation.memory, retrieval: { ...p.longConversation.memory.retrieval, charBudget: v } },
                    },
                  }))
                }
              />
              <div className={styles.ds}>
                除「保留原文尾部比例」（DSH 压缩层参数，员工侧不消费）外，本组各项均已接线生效：投喂/入库上限、群聊摘要触发与上限、长消息摘要兜底、长期记忆开关与预算、历史检索注入。
              </div>
            </>
          )}

          {tab === "memory" && <MemoryManager />}

          {tab === "routine" && (
            <>
              <Group
                title="两类职责的总闸"
                hint="这里关掉的是「这一整类」，所有员工的所有这类职责一起静默（定义保留，随时能开回来）。只想停某一条，去员工详情里关那一条 —— 两层是「与」关系：总闸开、单条开，才会被叫醒。"
              />
              <ToggleRow
                label="定时职责（按点自己开工）"
                desc="开启 = 员工按各自设定的时间（每天几点 / 每周哪几天 / 每隔几小时）自己醒来干活，不需要人发话。典型用法：每天早上出选题、每周五出周报、每小时巡检一次数据源。关闭 = 所有定时职责不再到点触发（已排的班次保留，开回来继续）。"
                value={values.routine.scheduleEnabled}
                onChange={(v) => patch((p) => ({ ...p, routine: { ...p.routine, scheduleEnabled: v } }))}
              />
              <ToggleRow
                label="事件职责（按事自己开工）"
                desc="开启 = 业务上发生特定事情时自动叫醒员工：任务完成、任务被叫停、会议收会。典型用法：任务一完成就自动写复盘、会议一收会就整理纪要和后续任务。关闭 = 事件照常入队但不分发，重新打开后会把积压的事件补发一轮。"
                value={values.routine.eventEnabled}
                onChange={(v) => patch((p) => ({ ...p, routine: { ...p.routine, eventEnabled: v } }))}
              />

              <Group
                title="限流与补偿"
                hint="员工被叫醒 = 起来跑一轮模型调用，是真金白银和真占并发。这两项决定「同一时刻最多起几个」和「睡过头了要不要补跑」。"
              />
              <NumRow
                label="单轮唤醒上限（条）"
                desc="巡检每 60 秒一轮，一轮最多叫醒这么多条职责，剩下的顺延到下一轮。同一时刻有十几条到点时，全叫醒会同时起十几个会话、把并发和 CPU 一次吃满。建议 2~4：既能保证准点，又不会造成瞬间峰值。上限 10。"
                value={values.routine.maxRunsPerTick}
                min={1}
                max={10}
                onChange={(v) => patch((p) => ({ ...p, routine: { ...p.routine, maxRunsPerTick: v } }))}
              />
              <NumRow
                label="逾期补偿窗口（分钟）"
                desc="电脑合盖一夜再打开时，这段时间内错过的班次才算「还要补」；超过窗口的直接跳过、只排下一轮。填 0 = 只跑正好到点的那一次，更早的一律不补。调大 = 更不容易漏活，但睡眠久了醒来的第一轮会连续唤醒多次、烧掉不少额度。建议 15~60。上限 1440（一天）。"
                value={values.routine.catchUpMinutes}
                min={0}
                max={1440}
                onChange={(v) => patch((p) => ({ ...p, routine: { ...p.routine, catchUpMinutes: v } }))}
              />

              <Group title="怎么建具体职责" hint="这里只有总闸与限流。每条职责（谁、负责什么、按什么时间或什么事件）在员工详情里逐条创建，可以单独启用/暂停。" />
              <div className={styles.ds}>
                提醒：定时职责按本机时区执行，且依赖 DSH 进程在跑 —— 关掉程序期间不会触发，下次打开按「逾期补偿窗口」决定补不补。
              </div>
            </>
          )}

          {tab === "storage" && (
            <>
              <Group
                title="数字员工的文件放哪"
                hint="长期记忆（SELF.md / TEAM.md）、默认工作目录、任务产物都落在下面这一条路径下。默认不设置 = 用 .dasep 目录（与程序配置、数据库同根，方便整体备份）；换到其他盘 = 之后新产生的文件按原结构落到那里。"
              />
              <div className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.lb}>资源目录</div>
                  <div className={styles.ds}>
                    点「选择目录」挑一个文件夹即生效（自动保存，不用重启）。留空或点「恢复默认」= 回到 .dasep。
                    <br />
                    只影响文件：任务板、花名册、聊天记录这些结构化数据仍在应用业务库里，不跟着搬；DSH 自己的会话文件也不动。
                  </div>
                </div>
                <div className={s.dirBox}>
                  <div
                    className={paths !== null && paths.isCustom ? s.dirPath : `${s.dirPath} ${s.dirPathDefault}`}
                    title={paths?.root ?? ""}
                  >
                    {/* 后端没回读成功时，退回显示配置值本身（而不是永远「读取中…」骗人） */}
                    {paths !== null
                      ? paths.root
                      : values.storage.resourceRoot !== ""
                        ? values.storage.resourceRoot
                        : "默认（.dasep）"}
                  </div>
                  <div className={s.dirBtns}>
                    <button
                      type="button"
                      className={`${s.dirBtn} ${s.dirBtnPrimary}`}
                      onClick={() => void chooseDir()}
                      disabled={picking || !loadedRef.current}
                      title={loadedRef.current ? "打开系统文件夹选择框" : "配置读取失败时不能改（防覆盖）"}
                    >
                      {picking ? "选择中…" : "选择目录…"}
                    </button>
                    <button
                      type="button"
                      className={s.dirBtn}
                      onClick={() => applyRoot("")}
                      disabled={picking || paths === null || !paths.isCustom}
                    >
                      恢复默认
                    </button>
                  </div>
                </div>
              </div>

              <Group
                title="换目录后的结构（不变，只换根）"
                hint="下面是当前生效的真实路径。换目录后这些路径里的前缀整体替换，子目录名与层级一字不差 —— 所以换回去、或把整个目录拷走备份，都能原样接上。"
              />
              <div className={s.dirTree}>
                <div>
                  个人长期记忆：<code>{paths === null ? "<资源目录>/employee/employees/&lt;员工ID&gt;/SELF.md" : `${paths.stateRoot}/employees/<员工ID>/SELF.md`}</code>
                </div>
                <div>
                  群聊长期记忆：<code>{paths === null ? "<资源目录>/employee/teams/&lt;群ID&gt;/TEAM.md" : `${paths.stateRoot}/teams/<群ID>/TEAM.md`}</code>
                </div>
                <div>
                  工作目录与产物：<code>{paths === null ? "<资源目录>/workspaces/" : `${paths.workspacesRoot}/`}</code>
                  （<code>team-&lt;群名&gt;/</code> 群工作空间：群聊与任务共用；<code>employee-&lt;员工UUID&gt;/</code> 个人空间：单聊专用）
                </div>
              </div>
              <div className={styles.ds}>
                不跟着搬的：应用业务库 <code>~/.dasep/storage/dasep.db</code>（任务板 / 花名册 / 聊天记录，与其他模块共用一个库）、DSH 的 <code>~/.dasep/dsh</code>（配置与原生会话文件）。
                <br />
                历史数据不迁移：切换前已经生成的文件留在旧目录，不自动搬、也不删；想让它们也进新目录，手动把旧目录里的
                <code>employee/</code>、<code>workspaces/</code> 两个文件夹拷过去即可（结构同名，直接覆盖合并）。
              </div>
            </>
          )}

        </div>
      </div>
    </>
  );
}

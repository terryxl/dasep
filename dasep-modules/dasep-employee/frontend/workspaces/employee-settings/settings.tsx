/**
 * 数字员工模块设置页（插件化）。
 * 由 dasep-employee/frontend/index.ts 经 registerSetting 贡献，插入壳设置弹窗左栏。
 *
 * 版式对齐「系统管理」页（左侧二级子菜单 + 右侧配置区）；行控件复用公共
 * `settingsStyles`（与「模型与智能」设置页同源），仅子菜单框架与数字输入框自写样式。
 *
 * 数据链路（与「任务并发阀门 / 默认工作空间」同一条桥、同一个文件）：
 *   读 = `client.getDesktopConfig()` 取顶层 `employeeModule` → `parseEmployeeModuleSettings`
 *        合并代码默认（缺哪个字段用哪个默认，脏值逐字段回落）；
 *   写 = `client.setDesktopConfig({ employeeModule: {...} })`（顶层键整体替换 + 原子落盘
 *        到 `~/.dasep/dasep-desktop/config.yml`）。
 * 类型 + 代码级默认值在 `@domain/employee-settings`（后端消费同一份，改默认只改那里）。
 */
import { useCallback, useEffect, useState } from "react";
import { createRpcClient, settingsStyles as styles } from "@dasep-ai/component";
import {
  DEFAULT_EMPLOYEE_MODULE_SETTINGS,
  parseEmployeeModuleSettings,
  type EmployeeModuleSettings,
} from "@domain/index";
import s from "./settings-page.module.scss";

const client = createRpcClient();

/* ── 左栏子菜单 ──────────────────────────────────────────────────────────── */

const TABS = [
  { id: "assign", label: "派发与意图" },
  { id: "sla", label: "SLA 看门狗" },
  { id: "fault", label: "容错与审批" },
  { id: "match", label: "选人匹配" },
  { id: "meeting", label: "会议" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/* ── 行控件（复用 settingsStyles 的 .row/.lb/.ds/.sw/.seg） ──────────────── */

function NumRow(props: {
  label: string
  desc?: string
  value: number
  min: number
  max: number
  step?: number
  onChange: (v: number) => void
}) {
  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.lb}>{props.label}</div>
        {props.desc ? <div className={styles.ds}>{props.desc}</div> : null}
      </div>
      <input
        className={s.num}
        type="number"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
    </div>
  );
}

function ToggleRow(props: { label: string; desc?: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.lb}>{props.label}</div>
        {props.desc ? <div className={styles.ds}>{props.desc}</div> : null}
      </div>
      <button
        type="button"
        className={`${styles.sw}${props.value ? " on" : ""}`}
        aria-pressed={props.value}
        onClick={() => props.onChange(!props.value)}
      />
    </div>
  );
}

function SegRow(props: {
  label: string
  desc?: string
  value: string
  options: readonly { value: string; label: string }[]
  onChange: (v: string) => void
}) {
  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.lb}>{props.label}</div>
        {props.desc ? <div className={styles.ds}>{props.desc}</div> : null}
      </div>
      <div className={styles.seg}>
        {props.options.map((o) => (
          <button
            key={o.value}
            type="button"
            className={`${styles.segItem}${o.value === props.value ? " on" : ""}`}
            onClick={() => props.onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ── 页面 ───────────────────────────────────────────────────────────────── */

export default function EmployeeSettings() {
  const [tab, setTab] = useState<TabId>("assign");
  const [values, setValues] = useState<EmployeeModuleSettings>(DEFAULT_EMPLOYEE_MODULE_SETTINGS);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  // 挂载拉一次：config.yml 的 employeeModule → 合并代码默认回填表单。
  useEffect(() => {
    let on = true;
    void (async () => {
      try {
        const cfg = (await client.getDesktopConfig()) as Record<string, unknown>;
        if (on) setValues(parseEmployeeModuleSettings(cfg.employeeModule));
      } catch {
        /* 读失败保留代码默认（与后端回落口径一致，不打断设置页） */
      }
    })();
    return () => {
      on = false;
    };
  }, []);

  const patch = useCallback((fn: (v: EmployeeModuleSettings) => EmployeeModuleSettings) => {
    setValues((v) => fn(v));
    setDirty(true);
    setMsg(null);
  }, []);

  const save = useCallback(async () => {
    setBusy(true);
    setMsg(null);
    try {
      const cfg = (await client.setDesktopConfig({ employeeModule: values })) as Record<string, unknown>;
      // 以落盘后的整份配置为准（手改 yml 的脏值在这里被纠回）。
      setValues(parseEmployeeModuleSettings(cfg.employeeModule));
      setDirty(false);
      setMsg("已保存，后端下一轮巡检即生效");
    } catch (err) {
      setMsg(`保存失败：${String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [values]);

  return (
    <div className={s.frame}>
      <nav className={s.side}>
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`${s.sideItem}${tab === t.id ? ` ${s.sideOn}` : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <div className={s.pane}>
        <div className={styles.wmHead}>
          <div>
            <div className={styles.wmTitle}>数字员工</div>
            <div className={styles.wmSub}>派单 / SLA / 容错 / 匹配 / 会议 · 保存后即时生效（后端每轮现读配置）</div>
          </div>
        </div>

        {tab === "assign" && (
          <>
            <div className={styles.gt}>任务派发</div>
            <ToggleRow
              label="派单前人工审核"
              desc="开启后 Lead 拆分出的任务先挂起等真人确认，再分配给执行员工（当前版本先保存配置位，审核流程落地后自动生效）"
              value={values.assign.assignReviewEnabled}
              onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, assignReviewEnabled: v } }))}
            />
            <SegRow
              label="审核超时动作"
              desc="人工审核超时后的处理方式"
              value={values.assign.reviewTimeoutAction}
              options={[
                { value: "auto-approve", label: "自动放行" },
                { value: "reject", label: "拒绝" },
                { value: "escalate", label: "转真人升级" },
              ]}
              onChange={(v) =>
                patch((p) => ({ ...p, assign: { ...p.assign, reviewTimeoutAction: v as EmployeeModuleSettings["assign"]["reviewTimeoutAction"] } }))
              }
            />
            <NumRow
              label="审核超时（分钟）"
              value={values.assign.reviewTimeoutMinutes}
              min={1}
              max={1440}
              onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, reviewTimeoutMinutes: v } }))}
            />
            <NumRow
              label="单次派单上限（条）"
              desc="Lead 一次 task_assign 最多创建的任务数，防止一次调用刷满任务板"
              value={values.assign.maxItemsPerCall}
              min={1}
              max={32}
              onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, maxItemsPerCall: v } }))}
            />
            <div className={styles.gt}>Lead 意图链</div>
            <NumRow
              label="兜底超时（秒）"
              desc="真人消息投喂 Lead 后，超过该时长未给出判定 → 回执聊天室并置终态"
              value={values.assign.intentAwaitingTimeoutSeconds}
              min={5}
              max={3600}
              onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, intentAwaitingTimeoutSeconds: v } }))}
            />
            <NumRow
              label="消费重试上限（次）"
              desc="意图处理连续失败超过该次数 → 置 failed 终态（毒丸隔离，不再阻塞队列）"
              value={values.assign.intentMaxAttempts}
              min={1}
              max={10}
              onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, intentMaxAttempts: v } }))}
            />
            <SegRow
              label="花名册范围"
              desc="@ 匹配时可选的员工范围"
              value={values.assign.intentRosterMode}
              options={[
                { value: "team-and-all", label: "团队成员 ∪ 全库" },
                { value: "team-only", label: "仅本团队" },
              ]}
              onChange={(v) =>
                patch((p) => ({ ...p, assign: { ...p.assign, intentRosterMode: v as EmployeeModuleSettings["assign"]["intentRosterMode"] } }))
              }
            />
            <NumRow
              label="长文本拆分阈值（字）"
              desc="目标文本按分隔符拆分时，单段超过该字数整段保留不硬截"
              value={values.assign.goalSplitMaxChars}
              min={20}
              max={2000}
              onChange={(v) => patch((p) => ({ ...p, assign: { ...p.assign, goalSplitMaxChars: v } }))}
            />
          </>
        )}

        {tab === "sla" && (
          <>
            <div className={styles.gt}>停滞与超时阈值（分钟）</div>
            <NumRow
              label="产出停滞"
              desc="任务产出超过该时长无更新 → stale 催办"
              value={values.sla.outputStallMinutes}
              min={1}
              max={1440}
              onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, outputStallMinutes: v } }))}
            />
            <NumRow
              label="进度停滞"
              desc="任务进度超过该时长无更新 → stale 催办"
              value={values.sla.progressStallMinutes}
              min={1}
              max={1440}
              onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, progressStallMinutes: v } }))}
            />
            <NumRow
              label="升级阈值"
              desc="停滞超过该时长 → overdue"
              value={values.sla.escalateMinutes}
              min={1}
              max={1440}
              onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, escalateMinutes: v } }))}
            />
            <NumRow
              label="总时限"
              desc="进入执行起超过该时长 → overdue"
              value={values.sla.deadlineMinutes}
              min={5}
              max={10080}
              onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, deadlineMinutes: v } }))}
            />
            <div className={styles.gt}>超时处置</div>
            <ToggleRow
              label="overdue 自动回收"
              desc="开启 = 超时任务自动释放退回待认领并通知 Lead；关闭 = 只催办不动任务"
              value={values.sla.autoRecycle}
              onChange={(v) => patch((p) => ({ ...p, sla: { ...p.sla, autoRecycle: v } }))}
            />
          </>
        )}

        {tab === "fault" && (
          <>
            <div className={styles.gt}>容错闭环</div>
            <NumRow
              label="瞬态失败重试上限（次）"
              desc="瞬态故障（超时/网络/限流）自动退回重试的最大次数，达到即转死信等人工"
              value={values.fault.maxRetries}
              min={0}
              max={20}
              onChange={(v) => patch((p) => ({ ...p, fault: { ...p.fault, maxRetries: v } }))}
            />
            <div className={styles.gt}>审批</div>
            <ToggleRow
              label="允许 Lead 代批"
              desc="开启 = Lead 可代批「沙箱内改文件」类低危授权；关闭 = 一律等真人在任务板确认"
              value={values.fault.leadProxyEnabled}
              onChange={(v) => patch((p) => ({ ...p, fault: { ...p.fault, leadProxyEnabled: v } }))}
            />
            <NumRow
              label="授权请求存活（分钟）"
              desc="员工授权请求的存活时长（由会话侧消费；当前版本先保存配置位，接线后自动生效）"
              value={values.fault.approvalTimeoutMinutes}
              min={1}
              max={1440}
              onChange={(v) => patch((p) => ({ ...p, fault: { ...p.fault, approvalTimeoutMinutes: v } }))}
            />
          </>
        )}

        {tab === "match" && (
          <>
            <div className={styles.gt}>打分权重（0 ~ 1）</div>
            <NumRow
              label="语义标签命中"
              step={0.05}
              value={values.match.weightTags}
              min={0}
              max={1}
              onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightTags: v } }))}
            />
            <NumRow
              label="职责/人设关键词"
              step={0.05}
              value={values.match.weightKeyword}
              min={0}
              max={1}
              onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightKeyword: v } }))}
            />
            <NumRow
              label="当前负载"
              step={0.05}
              value={values.match.weightLoad}
              min={0}
              max={1}
              onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightLoad: v } }))}
            />
            <NumRow
              label="近期成功率"
              step={0.05}
              value={values.match.weightSuccess}
              min={0}
              max={1}
              onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, weightSuccess: v } }))}
            />
            <div className={styles.gt}>负载基准</div>
            <NumRow
              label="负载满分（个在办任务）"
              desc="在办任务达到该数 → 负载项 0 分；团队级可在团队 routingPolicy 里按 strategy/maxMembers 收窄"
              value={values.match.loadFull}
              min={1}
              max={100}
              onChange={(v) => patch((p) => ({ ...p, match: { ...p.match, loadFull: v } }))}
            />
          </>
        )}

        {tab === "meeting" && (
          <>
            <div className={styles.gt}>会议默认策略</div>
            <NumRow
              label="轮次上限"
              desc="创建会议未显式传策略时的缺省轮次，达到后须收会"
              value={values.meeting.maxRounds}
              min={1}
              max={20}
              onChange={(v) => patch((p) => ({ ...p, meeting: { ...p.meeting, maxRounds: v } }))}
            />
            <NumRow
              label="共识最少同意人数"
              value={values.meeting.minAgree}
              min={1}
              max={64}
              onChange={(v) => patch((p) => ({ ...p, meeting: { ...p.meeting, minAgree: v } }))}
            />
            <ToggleRow
              label="允许表决"
              desc="会议中是否允许发起正式表决"
              value={values.meeting.allowVote}
              onChange={(v) => patch((p) => ({ ...p, meeting: { ...p.meeting, allowVote: v } }))}
            />
          </>
        )}

        <div className={s.foot}>
          <button type="button" className={styles.saveBtn} disabled={busy || !dirty} onClick={() => void save()}>
            {busy ? "保存中…" : "保存"}
          </button>
          <span className={styles.hint}>{msg ?? (dirty ? "有未保存的修改" : "改动保存在 config.yml，与主程序设置同源")}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * 系统详情页（设置 · 业务系统 → 系统接入 → 行内「设置」进入）。
 *
 * ★ 2026-11-20 用户要求：原来「编辑 / 凭据 / 契约」三个弹出框合并成**一个页面**，
 *   页内三个页签（基本信息 · 登录凭据 · 契约），**每个页签自己的保存类按钮留在自己的页签里**，
 *   不再共用弹框底部。好处：改一条系统登记不用连续开关三次弹框，写操作与上下文也不串。
 *
 * ★ 三个页签的内容都铺满可用区域（不是弹框那种固定宽高的小盒子）：外层 flex 列，
 *   页签头固定、内容区 `flex:1 + overflow:auto`，动作条贴在该页签内容底部。
 *
 * ★ 「契约」页签的顺序（用户 2026-11-20 指定）：**上传契约卡片在上，已上传清单在下**。
 *
 * ★ 口径与清单页完全一致（同一批 RPC、同一套状态文案，见 `system-dto.ts`）：
 *   契约「提交」才合并进系统唯一正式契约；「删除记录」只删上传登记，不动文件 / 工具 / 表单数据。
 */
import { useCallback, useEffect, useState } from "react";
import { createDshRpc } from "@dasep-ai/common";
import { ConfirmDialog, settingsStyles } from "@dasep-ai/component";
import {
  RPC,
  STATE_LABEL,
  STATE_TIP,
  STATUS_LABEL,
  callRpc,
  defaultWorkspaceDir,
  emptyUpload,
  type ContractDto,
  type EditDraft,
  type SpecFileDto,
  type SpecValidation,
  type SystemDto,
  type UploadDraft,
} from "./system-dto.ts";
import ViewLayoutSettings from "./ViewLayoutSettings.tsx";
import styles from "./business-system.module.scss";

type Tab = "basic" | "cred" | "contract" | "ui" | "source";

/**
 * 五个页签：前三个是系统登记本身（基本信息 / 登录凭据 / 契约），
 * 后两个是把原「UI设置」页拆进来的（UI设置 = 表单列与菜单 / 契约源码 = 整份文本）。
 */
const TABS: readonly { id: Tab; label: string; hint: string }[] = [
  { id: "basic", label: "基本信息", hint: "名称、编码、实例名、系统地址与备注" },
  { id: "cred", label: "登录凭据", hint: "加密入库，页面不回显" },
  { id: "contract", label: "契约", hint: "上传 / 验证 / 提交 / 覆盖报告" },
  { id: "ui", label: "UI设置", hint: "挑表单、调列顺序与列名、左树顺序，改完直接写回契约" },
  { id: "source", label: "契约源码", hint: "整份契约文本，可直接改路径 / 接口" },
];

export default function SystemDetailPage({
  system,
  onBack,
  onChanged,
}: {
  /** 进入时的系统快照（保存后会就地更新本页展示）。 */
  system: SystemDto;
  onBack: () => void;
  /** 任一项保存成功后的回调：让清单页重拉（计数 / 状态 / 凭据徽标随之更新）。 */
  onChanged: () => void;
}) {
  const [tab, setTab] = useState<Tab>("basic");
  /** 本页自己持有的系统快照（保存后立刻反映，不用等清单页回来）。 */
  const [sys, setSys] = useState<SystemDto>(system);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  /** 保存类动作的进行中标记（'basic' / 'cred' / 'credClear'）。 */
  const [busy, setBusy] = useState<"" | "basic" | "cred" | "credClear" | "commit">("");

  // ── 基本信息草稿 ──
  const [draft, setDraft] = useState<EditDraft>(() => ({
    id: system.id,
    name: system.name,
    systemCode: system.systemCode,
    instanceName: system.instanceName,
    modulesText: system.modules.join(", "),
    note: system.note,
    baseUrl: system.baseUrl ?? "",
  }));

  // ── 凭据草稿（已配置的值永不回显；留空 = 保持不变）──
  const [credUsername, setCredUsername] = useState("");
  const [credPassword, setCredPassword] = useState("");
  const [credToken, setCredToken] = useState("");

  // ── 契约页 ──
  const [contracts, setContracts] = useState<ContractDto[]>([]);
  const [ctLoading, setCtLoading] = useState(true);
  const [specFiles, setSpecFiles] = useState<SpecFileDto[]>([]);
  const [upload, setUpload] = useState<UploadDraft>(emptyUpload);
  const [validation, setValidation] = useState<SpecValidation | null>(null);
  const [upBusy, setUpBusy] = useState<"" | "validating" | "importing">("");
  const [report, setReport] = useState<{ title: string; text: string } | null>(null);
  /** 待确认删除的上传记录（null = 没有）。 */
  const [delRecord, setDelRecord] = useState<{ id: number; name: string } | null>(null);

  const fail = useCallback((message: string) => {
    setError(message);
    setOk("");
  }, []);

  const loadContracts = useCallback(async () => {
    setCtLoading(true);
    try {
      const res = await createDshRpc().call<{ contracts: ContractDto[] }>(RPC.contractList, {
        args: { systemId: system.id },
      });
      setContracts(res.contracts ?? []);
      setError("");
    } catch (e: unknown) {
      fail(String((e as Error)?.message ?? e));
    } finally {
      setCtLoading(false);
    }
  }, [system.id, fail]);

  const loadSpecFiles = useCallback(async () => {
    try {
      const workspaceDir = await defaultWorkspaceDir();
      const res = await createDshRpc().call<{ files: SpecFileDto[] }>(RPC.specFiles, {
        args: workspaceDir !== undefined ? { workspaceDir } : {},
      });
      setSpecFiles(res.files ?? []);
    } catch {
      // 工作空间列不出来不是错误：还能选本地文件
      setSpecFiles([]);
    }
  }, []);

  useEffect(() => {
    void loadContracts();
    void loadSpecFiles();
  }, [loadContracts, loadSpecFiles]);

  // ── 基本信息 ──
  const saveBasic = async () => {
    if (draft.name.trim() === "") {
      fail("系统名称不能为空");
      return;
    }
    setBusy("basic");
    setError("");
    const done = await callRpc(
      RPC.upsert,
      {
        id: draft.id,
        name: draft.name,
        systemCode: draft.systemCode,
        instanceName: draft.instanceName,
        modules: draft.modulesText
          .split(/[,，]/)
          .map((m) => m.trim())
          .filter((m) => m !== ""),
        note: draft.note,
        baseUrl: draft.baseUrl,
      },
      fail,
    );
    setBusy("");
    if (done) {
      setSys((prev) => ({
        ...prev,
        name: draft.name,
        systemCode: draft.systemCode,
        instanceName: draft.instanceName,
        note: draft.note,
        baseUrl: draft.baseUrl,
        modules: draft.modulesText
          .split(/[,，]/)
          .map((m) => m.trim())
          .filter((m) => m !== ""),
      }));
      setOk("基本信息已保存。");
      onChanged();
    }
  };

  // ── 登录凭据 ──
  const saveCred = async () => {
    setBusy("cred");
    setError("");
    const done = await callRpc(
      RPC.credSet,
      { systemId: sys.id, username: credUsername, password: credPassword, token: credToken },
      fail,
    );
    setBusy("");
    if (done) {
      setCredUsername("");
      setCredPassword("");
      setCredToken("");
      setSys((prev) => ({ ...prev, credential: { configured: true, username: credUsername } }));
      setOk("登录凭据已加密保存。");
      onChanged();
    }
  };

  const clearCred = async () => {
    setBusy("credClear");
    setError("");
    if (await callRpc(RPC.credClear, { systemId: sys.id }, fail)) {
      setSys((prev) => ({ ...prev, credential: { configured: false, username: "" } }));
      setOk("登录凭据已清除。");
      onChanged();
    }
    setBusy("");
  };

  // ── 契约 ──
  const commitContract = async (c: ContractDto) => {
    setBusy("commit");
    setError("");
    try {
      // 直接调（不走 callRpc）——要拿 `warnings`：契约里提交/申请类端点没标 x-risk-level 的软提示
      const res = await createDshRpc().call<{ warnings?: string[] }>(RPC.contractCommit, {
        args: { contractId: c.id },
      });
      const warnings = Array.isArray(res?.warnings)
        ? res.warnings.filter((w): w is string => typeof w === "string" && w.trim() !== "")
        : [];
      setOk(
        `${c.moduleScope === "" ? "default" : c.moduleScope} ${c.version} 已提交，合并进系统正式契约。`
        + (warnings.length > 0
          ? ` 风险提示（不阻断，${warnings.length} 条）：${warnings.join(" ｜ ")}`
          : ""),
      );
      void loadContracts();
      onChanged();
    } catch (e: unknown) {
      fail(String((e as Error)?.message ?? e));
    }
    setBusy("");
  };

  const showReport = async (c: ContractDto) => {
    try {
      const res = await createDshRpc().call<{ coverageReport?: string; coverageReportPath?: string }>(
        RPC.contractDetail,
        { args: { contractId: c.id } },
      );
      setReport({
        title: `覆盖报告 · ${c.moduleScope === "" ? "default" : c.moduleScope} ${c.version}`,
        text:
          res.coverageReport ??
          `未找到覆盖报告（${res.coverageReportPath ?? "先跑 openapi_coverage_report 再落盘 draft"}）`,
      });
      setError("");
    } catch (e: unknown) {
      fail(String((e as Error)?.message ?? e));
    }
  };

  const removeRecord = async (id: number) => {
    if (await callRpc(RPC.contractRemove, { contractId: id }, fail)) {
      setOk("上传记录已删除（已提交的契约文件、已生成的工具与表单数据都不受影响）。");
      setReport(null);
      void loadContracts();
      onChanged();
    }
  };

  const pickWorkspaceFile = (path: string) => {
    const hit = specFiles.find((f) => f.path === path);
    setUpload({ path, text: "", sourceName: hit?.name ?? "", moduleScope: upload.moduleScope, version: upload.version });
    setValidation(null);
    setError("");
  };

  const pickLocalFile = async (file: File, input: HTMLInputElement) => {
    setError("");
    setValidation(null);
    try {
      const text = await file.text();
      setUpload({ path: "", text, sourceName: file.name, moduleScope: upload.moduleScope, version: upload.version });
    } catch (e: unknown) {
      fail(`读取文件失败：${String((e as Error)?.message ?? e)}`);
    } finally {
      // 允许连续选同一个文件（多次上传同一份也能触发 onChange）
      input.value = "";
    }
  };

  const validateUpload = async () => {
    if (upload.path === "" && upload.text.trim() === "") {
      fail("先选择工作空间里的 openapi 文件，或点「选择本地文件」");
      return;
    }
    setUpBusy("validating");
    setError("");
    try {
      const workspaceDir = await defaultWorkspaceDir();
      const res = await createDshRpc().call<SpecValidation>(RPC.contractValidate, {
        args: {
          ...(upload.text.trim() !== "" ? { text: upload.text } : { path: upload.path }),
          ...(workspaceDir !== undefined ? { workspaceDir } : {}),
        },
      });
      setValidation(res);
    } catch (e: unknown) {
      setValidation(null);
      fail(String((e as Error)?.message ?? e));
    } finally {
      setUpBusy("");
    }
  };

  const importUpload = async () => {
    if (validation === null || !validation.ok) {
      fail("请先点「验证」，通过后才可导入");
      return;
    }
    setUpBusy("importing");
    setError("");
    const workspaceDir = await defaultWorkspaceDir();
    const done = await callRpc(
      RPC.contractImport,
      {
        systemId: sys.id,
        moduleScope: upload.moduleScope,
        version: upload.version,
        sourceName: upload.sourceName,
        ...(workspaceDir !== undefined ? { workspaceDir } : {}),
        ...(upload.text.trim() !== "" ? { text: upload.text } : { path: upload.path }),
      },
      fail,
    );
    setUpBusy("");
    if (done) {
      // 保留模块作用域，清掉文件与校验结果 —— 可以接着上传下一份（多次上传）
      setUpload({ path: "", text: "", sourceName: "", moduleScope: upload.moduleScope, version: "" });
      setValidation(null);
      setOk("已上传一份契约（草稿状态，提交后才生效）。");
      void loadContracts();
      void loadSpecFiles();
      onChanged();
    }
  };

  const stateChip = (
    <span
      className={`${styles.sysSt} ${
        sys.state === "enabled" ? styles.stOk : sys.state === "disabled" ? styles.stOff : styles.stWarn
      }`}
      title={STATE_TIP[sys.state] ?? "仅登记：系统已录入但未启用，不会出现在「全域数映」左树"}
    >
      {STATE_LABEL[sys.state] ?? sys.state}
    </span>
  );

  return (
    <div className={styles.detailPage}>
      {/* 页头：返回 + 系统身份（页面跳转的落点，不再是弹框） */}
      <div className={styles.detailHead}>
        <button type="button" className={styles.backBtn} onClick={onBack} title="返回系统接入清单">
          ← 返回系统接入
        </button>
        <div className={styles.detailIdentity}>
          <div className={styles.detailName}>
            {sys.name}
            {stateChip}
            <span
              className={`${styles.sysSt} ${sys.credential.configured ? styles.stOk : styles.stOff}`}
              title={sys.credential.configured ? `用户名：${sys.credential.username}` : "未配置登录凭据"}
            >
              {sys.credential.configured ? "已配置凭据" : "缺凭据"}
            </span>
          </div>
          <div className={styles.detailSub}>
            {sys.systemCode === "" ? "—" : sys.systemCode}
            <span className={styles.detailSep}>·</span>
            {sys.instanceName === "" ? "—" : sys.instanceName}
            <span className={styles.detailSep}>·</span>
            {sys.modules.length > 0 ? sys.modules.join("、") : "无模块作用域"}
          </div>
        </div>
      </div>

      {/* 页签 */}
      <div className={styles.detailTabs} role="tablist" aria-label="系统设置页签">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={tab === t.id ? `${styles.detailTab} ${styles.detailTabOn}` : styles.detailTab}
            onClick={() => {
              setTab(t.id);
              setError("");
              setOk("");
            }}
            title={t.hint}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error !== "" ? <div className={styles.detailNote} role="alert" data-kind="error">{error}</div> : null}
      {ok !== "" ? <div className={styles.detailNote} data-kind="ok">{ok}</div> : null}

      {/* 内容区：三个页签都铺满，各自带自己的动作条 */}
      <div
        className={
          tab === "source" || tab === "ui"
            ? `${styles.detailBody} ${styles.detailBodyFill}`
            : styles.detailBody
        }
      >
        {tab === "basic" ? (
          <div className={styles.detailPane}>
            <div className={styles.detailFields}>
              {[
                { key: "name", label: "名称", ph: "必填，如：用友 NC" },
                { key: "systemCode", label: "编码", ph: "如 yonyou / feishu（契约生成时的系统标识）" },
                { key: "instanceName", label: "实例名", ph: "可选，多实例系统区分用" },
                {
                  key: "baseUrl",
                  label: "系统地址（页面地址）",
                  ph: "如 http://localhost:3000 —— 你平时打开这个系统的网址；接口地址由契约里的来源自动识别，不用填这里",
                },
                { key: "modulesText", label: "模块作用域", ph: "逗号分隔，如 finance, supply" },
              ].map((f) => (
                <div className={styles.fieldRow} key={f.key}>
                  <div className={styles.fieldLb}>{f.label}</div>
                  <input
                    className={styles.fieldInput}
                    value={(draft as unknown as Record<string, string>)[f.key]}
                    placeholder={f.ph}
                    onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                  />
                </div>
              ))}
              <div className={`${styles.fieldRow} ${styles.fieldRowTop}`}>
                <div className={styles.fieldLb}>备注</div>
                <textarea
                  className={`${styles.fieldInput} ${styles.fieldTextarea}`}
                  value={draft.note}
                  placeholder="可选：接入说明、环境信息、负责人等（支持多行）"
                  rows={4}
                  onChange={(e) => setDraft({ ...draft, note: e.target.value })}
                />
              </div>
            </div>
            {/* 保存直接跟在输入框下面（2026-11-20 用户要求：不要底部通栏动作条、不要「还原」） */}
            <div className={styles.detailActions}>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={busy === "basic"}
                onClick={() => void saveBasic()}
              >
                {busy === "basic" ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        ) : tab === "cred" ? (
          <div className={styles.detailPane}>
            <div className={styles.detailFields}>
              <div className={styles.detailHint}>
                留空的字段保持不变；保存后立即加密入库（~/.dasep/openapi-forge/secrets.json），
                本页不回显、也不导出已有值。生成工具时随连接器一起生效。
              </div>
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>用户名</div>
                <input
                  className={styles.fieldInput}
                  value={credUsername}
                  autoComplete="off"
                  placeholder={sys.credential.configured ? "已配置（留空保持不变）" : ""}
                  onChange={(e) => setCredUsername(e.target.value)}
                />
              </div>
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>密码</div>
                <input
                  className={styles.fieldInput}
                  type="password"
                  value={credPassword}
                  autoComplete="new-password"
                  placeholder={sys.credential.configured ? "已配置（留空保持不变）" : ""}
                  onChange={(e) => setCredPassword(e.target.value)}
                />
              </div>
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>Token</div>
                <input
                  className={styles.fieldInput}
                  type="password"
                  value={credToken}
                  autoComplete="new-password"
                  placeholder={sys.credential.configured ? "已配置（留空保持不变）" : ""}
                  onChange={(e) => setCredToken(e.target.value)}
                />
              </div>
            </div>
            {/* 保存 / 清除也跟在输入框下面，同样是普通按钮行（无通栏分隔线） */}
            <div className={styles.detailActions}>
              {sys.credential.configured ? (
                <button
                  type="button"
                  className={`${styles.miniBtn} ${styles.miniDanger}`}
                  disabled={busy === "credClear"}
                  onClick={() => void clearCred()}
                >
                  {busy === "credClear" ? "清除中…" : "清除凭据"}
                </button>
              ) : null}
              <button type="button" className={styles.primaryBtn} disabled={busy === "cred"} onClick={() => void saveCred()}>
                {busy === "cred" ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        ) : tab === "contract" ? (
          <div className={styles.detailPane}>
            {/* ★ 顺序按用户要求：上传卡片在上，已上传清单在下 */}
            <div className={styles.upBox}>
              <div className={styles.upTitle}>
                <span className={styles.upTitleText}>上传契约</span>
                <span className={styles.upHint}>
                  契约按整份导入：只选技能生成的主文件
                  <code> openapi-forge/&lt;系统&gt;/contract/draft.json</code>
                  （下拉里标「推荐导入」的那一份），风险清单与覆盖报告会自动一起带进来，不用再选；
                  也可选本地文件，可连续上传多份
                </span>
              </div>
              <div className={styles.upRow}>
                <select
                  className={settingsStyles.select}
                  style={{ width: 420, maxWidth: "100%", minWidth: 0, flex: "0 1 auto" }}
                  value={upload.path}
                  onChange={(e) => pickWorkspaceFile(e.target.value)}
                  aria-label="工作空间 OpenAPI 文件"
                >
                  <option value="">— 选择工作空间里的 OpenAPI 契约文件 —</option>
                  {specFiles.map((f) => (
                    <option key={f.path} value={f.path}>
                      {f.recommended === true ? "★ " : ""}
                      {f.relPath}（
                      {f.recommended === true ? "契约草稿 · 推荐导入" : f.kind === "draft" ? "契约草稿" : "规范文件"}
                      · {Math.ceil(f.size / 1024)} KB）
                    </option>
                  ))}
                </select>
                <label className={styles.filePick}>
                  选择本地文件
                  <input
                    type="file"
                    accept=".json,.yaml,.yml"
                    onChange={(e) => {
                      const f = e.currentTarget.files?.[0];
                      if (f !== undefined) void pickLocalFile(f, e.currentTarget);
                    }}
                  />
                </label>
                {upload.sourceName !== "" && (
                  <span className={styles.upPicked} title={upload.path !== "" ? upload.path : upload.sourceName}>
                    已选：{upload.sourceName}
                  </span>
                )}
              </div>
              <div className={styles.upRow}>
                <input
                  className={styles.upInput}
                  value={upload.moduleScope}
                  placeholder="模块作用域（可选，如 finance）"
                  onChange={(e) => setUpload({ ...upload, moduleScope: e.target.value })}
                />
                <input
                  className={styles.upInput}
                  value={upload.version}
                  placeholder="版本（可选，留空自动生成）"
                  onChange={(e) => setUpload({ ...upload, version: e.target.value })}
                />
              </div>
              {validation !== null ? (
                <div className={`${styles.upResult} ${validation.ok ? styles.upOk : styles.upBad}`}>
                  <div className={styles.upResultHd}>
                    {validation.ok ? "校验通过" : "校验未通过"}
                    <span className={styles.upResultMeta}>
                      {validation.title === "" ? "" : `${validation.title} · `}
                      {validation.endpoints} 个接口 · {validation.format.toUpperCase()}
                      {validation.specVersion === "" ? "" : ` ${validation.specVersion}`}
                    </span>
                  </div>
                  {validation.errors.map((m, i) => (
                    <div className={styles.upLine} key={`e${i}`}>
                      {m}
                    </div>
                  ))}
                  {validation.warnings.slice(0, 6).map((m, i) => (
                    <div className={styles.upLine} key={`w${i}`}>
                      {m}
                    </div>
                  ))}
                </div>
              ) : null}
              <div className={styles.upActions}>
                <button type="button" className={styles.upBtn} disabled={upBusy !== ""} onClick={() => void validateUpload()}>
                  {upBusy === "validating" ? "验证中…" : "验证"}
                </button>
                <button
                  type="button"
                  className={`${styles.upBtn} ${styles.upBtnPrimary}`}
                  disabled={upBusy !== "" || validation === null || !validation.ok}
                  title={validation === null ? "先点「验证」" : undefined}
                  onClick={() => void importUpload()}
                >
                  {upBusy === "importing" ? "导入中…" : "导入"}
                </button>
              </div>
            </div>

            {/* 已上传清单 */}
            {ctLoading && contracts.length === 0 ? (
              <div className={styles.emptyBox}>正在读取契约清单…</div>
            ) : contracts.length === 0 ? (
              <div className={styles.emptyBox}>还没有上传过契约，先在上面选一份文件「验证 → 导入」。</div>
            ) : (
              <>
                <div className={styles.ctSectionHd}>
                  <span className={styles.ctSectionTitle}>上传记录</span>
                  <span className={styles.ctCount}>{contracts.length} 份</span>
                  <span className={styles.ctSectionHint}>
                    提交后才生效：只有提交的那份会合并进本系统的正式契约，并据此生成工具、进入业务系统；
                    删除记录只是删掉这条上传登记，已提交的契约文件、已生成的工具与表单数据都不受影响。
                  </span>
                </div>
                <div className={styles.ctList}>
                  {contracts.map((c) => (
                    <div className={styles.ctCard} key={c.id}>
                      <div className={styles.ctHead}>
                        <span className={styles.ctModule}>{c.moduleScope === "" ? "default" : c.moduleScope}</span>
                        <span className={styles.ctVersion}>{c.version}</span>
                        <span
                          className={`${styles.sysSt} ${
                            c.status === "draft" ? styles.stWarn : c.status === "superseded" ? styles.stMuted : styles.stOk
                          }`}
                        >
                          {STATUS_LABEL[c.status] ?? c.status}
                        </span>
                        <span className={styles.ctSpacer} />
                        <div className={styles.ctActions}>
                          {c.status === "draft" ? (
                            <button type="button" className={styles.miniBtn} onClick={() => void commitContract(c)}>
                              提交
                            </button>
                          ) : null}
                          <button type="button" className={styles.miniBtn} onClick={() => void showReport(c)}>
                            覆盖报告
                          </button>
                          <button
                            type="button"
                            className={`${styles.miniBtn} ${styles.miniDanger}`}
                            onClick={() =>
                              setDelRecord({
                                id: c.id,
                                name: `${c.moduleScope === "" ? "default" : c.moduleScope} ${c.version}`,
                              })
                            }
                          >
                            删除记录
                          </button>
                        </div>
                      </div>
                      <div className={styles.ctMetaRow}>
                        <span>{c.endpoints} endpoints</span>
                        <span>覆盖率 {(c.coverageRatio * 100).toFixed(0)}%</span>
                        {c.coverageGaps > 0 ? <span>缺口 {c.coverageGaps}</span> : null}
                        {c.specHash !== "" ? <span className={styles.ctHash}>{c.specHash.slice(0, 8)}…</span> : null}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {report !== null ? (
              <div className={styles.detailReport}>
                <div className={styles.ctModule} style={{ marginBottom: 6 }}>
                  {report.title}
                </div>
                <pre className={styles.reportPre}>{report.text}</pre>
              </div>
            ) : null}
          </div>
        ) : tab === "ui" ? (
          <div className={`${styles.detailPane} ${styles.detailPaneFill}`}>
            {/* 原「UI设置」页拆进来：只渲染它的 UI 段（列顺序 / 列名 / 表单名 / 左树），
                它自己的页签条在嵌入模式下不画。左右两列各自撑满并各自滚动。 */}
            <ViewLayoutSettings systemId={sys.id} systemName={sys.name} embedded section="layout" />
          </div>
        ) : (
          <div className={`${styles.detailPane} ${styles.detailPaneFill}`}>
            <ViewLayoutSettings systemId={sys.id} systemName={sys.name} embedded section="source" />
          </div>
        )}
      </div>

      {delRecord !== null ? (
        <ConfirmDialog
          title="删除上传记录"
          danger
          confirmText="删除"
          description={
            <>
              确定删除「<strong>{delRecord.name}</strong>
              」这条上传记录？只删这条登记，不会删除已提交的正式契约文件、已生成的工具，也不影响业务表单里已有的数据。
              {contracts.find((c) => c.id === delRecord.id)?.status === "committed" ? (
                <>
                  <br />
                  <br />
                  注意：这条是当前生效的契约登记。删掉后此处不再显示这条「当前契约」，但正式文件和工具仍在、仍可用；
                  若要回滚契约内容，请把旧版本重新导入并提交。
                </>
              ) : null}
            </>
          }
          onConfirm={() => {
            const id = delRecord.id;
            setDelRecord(null);
            void removeRecord(id);
          }}
          onCancel={() => setDelRecord(null)}
        />
      ) : null}
    </div>
  );
}

/** 供清单页复用的「设置」按钮文案（避免两处硬编码漂移）。 */
export const DETAIL_ENTRY_LABEL = "设置";

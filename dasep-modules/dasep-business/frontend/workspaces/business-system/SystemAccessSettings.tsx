import { useEffect, useState } from "react";
import { createDshRpc, getWorkspaceHost } from "@dasep-ai/common";
import { ConfirmDialog, ICONS, Overlay, settingsStyles, toast } from "@dasep-ai/component";
import { requestDisplaySettings } from "./display-nav.ts";
import McpEndpointCard from "../../blocks/mcp-endpoint/McpEndpointCard.tsx";
import styles from "./business-system.module.scss";

/**
 * 设置 · 业务系统 → 系统接入（dasep-business 模块自带）。
 *
 * ★ 真源 = dasep.db 的 dasep_business_system 表（backend/src/openapi-forge/schema.ts）。
 *   本页是系统清单的唯一维护入口：新建 / 编辑 / 启停 / 删除、登录凭据，以及系统名下的
 *   OpenAPI 契约清单（draft 由 openapi_write_contract 或本页「上传契约」登记）。
 *
 * ★ 布局：系统清单用**表格**（最后一列集中放该行的全部操作）；创建 / 编辑 / 凭据 /
 *   契约一律走通用弹出框（Overlay），关闭统一在右上角 ✕，底部不再放「取消」。
 *
 * ★ 契约：一个系统可挂多份（多次上传 / 分模块 / 分版本）。上传来源 = 工作空间里
 *   /openapi 技能生成的产物，或本地选文件；「验证」先做 OpenAPI 合法性检查，通过才允许导入。
 *
 * ★ 凭据安全口径：密文只进 forge 保险库（~/.dasep/openapi-forge/secrets.json，AES-256-GCM）。
 *   RPC 永远不会把密码 / token 传回来 —— 弹框里已配置的值不回显（留空 = 保持不变）。
 */

// 与 backend/src/business-rpc.ts 的 BUSINESS_METHODS 同源（模块内约定，不跨包共享）。
const RPC = {
  list: "dasep-business/business/systemList",
  upsert: "dasep-business/business/systemUpsert",
  remove: "dasep-business/business/systemRemove",
  setState: "dasep-business/business/systemSetState",
  credSet: "dasep-business/business/credentialSet",
  credClear: "dasep-business/business/credentialClear",
  contractList: "dasep-business/business/contractList",
  contractCommit: "dasep-business/business/contractCommit",
  contractDetail: "dasep-business/business/contractDetail",
  contractRemove: "dasep-business/business/contractRemove",
  contractValidate: "dasep-business/business/contractValidate",
  contractImport: "dasep-business/business/contractImport",
  specFiles: "dasep-business/business/specFiles",
  connList: "dasep-business/business/connectorList",
  connDeploy: "dasep-business/business/connectorDeploy",
  connRemove: "dasep-business/business/connectorRemove",
} as const;

/** 系统列表 DTO（与 backend SystemDto 同形状）。 */
interface SystemDto {
  id: string;
  name: string;
  systemCode: string;
  instanceName: string;
  modules: string[];
  note: string;
  /** 系统入口地址（录制时按 origin 认系统、取凭据）。 */
  baseUrl: string;
  state: string;
  source: string;
  contractCount: number;
  credential: { configured: boolean; username: string };
  updatedAt: number;
}

/** 契约关联 DTO（与 backend ContractDto 同形状）。 */
interface ContractDto {
  id: number;
  systemId: string;
  moduleScope: string;
  version: string;
  status: string;
  specHash: string;
  endpoints: number;
  coverageRatio: number;
  coverageGaps: number;
  draftPath: string;
  committedPath: string;
  updatedAt: number;
}

/** 工作空间下可选的 OpenAPI 产物（与 backend SpecFileDto 同形状）。 */
interface SpecFileDto {
  path: string;
  relPath: string;
  name: string;
  size: number;
  updatedAt: number;
  /** draft=契约草稿（技能产出）/ spec=其它命名含规范关键字的文件。 */
  kind: "draft" | "spec";
  /** 就是技能产出的那份（`contract/draft.yaml`）：置顶 + 标「推荐导入」。 */
  recommended?: boolean;
}

/** OpenAPI 合法性校验结果（与 backend SpecValidation 同形状）。 */
interface SpecValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  format: string;
  specVersion: string;
  title: string;
  endpoints: number;
  pathCount: number;
  serverUrl: string;
  specHash: string;
}

/** 已部署本地连接器（与 backend listLocalConnectors 返回项同形状）。 */
interface ConnInfo {
  serverName: string;
  systemId: string;
  baseUrl: string;
  toolCount: number;
}

const STATE_LABEL: Record<string, string> = {
  configured: "仅登记",
  enabled: "启用",
  disabled: "停用",
};

/** 状态徽标的悬停说明（与后端语义一致：只有 disabled 会被全域数映目录过滤掉）。 */
const STATE_TIP: Record<string, string> = {
  configured: "仅登记：系统已录入、还没生成工具/没启用，不会出现在「全域数映」左树",
  enabled: "启用：参与「全域数映」目录与取数（工具已生成才能真取到数据）",
  disabled: "停用：已从「全域数映」左树隐藏、不参与取数；契约与工具都还在，可随时启用回来",
};

const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  committed: "已提交",
  /** 同一系统后来又提交过更新的契约：这行只是历史关联，不再是当前契约 */
  superseded: "已被取代",
  approved: "已批准",
};

/** 编辑系统弹框草稿（modules 用逗号分隔字符串，保存时拆分）。 */
interface EditDraft {
  id: string; // '' = 新建
  name: string;
  systemCode: string;
  instanceName: string;
  modulesText: string;
  note: string;
  baseUrl: string;
}

/** 凭据弹框草稿（三个字段都可选填；留空 = 保持不变）。 */
interface CredDraft {
  systemId: string;
  systemName: string;
  configured: boolean;
  username: string;
  password: string;
  token: string;
}

/** 契约详情弹框（系统名下的契约清单 + 覆盖报告查看）。 */
interface ContractsView {
  system: SystemDto;
  contracts: ContractDto[];
  loading: boolean;
  report: { contractId: number; title: string; text: string } | null;
}

/** 上传草稿：path（工作空间产物）与 text（本地文件）二选一；text 优先。 */
interface UploadDraft {
  path: string;
  text: string;
  sourceName: string;
  moduleScope: string;
  version: string;
}

function emptyDraft(): EditDraft {
  return { id: "", name: "", systemCode: "", instanceName: "", modulesText: "", note: "", baseUrl: "" };
}

function emptyUpload(): UploadDraft {
  return { path: "", text: "", sourceName: "", moduleScope: "", version: "" };
}

/** 弹框统一头部：标题 + 右上角 ✕（底部不再放取消 / 关闭）。 */
function ModalHead({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className={styles.modalHead}>
      <div className={styles.modalTitle}>{title}</div>
      <button type="button" className={styles.modalClose} aria-label="关闭" title="关闭" onClick={onClose}>
        {ICONS["close"]}
      </button>
    </div>
  );
}

export default function SystemAccessSettings() {
  const [systems, setSystems] = useState<SystemDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [edit, setEdit] = useState<EditDraft | null>(null);
  const [cred, setCred] = useState<CredDraft | null>(null);
  const [ctView, setCtView] = useState<ContractsView | null>(null);
  const [conns, setConns] = useState<Record<string, ConnInfo>>({});
  const [deployingId, setDeployingId] = useState<string | null>(null);
  const [rmConnTarget, setRmConnTarget] = useState<{ serverName: string; systemName: string; toolCount: number } | null>(null);
  const [delTarget, setDelTarget] = useState<{ kind: "system" | "contract"; id: string; name: string; systemId?: string } | null>(null);

  // 契约上传区
  const [specFiles, setSpecFiles] = useState<SpecFileDto[]>([]);
  const [upload, setUpload] = useState<UploadDraft>(emptyUpload());
  const [validation, setValidation] = useState<SpecValidation | null>(null);
  const [upBusy, setUpBusy] = useState<"" | "validating" | "importing">("");
  const [upError, setUpError] = useState("");

  const load = () => {
    setLoading(true);
    // 系统清单 + 已部署连接器并行拉；连接器按 systemId 映射到行内徽标（失败不阻塞清单）
    void Promise.all([
      createDshRpc().call<{ systems: SystemDto[] }>(RPC.list),
      createDshRpc()
        .call<{ connectors: ConnInfo[] }>(RPC.connList)
        .catch(() => ({ connectors: [] as ConnInfo[] })),
    ])
      .then(([sysRes, connRes]) => {
        setSystems(sysRes.systems ?? []);
        const map: Record<string, ConnInfo> = {};
        for (const c of connRes.connectors ?? []) map[c.systemId] = c;
        setConns(map);
        setError("");
      })
      .catch((e: unknown) => setError(String((e as Error)?.message ?? e)))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const call = async (method: string, args: Record<string, unknown>): Promise<boolean> => {
    try {
      await createDshRpc().call(method, { args });
      setError("");
      return true;
    } catch (e: unknown) {
      setError(String((e as Error)?.message ?? e));
      return false;
    }
  };

  const saveEdit = async () => {
    if (edit === null) return;
    if (edit.name.trim() === "") {
      setError("系统名称不能为空");
      return;
    }
    const ok = await call(RPC.upsert, {
      id: edit.id === "" ? undefined : edit.id,
      name: edit.name,
      systemCode: edit.systemCode,
      instanceName: edit.instanceName,
      modules: edit.modulesText
        .split(/[,，]/)
        .map((m) => m.trim())
        .filter((m) => m !== ""),
      note: edit.note,
      baseUrl: edit.baseUrl,
    });
    if (ok) {
      setEdit(null);
      load();
    }
  };

  const saveCred = async () => {
    if (cred === null) return;
    const ok = await call(RPC.credSet, {
      systemId: cred.systemId,
      username: cred.username,
      password: cred.password,
      token: cred.token,
    });
    if (ok) {
      setCred(null);
      load();
    }
  };

  const clearCred = async (systemId: string) => {
    if (await call(RPC.credClear, { systemId })) {
      setCred(null);
      load();
    }
  };

  const toggleState = async (s: SystemDto) => {
    const next = s.state === "enabled" ? "disabled" : "enabled";
    if (await call(RPC.setState, { id: s.id, state: next })) load();
  };

  const removeSystem = async (id: string) => {
    if (await call(RPC.remove, { id })) load();
  };

  /** 一键生成工具：契约 → op 工具注册 + 凭据复制到连接器 ref + 系统行绑定实例。 */
  const deployTools = async (systemId: string) => {
    setDeployingId(systemId);
    try {
      // 注意：后端「生成失败」是**正常返回** `{ ok:false, error }`，不是抛异常 ——
      // 早前这里只看 RPC 是否 throws，于是失败时静默刷新、按钮像点了没反应。
      const res = await createDshRpc().call<{
        ok?: boolean;
        serverName?: string;
        toolCount?: number;
        baseUrl?: string;
        error?: string;
      }>(RPC.connDeploy, { args: { systemId } });
      if (res !== undefined && res !== null && res.ok === false) {
        toast(res.error !== undefined && res.error !== "" ? res.error : "生成工具失败（后端未给出原因）", { kind: "error" });
        return;
      }
      setError("");
      load();
    } catch (e: unknown) {
      toast(String((e as Error)?.message ?? e), { kind: "error" });
    } finally {
      setDeployingId(null);
    }
  };

  const removeTools = async (serverName: string) => {
    if (await call(RPC.connRemove, { serverName })) load();
  };

  const removeContract = async (contractId: number, systemId: string) => {
    if (await call(RPC.contractRemove, { contractId })) {
      // 弹框里删的：刷新弹框清单 + 底层系统计数
      void openContracts(systemId);
      load();
    }
  };

  // 当前对话选择的工作空间：技能产物（draft/契约）就写在这下面，导入时也从这里挑。
  const workspaceDirOf = async (): Promise<string | undefined> => {
    try {
      const ws = await getWorkspaceHost().getDefaultWorkspace();
      return ws?.path !== undefined && ws.path !== "" ? ws.path : undefined;
    } catch {
      return undefined;
    }
  };

  const loadSpecFiles = async () => {
    try {
      const workspaceDir = await workspaceDirOf();
      const res = await createDshRpc().call<{ files: SpecFileDto[] }>(RPC.specFiles, {
        args: workspaceDir !== undefined ? { workspaceDir } : {},
      });
      setSpecFiles(res.files ?? []);
    } catch {
      setSpecFiles([]);
    }
  };

  const resetUpload = () => {
    setUpload(emptyUpload());
    setValidation(null);
    setUpError("");
  };

  const openContracts = async (systemId: string) => {
    const system = systems.find((s) => s.id === systemId);
    if (system === undefined) return;
    setCtView({ system, contracts: [], loading: true, report: null });
    resetUpload();
    void loadSpecFiles();
    try {
      const res = await createDshRpc().call<{ contracts: ContractDto[] }>(RPC.contractList, {
        args: { systemId },
      });
      setCtView((prev) =>
        prev !== null && prev.system.id === systemId
          ? { ...prev, contracts: res.contracts ?? [], loading: false }
          : prev,
      );
    } catch (e: unknown) {
      setError(String((e as Error)?.message ?? e));
      setCtView(null);
    }
  };

  const commitContract = async (c: ContractDto) => {
    if (await call(RPC.contractCommit, { contractId: c.id })) {
      void openContracts(c.systemId);
      load();
    }
  };

  const showReport = async (c: ContractDto) => {
    try {
      const res = await createDshRpc().call<{
        coverageReport?: string;
        coverageReportPath?: string;
      }>(RPC.contractDetail, { args: { contractId: c.id } });
      setCtView((prev) =>
        prev === null
          ? prev
          : {
              ...prev,
              report: {
                contractId: c.id,
                title: `覆盖报告 · ${c.moduleScope || "default"} ${c.version}`,
                text:
                  res.coverageReport ??
                  `未找到覆盖报告（${res.coverageReportPath ?? "先跑 openapi_coverage_report 再落盘 draft"}）`,
              },
            },
      );
    } catch (e: unknown) {
      setError(String((e as Error)?.message ?? e));
    }
  };

  /** 选工作空间产物：只记 path，验证时由后端读文件（原文不进前端）。 */
  const pickWorkspaceFile = (path: string) => {
    const hit = specFiles.find((f) => f.path === path);
    setUpload({ path, text: "", sourceName: hit?.name ?? "", moduleScope: upload.moduleScope, version: upload.version });
    setValidation(null);
    setUpError("");
  };

  /** 选本地文件：直接把文本读进内存，验证 / 导入都带走 text。 */
  const pickLocalFile = async (file: File, input: HTMLInputElement) => {
    setUpError("");
    setValidation(null);
    try {
      const text = await file.text();
      setUpload({
        path: "",
        text,
        sourceName: file.name,
        moduleScope: upload.moduleScope,
        version: upload.version,
      });
    } catch (e: unknown) {
      setUpError(`读取文件失败：${String((e as Error)?.message ?? e)}`);
    } finally {
      // 允许连续选同一个文件（多次上传同一份也能触发 onChange）
      input.value = "";
    }
  };

  const validateUpload = async () => {
    if (ctView === null) return;
    if (upload.path === "" && upload.text.trim() === "") {
      setUpError("先选择工作空间里的 openapi 文件，或点「选择本地文件」");
      return;
    }
    setUpBusy("validating");
    setUpError("");
    try {
      const workspaceDir = await workspaceDirOf();
      const res = await createDshRpc().call<SpecValidation>(RPC.contractValidate, {
        args: {
          ...(upload.text.trim() !== "" ? { text: upload.text } : { path: upload.path }),
          ...(workspaceDir !== undefined ? { workspaceDir } : {}),
        },
      });
      setValidation(res);
    } catch (e: unknown) {
      setValidation(null);
      setUpError(String((e as Error)?.message ?? e));
    } finally {
      setUpBusy("");
    }
  };

  const importUpload = async () => {
    if (ctView === null) return;
    if (validation === null || !validation.ok) {
      setUpError("请先点「验证」，通过后才可导入");
      return;
    }
    setUpBusy("importing");
    setUpError("");
    const workspaceDir = await workspaceDirOf();
    const ok = await call(RPC.contractImport, {
      systemId: ctView.system.id,
      moduleScope: upload.moduleScope,
      version: upload.version,
      sourceName: upload.sourceName,
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      ...(upload.text.trim() !== "" ? { text: upload.text } : { path: upload.path }),
    });
    setUpBusy("");
    if (ok) {
      // 保留模块作用域，清掉文件与校验结果 —— 可以接着上传下一份（多次上传）
      setUpload({ path: "", text: "", sourceName: "", moduleScope: upload.moduleScope, version: "" });
      setValidation(null);
      void openContracts(ctView.system.id);
      void loadSpecFiles();
      load();
    }
  };

  return (
    <div className={styles.pane} style={{ overflow: "hidden" }}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarTitle}>系统接入</div>
        <div className={styles.toolbarHint}>
          登记业务系统并填登录凭据 → 上传 / 生成 OpenAPI 契约 → 提交后部署成可用工具
        </div>
        <button type="button" className={styles.primaryBtn} onClick={() => setEdit(emptyDraft())}>
          {ICONS["plus"]}
          新建系统
        </button>
      </div>

      {error !== "" && (
        <div className={styles.modalDesc} style={{ padding: "0 22px", color: "var(--danger, #ff6b6b)" }} role="alert">
          {error}
        </div>
      )}

      {/* 出口信息就放在"生成工具"的同一页：用户在这里点完「生成工具」，
          下一步想知道"外部客户端怎么调"，不该再翻到另一个设置页去找。 */}
      <McpEndpointCard
        title="MCP 出口（外部客户端）"
        toolCount={Object.values(conns).reduce((sum, c) => sum + (typeof c.toolCount === "number" ? c.toolCount : 0), 0)}
        showPolicy={false}
      />

      {loading && systems.length === 0 && <div className={styles.emptyBox}>正在读取系统清单…</div>}
      {!loading && systems.length === 0 && (
        <div className={styles.emptyBox}>还没有接入任何业务系统，点右上「新建系统」开始登记。</div>
      )}

      {systems.length > 0 && (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>系统名称</th>
                <th>编码 / 实例</th>
                <th>模块作用域</th>
                <th>备注</th>
                <th>契约</th>
                <th>状态</th>
                <th>凭据</th>
                <th>工具</th>
                <th className={styles.opHead}>操作</th>
              </tr>
            </thead>
            <tbody>
              {systems.map((s) => {
                const conn = conns[s.id];
                return (
                  <tr key={s.id}>
                    <td>
                      <div className={styles.cellName}>{s.name}</div>
                      {s.source === "mock" && <div className={styles.cellSub}>示例数据</div>}
                    </td>
                    <td>
                      <div className={styles.cellMono}>{s.systemCode === "" ? "—" : s.systemCode}</div>
                      <div className={styles.cellSub}>{s.instanceName === "" ? "—" : s.instanceName}</div>
                    </td>
                    <td>
                      <div className={styles.cellWrap}>
                        {s.modules.length > 0 ? s.modules.join("、") : "—"}
                      </div>
                    </td>
                    <td>
                      <div className={styles.cellNote} title={s.note}>
                        {s.note === "" ? "—" : s.note}
                      </div>
                    </td>
                    <td className={styles.cellNum}>{s.contractCount}</td>
                    <td>
                      <span
                        className={`${styles.sysSt} ${
                          s.state === "enabled" ? styles.stOk : s.state === "disabled" ? styles.stOff : styles.stWarn
                        }`}
                        title={
                          STATE_TIP[s.state] ??
                          "仅登记：系统已录入但未启用，不会出现在「全域数映」左树"
                        }
                      >
                        {STATE_LABEL[s.state] ?? s.state}
                      </span>
                    </td>
                    <td>
                      <span
                        className={`${styles.sysSt} ${s.credential.configured ? styles.stOk : styles.stOff}`}
                        title={s.credential.configured ? `用户名：${s.credential.username}` : "未配置登录凭据"}
                      >
                        {s.credential.configured ? "已配置" : "未配置"}
                      </span>
                    </td>
                    <td>
                      {conn !== undefined ? (
                        <span
                          className={`${styles.sysSt} ${styles.stOk}`}
                          title={`serverName：${conn.serverName}\nbaseUrl：${conn.baseUrl}`}
                        >
                          {conn.toolCount} 个
                        </span>
                      ) : (
                        <span className={styles.cellSub}>未生成</span>
                      )}
                    </td>
                    <td className={styles.opCell}>
                      <button
                        type="button"
                        className={styles.miniBtn}
                        title="改这条系统登记的名称、编码、实例名、系统地址与备注（不影响已导入的契约与已生成的工具）"
                        onClick={() =>
                          setEdit({
                            id: s.id,
                            name: s.name,
                            systemCode: s.systemCode,
                            instanceName: s.instanceName,
                            modulesText: s.modules.join(", "),
                            note: s.note,
                            baseUrl: s.baseUrl ?? "",
                          })
                        }
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className={`${styles.miniBtn} ${styles.miniCred}`}
                        title="配置登录凭据（用户名/密码或 token）：只写进加密保险库，页面不回显密码；生成工具时随连接器一起生效"
                        onClick={() =>
                          setCred({
                            systemId: s.id,
                            systemName: s.name,
                            configured: s.credential.configured,
                            username: "",
                            password: "",
                            token: "",
                          })
                        }
                      >
                        凭据
                      </button>
                      <button
                        type="button"
                        className={`${styles.miniBtn} ${styles.miniContract}`}
                        title="查看该系统名下的 OpenAPI 契约：导入主文件（关联文件自动带上）、校验、提交；多次导入会合并进 ~/.dasep/openapi-forge/contracts/<系统>/contract.json"
                        onClick={() => void openContracts(s.id)}
                      >
                        契约
                      </button>
                      <button
                        type="button"
                        className={`${styles.miniBtn} ${styles.miniGo}`}
                        title="打开这个系统的显示设置：左边挑表单、右边调列表的列顺序与列名，保存直接写回契约（旧版本留档）"
                        onClick={() => requestDisplaySettings({ systemId: s.id, systemName: s.name })}
                      >
                        设置
                      </button>
                      {conn === undefined ? (
                        <button
                          type="button"
                          className={`${styles.miniBtn} ${styles.miniGo}`}
                          disabled={deployingId === s.id}
                          title="把系统名下的契约编译成可直接调用的 HTTP 工具（需先有契约与 baseUrl）"
                          onClick={() => void deployTools(s.id)}
                        >
                          {deployingId === s.id ? "生成中…" : "生成工具"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={`${styles.miniBtn} ${styles.miniWarn}`}
                          title={`反注册该系统已生成的 ${conn.toolCount} 个工具并删掉连接器凭据；系统登记、契约文件与保险库里的系统凭据都保留，随时可再生成`}
                          onClick={() => setRmConnTarget({ serverName: conn.serverName, systemName: s.name, toolCount: conn.toolCount })}
                        >
                          移除工具
                        </button>
                      )}
                      <button
                        type="button"
                        className={`${styles.miniBtn} ${s.state === "enabled" ? styles.miniWarn : styles.miniGo}`}
                        title={
                          s.state === "enabled"
                            ? "停用后该系统不再出现在「全域数映」左树、也不参与取数；契约文件、凭据和已生成工具都不会被删除，随时可再启用"
                            : "启用后该系统会出现在「全域数映」左树并参与取数（用已生成工具真发 HTTP）；仅登记的系统等于尚未启用"
                        }
                        onClick={() => void toggleState(s)}
                      >
                        {s.state === "enabled" ? "停用" : "启用"}
                      </button>
                      <button
                        type="button"
                        className={`${styles.miniBtn} ${styles.miniDanger}`}
                        title="删除这条系统登记（含它的契约关联记录）；磁盘上的契约文件与已生成的工具不随之清理，需要的话请先「移除工具」"
                        onClick={() => setDelTarget({ kind: "system", id: s.id, name: s.name })}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── 新建 / 编辑系统（弹出框） ── */}
      {edit !== null && (
        <Overlay>
          <div className={`${styles.modal} ${styles.modalForm}`}>
            <ModalHead title={edit.id === "" ? "新建系统" : "编辑系统"} onClose={() => setEdit(null)} />
            <div className={styles.modalBody}>
              {[
                { key: "name", label: "名称", ph: "必填，如：用友 NC" },
                { key: "systemCode", label: "编码", ph: "如 yonyou / feishu（契约生成时的系统标识）" },
                { key: "instanceName", label: "实例名", ph: "可选，多实例系统区分用" },
                { key: "baseUrl", label: "系统地址（页面地址）", ph: "如 http://localhost:3000 —— 你平时打开这个系统的网址；接口地址由契约里的来源自动识别，不用填这里" },
              ].map((f) => (
                <div className={styles.fieldRow} key={f.key}>
                  <div className={styles.fieldLb}>{f.label}</div>
                  <input
                    className={styles.fieldInput}
                    value={(edit as unknown as Record<string, string>)[f.key]}
                    placeholder={f.ph}
                    onChange={(e) => setEdit({ ...edit, [f.key]: e.target.value })}
                  />
                </div>
              ))}
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>模块作用域</div>
                <input
                  className={styles.fieldInput}
                  value={edit.modulesText}
                  placeholder="逗号分隔，如 finance, supply"
                  onChange={(e) => setEdit({ ...edit, modulesText: e.target.value })}
                />
              </div>
              <div className={`${styles.fieldRow} ${styles.fieldRowTop}`}>
                <div className={styles.fieldLb}>备注</div>
                <textarea
                  className={`${styles.fieldInput} ${styles.fieldTextarea}`}
                  value={edit.note}
                  placeholder="可选：接入说明、环境信息、负责人等（支持多行）"
                  rows={4}
                  onChange={(e) => setEdit({ ...edit, note: e.target.value })}
                />
              </div>
            </div>
            <div className={styles.modalActions}>
              <button type="button" className={styles.primaryBtn} onClick={() => void saveEdit()}>
                保存
              </button>
            </div>
          </div>
        </Overlay>
      )}

      {/* ── 登录凭据（弹出框） ── */}
      {cred !== null && (
        <Overlay>
          <div className={`${styles.modal} ${styles.modalForm}`}>
            <ModalHead title={`登录凭据 · ${cred.systemName}`} onClose={() => setCred(null)} />
            <div className={styles.modalDesc}>
              留空的字段保持不变；保存后立即加密入库，本框不回显、也不导出已有值。
            </div>
            <div className={styles.modalBody}>
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>用户名</div>
                <input
                  className={styles.fieldInput}
                  value={cred.username}
                  autoComplete="off"
                  onChange={(e) => setCred({ ...cred, username: e.target.value })}
                />
              </div>
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>密码</div>
                <input
                  className={styles.fieldInput}
                  type="password"
                  value={cred.password}
                  autoComplete="new-password"
                  placeholder={cred.configured ? "已配置（留空保持不变）" : ""}
                  onChange={(e) => setCred({ ...cred, password: e.target.value })}
                />
              </div>
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>Token</div>
                <input
                  className={styles.fieldInput}
                  type="password"
                  value={cred.token}
                  autoComplete="new-password"
                  placeholder={cred.configured ? "已配置（留空保持不变）" : ""}
                  onChange={(e) => setCred({ ...cred, token: e.target.value })}
                />
              </div>
            </div>
            <div className={styles.modalActions}>
              {cred.configured && (
                <button
                  type="button"
                  className={`${styles.miniBtn} ${styles.miniDanger}`}
                  style={{ marginRight: "auto" }}
                  onClick={() => void clearCred(cred.systemId)}
                >
                  清除凭据
                </button>
              )}
              <button type="button" className={styles.primaryBtn} onClick={() => void saveCred()}>
                保存
              </button>
            </div>
          </div>
        </Overlay>
      )}

      {/* ── 契约（弹出框：多条清单 + 多次上传 + 验证） ── */}
      {ctView !== null && (
        <Overlay>
          <div className={`${styles.modal} ${styles.modalContracts}`}>
            <ModalHead title={`契约 · ${ctView.system.name}`} onClose={() => setCtView(null)} />
            <div className={styles.modalDesc}>
              一个系统可多次导入（可执行多次技能）。上传后点「验证」检查 OpenAPI 合法性，通过再导入；
              「提交」把契约合并进 ~/.dasep/openapi-forge/contracts/&lt;系统&gt;/contract.json —— 全系统只有这一份最全的，旧版本归档在 history/。
            </div>
            <div className={styles.modalBody}>
              {ctView.loading && <div className={styles.emptyBox}>正在读取契约清单…</div>}
              {ctView.contracts.length > 0 && (
                <>
                  <div className={styles.ctSectionHd}>
                    <span className={styles.ctSectionTitle}>已上传契约</span>
                    <span className={styles.ctCount}>{ctView.contracts.length} 份</span>
                  </div>
                  <div className={styles.ctList}>
                    {ctView.contracts.map((c) => (
                      <div className={styles.ctCard} key={c.id}>
                        <div className={styles.ctHead}>
                          <span className={styles.ctModule}>{c.moduleScope === "" ? "default" : c.moduleScope}</span>
                          <span className={styles.ctVersion}>{c.version}</span>
                          <span
                            className={`${styles.sysSt} ${
                              c.status === "draft"
                                ? styles.stWarn
                                : c.status === "superseded"
                                  ? styles.stMuted
                                  : styles.stOk
                            }`}
                          >
                            {STATUS_LABEL[c.status] ?? c.status}
                          </span>
                          <span className={styles.ctSpacer} />
                          <div className={styles.ctActions}>
                            {c.status === "draft" && (
                              <button type="button" className={styles.miniBtn} onClick={() => void commitContract(c)}>
                                提交
                              </button>
                            )}
                            <button type="button" className={styles.miniBtn} onClick={() => void showReport(c)}>
                              覆盖报告
                            </button>
                            <button
                              type="button"
                              className={`${styles.miniBtn} ${styles.miniDanger}`}
                              onClick={() =>
                                setDelTarget({
                                  kind: "contract",
                                  id: String(c.id),
                                  name: `${c.moduleScope === "" ? "default" : c.moduleScope} ${c.version}`,
                                  systemId: c.systemId,
                                })
                              }
                            >
                              删除关联
                            </button>
                          </div>
                        </div>
                        <div className={styles.ctMetaRow}>
                          <span>{c.endpoints} endpoints</span>
                          <span>覆盖率 {(c.coverageRatio * 100).toFixed(0)}%</span>
                          {c.coverageGaps > 0 && <span>缺口 {c.coverageGaps}</span>}
                          {c.specHash !== "" && <span className={styles.ctHash}>{c.specHash.slice(0, 8)}…</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {ctView.report !== null && (
                <div>
                  <div className={styles.ctModule} style={{ marginBottom: 6 }}>
                    {ctView.report.title}
                  </div>
                  <pre className={styles.reportPre}>{ctView.report.text}</pre>
                </div>
              )}

              {/* ── 上传契约（可反复上传，每次追加一行） ── */}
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
                        {f.recommended === true
                          ? "契约草稿 · 推荐导入"
                          : f.kind === "draft"
                            ? "契约草稿"
                            : "规范文件"}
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
                <div className={styles.upActions}>
                  <button
                    type="button"
                    className={styles.upBtn}
                    disabled={upBusy !== ""}
                    onClick={() => void validateUpload()}
                  >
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
                {validation !== null && (
                  <div className={`${styles.upResult} ${validation.ok ? styles.upOk : styles.upBad}`}>
                    <div className={styles.upResultHd}>
                      {validation.ok ? "✓ 校验通过" : "✕ 校验未通过"}
                      {validation.specVersion !== "" ? ` · ${validation.specVersion}` : ""}
                      {validation.ok
                        ? ` · ${validation.endpoints} endpoints / ${validation.pathCount} paths`
                        : ""}
                      {validation.title !== "" ? ` · ${validation.title}` : ""}
                    </div>
                    {validation.errors.map((msg, i) => (
                      <div className={styles.upLine} key={`e-${i}`}>· {msg}</div>
                    ))}
                    {validation.warnings.map((msg, i) => (
                      <div className={styles.upLine} key={`w-${i}`}>· 提示：{msg}</div>
                    ))}
                    {validation.ok && validation.serverUrl !== "" && (
                      <div className={styles.upLine}>· baseUrl：{validation.serverUrl}</div>
                    )}
                    {validation.ok && (
                      <div className={styles.upLine}>· specHash：{validation.specHash.slice(0, 16)}…</div>
                    )}
                  </div>
                )}
                {upError !== "" && <div className={styles.modalError}>{upError}</div>}
              </div>
            </div>
          </div>
        </Overlay>
      )}

      {/* ── 移除工具确认 ── */}
      {rmConnTarget !== null && (
        <ConfirmDialog
          title="移除已生成工具"
          danger
          confirmText="移除"
          description={
            <>
              确定移除系统「<strong>{rmConnTarget.systemName}</strong>
              」的 {rmConnTarget.toolCount} 个工具？系统本身与契约保留，只反注册工具并解绑实例与凭据引用。
            </>
          }
          onConfirm={() => {
            void removeTools(rmConnTarget.serverName);
            setRmConnTarget(null);
          }}
          onCancel={() => setRmConnTarget(null)}
        />
      )}

      {/* ── 删除确认（系统 / 契约关联共用 ConfirmDialog） ── */}
      {delTarget !== null && delTarget.kind === "system" && (
        <ConfirmDialog
          title="删除业务系统"
          danger
          confirmText="删除"
          description={
            <>
              确定删除系统「<strong>{delTarget.name}</strong>
              」？将连带删除其契约关联记录与已保存的登录凭据，该操作不可撤销。
            </>
          }
          onConfirm={() => {
            void removeSystem(delTarget.id);
            setDelTarget(null);
          }}
          onCancel={() => setDelTarget(null)}
        />
      )}
      {delTarget !== null && delTarget.kind === "contract" && (
        <ConfirmDialog
          title="删除契约关联"
          danger
          confirmText="删除"
          description={
            <>
              确定删除契约「<strong>{delTarget.name}</strong>
              」的关联记录？只删表记录，工作目录草稿与已提交的契约文件不会被删除。
            </>
          }
          onConfirm={() => {
            if (delTarget.systemId !== undefined) {
              void removeContract(Number(delTarget.id), delTarget.systemId);
            }
            setDelTarget(null);
          }}
          onCancel={() => setDelTarget(null)}
        />
      )}
    </div>
  );
}

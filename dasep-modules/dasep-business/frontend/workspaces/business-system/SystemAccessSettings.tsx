import { useEffect, useState } from "react";
import { createDshRpc } from "@dasep-ai/common";
import { ConfirmDialog, ICONS, Overlay } from "@dasep-ai/component";
import styles from "./business-system.module.scss";

/**
 * 设置 · 业务系统 → 系统接入（dasep-business 模块自带）。
 *
 * ★ 真源 = dasep.db 的 dasep_business_system 表（backend/src/openapi-forge/schema.ts）。
 *   本页是系统清单的唯一维护入口：新建 / 编辑 / 启停 / 删除、登录凭据，以及系统名下的
 *   OpenAPI 契约清单（draft 由 openapi_write_contract 自动登记）。
 *
 * ★ 布局：市场页同款卡片网格；创建 / 编辑 / 凭据 / 契约详情一律走通用弹出框（Overlay）。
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

const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  committed: "已提交",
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

function emptyDraft(): EditDraft {
  return { id: "", name: "", systemCode: "", instanceName: "", modulesText: "", note: "" };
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

  const load = () => {
    setLoading(true);
    // 系统清单 + 已部署连接器并行拉；连接器按 systemId 映射到卡片徽标（失败不阻塞清单）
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
    if (await call(RPC.credClear, { systemId })) setCred(null);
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
    const ok = await call(RPC.connDeploy, { systemId });
    setDeployingId(null);
    if (ok) load();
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

  const openContracts = async (systemId: string) => {
    const system = systems.find((s) => s.id === systemId);
    if (system === undefined) return;
    setCtView({ system, contracts: [], loading: true, report: null });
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

  return (
    <div className={styles.pane} style={{ overflow: "hidden" }}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarTitle}>系统接入</div>
        <div className={styles.toolbarHint}>
          登记业务系统并填登录凭据 → 用「契约生成」产出 OpenAPI（draft 自动挂到系统）→ 提交后部署成可用工具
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
      {loading && systems.length === 0 && <div className={styles.emptyBox}>正在读取系统清单…</div>}
      {!loading && systems.length === 0 && (
        <div className={styles.emptyBox}>还没有接入任何业务系统，点右上「新建系统」开始登记。</div>
      )}

      <div className={styles.grid}>
      {systems.map((s) => {
        const conn = conns[s.id];
        return (
        <div className={styles.sysCard} key={s.id}>
          <div className={styles.sysHd}>
            <div className={styles.sysIc}>{ICONS["layers"]}</div>
            <div>
              <div className={styles.sysName}>{s.name}</div>
              <div className={styles.sysMeta}>
                {s.systemCode === "" ? "未填编码" : s.systemCode}
                {s.instanceName !== "" ? ` · ${s.instanceName}` : ""}
              </div>
            </div>
          </div>
          <div className={styles.sysDs}>
            {s.note !== ""
              ? s.note
              : s.modules.length > 0
                ? `模块作用域：${s.modules.join("、")}`
                : s.source === "mock"
                  ? "示例数据，登记真实系统后替换。"
                  : "未填写备注。"}
          </div>
          <div className={styles.sysFt}>
            <span className={styles.sysCount}>{s.contractCount} 份契约</span>
            <span
              className={`${styles.sysSt} ${
                s.state === "enabled" ? styles.stOk : s.state === "disabled" ? styles.stOff : styles.stWarn
              }`}
            >
              {STATE_LABEL[s.state] ?? s.state}
              {s.source === "mock" ? " · 示例" : ""}
            </span>
            <span
              className={`${styles.sysSt} ${s.credential.configured ? styles.stOk : styles.stOff}`}
              title={s.credential.configured ? `用户名：${s.credential.username}` : "未配置登录凭据"}
            >
              {s.credential.configured ? "凭据已配置" : "凭据未配置"}
            </span>
            {conn !== undefined && (
              <span
                className={`${styles.sysSt} ${styles.stOk}`}
                title={`serverName：${conn.serverName}\nbaseUrl：${conn.baseUrl}`}
              >
                已部署 · {conn.toolCount} 工具
              </span>
            )}
          </div>
          <div className={styles.sysActions}>
            {conn === undefined ? (
              <button
                type="button"
                className={styles.miniBtn}
                disabled={deployingId === s.id}
                title="把系统名下的契约编译成可直接调用的 HTTP 工具（需先有契约与 baseUrl）"
                onClick={() => void deployTools(s.id)}
              >
                {deployingId === s.id ? "生成中…" : "生成工具"}
              </button>
            ) : (
              <button
                type="button"
                className={`${styles.miniBtn} ${styles.miniDanger}`}
                onClick={() => setRmConnTarget({ serverName: conn.serverName, systemName: s.name, toolCount: conn.toolCount })}
              >
                移除工具
              </button>
            )}
            <button type="button" className={styles.miniBtn} onClick={() => void openContracts(s.id)}>
              契约
            </button>
              <button
                type="button"
                className={styles.miniBtn}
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
                {ICONS["key"]}凭据
              </button>
              <button
                type="button"
                className={styles.miniBtn}
                onClick={() =>
                  setEdit({
                    id: s.id,
                    name: s.name,
                    systemCode: s.systemCode,
                    instanceName: s.instanceName,
                    modulesText: s.modules.join(", "),
                    note: s.note,
                  })
                }
              >
                编辑
              </button>
              <button type="button" className={styles.miniBtn} onClick={() => void toggleState(s)}>
                {s.state === "enabled" ? "停用" : "启用"}
              </button>
              <button
                type="button"
                className={`${styles.miniBtn} ${styles.miniDanger}`}
                onClick={() => setDelTarget({ kind: "system", id: s.id, name: s.name })}
              >
                删除
              </button>
            </div>
          </div>
        );
      })}
      </div>

      {/* ── 新建 / 编辑系统（弹出框） ── */}
      {edit !== null && (
        <Overlay>
          <div className={styles.modal}>
            <div className={styles.modalTitle}>{edit.id === "" ? "新建系统" : "编辑系统"}</div>
            <div className={styles.modalBody}>
              {[
                { key: "name", label: "名称", ph: "必填，如：用友 NC" },
                { key: "systemCode", label: "编码", ph: "如 yonyou / feishu（契约生成时的系统标识）" },
                { key: "instanceName", label: "实例名", ph: "可选，多实例系统区分用" },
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
              <div className={styles.fieldRow}>
                <div className={styles.fieldLb}>备注</div>
                <input
                  className={styles.fieldInput}
                  value={edit.note}
                  placeholder="可选"
                  onChange={(e) => setEdit({ ...edit, note: e.target.value })}
                />
              </div>
            </div>
            <div className={styles.modalActions}>
              <button type="button" className={styles.miniBtn} onClick={() => setEdit(null)}>
                取消
              </button>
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
          <div className={styles.modal}>
            <div className={styles.modalTitle}>登录凭据 · {cred.systemName}</div>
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
              <button type="button" className={styles.miniBtn} onClick={() => setCred(null)}>
                取消
              </button>
              <button type="button" className={styles.primaryBtn} onClick={() => void saveCred()}>
                保存
              </button>
            </div>
          </div>
        </Overlay>
      )}

      {/* ── 契约详情（弹出框：清单 + 提交 + 覆盖报告） ── */}
      {ctView !== null && (
        <Overlay>
          <div className={`${styles.modal} ${styles.modalWide}`}>
            <div className={styles.modalTitle}>契约 · {ctView.system.name}</div>
            <div className={styles.modalDesc}>
              draft 由「契约生成」的 openapi_write_contract 自动登记到这里；「提交」把契约固化到
              ~/.dasep/openapi-forge/contracts/&lt;系统&gt;/&lt;模块&gt;/&lt;版本&gt;.json。
            </div>
            <div className={styles.modalBody}>
              {ctView.loading && <div className={styles.emptyBox}>正在读取契约清单…</div>}
              {!ctView.loading && ctView.contracts.length === 0 && (
                <div className={styles.emptyBox}>
                  还没有契约。在会话里用 /openapi 技能生成（系统标识 = 编码或系统 id）后自动出现在这里。
                </div>
              )}
              {ctView.contracts.map((c) => (
                <div className={styles.ctRow} key={c.id}>
                  <span className={styles.ctModule}>{c.moduleScope === "" ? "default" : c.moduleScope}</span>
                  <span className={styles.ctMeta}>
                    {c.version} · {c.endpoints} endpoints · 覆盖率 {(c.coverageRatio * 100).toFixed(0)}%
                    {c.coverageGaps > 0 ? `（缺口 ${c.coverageGaps}）` : ""}
                    {c.specHash !== "" ? ` · ${c.specHash.slice(0, 8)}…` : ""}
                  </span>
                  <span
                    className={`${styles.sysSt} ${c.status === "draft" ? styles.stWarn : styles.stOk}`}
                  >
                    {STATUS_LABEL[c.status] ?? c.status}
                  </span>
                  <span className={styles.ctSpacer} />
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
              ))}
              {ctView.report !== null && (
                <div>
                  <div className={styles.ctModule} style={{ marginBottom: 6 }}>
                    {ctView.report.title}
                  </div>
                  <pre className={styles.reportPre}>{ctView.report.text}</pre>
                </div>
              )}
            </div>
            <div className={styles.modalActions}>
              <button type="button" className={styles.miniBtn} onClick={() => setCtView(null)}>
                关闭
              </button>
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

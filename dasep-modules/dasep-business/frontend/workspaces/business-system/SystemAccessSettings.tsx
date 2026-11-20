import { useEffect, useState } from "react";
import { createDshRpc } from "@dasep-ai/common";
import { ConfirmDialog, ICONS, Overlay, toast } from "@dasep-ai/component";
// MCP 出口卡片（blocks/mcp-endpoint）：本页暂时不展示，JSX 已注释 ⇒ import 也注释，
// 需要还原时两处一起放开。
// import McpEndpointCard from "../../blocks/mcp-endpoint/McpEndpointCard.tsx";
import SystemDetailPage from "./SystemDetailPage.tsx";
import {
  RPC,
  STATE_LABEL,
  STATE_TIP,
  emptyDraft,
  type ConnInfo,
  type EditDraft,
  type SystemDto,
} from "./system-dto.ts";
import styles from "./business-system.module.scss";

/**
 * 设置 · 业务系统 → 系统接入（dasep-business 模块自带）。
 *
 * ★ 真源 = dasep.db 的 dasep_business_system 表（backend/src/openapi-forge/schema.ts）。
 *   本页是系统清单的维护入口：新建 / 启停 / 删除、生成或移除工具，以及进入系统详情页。
 *
 * ★ 2026-11-20 交互改造（用户要求）：原来「编辑 / 凭据 / 契约」是三个弹出框，现合并成
 *   **一个页面**（`SystemDetailPage`，五个页签、各自带保存按钮）。本页行内只剩**一个**入口：
 *   - 「设置」→ 进系统详情页（基本信息 / 登录凭据 / 契约 / UI设置 / 契约源码）；
 *   原来的行内「UI设置」按钮已去掉，UI设置与契约源码都收进了详情页的页签里。
 *   新建系统仍用弹出框（一次性、不需要承载后续操作）。
 *
 * ★ 契约：一个系统可挂多份（多次上传 / 分模块 / 分版本）；上传、验证、提交都在详情页
 *   的「契约」页签里做，本页只显示份数。
 *
 * ★ 凭据安全口径：密文只进 forge 保险库（~/.dasep/openapi-forge/secrets.json，AES-256-GCM）；
 *   RPC 永远不会把密码 / token 传回来（详情页里已配置的值不回显，留空 = 保持不变）。
 */

/** 弹框统一头部：标题 + 右上角 ✕（新建系统仍走弹框）。 */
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
  /** 正在详情页里看的系统 id（null = 停在清单页）。 */
  const [detailId, setDetailId] = useState<string | null>(null);
  const [conns, setConns] = useState<Record<string, ConnInfo>>({});
  const [deployingId, setDeployingId] = useState<string | null>(null);
  const [rmConnTarget, setRmConnTarget] = useState<{ serverName: string; systemName: string; toolCount: number } | null>(null);
  const [delTarget, setDelTarget] = useState<{ kind: "system"; id: string; name: string } | null>(null);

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

  /** 进入系统详情页（编辑 / 凭据 / 契约 三页签，见 `SystemDetailPage`）。 */
  const openDetail = (systemId: string) => {
    setError("");
    setDetailId(systemId);
  };

  /** 详情页里保存过东西 → 回清单时计数 / 徽标要是新的。 */
  const detailSystem = detailId === null ? undefined : systems.find((s) => s.id === detailId);
  if (detailId !== null && detailSystem !== undefined) {
    return (
      <SystemDetailPage
        key={detailId}
        system={detailSystem}
        onBack={() => setDetailId(null)}
        onChanged={load}
      />
    );
  }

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

      {/* ★ 2026-11-20 用户判断这块「显示没有意义」，先注释掉（组件与样式都保留，随时能开回来）：
          MCP 端点 / Bearer token 是给外部客户端（Claude Code、Inspector）配的运维参数，
          平时接系统的人不看、也不需要它，放这里只会挤占清单页的首屏。
          —— 恢复时把下面这段 JSX 与顶部 `McpEndpointCard` 的 import 一起放开即可。
      <McpEndpointCard
        title="MCP 出口（外部客户端）"
        toolCount={Object.values(conns).reduce((sum, c) => sum + (typeof c.toolCount === "number" ? c.toolCount : 0), 0)}
        showPolicy={false}
      />
      */}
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
                        title="进入系统详情页：基本信息、登录凭据、契约、UI设置、契约源码，五个页签各自保存"
                        onClick={() => openDetail(s.id)}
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
                            ? "停用后该系统不再出现在「业务系统」左树、也不参与取数；契约文件、凭据和已生成工具都不会被删除，随时可再启用"
                            : "启用后该系统会出现在「业务系统」左树并参与取数（用已生成工具真发 HTTP）；仅登记的系统等于尚未启用"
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

    </div>
  );
}

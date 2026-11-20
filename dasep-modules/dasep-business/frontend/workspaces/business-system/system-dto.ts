/**
 * 设置 · 业务系统 —— 系统接入页与「系统详情页（三页签）」共用的 DTO / RPC 常量 / 状态文案。
 *
 * 抽出来的原因：详情页（SystemDetailPage）与清单页（SystemAccessSettings）读同一批 RPC、
 * 用同一套状态文案；类型留在清单页里就得反向 import，容易成环。
 *
 * ⚠️ 通道名与 `backend/src/business-rpc.ts` 的 BUSINESS_METHODS 同源（模块内约定，不跨包共享）。
 */
import { createDshRpc, getWorkspaceHost } from "@dasep-ai/common";

export const RPC = {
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
export interface SystemDto {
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
export interface ContractDto {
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
export interface SpecFileDto {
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
export interface SpecValidation {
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
export interface ConnInfo {
  serverName: string;
  systemId: string;
  baseUrl: string;
  toolCount: number;
}

/** 系统登记草稿（模块作用域用逗号分隔字符串，保存时拆分）。 */
export interface EditDraft {
  /** '' = 新建。 */
  id: string;
  name: string;
  systemCode: string;
  instanceName: string;
  modulesText: string;
  note: string;
  baseUrl: string;
}

/** 凭据草稿（三个字段都可选填；留空 = 保持不变）。 */
export interface CredDraft {
  systemId: string;
  systemName: string;
  configured: boolean;
  username: string;
  password: string;
  token: string;
}

/** 上传草稿：path（工作空间产物）与 text（本地文件）二选一；text 优先。 */
export interface UploadDraft {
  path: string;
  text: string;
  sourceName: string;
  moduleScope: string;
  version: string;
}

export function emptyDraft(): EditDraft {
  return { id: "", name: "", systemCode: "", instanceName: "", modulesText: "", note: "", baseUrl: "" };
}

export function emptyUpload(): UploadDraft {
  return { path: "", text: "", sourceName: "", moduleScope: "", version: "" };
}

/** 系统状态文案。 */
export const STATE_LABEL: Record<string, string> = {
  configured: "仅登记",
  enabled: "启用",
  disabled: "停用",
};

/** 状态徽标的悬停说明（与后端语义一致：只有 disabled 会被全域数映目录过滤掉）。 */
export const STATE_TIP: Record<string, string> = {
  configured: "仅登记：系统已录入、还没生成工具/没启用，不会出现在「全域数映」左树",
  enabled: "启用：参与「全域数映」目录与取数（工具已生成才能真取到数据）",
  disabled: "停用：已从「全域数映」左树隐藏、不参与取数；契约与工具都还在，可随时启用回来",
};

/** 契约状态文案。 */
export const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  committed: "已提交",
  /** 同一系统后来又提交过更新的契约：这行只是历史关联，不再是当前契约 */
  superseded: "已被取代",
  approved: "已批准",
};

/** 统一调用小工具：失败把消息塞进给定 setter 并返回 false（各页签共用）。 */
export async function callRpc(
  method: string,
  args: Record<string, unknown>,
  onError: (message: string) => void,
): Promise<boolean> {
  try {
    await createDshRpc().call(method, { args });
    return true;
  } catch (e: unknown) {
    onError(String((e as Error)?.message ?? e));
    return false;
  }
}

/**
 * 当前工作空间目录（技能产物 / draft 契约就写在这下面；导入时也从这里挑）。
 * 取不到就返回 undefined —— 后端会回落到配置/进程 cwd。
 */
export async function defaultWorkspaceDir(): Promise<string | undefined> {
  try {
    const ws = await getWorkspaceHost().getDefaultWorkspace();
    return ws?.path !== undefined && ws.path !== "" ? ws.path : undefined;
  } catch {
    return undefined;
  }
}

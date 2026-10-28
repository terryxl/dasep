/**
 * 云端管控连接状态胶囊（侧栏品牌行右端，2026-10-15 从顶栏右侧挪来）。
 *
 * 两态，没有中间态：
 *   - **已连云** → 青色 wifi 图标 + 正常文字（`state === 'connected'`）；
 *   - **未连云** → 灰色图标 + 灰色文字（其余一切，含「读不到状态」）。
 *
 * ⚠️ 判据只有 `status.state`：桥侧（`host/dasep-cloud.ts`）已经做过 TTL 保鲜，
 *    「快照过期 / 文件缺失 / 坏文件」都会被它归成 `disconnected`。这里**不再判第二遍**，
 *    也**不缓存上次结果**——拿不到就老老实实显示未连云（详见 store/cloudLinkStore.ts 文件头）。
 *
 * 全称与失败原因放 `title`：胶囊位置窄（262px 侧栏一行），放不下副标题，
 * 但排查时最需要知道的恰好是「为什么是灰的」。
 */
import { ICONS } from "@dasep-ai/component"
import { useCloudLink } from "../store/cloudLinkStore.ts";
import type { CloudLinkStatus } from "@dasep-ai/component/src/chat-view/services/types.ts";
import { shell } from "@dasep-ai/component"

/** tooltip 文案：把「为什么灰」说清楚（四种非 ok 原因各不相同）。 */
function tooltip(status: CloudLinkStatus | null, error: string | null): string {
  if (error !== null) return `云端管控：未连云（状态读取失败：${error}）`;
  if (status === null) return "云端管控：未连云（尚未取到状态）";
  if (status.state === "connected") {
    const who = status.companyName ?? status.userName ?? status.merchantId ?? "";
    return `云端管控：已连接${who === "" ? "" : `（${who}）`}${status.baseUrl === "" ? "" : ` · ${status.baseUrl}`}`;
  }
  const tail = status.baseUrl === "" ? "" : ` · ${status.baseUrl}`;
  switch (status.reason) {
    case "missing":
      // 对外一律说「dasep」：dasep-host / DSH 是内部进程名，用户不需要知道有几个进程。
      return "云端管控：未连云（后台未上报状态，dasep 可能未运行）";
    case "stale":
      return `云端管控：未连云（状态已过期 ${Math.round((status.ageMs ?? 0) / 1000)}s，后台可能已停止）`;
    case "invalid":
      return "云端管控：未连云（状态快照损坏）";
    default:
      return status.state === "unconfigured"
        ? `云端管控：未连云（未配置管控面地址，本地单机）${tail}`
        : `云端管控：未连云（未登录）${tail}`;
  }
}

export default function CloudStatus() {
  const { status, error } = useCloudLink();
  const linked = status?.state === "connected";
  return (
    <div
      className={`${shell.stPill} ${linked ? shell.cyan : shell.muted} ${shell.brandCloud}`}
      title={tooltip(status, error)}
      aria-label={tooltip(status, error)}
    >
      <span className={shell.ic}>{ICONS["wifi"]}</span>
      <span className={shell.sub}>{linked ? "已连云" : "未连云"}</span>
    </div>
  );
}

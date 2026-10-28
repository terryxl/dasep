/**
 * 插件卸载确认弹窗（本模块前端持有）。
 *
 * 卸载不再经 DSH `removeBundle` 闭环，改调本模块后端 `plugin/remove`（它自己 exec
 * `pnpm remove` 并复刻 modules 目录建库时的配置，见 backend/plugin-market-rpc.ts）。
 * 成功后发 {@link requestMarketRefresh} 让壳重新拉列表。
 */
import { useState } from "react";
import { ConfirmDialog, toast } from "@dasep-ai/component";
import { removePlugin, requestMarketRefresh } from "./plugin.rpc";

/**
 * @param name bundle 名。
 * @param onClose 关闭回调（成功/失败/取消都调）。
 */
export default function PluginRemoveConfirm({ name, onClose }: { name: string; onClose: () => void }) {
  const [busy, setBusy] = useState(false);

  const doRemove = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await removePlugin(name);
      if (r.ok) {
        toast(`已卸载「${name}」`);
        requestMarketRefresh();
      } else {
        // pnpm 输出可能很长，只带尾部（完整日志在 profile/.plugin-manager/logs）。
        const tail = r.output === undefined ? "" : ` — ${r.output.slice(-300)}`;
        toast(`卸载失败：${r.code ?? "unknown"}${tail}`);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      onClose();
    }
  };

  return (
    <ConfirmDialog
      title="卸载插件"
      description={`确定卸载「${name}」？将移除该 bundle 依赖并摘除其启用配置，DSH 会热重载生效，且不可恢复。`}
      confirmText={busy ? "卸载中…" : "卸载"}
      danger
      onConfirm={() => void doRemove()}
      onCancel={busy ? () => undefined : onClose}
    />
  );
}

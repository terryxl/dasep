import { installHookRouter } from './hook-router.ts';
import { onStart, onStop } from 'dasep-common';
import {
    defaultModelProvisionConfig,
    ensureModelsProvisioned,
    mockModelPayload,
    type ModelProvisionConfig,
} from './model-provision.ts';

export const name = 'dasep-manager';

export interface Config {
    /** 云端模型下发：mock 用内置模拟载荷，remote 真正请求 SaaS */
    modelProvisionMode: 'mock' | 'remote';
    modelsPath: string;
    llmSettingsNs: string;
    llmProviderId: string;
}

/**
 * dasep 系统底座：
 *  - 启动时安装 hook-router，把 DSH 原生事件扇出为 dasep 独立钩子；
 *  - 启动时从云端 SaaS 拉取管理员配置的模型（LLM / embedding / rerank），
 *    LLM 写进 DSH 内部存储，另两个登记到 dasep 自己的模型登记表。
 *
 * 本地单机模式（不加载 dasep-saas-manager）下 http 为空，模型下发整段跳过，只打一行日志。
 */
export function apply(ctx: any, cfg: any = {}) {
    const modelCfg: Partial<ModelProvisionConfig> = {
        mode: cfg.modelProvisionMode === 'remote' ? 'remote' : 'mock',
        ...(cfg.modelsPath ? { modelsPath: cfg.modelsPath } : {}),
        ...(cfg.llmSettingsNs ? { llmSettingsNs: cfg.llmSettingsNs } : {}),
        ...(cfg.llmProviderId ? { llmProviderId: cfg.llmProviderId } : {}),
    };

    onStart(ctx, async () => {
        // hook-router 监听 DSH 原生事件。注意：要真正收到 DSH 事件，
        // 本插件必须与 DSH 运行时处于同一个 cordis Context（in-process 加载），
        // 或由桥把 DSH 事件转发进本 ctx（out-of-process）。
        installHookRouter(ctx, { verbose: true });
        ctx.logger?.info?.(name + ' started, hook-router active.');

        // 云端模型下发。本地单机模式它自己判空跳过（只打一行日志）。
        const registry = await ensureModelsProvisioned(ctx, modelCfg);

        if (registry === undefined) {
            // 跳过通常有两种原因：本地单机模式没挂 saas 插件，或 saas 插件挂得比本插件晚。
            // 后者等 saas 上线通知一到就补跑一次，免去对 cordis.yml 插件顺序的硬性要求。
            ctx.on('dasep/saas-online', () => {
                ctx.logger?.info?.('[dasep-manager] 收到 SaaS 上线通知（dasep-saas-manager 挂载晚于本插件），补跑一次云端模型下发。');
                void ensureModelsProvisioned(ctx, modelCfg).catch((err: unknown) => {
                    ctx.logger?.warn?.(`[dasep-manager] 补跑模型下发失败：${(err as Error)?.message ?? err}`);
                });
            });
        }
    });

    onStop(ctx, async () => {
        ctx.logger?.info?.(name + ' stopping.');
    });
}

// 便于测试/hook-router 复用
export { installHookRouter };
export { ensureModelsProvisioned, mockModelPayload, defaultModelProvisionConfig };
export type { ModelProvisionConfig };

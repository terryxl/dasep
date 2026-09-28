import type { Context } from 'cordis';
import { DasepHttpClient, onStart, onStop } from 'dasep-common';

export const name = 'dasep-saas-manager';

export interface Config {
    /** SaaS 控制面地址，如 https://saas.example.com */
    baseUrl: string;
    /** 节点服务令牌 */
    serviceToken: string;
    /** 节点身份 id */
    nodeId: string;
    /** 节点身份密钥 */
    nodeSecret: string;
    /** 单次请求超时（ms） */
    requestTimeout: number;
    /** 挂载时是否立刻探活；连不上只警告，不阻止插件加载 */
    probeOnStart: boolean;
}

// 注意：这里**不要**导出名为 `Config` 的运行时常量。
// cordis 会把插件模块的 `Config` 导出当成 schema 定义，导出普通对象会被它按
// 配置模式解析，进而改写传入的配置。默认值放这里，在 apply 里合并。
export const defaultConfig: Config = {
    baseUrl: '',
    serviceToken: '',
    nodeId: '',
    nodeSecret: '',
    requestTimeout: 3000,
    probeOnStart: true,
};

/**
 * SaaS 工作节点管理器。
 *
 * 职责边界（只做这一件事）：建立并持有与 SaaS 控制面的 HTTP 连接，
 * 把它注册成全局单例，并注入 cordis 上下文供其它 dasep 插件取用。
 *
 * 本地单机模式不加载本插件 → 全局单例不存在 → `DasepHttpClient.getGlobal()`
 * 返回 undefined → 依赖它的插件（如 dasep-manager 的模型下发）判空后跳过。
 */
export function apply(ctx: Context, cfg: Partial<Config> = {}) {
    const config: Config = { ...defaultConfig, ...cfg };

    let client: DasepHttpClient | undefined;

    onStart(ctx, async () => {
        // 没有地址/令牌就当没接 SaaS：不建客户端，等价于本地单机模式
        if (!config.baseUrl || !config.serviceToken) {
            ctx.logger?.info?.(
                '[dasep-saas-manager] 未配置 baseUrl/serviceToken，按本地单机模式处理：不注入 dasepHttp（SaaS 相关能力将全部跳过）。',
            );
            return;
        }

        client = new DasepHttpClient({
            baseUrl: config.baseUrl,
            serviceToken: config.serviceToken,
            requestTimeout: config.requestTimeout,
        });

        // 1) 全局单例：给不方便拿 ctx 的地方（纯函数、工具模块）用
        DasepHttpClient.setGlobal(client);
        // 2) cordis 上下文：给同 ctx 下的所有 dasep 插件用
        ctx.provide('dasepHttp', client);

        ctx.logger?.info?.(
            `[dasep-saas-manager] SaaS 客户端已就绪 baseUrl=${config.baseUrl} nodeId=${config.nodeId || '(未设置)'}；已注入 ctx.dasepHttp。`,
        );

        // 通知比本插件更早挂载的插件：http 现在可用了，可以补跑云端逻辑。
        // 用 dasep 自己的事件而不是 cordis 的 internal/service（后者带 isolate 过滤，跨 fork 收不到）。
        ctx.emit('dasep/saas-online', client);

        if (config.probeOnStart) {
            const online = await client.health();
            if (online) {
                ctx.logger?.info?.('[dasep-saas-manager] 已连通 SaaS 控制面。');
            } else {
                // 连不上不撤掉单例：dasep-manager 自己会判空/判响应后跳过
                ctx.logger?.warn?.('[dasep-saas-manager] 未连通 SaaS 控制面（health 失败），后续云端能力将不可用。');
            }
        }
    });

    onStop(ctx, async () => {
        DasepHttpClient.setGlobal(undefined);
        client = undefined;
        ctx.logger?.info?.('[dasep-saas-manager] 已下线，dasepHttp 单例已撤销。');
    });
}

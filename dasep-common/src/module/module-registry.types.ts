/**
 * 功能模块插件注册表契约（后端）。
 * 纯类型契约，无副作用；对应 docs/dasep/module-plugin-spec.zh.md §6。
 * 实现层位于 dasep-core / dasep-plugins（cordis），前端为只读投影。
 */

export type ModuleStatus = 'installed' | 'enabled' | 'disabled' | 'errored';

export interface ModuleState {
  id: string;
  version: string;
  status: ModuleStatus;
  requires: string[];        // 能力插件依赖
  refs: string[];            // 引用的能力插件
  frontendBundle?: string;   // 前端 bundle id
  backendKind?: 'cordis' | 'python';
  enabledAt?: number;
}

export type ModuleEvent = 'enabled' | 'disabled' | 'errored';

export interface ModuleRegistry {
  list(): ModuleState[];
  status(id: string): ModuleState;
  install(id: string): Promise<void>;   // 三段事务（准备 → 提交 → 回滚）
  enable(id: string): Promise<void>;    // 后端装配能力 + 广播 enabled → 前端激活页面
  disable(id: string): Promise<void>;   // 后端 disposer + 广播 disabled → 前端卸载页面
  uninstall(id: string): Promise<void>;
  on(event: ModuleEvent, handler: (id: string) => void): void;
}

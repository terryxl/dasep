/**
 * 前端 Bundle 契约（对标 nsf：defineBundle + BundleContext + 装配清单）。
 * 纯类型契约，无副作用；对应 docs/dasep/module-plugin-spec.zh.md §7。
 * 装配实现位于 dasep-desktop/src/engine（bootstrap/createApp）。
 */

export interface Bundle {
  id: string;                 // "dasep.business"（域名式，moduleId 取 manifest.id 去掉 dasep- 前缀）
  version: string;
  requires?: string[];        // 依赖 bundle（被依赖者先装配）
  activate?(ctx: BundleContext): void;
}

export interface Workspace {
  id: string;
  caption: string;
  module: string;
}

export interface View {
  id: string;
  title: string;
  position: 'left' | 'top' | 'right';
}

export interface Command {
  id: string;
  title: string;
  run: () => void;
}

export interface BundleContext {
  registerWorkspace(w: Workspace): void;
  registerView(v: View): void;
  registerCommand(c: Command): void;
  on(event: string, handler: (...args: unknown[]) => void): void;
}

/** 由各功能模块 frontend/index.ts 调用，声明一个可装配 bundle */
export declare function defineBundle(b: Bundle): Bundle;

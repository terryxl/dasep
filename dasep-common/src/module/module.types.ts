/**
 * 功能模块插件清单契约（plugin.manifest.yml）与行业包契约（pack.yml）。
 * 纯类型契约，无副作用；对应 docs/dasep/module-plugin-spec.zh.md §4/§5。
 */

/** 前端组件加载方式：builtin=同仓内置（构建期编译 + 注册表装配激活）；remote=三方运行时动态加载 */
export type ComponentKind = 'builtin' | 'remote' | 'schema-form' | 'iframe';

export interface WorkspaceSpec {
  id: string;
  caption: string;
  module: string;
}

export interface ViewSpec {
  id: string;
  title: string;
  position: 'left' | 'top' | 'right';
}

export interface FrontendSpec {
  bundle: string;                       // defineBundle 入口路径
  component?: { kind: ComponentKind };
  workspaces?: WorkspaceSpec[];
  views?: ViewSpec[];
}

export interface SubmodulePreset {
  default: boolean;
}

export interface PresetsSpec {
  default: boolean;                     // 行业默认开关
  submodules?: Record<string, SubmodulePreset>; // 模块内子能力再裁剪
}

/** plugin.manifest.yml —— 功能模块插件（前后端一体化）清单 */
export interface PluginManifest {
  id: string;                           // dasep-<domain>（kebab-case）
  name: string;
  version: string;
  kind: 'module';                       // 功能模块插件（区别于能力插件 kind:plugin）
  description?: string;
  requires?: string[];                  // 后端能力插件依赖（在 dasep-plugins 注册表）
  backend: {
    kind?: 'cordis' | 'python';         // 默认 cordis（引用能力插件）；python = sidecar 独立能力
    entry?: string;                     // 装配入口路径
    refs?: string[];                    // 引用的能力插件集合
    service?: string;                   // python sidecar 服务名
  };
  frontend?: FrontendSpec;
  presets?: PresetsSpec;
}

/* ------------------ 行业包 pack.yml ------------------ */

export type PackKind = 'industry' | 'capability' | 'solution';

export interface PackPlugins {
  ref?: string[];                       // ★ 内置功能模块/能力插件引用（官方信任链，跳过下载/签名/扫描）
  ts?: string[];                        // 三方随包 TS 插件（代码进 pack）
  python?: string[];                    // 三方随包 Python 插件（sidecar）
}

export interface PackAssetRef {
  id: string;
  type: string;                         // prompt | skill | connector | knowledge-base | agent-pack | model-key
}

export interface PackGrant {
  asset: string;
  action: string;
  subject: string;
}

export interface IndustryPack {
  schema: number;
  id: string;                           // dasep-pack-<domain>
  kind: PackKind;
  name: string;
  version: string;
  plugins?: PackPlugins;
  ui?: { pages: string };               // 页面装配清单（dasep-engine 消费）
  assets?: PackAssetRef[];
  grant?: PackGrant[];
  presets?: Record<string, Record<string, boolean>>; // 按行业 → 模块开关
}

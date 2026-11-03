/**
 * 内置 UI 配置（层次一）：由 vite 插件从 dasep.modules.yml 的 builtin 区伺服
 * /frontend-config.json。模块级缓存，多个壳组件共享同一份，避免重复 fetch。
 *
 * 排除语义：
 *   - excludes 里出现的 name → 该内置页面不显示、不加载（设置页 setting-、左侧 left-、右上 top-）。
 *   - commandsExcludes 里出现的 `cmd-<name>` → 斜杠命令/技能不显示（来源 dasep.command.yml；模块注入命令不受控）。
 * startPage：程序启动默认进入的页面（home / 任意 workspace id）。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../services/log.ts'

const log = getDefaultLogger('dasep-ui.frontend-config')

export interface FrontendConfig {
  excludes: string[];
  commandsExcludes: string[];
  startPage: string | null;
}

const EMPTY: FrontendConfig = { excludes: [], commandsExcludes: [], startPage: null };

let cache: FrontendConfig | null = null;
let inflight: Promise<FrontendConfig> | null = null;

/** 读取 /frontend-config.json（模块级缓存，失败回落空配置）。 */
export function getFrontendConfig(): Promise<FrontendConfig> {
  if (cache) return Promise.resolve(cache);
  if (!inflight) {
    inflight = fetch("/frontend-config.json")
      .then((r) => (r.ok ? r.json() : EMPTY))
      .then((cfg: Partial<FrontendConfig>) => {
        cache = {
          excludes: cfg.excludes ?? [],
          commandsExcludes: cfg.commandsExcludes ?? [],
          startPage: cfg.startPage ?? null,
        };
        log.info('前端配置加载成功', {
          op: 'load-config',
          where: 'engine/frontendConfig.ts#getFrontendConfig',
          fields: { excludes: cache.excludes.length, commandsExcludes: cache.commandsExcludes.length, startPage: cache.startPage },
        });
        return cache;
      })
      .catch((err: unknown) => {
        log.warn('前端配置加载失败，回落空配置', {
          op: 'load-config',
          where: 'engine/frontendConfig.ts#getFrontendConfig',
          fields: errorFields(err),
        });
        cache = EMPTY;
        return cache;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** 使前端配置缓存失效：dasep.command.yml / dasep.modules.yml 被编辑后，
 *  下一次 getFrontendConfig() 会重新 fetch（目录重拉时调用，保证改 yml 即时生效）。 */
export function invalidateFrontendConfig(): void {
  cache = null;
  inflight = null;
}

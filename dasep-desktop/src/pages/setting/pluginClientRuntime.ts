/**
 * 插件客户端半身兼容层 —— 把 DSH 官方 `dsh.client` 的设置页投影到 dasep 壳。
 *
 * ## 为什么需要
 * DSH 插件的浏览器半身（package.json `dsh.client`）是一段手写 ModuleLoader bundle：
 * `window.__ModuleLoader__.load({ id, factory })` → `factory(require)` 返回 cordis 客户端插件
 * `{ apply, inject, name }`，apply 内用 `ctx.slots.inject('settings.section', …)` 注册设置页。
 * 官方 web shell 提供 `window.__ModuleLoader__` + cordis Context + slots/locale/connection 服务；
 * dasep 壳替换了官方 web UI，这些 bundle 一直没有宿主，插件设置页自然不显示。
 *
 * 这里复刻**只够渲染 settings.section 的最小面**：
 *   · `__ModuleLoader__.load` 收集 factory；
 *   · `require` 映射到壳自己的 react / react-dom（必须同一实例，hooks 才有效）；
 *   · `ctx.locale` / `ctx.effect` / `ctx.slots` / `ctx.get` 的最小实现；
 *   · `ctx.connection.rpc.call` —— 复刻 DSH web connection 的 `/api` unary RPC 协议，
 *     插件的渠道包（如 `/api/channel-pack`）因此能拿到账号/余额/签到等数据；
 *   · 收集到的每个 registration 变成一个二级 tab 的组件与 props。
 * 插件自己的 `/api/…` 请求依旧走壳的同源通道（dev 由 Vite /api 代理、生产同源托管 DSH）。
 *
 * ## 生命周期 / 卸载
 * `activatePluginSettings()` 每次从 host 桥重新拉取**当前已安装启用**的 bundle 全量执行；
 * 返回的 `dispose()` 逆序调用所有 effect cleanup、移除 section 注册、关闭 SSE / 删除注入样式。
 * 卸载插件 → profile manifest 不再列出该包 → 下次刷新不再加载 → tab 与运行时副作用一起消失，
 * 壳侧没有任何需要手工维护的插件清单。
 *
 * 安全边界：执行的是用户自己安装、DSH 本来就会在官方 UI 里执行的插件源码；
 * 每个包独立 try/catch，一个插件炸了不影响其它插件和设置弹窗。
 */
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as JsxRuntime from "react/jsx-runtime";
import { createDshRpc } from "@dasep-ai/common";
import { describeSettingsCached } from "@dasep-ai/component/src/chat-view/services/describeSettingsCache.ts";

/** 与 host/dasep-plugins.ts#clientBundles 的返回值同形。 */
export interface PluginClientBundle {
  name: string;
  version: string;
  description: string;
  source: string;
  error?: string;
}

/** 一个插件贡献的 settings.section（= 「插件配置」页的一个二级 tab）。 */
export interface PluginSettingsSection {
  /** `${包名}::${section.id}`，插件间不冲突。 */
  key: string;
  pluginName: string;
  pluginVersion: string;
  pluginDescription: string;
  sectionId: string;
  label: string;
  order: number;
  Component: React.ComponentType<Record<string, unknown>>;
  props: Record<string, unknown>;
}

/** 一次加载的结果快照。 */
export interface PluginSettingsSnapshot {
  bundles: PluginClientBundle[];
  sections: PluginSettingsSection[];
  /** 非致命问题（单个插件无设置页 / 脚本异常），页面可折叠展示。 */
  warnings: string[];
  /**
   * 插件设置服务的首次 `settings/describe` 落地。
   *
   * 为什么要暴露：插件把 `settingsScope.getSnapshot().writable` 用于**禁用可写控件**
   * （勾选框 / 保存 / 自动化按钮），而这段 describe 是异步的 —— 组件第一帧拿到的
   * 一定是 `writable:false`，且它自己不订阅快照，不会自动重绘。页面等这个 promise
   * 落地后重挂一次组件树，控件才会按真实可写性启用。
   */
  settingsReady: Promise<void>;
  dispose(): void;
}

type ClientFactory = (requireFn: (id: string) => unknown) => unknown;
interface LoaderRegistration {
  id?: string;
  factory?: ClientFactory;
}
interface ClientModuleExports {
  apply?: (ctx: unknown) => void;
  name?: string;
  inject?: string[];
}
interface SlotOptions {
  name?: string;
  id?: string;
  order?: number;
  label?: string | (() => string);
  locale?: string;
  [key: string]: unknown;
}

/** 壳提供的模块表（与 DSH web shell 的 platform seed words 对齐）。 */
const MODULE_TABLE: Record<string, unknown> = {
  react: React,
  "react-dom": ReactDOM,
  "react-dom/client": ReactDOMClient,
  "react/jsx-runtime": JsxRuntime,
};

const warn = (message: string, detail?: unknown): void => {
  // 单插件失败是常态降级，不打 error 免得刷屏。
  console.warn(`[dasep-plugin-client] ${message}`, detail ?? "");
};

/** 只执行一次的 disposer：插件与壳都可能触发同一个清理动作。 */
function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

/** DSH connection 的 server-response.result 形状（插件自己按 ok/value 解包）。 */
interface ConnectionRpcResult {
  ok: boolean;
  value?: unknown;
  error?: { code?: string; message?: string };
}

/**
 * 复刻 DSH `packages/client/connection/src/client/rpc.ts#createWebConnectionRpc` 的 unary 调用。
 *
 * 官方 web shell 把 `connection` 作为服务挂到 ctx 上；插件的渠道包用它调
 * `connection.rpc.call('/api', 'channel-pack', { method, payload })`，请求体是
 * `{ type:'client-request', rpcId, method:'channel-pack', payload }`，响应体是
 * `{ type:'server-response', rpcId, result:{ ok:true, value } }`。
 * 壳本身同源托管（dev 由 Vite 代理转发）DSH，所以这里直接 fetch 即可，不需要另开桥。
 *
 * 少了它，插件会显示「宿主未提供 connection 服务，渠道操作暂不可用」并且渠道卡片是空壳。
 */
function createConnectionService(): Record<string, unknown> {
  const rpc = {
    async call(
      channel: string,
      endpoint: string,
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<ConnectionRpcResult> {
      if (!/^\/[A-Za-z0-9._~-]+$/.test(channel) || !/^[A-Za-z0-9_$.-]+$/.test(endpoint)) {
        throw new Error(`非法的 connection RPC 目标：${channel}/${endpoint}`);
      }
      const rpcId =
        typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID()
          : `dasep-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      // createWebConnectionRpc: `${channel}/${endpoint}`.slice(1) → "api/channel-pack"
      const route = `${channel}/${endpoint}`.slice(1);
      const response = await fetch(`/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId,
          method: endpoint,
          payload,
        }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (!response.ok) {
        throw new Error(`connection RPC ${endpoint} 传输失败：HTTP ${response.status}`);
      }
      const envelope = (await response.json()) as {
        type?: string;
        rpcId?: string;
        result?: ConnectionRpcResult;
      };
      if (signal?.aborted) throw new Error(`connection RPC ${endpoint} 已取消`);
      if (envelope.rpcId !== rpcId) {
        throw new Error(`connection RPC ${endpoint} 响应 rpcId 不匹配`);
      }
      if (envelope.result === undefined) {
        throw new Error(`connection RPC ${endpoint} 响应缺少 result`);
      }
      // 返回 result 本身而非 value：插件的 useChannelRpc 自己判 ok 并解包。
      return envelope.result;
    },
  };
  return { rpc };
}

/**
 * dev 兜底：Vite 直接读 profile manifest（host 桥新 RPC 要重启 DSH 才生效）。
 * 生产同源托管没有这个端点 → 返回 null → 回落 DSH RPC。
 */
async function fromDevBridge(): Promise<PluginClientBundle[] | null> {
  try {
    const res = await fetch("/api/dasep-plugin-clients");
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return Array.isArray(data) ? (data as PluginClientBundle[]) : null;
  } catch {
    return null;
  }
}

/** 从当前环境读「已安装启用」插件的 web 客户端半身。 */
export async function loadPluginClientBundles(): Promise<PluginClientBundle[]> {
  const dev = await fromDevBridge();
  if (dev !== null) return dev;
  const list = await createDshRpc().call<PluginClientBundle[]>(
    "dasep-plugins/clientBundles",
    { args: {} },
  );
  return Array.isArray(list) ? list : [];
}

/**
 * 同步执行一段 ModuleLoader bundle 并收集它登记的 factory。
 * facade 只在执行期间替换，执行完立刻还原，不污染全局。
 */
function evalClientBundle(name: string, source: string): ClientFactory[] {
  const globalRef = globalThis as unknown as {
    __ModuleLoader__?: { load(registration: LoaderRegistration): void };
  };
  const previous = globalRef.__ModuleLoader__;
  const factories: ClientFactory[] = [];
  globalRef.__ModuleLoader__ = {
    load(registration: LoaderRegistration) {
      if (registration && typeof registration.factory === "function") {
        factories.push(registration.factory);
      }
    },
  };
  try {
    // DSH 客户端 bundle 是同步执行的 CommonJS 风格脚本（非 ESM），
    // sourceURL 让浏览器 devtools 里能按插件名定位。
    const run = new Function(
      `"use strict";\n${source}\n//# sourceURL=dasep-plugin-client/${encodeURIComponent(name)}.js`,
    );
    run();
  } finally {
    if (previous === undefined) delete globalRef.__ModuleLoader__;
    else globalRef.__ModuleLoader__ = previous;
  }
  return factories;
}

function makeRequire() {
  return (id: string): unknown => {
    if (Object.prototype.hasOwnProperty.call(MODULE_TABLE, id)) return MODULE_TABLE[id];
    throw new Error(`[dasep-plugin-client] 未提供的模块：${id}`);
  };
}

/**
 * 复刻 DSH web shell 的两份「插件设置」服务：`configForms` / `settingsScope`。
 *
 * ## 为什么需要（2026-11-12，截图症状：勾选框 / 保存 / 自动化按钮全灰、点不动）
 * 插件设置页里的可写控件都由**作用域可写性**驱动：
 * ```js
 * const settingsWritable = settingsScope?.getSnapshot().writable === true;
 * ... disabled: !card.modelState.editable        // editable = settingsWritable
 * await settingsScope.set.call(settingsScope, "disabledAccountIds", next)
 * ```
 * 官方 web shell 用 `configForms`（0.1.7 线）或 `settingsScope.bind({namespace})`（0.1.5 线）
 * 提供它，写操作最终落到 Host 的 `remote.settings.mutate(ns, ops, revision)`。我们此前
 * `ctx.get()` 一律返回 undefined ⇒ `writable` 恒 false ⇒ 控件永久禁用（而且看不出原因）。
 *
 * ## 实现口径（通用，不认插件名）
 * 1. 读：一次 `settings/describe`（壳已有同款 RPC，返回全命名空间视图 + `writable`）；
 * 2. 写：`settings/mutate` + 路径 op（`{op:'set'|'unset', path:[field], value}`），
 *    带 describe 拿到的 revision 做乐观锁；成功把答案折回本地视图并通知订阅者，
 *    失败重新 describe 一次再返回 false（与官方 ConfigFormController 的恢复语义一致）；
 * 3. 命名空间 = Host 插件条目 id：`configForms.get(entryId)` 直接取，
 *    `settingsScope.bind({namespace})` 同义。
 */
interface SettingsNamespaceView {
  ns: string;
  revision: number;
  value?: unknown;
  base?: unknown;
  user?: unknown;
  applies?: string;
  writable?: boolean;
}

interface SettingsDescribeValue {
  namespaces: SettingsNamespaceView[];
  writable: boolean;
  hasDocument?: boolean;
}

interface SettingsScopeLike {
  getSnapshot(): Record<string, unknown>;
  subscribe(listener: () => void): () => void;
  set(field: string, value: unknown): Promise<boolean>;
  unset(field: string): Promise<boolean>;
  mutate(ops: readonly Record<string, unknown>[], expectedRevision?: number): Promise<boolean>;
  dispose?(): void;
}

/** 壳提供的「插件设置」服务集合（一份运行时共用一份，跨插件共享同一份 describe 视图）。 */
interface PluginSettingsServices {
  configForms: Record<string, unknown>;
  settingsScope: Record<string, unknown>;
  /** 首次 describe 落地；页面据此重挂组件树（见 PluginSettingsSnapshot.settingsReady）。 */
  ready: Promise<void>;
}

function createSettingsService(): PluginSettingsServices {
  const rpc = createDshRpc();
  let describe: SettingsDescribeValue | undefined;
  let loaded: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const scopes = new Map<string, SettingsScopeLike>();

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        warn("settings 订阅回调失败", error);
      }
    }
  };

  const load = (): Promise<void> => {
    if (loaded === null) {
      // 走全局 describe 缓存：与聊天窗模型目录、设置页共享同一份全量视图，60s 内只发一次。
      // 浅拷贝一份再 fold —— 插件会就地改本地视图，不能反向污染共享缓存里的那份。
      loaded = describeSettingsCached()
        .then((value) => {
          describe = { ...(value as unknown as SettingsDescribeValue) };
          notify();
        })
        .catch((error) => {
          warn("settings/describe 读取失败", error);
        })
        .finally(() => {
          loaded = null;
        });
    }
    return loaded;
  };

  const viewOf = (ns: string): SettingsNamespaceView | undefined =>
    describe?.namespaces.find((row) => row.ns === ns);

  const fold = (view: SettingsNamespaceView): void => {
    if (describe === undefined) return;
    const rows = describe.namespaces.some((row) => row.ns === view.ns)
      ? describe.namespaces.map((row) => (row.ns === view.ns ? view : row))
      : [...describe.namespaces, view];
    describe = { ...describe, namespaces: rows };
    notify();
  };

  const scopeFor = (ns: string): SettingsScopeLike => {
    const cached = scopes.get(ns);
    if (cached !== undefined) return cached;
    /** 写队列：同一作用域的写入串行，避免并发 mutate 抢 revision。 */
    let tail: Promise<unknown> = Promise.resolve();
    const scope: SettingsScopeLike = {
      getSnapshot: () => {
        const view = viewOf(ns);
        return {
          status: view === undefined ? "loading" : "ready",
          writable: describe?.writable === true,
          revision: view?.revision,
          value: view?.value,
          base: view?.base,
          user: view?.user,
          applies: view?.applies,
        };
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      set: (field: string, value: unknown) =>
        scope.mutate([{ op: "set", path: [field], value }]),
      unset: (field: string) => scope.mutate([{ op: "unset", path: [field] }]),
      mutate: (ops: readonly Record<string, unknown>[], expectedRevision?: number) => {
        const run = async (): Promise<boolean> => {
          try {
            const answer = await rpc.call<SettingsNamespaceView>("settings/mutate", {
              args: { ns, ops: [...ops], expectedRevision: expectedRevision ?? viewOf(ns)?.revision },
            });
            fold(answer);
            return true;
          } catch (error) {
            // Host 拒绝（冲突 / 校验失败）：重读一次真相，把界面对齐后再报失败。
            warn(`settings/mutate 被拒绝（${ns}）`, error);
            loaded = null;
            await load();
            return false;
          }
        };
        const task = tail.then(run, run);
        tail = task.then(
          () => undefined,
          () => undefined,
        );
        return task;
      },
      dispose: () => {
        scopes.delete(ns);
      },
    };
    scopes.set(ns, scope);
    return scope;
  };

  const describeFace = {
    getSnapshot: () => ({
      status: describe === undefined ? "idle" : "ready",
      view:
        describe === undefined
          ? undefined
          : { namespaces: describe.namespaces, writable: describe.writable, hasDocument: describe.hasDocument === true },
      error: null,
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure: () => load(),
  };

  const configForms = {
    describe: () => describeFace,
    get: (entryId: string) => scopeFor(entryId),
    /** 只在 Host 确实服务了某个命名空间时才登记页面（未组装该插件的部署不显示空白页）。 */
    whileServed: (namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void) => {
      let off: (() => void) | undefined;
      const sync = (): void => {
        const served = new Set(describe?.namespaces.map((row) => row.ns) ?? []);
        const watched = namespaces.some((ns) => served.has(ns));
        if (watched && off === undefined) off = register(served);
        else if (!watched && off !== undefined) {
          off();
          off = undefined;
        }
      };
      listeners.add(sync);
      void load().then(sync);
      sync();
      return () => {
        listeners.delete(sync);
        off?.();
        off = undefined;
      };
    },
  };

  const settingsScope = {
    bind: (options?: { namespace?: string }) => scopeFor(options?.namespace ?? ""),
  };

  void load();
  return {
    configForms,
    settingsScope,
    /** 首次 describe 落地：页面据此重挂一次组件树（writable 影响控件禁用状态）。 */
    ready: load(),
  };
}

/**
 * 构造最小 cordis 客户端 ctx。只实现插件实际会碰到的服务：
 * locale（字典 + t）、effect（同步执行 + 收集 cleanup）、slots（只投影 settings.section）、
 * connection（/api unary RPC）、get（cordis 的机会式查找：未提供的服务返回 undefined）、
 * inject（本壳服务同步就位，等价于立即执行回调）。
 */
function createClientContext(
  bundle: PluginClientBundle,
  sections: PluginSettingsSection[],
  cleanups: Array<() => void>,
  settings: PluginSettingsServices,
): Record<string, unknown> {
  const dictionaries = new Map<string, Record<string, Record<string, string>>>();
  const lang = (document.documentElement.lang || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";

  const lookup = (ns: string, key: string): string => {
    const dict = dictionaries.get(ns);
    const row = dict?.[lang] ?? dict?.zh ?? dict?.en;
    const hit = row?.[key];
    if (typeof hit === "string") return hit;
    const fallback = dict?.en?.[key] ?? dict?.zh?.[key];
    return typeof fallback === "string" ? fallback : key;
  };
  /**
   * 占位符插值：DSH 的 `t(key, params)` 会把字典里的 `{name}` 换成参数
   * （插件里很常见：`t("row.modelsEnabledCount", { enabled, total })`）。
   * 少了这一步，界面就会直接印出 `{enabled} / {total}` 这种原始占位符。
   * 没给参数、或模板里没有该占位符时原样返回（不做任何猜测）。
   */
  const interpolate = (template: string, params?: Record<string, unknown>): string => {
    if (params === undefined) return template;
    return template.replace(/\{(\w+)\}/g, (whole, key: string) => {
      if (!Object.prototype.hasOwnProperty.call(params, key)) return whole;
      const value = params[key];
      return typeof value === "string" ? value : String(value);
    });
  };
  const tFor = (ns: string) =>
    (key: string, params?: Record<string, unknown>): string =>
      interpolate(lookup(ns, key), params);

  const locale = {
    bind: (ns: string) => tFor(ns),
    register: (ns: string, dict: Record<string, Record<string, string>>) => {
      dictionaries.set(ns, dict);
      return () => dictionaries.delete(ns);
    },
    getLocale: () => ({ active: lang }),
    getSnapshot: () => ({ active: lang }),
    locale: lang,
  };

  const effect = (fn: () => unknown, label?: string): (() => void) => {
    let cleanup: unknown;
    try {
      cleanup = fn();
    } catch (error) {
      warn(`${bundle.name} effect${label ? `(${label})` : ""} 执行失败`, error);
      return () => {};
    }
    if (typeof cleanup !== "function") return () => {};
    const disposer = once(cleanup as () => void);
    cleanups.push(disposer);
    return disposer;
  };

  const slots = {
    /** 其它 slot（如 settings.onboarding）壳不投影，跳过 factory 避免额外副作用。 */
    inject(slot: string, factory: () => unknown): () => void {
      if (slot !== "settings.section") return () => {};
      let entryDispose: (() => void) | null = null;
      try {
        const entry = factory() as { dispose?: () => void } | undefined;
        if (entry && typeof entry.dispose === "function") {
          entryDispose = entry.dispose.bind(entry);
        }
      } catch (error) {
        warn(`${bundle.name} settings.section 注册失败`, error);
      }
      const disposer = once(() => {
        if (entryDispose !== null) {
          entryDispose();
          entryDispose = null;
        }
      });
      cleanups.push(disposer);
      return disposer;
    },
    register(options: SlotOptions, component: unknown) {
      const sectionId = typeof options.id === "string" ? options.id : "settings";
      const rawLabel = typeof options.label === "function" ? options.label() : options.label;
      const label = typeof rawLabel === "string" && rawLabel.trim() !== "" ? rawLabel : bundle.name;
      const ns = typeof options.locale === "string" ? options.locale : "";
      const Component = (typeof component === "function" ? component : () => null) as React.ComponentType<
        Record<string, unknown>
      >;
      let index = -1;
      const entry = {
        options,
        dispose: () => {
          if (index >= 0) {
            sections.splice(index, 1);
            index = -1;
          }
        },
      };
      const props: Record<string, unknown> = {
        // 官方 settings.section 的 owner props 是 close；第三方插件常用 t / locale / ctx。
        close: () => {},
        openSection: () => {},
        t: tFor(ns),
        locale: lang,
        ctx,
      };
      /**
       * 组件 props 由注册时的 `options.inject` 决定（2026-09-… 修正为 2026-11-12）：
       * 官方 slots API 里 section 的 `inject: () => ({ t, settingsScope, … })` 就是
       * **喂给组件的那份 props**，插件里的 `t` 是它自己 `ctx.locale.bind(自己的命名空间)`
       * 出来的绑定函数。我们此前忽略了 inject、只塞了一个按 `options.locale` 绑定的 t，
       * 而插件一般不传 options.locale → 绑到空命名空间 → 字典查不到 → 界面上整片显示
       * `row.title` / `shell.brand` 这类**原始 key**（截图就是这种）。
       * 这里先取 inject 的返回值并合并（inject 里的 t 优先），再兜底到本地实现。
       */
      let injected: Record<string, unknown> = {};
      const rawInject = (options as { inject?: unknown }).inject;
      try {
        if (typeof rawInject === "function") {
          const value = (rawInject as () => unknown)();
          if (value !== null && typeof value === "object") injected = value as Record<string, unknown>;
        } else if (rawInject !== null && typeof rawInject === "object") {
          injected = rawInject as Record<string, unknown>;
        }
      } catch (error) {
        warn(`${bundle.name} settings.section inject 失败`, error);
      }
      const injectT = injected["t"];
      if (typeof injectT === "function") props["t"] = injectT;
      for (const [key, value] of Object.entries(injected)) {
        if (key === "t") continue;
        props[key] = value;
      }
      index = sections.push({
        key: `${bundle.name}::${sectionId}`,
        pluginName: bundle.name,
        pluginVersion: bundle.version,
        pluginDescription: bundle.description,
        sectionId,
        label,
        order: typeof options.order === "number" ? options.order : 0,
        Component,
        props,
      }) - 1;
      return entry;
    },
    entries: () => [],
  };

  const connection = createConnectionService();
  const services: Record<string, unknown> = {
    locale,
    slots,
    connection,
    // DSH web shell 的插件设置服务（configForms 是 0.1.7 线，settingsScope 是 0.1.5 线）；
    // 缺了它们，插件设置页的可写控件会永久禁用（见 createSettingsService 的注释）。
    configForms: settings.configForms,
    settingsScope: settings.settingsScope,
  };

  const ctx: Record<string, unknown> = {
    locale,
    slots,
    effect,
    connection,
    configForms: settings.configForms,
    settingsScope: settings.settingsScope,
    /** cordis ctx.get(name)：服务不存在时返回 undefined，而不是抛错。 */
    get(name: string): unknown {
      return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : undefined;
    },
    /** 本壳的服务同步就位；缺少依赖的 inject 直接跳过（插件会自行降级）。 */
    inject(names: string[], fn: (context: Record<string, unknown>) => unknown): () => void {
      if (!Array.isArray(names) || names.some((n) => services[n] === undefined)) return () => {};
      return effect(() => fn(ctx), "inject");
    },
    on: () => () => {},
    set: () => {},
  };
  return ctx;
}

/** 全量执行当前 bundle 列表，产出可渲染的 sections 快照。 */
export function activatePluginSettings(bundles: PluginClientBundle[]): PluginSettingsSnapshot {
  const sections: PluginSettingsSection[] = [];
  const cleanups: Array<() => void> = [];
  const warnings: string[] = [];
  const settings = createSettingsService();
  let disposed = false;

  for (const bundle of bundles) {
    if (bundle.error) {
      warnings.push(`${bundle.name}：${bundle.error}`);
      continue;
    }
    if (bundle.source.trim() === "") {
      warnings.push(`${bundle.name}：没有 web 客户端脚本`);
      continue;
    }
    try {
      const factories = evalClientBundle(bundle.name, bundle.source);
      if (factories.length === 0) {
        warnings.push(`${bundle.name}：客户端脚本未登记 ModuleLoader factory`);
        continue;
      }
      const ctx = createClientContext(bundle, sections, cleanups, settings);
      for (const factory of factories) {
        const mod = factory(makeRequire()) as ClientModuleExports | undefined;
        if (mod && typeof mod.apply === "function") mod.apply(ctx);
      }
    } catch (error) {
      warn(`${bundle.name} 客户端加载失败`, error);
      warnings.push(`${bundle.name}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  sections.sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));

  return {
    bundles,
    sections,
    warnings,
    settingsReady: settings.ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          cleanups[i]();
        } catch (error) {
          warn("清理插件运行时失败", error);
        }
      }
      cleanups.length = 0;
      sections.length = 0;
    },
  };
}

/**
 * @deepseek-ai/schemastery 的类型声明（ambient）。
 *
 * 背景：`dasep-models` 是 host 里唯一「有意 import @deepseek-ai 运行时包」的插件 ——
 * settings 命名空间正是靠导出真 schemastery `Config` 建立。但该包不是独立 npm 依赖，
 * 由 DSH 运行时内置提供（cordis 加载时 resolve），因此在 dasep-desktop 独立的
 * `tsc -p tsconfig.host.json` 类型检查里没有对应类型声明，报 TS2307。
 *
 * 本文件只声明 dasep-models 用到的有限 API（object / array / union / const / string /
 * number + default / required / optional / volatile），**仅用于让 host 类型检查通过**；
 * 运行时 import 仍由 DSH 解析真包，两者互不影响。
 */

declare module '@deepseek-ai/schemastery' {
  export interface Schema<T = unknown> {
    default(value: unknown): Schema<T>
    required(): Schema<T>
    optional(): Schema<T | undefined>
    volatile(): Schema<T>
  }

  const z: {
    object<O extends Record<string, unknown>>(shape: O): Schema<O>
    array<T>(schema: Schema<T>): Schema<T[]>
    union<T>(schemas: Schema<T>[]): Schema<T>
    string(): Schema<string>
    number(): Schema<number>
    const<T extends string | number | boolean>(value: T): Schema<T>
  }

  export default z
}

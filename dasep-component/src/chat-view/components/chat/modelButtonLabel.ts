/**
 * 模型工具条「关闭态」按钮文案的单一真源（2026-11-06 真机反馈）。
 *
 * 背景：模型目录（`session/modelCatalog` + `settings/describe`）很重，只在**下拉打开时**
 * 才加载；关闭态按钮得靠「上次记住的显示名」兜底。旧实现把兜底名放进
 * `useState(() => getModelLabel(getModelSelection()))`，只在 ModelPicker 挂载时算一次。
 * 但切换会话时 Chat / Composer / ModelPicker 都不重建（没有 key），会话模型回显又是
 * 异步的（getSessionMeta → select → setModelSelection）——于是按钮一直显示挂载瞬间
 * 那个会话的模型名，直到用户点开下拉、目录加载完才「突然变回来」。
 *
 * 修法：兜底名改成随 `current` 派生的响应式值（getModelLabel 自带 provider/model 校验，
 * 旧模型的名字不会串到新模型上），并且目录没加载时**直接用 current.model 当显示名**，
 * 不再拿一份可能过期的快照。本函数只做纯判定，方便 node --test 直接守护。
 */

/** 加载状态（与 hooks/useModelCatalog.ts#ModelCatalogStatus 同形，这里不 import 以保持零依赖）。 */
export type ModelButtonStatus = "idle" | "loading" | "ready" | "error";

export interface ModelButtonLabelInput {
  /** 当前生效的选择（本地指针 / 会话回显）；null = 还没有指针。 */
  readonly current: { readonly provider: string; readonly model: string } | null;
  /** 目录已加载时当前模型的正式显示名（currentRow.model.name）；未加载传 null。 */
  readonly catalogName: string | null;
  /**
   * 上次记住的显示名。**调用方必须按 current 的 provider/model 校验过再传**
   * （modelStore#getModelLabel 已做），不匹配就传 null —— 否则会显示上一个会话的名字。
   */
  readonly remembered: string | null;
  /** 目录加载状态；仅在没有 current 时用来区分「读取中」。 */
  readonly status: ModelButtonStatus;
}

/**
 * 关闭态按钮文字优先级：目录正式名 → 已校验的上次显示名 → 当前模型 id → 占位。
 *
 * 第三级只取 `current.model`（不拼 `provider/model`）：模型 id 本身就是用户认得的名字
 * （`intern-s1` / `GLM-4.7-Flash`），拼上 provider 反而会出现 `intern-s1/intern-s1`。
 */
export function modelButtonLabel(input: ModelButtonLabelInput): string {
  const catalog = input.catalogName?.trim() ?? "";
  if (catalog !== "") return catalog;
  const remembered = input.remembered?.trim() ?? "";
  if (remembered !== "") return remembered;
  if (input.current !== null) {
    const id = input.current.model.trim();
    if (id !== "") return id;
  }
  return input.status === "loading" ? "读取中…" : "选择模型";
}

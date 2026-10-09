import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModelCatalog } from "../../hooks/useModelCatalog";
import { ICONS, IconCaret } from "../icons";
import home from "../../styles/home.module.scss";

/**
 * 模型选择：工具条最右。
 *
 * 触发按钮 = 图标 + 当前模型名（最多 4 字宽，超出隐藏，完整名看 tooltip）；
 * 点击在右上方弹出 DSH 真实模型目录：按 provider 分组列出可用模型，
 * 底部固定「配置自定义模型」。弹层用 Portal 挂到 body 并 fixed 定位，
 * 绕开 .composer 的 overflow:hidden 裁剪。
 *
 * 列表不是前端写死的：`useModelCatalog()` 走 DSH `session/modelCatalog`，
 * 即用户配好凭据的 provider 与其真实可用模型（含 reasoning 档位）。
 */

/** 分组抬头显示的产品名（不暴露底层 DSH provider 名，provider 名在 tooltip 里）。 */
const PROVIDER_LABEL = "Dasep";

export default function ModelPicker() {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btnRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const { groups, current, currentRow, catalog, status, error, reload, select, applying, applyError } =
    useModelCatalog();

  // 打开期间：点击外部 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target)) return;
      // 弹层是 Portal 到 body 的，不在触发按钮子树里，得单独判
      if (popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("click", onDoc);
    window.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("click", onDoc);
      window.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top, right: window.innerWidth - r.right });
    setOpen(true);
  };

  // 按钮文字：目录里的显示名 → 回落 provider/model → 什么都没读到时给个占位
  const label =
    currentRow?.model.name ??
    (current !== null ? `${current.provider}/${current.model}` : status === "loading" ? "读取中…" : "选择模型");
  const effortTip = current?.reasoningEffort === undefined ? "" : ` · 推理 ${current.reasoningEffort}`;
  const failures = catalog?.failures ?? [];
  const empty = groups.length === 0;

  return (
    <>
      <div
        className={
          open ? `${home.tool} ${home.modelTool} ${home.open}` : `${home.tool} ${home.modelTool}`
        }
        id="modelTool"
        ref={btnRef}
        title={`当前模型：${label}${effortTip}`}
        onClick={toggle}
      >
        {ICONS["sparkles"]}
        <span className={home.modelName}>{label}</span>
        <IconCaret />
      </div>
      {open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            className={home.modelPop}
            style={{ top: pos.top, right: pos.right }}
          >
            {empty ? (
              <div className={home.modelNote}>
                {status === "loading" ? (
                  "正在读取 DSH 模型目录…"
                ) : error !== null ? (
                  <>
                    <span className={home.modelNoteBad}>读取失败</span>
                    <span className={home.modelNoteMsg} title={error}>
                      {error}
                    </span>
                    <button className={home.modelRetry} onClick={reload}>
                      重试
                    </button>
                  </>
                ) : (
                  <>
                    <span className={home.modelNoteBad}>DSH 里还没有可用模型</span>
                    <span className={home.modelNoteMsg}>
                      先在 DSH 里配好 provider 凭据，模型才会出现在这里
                    </span>
                  </>
                )}
              </div>
            ) : (
              <div className={home.modelList}>
                {groups.map((group) => (
                  <div className={home.modelGroup} key={group.id}>
                    <div
                      className={home.modelGroupHead}
                      title={`${PROVIDER_LABEL} · 来自 DSH provider ${group.name}（${group.id}）`}
                    >
                      {PROVIDER_LABEL}
                      {/* 多个 provider 时补一个后缀，否则光看 Dasep 分不清是哪家 */}
                      {groups.length > 1 && <span className={home.modelGroupSub}>{group.name}</span>}
                    </div>
                    {group.models.map((model) => {
                      const on = current !== null && current.provider === group.id && current.model === model.id;
                      return (
                        <div
                          className={on ? `${home.mi} ${home.on}` : home.mi}
                          key={model.id}
                          title={model.description === undefined ? model.name : `${model.name} · ${model.description}`}
                          onClick={() => {
                            void select({
                              provider: group.id,
                              model: model.id,
                              ...(model.reasoning?.defaultEffort === undefined
                                ? {}
                                : { reasoningEffort: model.reasoning.defaultEffort }),
                            });
                            setOpen(false);
                          }}
                        >
                          {ICONS["sparkles"]}
                          <span className={home.miName}>{model.name}</span>
                          {on && current?.reasoningEffort !== undefined && (
                            <span className={home.miMeta}>{current.reasoningEffort}</span>
                          )}
                          {on && <span className={home.miCheck}>{ICONS["check"]}</span>}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}

            {/* 读目录时的局部失败（如某个 provider 缺 Key）——不挡用，提示一下 */}
            {failures.length > 0 && (
              <div
                className={home.modelFail}
                title={failures.map((f) => `${f.name}（${f.id}）：${f.message}`).join("\n")}
              >
                {failures.length} 个 provider 取不到模型
              </div>
            )}
            {/* 同步给 DSH 的状态（当前对话页还没有真实会话，通常不出现） */}
            {applying && <div className={home.modelFail}>正在同步到 DSH…</div>}
            {applyError !== null && (
              <div className={`${home.modelFail} ${home.modelFailBad}`} title={applyError}>
                同步失败：{applyError}
              </div>
            )}

            <div className={home.modelCfg} onClick={() => setOpen(false)}>
              {ICONS["gear"]}
              <span>配置自定义模型</span>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

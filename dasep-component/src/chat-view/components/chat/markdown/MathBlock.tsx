import { memo, createElement, useState, useEffect } from "react";
import type { CSSProperties, ReactNode } from "react";
import md from "./markdown.module.scss";
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.markdown-math")

/** 把 KaTeX 的 style 字符串转成 React style 对象（KaTeX 只产出 kebab-case 声明）。 */
function styleObject(css: string): CSSProperties {
  const style: Record<string, string> = {};
  for (const declaration of css.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon === -1) continue;
    const name = declaration.slice(0, colon).trim();
    const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    style[key] = declaration.slice(colon + 1).trim();
  }
  return style;
}

/** KaTeX 输出的 DOM 节点 → React 元素（KaTeX 是静态 span/MathML/SVG 词表，无原始用户 HTML）。 */
function domToReact(node: ChildNode, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as Element;
  const props: Record<string, unknown> = { key };
  for (const attribute of element.attributes) {
    if (attribute.name === "class") props["className"] = attribute.value;
    else if (attribute.name === "style") props["style"] = styleObject(attribute.value);
    else props[attribute.name] = attribute.value;
  }
  const children = [...element.childNodes].map(domToReact);
  return children.length === 0
    ? createElement(element.localName, props)
    : createElement(element.localName, props, ...children);
}

/**
 * 渲染 TeX 源为 React 元素（KaTeX）。
 *
 * KaTeX 体积大（~300KB JS + CSS），绝大多数消息没有公式却会随首屏加载 —— 改为
 * **动态 import**（P2-8 / P1-5 同思路）：仅在某条消息真的含数学块时才拉取 KaTeX 与其样式，
 * 拉取期间先渲染等宽占位（与最终高度接近，避免跳动），拿到后 hydrate 成公式。
 */
function MathBlock({ source, display }: { source: string; display: boolean }) {
  const [node, setNode] = useState<ReactNode | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([import("katex"), import("katex/dist/katex.min.css")])
      .then(([katexMod]) => {
        if (!alive) return;
        const katex = katexMod.default;
        try {
          const html = katex.renderToString(source, { displayMode: display, throwOnError: true });
          const parsed = new DOMParser().parseFromString(html, "text/html");
          setNode([...parsed.body.childNodes].map(domToReact));
        } catch (error) {
          try {
            const html = katex.renderToString(source, {
              displayMode: display,
              strict: "ignore",
              throwOnError: false,
            });
            const parsed = new DOMParser().parseFromString(html, "text/html");
            setNode([...parsed.body.childNodes].map(domToReact));
            log.warn("KaTeX 严格模式渲染失败，回退宽松模式", { op: "render", where: "chat/markdown/MathBlock.tsx#render", fields: { display, source: sanitizeValue(source) } });
          } catch {
            setNode(
              <span className="katex-error" style={{ color: "#cc0000" }} title={String(error)}>
                {source}
              </span>,
            );
            log.error("KaTeX 渲染失败", { op: "render", where: "chat/markdown/MathBlock.tsx#render", fields: { display, source: sanitizeValue(source), error: error instanceof Error ? error.message : String(error) } });
          }
        }
      })
      .catch(() => {
        if (alive) {
          setNode(<span>{source}</span>);
          log.error("KaTeX 加载失败", { op: "load", where: "chat/markdown/MathBlock.tsx#load", fields: { display } });
        }
      });
    return () => {
      alive = false;
    };
  }, [source, display]);

  const wrapCls = display ? md.mathDisplay : md.mathInline;
  // 占位：等宽展示原始源，高度与最终公式接近，避免 hydrate 时布局跳动。
  if (node === null) {
    return (
      <span className={wrapCls}>
        <code>{source}</code>
      </span>
    );
  }
  return <span className={wrapCls}>{node}</span>;
}

const MathBlockMemo = memo(MathBlock);
export { MathBlockMemo as MathBlock };

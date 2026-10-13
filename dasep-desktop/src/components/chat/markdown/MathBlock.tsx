import { memo } from "react";
import { createElement, useMemo } from "react";
import type { CSSProperties, ReactNode } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import md from "./markdown.module.scss";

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

/** 渲染 TeX 源为 React 元素（KaTeX）。解析失败时降级为「strict:ignore」重试，再失败给错误 span。 */
function MathBlock({ source, display }: { source: string; display: boolean }) {
  const node = useMemo(() => {
    let html: string;
    try {
      html = katex.renderToString(source, { displayMode: display, throwOnError: true });
    } catch (error) {
      try {
        html = katex.renderToString(source, { displayMode: display, strict: "ignore", throwOnError: false });
      } catch {
        return (
          <span className="katex-error" style={{ color: "#cc0000" }} title={String(error)}>
            {source}
          </span>
        );
      }
    }
    const parsed = new DOMParser().parseFromString(html, "text/html");
    return [...parsed.body.childNodes].map(domToReact);
  }, [source, display]);
  return <span className={display ? md.mathDisplay : md.mathInline}>{node}</span>;
}


const MathBlockMemo = memo(MathBlock);
export { MathBlockMemo as MathBlock };
import { useEffect, useState, type CSSProperties } from "react";
import type { MarketDetailProps, MarketItem } from "./market.data";
import MarketDetail from "./MarketDetail";
import { createRpcClient, toast } from "@dasep-ai/component";
import styles from "../../styles/market.module.scss";

/**
 * openapi-forge 的试用提示词：只在该技能的详情弹窗里展示，点一下即可复制。
 *
 * 每条都以 `/openapi-forge` 开头 —— 这个技能是 userInvocable（模型不可自动调用），必须由真人
 * 在输入框里显式引用；带上触发符后，复制粘贴就能直接发送，不用再手动选技能。
 * 系统地址是占位示例，用前换成自己的目标地址。
 */
const OPENAPI_FORGE_PROMPTS: readonly string[] = [
  "/openapi-forge 对 https://ops.example.com 生成接口契约：先探测它自带的 OpenAPI/Swagger，命中就直接用，不要录制。",
  "/openapi-forge https://admin.example.com 没有接口文档，帮我录制生成一份 OpenAPI 契约初稿，浏览器我自己登录。",
  "/openapi-forge 检查 https://erp.example.com 能不能访问；连不上就直接说明，不要转成录制。",
  "/openapi-forge 把上次下单流程和这次退货流程两批语料合并重编契约，并重新出覆盖报告。",
  "/openapi-forge 给我这份契约的覆盖缺口清单，列出哪些导航页面还没走到，并标出建议补录的页面。",
  "/openapi-forge 把刚生成的契约注册成本地可用的 DSH 工具，凭据我稍后在设置里填，不要上传任何数据。",
];

const listStyle: CSSProperties = {
  listStyle: "none",
  margin: "8px 0 0",
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: 6,
};
const itemStyle: CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 8,
  padding: "8px 10px",
  border: "1px solid var(--line)",
  borderRadius: 8,
  background: "var(--strip-bg)",
};
const textStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  fontSize: 12,
  lineHeight: 1.6,
  color: "var(--text-2)",
  wordBreak: "break-word",
};
const buttonStyle: CSSProperties = {
  flex: "none",
  border: "1px solid var(--line)",
  borderRadius: 6,
  background: "transparent",
  color: "var(--text-3)",
  fontSize: 11,
  lineHeight: 1,
  padding: "5px 9px",
  cursor: "pointer",
};

/**
 * 技能详情弹窗：展示元信息 + SKILL.md 正文（经 dasep-skills/readSkillDoc 按 name 读
 * 磁盘技能根的 SKILL.md；无正文文件 / 读取失败显示空）。
 * 右上角交互（已安装项）透传 MarketDetail 壳：启用 switch + ⋯ 菜单（关闭/编辑/卸载）。
 */
export default function SkillDetail({
  item,
  onClose,
  ...detailProps
}: MarketDetailProps & { item: MarketItem; onClose: () => void }) {
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    const name = item.id.startsWith("db-") ? item.id.slice(3) : "";
    if (name === "") {
      setMarkdown("");
      return;
    }
    createRpcClient()
      .readSkillDoc(name)
      .then((r) => {
        if (alive) setMarkdown(r.markdown);
      })
      .catch(() => {
        if (alive) setMarkdown("");
      });
    return () => {
      alive = false;
    };
  }, [item.id]);

  /** 复制整条提示词（含 /openapi 触发符）；粘到输入框即可直接发送。 */
  const copy = async (index: number, text: string): Promise<void> => {
    if (navigator.clipboard?.writeText === undefined) {
      toast("当前环境不能自动复制：请手动选中文字复制", { kind: "error" });
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIndex(index);
      toast("已复制：粘贴到输入框即可直接发送", { kind: "success" });
      window.setTimeout(() => setCopiedIndex((cur) => (cur === index ? null : cur)), 1600);
    } catch {
      toast("复制失败：请手动选中文字复制", { kind: "error" });
    }
  };

  return (
    <MarketDetail item={item} {...detailProps} onClose={onClose}
      sections={
        <>
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>运行方式</div>
            <p className={styles.dlSecB}>
              「{item.name}」以技能形式挂载到 AI 会话，收到指令后按设定步骤自动编排执行，
              并支持回调审批与连接器。
            </p>
          </section>
          {item.name === "openapi-forge" && (
            <section className={styles.dlSec}>
              <div className={styles.dlSecT}>试用提示词</div>
              <p className={styles.dlSecB}>
                点一下复制，粘贴到输入框就能直接发送（已带{" "}
                <code className={styles.dlCode}>/openapi-forge</code> 触发符）；地址请换成你自己的目标系统。
              </p>
              <ul style={listStyle}>
                {OPENAPI_FORGE_PROMPTS.map((prompt, index) => (
                  <li key={prompt} style={itemStyle}>
                    <span style={textStyle}>{prompt}</span>
                    <button
                      type="button"
                      style={buttonStyle}
                      onClick={() => void copy(index, prompt)}
                    >
                      {copiedIndex === index ? "已复制" : "复制"}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {markdown !== null && markdown !== "" && (
            <section className={styles.dlSec}>
              <div className={styles.dlSecT}>SKILL.md 内容</div>
              <pre
                className={styles.dlSecB}
                style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", margin: 0 }}
              >
                {markdown}
              </pre>
            </section>
          )}
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>运行条件</div>
            <p className={styles.dlSecB}>
              安装后可在「我的技能」中开启 / 关闭运行，并控制该技能可访问的模型与数据域。
            </p>
          </section>
        </>
      }
    />
  );
}

import { useEffect, useState } from "react";
import type { MarketDetailProps, MarketItem } from "./market.data";
import MarketDetail from "./MarketDetail";
import { createRpcClient } from "../../services/client.ts";
import styles from "../../styles/market.module.scss";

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

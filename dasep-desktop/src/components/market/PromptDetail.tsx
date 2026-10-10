import type { MarketItem, MarketState } from "./market.data";
import MarketDetail from "./MarketDetail";
import styles from "../../styles/market.module.scss";

/** 提示词详情弹窗。 */
export default function PromptDetail({
  item,
  state,
  onInstall,
  onClose,
}: {
  item: MarketItem;
  state: MarketState;
  onInstall: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <MarketDetail item={item} state={state} onInstall={onInstall} onClose={onClose}
      sections={
        <>
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>适用场景</div>
            <p className={styles.dlSecB}>
              把「{item.name}」的步骤沉淀为可复用模板：输入业务数据，按预设结构与语气直接生成内容，
              支持在工作台直接调用与二次编辑。
            </p>
          </section>
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>使用说明</div>
            <p className={styles.dlSecB}>
              安装后在「我的提示词」中启用，即可在会话 / 首页快捷唤起；可复制到其他会话复用。
            </p>
          </section>
        </>
      }
    />
  );
}
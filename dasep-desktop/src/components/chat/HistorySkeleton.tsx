import chat from "../../styles/chat.module.scss";

/**
 * 会话历史加载骨架屏（独立组件）。
 *
 * 打开会话（status = loading / idle）时**替代**消息列表渲染：两轮「提问 + 回复」的
 * 空白占位轮廓 + 呼吸动画，直到历史就绪并定位到底部后才换成真实消息 ——
 * 避免用户先看到旧消息顶部、再「跳」到底部的闪烁。
 *
 *  - 纯展示组件，无任何状态/回调；`aria-hidden` 对读屏隐藏；
 *  - 颜色全部用白透明阶（--white-*），换肤只动 variables.scss；
 *  - 列宽/左右留白复用消息列表同款变量（--chat-col / --chat-pad），轮廓与真实消息对齐。
 */
export default function HistorySkeleton({ rows = 2 }: { rows?: number }) {
  return (
    <div className={chat.skel} aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={chat.skelTurn}>
          <div className={chat.skelUser} />
          <div className={chat.skelAi}>
            <div className={chat.skelHead}>
              <span className={chat.skelDot} />
              <span className={chat.skelName} />
            </div>
            <span className={`${chat.skelLine} ${chat.skelW88}`} />
            <span className={`${chat.skelLine} ${chat.skelW60}`} />
            <span className={`${chat.skelLine} ${chat.skelW38}`} />
          </div>
        </div>
      ))}
    </div>
  );
}

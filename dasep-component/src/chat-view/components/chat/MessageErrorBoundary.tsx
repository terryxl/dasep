import { Component, type ErrorInfo, type ReactNode } from "react";
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../../services/log.ts'
const log = getDefaultLogger("dasep-ui.message-error-boundary")

interface Props {
  children: ReactNode;
  /** 出错时的降级 UI（默认：一条最小占位，标明该消息渲染失败）。 */
  fallback?: ReactNode;
  /** 出错上报（不阻断渲染，仅用于观测）。 */
  onError?: (error: Error, info: ErrorInfo) => void;
  /** 稳定标识，便于日志定位是哪条消息。 */
  label?: string;
}

interface State {
  hasError: boolean;
}

/**
 * 单条消息错误边界（P0-2）。
 *
 * 把每条 MessageRow 包一层：任一条消息渲染抛错（Markdown / 翻译 / 附件 /
 * 代码高亮等）只隔离该条，不再拖垮整个聊天窗口
 * （对齐 deepseek-harness 的 renderSlot fallback 单节点隔离）。
 *
 * 常驻开启（无开关）：每条消息都包一层，单条渲染出错只隔离该条。
 */
export class MessageErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 仍上报到控制台，便于排障；但不向上抛出，避免整页崩溃。
    console.error("[MessageErrorBoundary] 单条消息渲染失败", this.props.label ?? "", error, info);
    log.error("单条消息渲染失败（错误边界已兜住）", {
      op: "render-error",
      where: "components/chat/MessageErrorBoundary.tsx#componentDidCatch",
      fields: errorFields(error, { label: this.props.label ?? "", componentStack: info.componentStack }),
    });
    this.props.onError?.(error, info);
  }

  render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback !== undefined) return this.props.fallback;
      return (
        <div
          data-mid="error-boundary"
          style={{
            margin: "8px 0",
            padding: "10px 14px",
            border: "1px solid var(--color-danger, #e5484d)",
            borderRadius: 8,
            color: "var(--color-danger, #e5484d)",
            fontSize: 13,
            lineHeight: 1.5,
          }}
        >
          这条消息渲染出错，已隔离（不影响其他消息）。可刷新页面重试。
        </div>
      );
    }
    return this.props.children;
  }
}

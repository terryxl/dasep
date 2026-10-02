/**
 * UI 上抛桥实现（发侧）：把 {@link UiMessageDto} 推入 UI 通道。
 *
 * 当前为**发侧**（用户本轮范围：先实现往通道上发信息，接收端自研 React 后续做）：
 *  `push` 把消息 emit 到进程内事件 {@link UI_MESSAGE_EVENT}（供订阅方 / 日志），
 *  并调用可选 `transport`（本地 WS 等真实 UI 传输，接收端阶段接线，本轮为 null）。
 */
import type { UiMessageBridge, UiMessageDto } from 'dasep-common'
import { UI_MESSAGE_EVENT } from 'dasep-common'

/** 真实 UI 传输函数（接收端阶段接线；本轮不启用，传 null）。 */
export type UiTransport = (dto: UiMessageDto) => void

/**
 * UI 上抛总线（发侧）。
 * @param emit     进程内事件发射（host 传入 `ctx.emit`，事件名固定 {@link UI_MESSAGE_EVENT}）。
 * @param transport 真实 UI 传输（可选；默认 null，接收端阶段接线）。
 */
export class UiMessageBus implements UiMessageBridge {
    private readonly emit: (event: string, dto: UiMessageDto) => void
    private readonly transport: UiTransport | null

    constructor(emit: (event: string, dto: UiMessageDto) => void, transport: UiTransport | null = null) {
        this.emit = emit
        this.transport = transport
    }

    push(dto: UiMessageDto): void {
        const full = { ts: dto.ts ?? Date.now(), ...dto }
        // 发侧：进程内事件（订阅方 / 日志）+ 预留真实传输。
        this.emit(UI_MESSAGE_EVENT, full)
        this.transport?.(full)
    }
}

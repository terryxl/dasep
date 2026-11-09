/**
 * 数字员工 · 待补用例清单（Playwright `test.fixme` 占位）
 *
 * 目的：把 `docs/dasep/digital-employee-test-case.zh.md` 里**尚未落成可执行断言**的用例
 * 逐条登记在册，避免「没写」被误当成「没有这条用例」。每条都写明卡在哪一类前置条件上：
 *
 *   · `模型`     —— 要真跑员工轮次（LLM 回复、工具调用、task_ask / task_complete 等），
 *                   本机无模型时必须先补 `E2E_WITH_MODEL=1` 与相应剧本。
 *   · `故障`     —— 要注入崩溃 / 超时 / 断网 / 磁盘满等故障（需要 DSH 侧故障钩子或改配置）。
 *   · `IM`       —— 要真人扫码连 QQ / 微信，外部消息才能进来。
 *   · `时间`     —— 要等 SLA 巡检 / 审批超时 / 验收 72h 兜底等长周期窗口。
 *
 * 补齐方式：把对应条目改成 `test(...)`，前置用 `support/dasep.ts` 的 `api` 造数据，
 * 断言按文档「预期结果」逐条写（同一文件里已落地的用例可作模板）。
 */
import { test } from '@playwright/test'

interface PendingCase {
  id: string
  /** 文档 § 与模块名（用于回查原文） */
  section: string
  blockedBy: '模型' | '故障' | 'IM' | '时间'
}

const MODULES: Array<{ section: string; ids: string[]; blockedBy: PendingCase['blockedBy']; }> = [
  { section: '§21 审批（写 / 跨空间 / 超时 / 代批）', ids: ['137', '138', '139'], blockedBy: '模型' },
  { section: '§22 群 Lead 与员工讨论 · 协调 · 审批', ids: ['140', '141'], blockedBy: '模型' },
  { section: '§23 Skill / 工具加载与使用', ids: ['142', '143'], blockedBy: '模型' },
  // §24：145 已落地（employee-sla-watchdog.e2e.ts 的 TC-145a/145b，拨 activity_at 命中 stale/overdue）；
  //      146（求助挂起 + 超时兜底）/ 147（验收超时自动通过）仍需模型轮次与超时配置。
  { section: '§24 任务板八态 · 忙时求助与验收超时', ids: ['146', '147'], blockedBy: '模型' },
  // §25 IM 绑定（TC-148/149）已落成可执行断言：见 employee-im-binding.e2e.ts（RPC 绑定/解析/接管，不依赖扫码）。
  // §26 常驻职责（TC-150/151）已落成可执行断言：见 employee-routine.e2e.ts（创建校验 / 启停 / 删除）。
  // §29 运行参数：TC-162/163/164/165/167 已落成可执行断言（见 employee-runtime.e2e.ts）；166 作废见文末 skip。
  { section: '§30 Router（意图路由）', ids: ['168', '169', '170', '171', '172', '173', '174', '175', '176'], blockedBy: '模型' },
  // §31：180（设置默认值核对）已落地 → employee-longconv.e2e.ts（读 config.yml 真源 + 接线项存在性）；
  //      177/178/179 依赖宿主桥消息删除与会话损坏注入，留档。
  { section: '§31 会话日志安全', ids: ['177', '178', '179'], blockedBy: '故障' },
  // §32：181（死信管理面契约）与 183（状态守卫）已落地 → employee-longconv / employee-state-guard；
  //      182（审批越权）/ 184（补偿窗口）/ 185（事件去重）留档。
  { section: '§32 健壮性', ids: ['182', '184', '185'], blockedBy: '故障' },
  // §33 长会话配置（TC-186/187/188）三条已全部落地 → employee-longconv-config.e2e.ts
  //      （其中 186 挖出「主程序侧 longConversation 不在 desktop-config schema，整组改动一律存不进」的缺陷）。
  { section: '§34 群聊摘要与截断', ids: ['189', '190', '191', '192'], blockedBy: '模型' },
  { section: '§35 记忆计费', ids: ['193', '194'], blockedBy: '模型' },
  // §36：196（chatMessageMaxChars 生效口径）已落地 → employee-longconv.e2e.ts；
  //      195/197/198/199 需镜像双写 / 检索开关等真实会话，留档。
  { section: '§36 镜像与 FTS', ids: ['195', '197', '198', '199'], blockedBy: '故障' },
  // §37 会话重建交接：TC-200（默认关不重建 + 纯锚点交接 / rebuild_info）与 TC-201（无模型时摘要 fail-open）
  //      已落地 → employee-rebuild.e2e.ts；TC-201b（真摘要形态与预算）与 TC-202（rebuild 计费）在该文件 fixme。
  //      口径提醒：`rebuildAfterTurns` 的 parse 下限是 5，填更小的值会被夹成 5。
  // §38：206（设置页「打开 MAIN.md」）与 205 的「默认关不写盘」已落地 → employee-main-memory.e2e.ts；
  //      203/204 与 205 的「开启后合并去重」仍依赖主程序真实轮次。
  { section: '§38 主程序长期记忆（其余）', ids: ['203', '204', '205'], blockedBy: '模型' },
  // §39：207（context_mode 下线）/ 209（删消息后 FTS 物理消失）/ 211（删群全清）已落地
  //      → employee-governance.e2e.ts；208/210/212/213 需真实会话与会话删除，留档。
  { section: '§39 P2 治理', ids: ['208', '210', '212', '213'], blockedBy: '故障' },
  // §40：215（串行链无负责人）/ 216（改派撤销求助）/ 223（teamChatSend 团队不存在）/
  //      226（能力白名单硬拒）已落地 → employee-robustness.e2e.ts（4 条实跑通过）；
  //      214/217/218/219/220/221/222/224/225 在该文件 fixme（多依赖故障注入或真实模型轮次）。
  //      注意：结算播报「收尾播报失败」是产品缺陷（senderId='system' 被 chat-store 拒），详见该文件 known-defect 注释。
  { section: '§40 第二轮健壮性（其余）', ids: ['214', '217', '218', '219', '220', '221', '222', '224', '225'], blockedBy: '故障' },
  // §41 删除链路（TC-227/230/231）已落成可执行断言：见 employee-delete-flow.e2e.ts；
  //      TC-228/229 的删除入口在宿主桥，同一文件里以 test.fixme 留档。
  // §43：232（自动入群 + 落板）/ 234（在不在不落板）/ 235（明确交付物建板）/ 237（L0 矩阵）
  //      已落地 → employee-routing.e2e.ts；233/236/238 需故障或真实轮次，留档。
  { section: '§43 群聊任务判定', ids: ['233', '236', '238'], blockedBy: '故障' },
  // §44：239 的可验部分并入 TC-145b；242/243/244 已落地（employee-sla-watchdog.e2e.ts）。
  //      240（唤醒失败回执）/ 241（非任务型标题跳过）仍无稳定注入手段，见该文件的 fixme。
  { section: '§44 助理 SLA · 剩余（240 唤醒失败 / 241 标题闸门）', ids: ['240', '241'], blockedBy: '故障注入' },
  // §45 任务终态：TC-245/246/247 已落成可执行断言（见 employee-task-board.e2e.ts §45 段）；
  //      TC-248/249/250（交付物快照三档）要真实 task_complete 轮次，已在那里以 test.fixme 留档。
  { section: '§46 模型压缩 / 异常', ids: ['251', '252', '253', '254', '255', '256'], blockedBy: '故障' },
  // §47：257（闲聊不建任务）/ 258（问进度不建任务）/ 259（单聊派活落板 + 来源隔离）/ 260（只投喂一次）
  //      / 263（Lead dm 意图）已落地 → employee-dm-chat.e2e.ts；261/262 与 IM 段（264～271）留档。
  { section: '§47 单聊 / IM 分流', ids: ['261', '262', '264', '265', '266', '267', '268', '269', '270', '271'], blockedBy: '模型' },
]

const BLOCK_REASON: Record<PendingCase['blockedBy'], string> = {
  模型: '需真实 LLM 轮次：E2E_WITH_MODEL=1 + 剧本',
  故障: '需故障注入（崩溃 / 超时 / 断网 / 磁盘满）',
  IM: '需真人扫码绑定 IM 通道',
  时间: '需等 SLA / 超时 / 72h 兜底窗口',
}

for (const mod of MODULES) {
  for (const id of mod.ids) {
    test.fixme(`TC-${id} ${mod.section} · ${BLOCK_REASON[mod.blockedBy]}`, async () => {
      // 占位：断言按文档该条「预期结果」逐项补。
      // 文案 / 状态口径以 `task-status.ts#taskPhase`、`employee-rpc.ts` 为准，
      // 文档与实现不一致处按「留档不硬编码」处理（见 e2e/README.md 的口径差异清单）。
    })
  }
}

/**
 * 已作废但仍留在文档里的用例：显式登记为 `skip`，避免有人误以为漏写。
 *   · TC-144 —— 2026-11-07 起八态改九态，逐态核对改按 TC-245。
 *   · TC-165 —— 文档缺号（与 TC-164 之间无正文）。
 *   · TC-166 —— 文档标注「已下线，作废保留追溯」（context_mode 下线）。
 */
test.skip('TC-144 作废：八态已改九态，逐态核对改按 TC-245', async () => {})
test.skip('TC-165 缺号：文档无此用例正文', async () => {})
test.skip('TC-166 作废：context_mode 已下线（P2-1）', async () => {})

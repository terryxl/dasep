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
  { section: '§24 任务板八态 · 看门狗 · 忙时（144 已并入 245）', ids: ['145', '146', '147'], blockedBy: '时间' },
  { section: '§25 IM 绑定 · 员工 / 群分配任务', ids: ['148', '149'], blockedBy: 'IM' },
  { section: '§26 常驻职责（事件触发 · 开关 · 失败 · 删除）', ids: ['150', '151'], blockedBy: '模型' },
  { section: '§29 运行参数（模型 / 凭据 / 记忆 / 沙箱 / 状态）', ids: ['162', '163', '164', '166', '167'], blockedBy: '模型' },
  { section: '§30 Router（意图路由）', ids: ['168', '169', '170', '171', '172', '173', '174', '175', '176'], blockedBy: '模型' },
  { section: '§31 会话日志安全', ids: ['177', '178', '179', '180'], blockedBy: '模型' },
  { section: '§32 健壮性', ids: ['181', '182', '183', '184', '185'], blockedBy: '故障' },
  { section: '§33 长会话配置', ids: ['186', '187', '188'], blockedBy: '模型' },
  { section: '§34 群聊摘要与截断', ids: ['189', '190', '191', '192'], blockedBy: '模型' },
  { section: '§35 记忆计费', ids: ['193', '194'], blockedBy: '模型' },
  { section: '§36 镜像与 FTS', ids: ['195', '196', '197', '198', '199'], blockedBy: '故障' },
  { section: '§37 重建交接', ids: ['200', '201', '202'], blockedBy: '故障' },
  { section: '§38 主程序长期记忆', ids: ['203', '204', '205', '206'], blockedBy: '模型' },
  { section: '§39 P2 治理', ids: ['207', '208', '209', '210', '211', '212', '213'], blockedBy: '故障' },
  { section: '§40 第二轮健壮性', ids: ['214', '215', '216', '217', '218', '219', '220', '221', '222', '223', '224', '225', '226'], blockedBy: '故障' },
  { section: '§41 删除链路 UI 回归', ids: ['227', '228', '229', '230', '231'], blockedBy: '模型' },
  { section: '§43 群聊任务判定', ids: ['232', '233', '234', '235', '236', '237', '238'], blockedBy: '模型' },
  { section: '§44 助理 SLA', ids: ['239', '240', '241', '242', '243', '244'], blockedBy: '时间' },
  { section: '§45 任务终态（九 phase / 五 status 逐态核对）', ids: ['245', '246', '247', '248', '249', '250'], blockedBy: '模型' },
  { section: '§46 模型压缩 / 异常', ids: ['251', '252', '253', '254', '255', '256'], blockedBy: '故障' },
  { section: '§47 单聊 / IM 分流', ids: ['257', '258', '259', '260', '261', '262', '263', '264', '265', '266', '267', '268', '269', '270', '271'], blockedBy: '模型' },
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

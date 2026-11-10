/**
 * 内置技能「团队构建助手」的双注册与管家绑定。
 *
 * 为什么需要这个文件（今天踩过的两个断点）：
 *  1. `dasep-module-skills.ts` 只把 `skills/<id>/SKILL.md` 注册进 DSH `ctx.skills`，
 *     **不写 DB**。而 `/` 菜单、员工向导、`employee-store.ts` 的技能引用硬拒全读
 *     `dasep_skill` 表 —— 不 seed 一条记录，技能在菜单里看不见，也没法绑给任何员工。
 *  2. 管家是员工会话，`employee-assembly.ts` 整套替换提示词，技能段只列
 *     `dasep_employee_skill` 里的绑定项，且技能激活门拒绝配置外的技能。
 *     `ensureBuiltinLead` 建管家时没传 skills，所以**存量库也要补绑**。
 *
 * 全部在模块内完成，不改 desktop / host / storage 一行代码。启动幂等、失败 fail-open。
 * 日志口径同 `employee-mailbox-service.ts`：节点 info，异常带上下文 + stack。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDefaultLogger, logCatch, type IAppDb, type ISkillStore } from '@dasep-ai/common'
import {
  TEAM_BUILDER_SKILL_DESCRIPTION,
  TEAM_BUILDER_SKILL_NAME,
  TEAM_BUILDER_SKILL_WHEN_TO_USE,
  errorContext,
} from './contract.ts'
import { resolveSkillRoot } from './draft-generator.ts'

const log = () => getDefaultLogger('dasep-employee.team-provision')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/domain/team-provision/builtin-skill.ts', fn: 'ensureTeamBuilderSkill' }

/** 把技能元数据写进 `dasep_skill`（幂等 upsert，用户停用后重启会重新启用 —— 内置技能由系统托管）。 */
export async function seedTeamBuilderSkill(skillStore: ISkillStore): Promise<void> {
  const where = `${WHERE.file}#seedTeamBuilderSkill`
  const root = resolveSkillRoot()
  const skillDir = root === null ? '' : join(root, 'skills', 'team-builder')
  let fileHash = ''
  if (skillDir === '') {
    log().warn('团队构建助手模块根缺失（installPath 留空，仅 DSH 注册表可用）', {
      where, cwd: process.cwd(), hint: 'DASEP_EMPLOYEE_MODULE_ROOT',
    })
  } else {
    try {
      fileHash = createHash('sha256').update(readFileSync(join(skillDir, 'SKILL.md'))).digest('hex')
    } catch (err) {
      // 读不到正文不影响元数据登记（DSH 侧另有注册表），只是变更识别退化 —— 但要留痕。
      log().warn('团队构建助手 SKILL.md 读取失败（元数据登记照旧，变更识别退化）', {
        where, skillDir, ...errorContext(err),
      })
    }
  }
  await skillStore.upsert({
    name: TEAM_BUILDER_SKILL_NAME,
    description: TEAM_BUILDER_SKILL_DESCRIPTION,
    whenToUse: TEAM_BUILDER_SKILL_WHEN_TO_USE,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'bundled',
    scope: 'user',
    state: 'installed',
    enabled: true,
    version: '0.1.0',
    installPath: skillDir,
    fileHash,
    tags: ['数字员工', '团队构建'],
    risk: 'low',
  })
  log().info('团队构建助手技能元数据已登记', {
    where,
    skill: TEAM_BUILDER_SKILL_NAME, skillDir,
    fileHash: fileHash.slice(0, 12), hasBody: fileHash !== '',
  })
}

/**
 * 给所有内置 Lead 补绑该技能（含存量库里早已建好的管家）。
 * 返回补绑到的管家数量；0 表示管家尚未装配（下次启动 ensureBuiltinLead 后再补）。
 */
export async function bindTeamBuilderSkillToLead(db: IAppDb): Promise<number> {
  const where = `${WHERE.file}#bindTeamBuilderSkillToLead`
  const rows = await db.query<{ id: string }>(
    "SELECT id FROM dasep_employee WHERE is_builtin = 1 AND kind = 'lead'",
  )
  for (const r of rows) {
    try {
      await db.exec(
        'INSERT OR IGNORE INTO dasep_employee_skill (employee_id, skill_id) VALUES (?, ?)',
        [r.id, TEAM_BUILDER_SKILL_NAME],
      )
    } catch (err) {
      log().error('团队构建助手补绑管家失败', {
        where,
        leadId: r.id, skill: TEAM_BUILDER_SKILL_NAME, ...errorContext(err),
      })
      throw err
    }
  }
  if (rows.length === 0) {
    log().warn('团队构建助手未找到内置管家（本次未绑定，下次启动再补）', {
      where, skill: TEAM_BUILDER_SKILL_NAME,
    })
  } else {
    log().info('团队构建助手已绑定到内置管家', {
      where, skill: TEAM_BUILDER_SKILL_NAME, leadCount: rows.length,
    })
  }
  return rows.length
}

/** 启动装配入口：先 seed 再补绑，任何失败只记 error（含 stack + 现场），绝不阻断模块启动。 */
export async function ensureTeamBuilderSkill(skillStore: ISkillStore, db: IAppDb): Promise<void> {
  try {
    await seedTeamBuilderSkill(skillStore)
    const bound = await bindTeamBuilderSkillToLead(db)
    log().info('团队构建助手已内置', {
      where: `${WHERE.file}#ensureTeamBuilderSkill`,
      skill: TEAM_BUILDER_SKILL_NAME, leadBound: bound, phase: 'ready',
    })
  } catch (err) {
    logCatch(log(), WHERE, err, {
      skill: TEAM_BUILDER_SKILL_NAME,
      phase: 'seed-or-bind',
      cwd: process.cwd(),
    })
  }
}

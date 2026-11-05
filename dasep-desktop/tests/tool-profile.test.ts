/**
 * tool-profile 纯函数单测（node:test + 类型剥离，零依赖）。
 * 运行：node --test tests/tool-profile.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    LIGHT_PROFILE,
    LIGHT_TOOL_IDS,
    STRONG_PROFILE,
    selectToolProfile,
    toolsToHide,
    type ToolProfileId,
} from '../src/lib/tool-profile.ts'

test('空 / 纯空白 → 默认轻量档', () => {
    assert.deepEqual(selectToolProfile(''), LIGHT_PROFILE)
    assert.deepEqual(selectToolProfile('   '), LIGHT_PROFILE)
    assert.deepEqual(selectToolProfile('\n\t'), LIGHT_PROFILE)
})

test('普通闲聊（无外部能力信号）→ 轻量档', () => {
    for (const t of ['你好', '帮我看看这个文件讲了什么', '今天天气怎么样', '解释一下什么是闭包']) {
        assert.deepEqual(selectToolProfile(t), LIGHT_PROFILE, `应判 light: ${t}`)
    }
})

test('命令行 / shell 信号 → 强力档', () => {
    for (const t of [
        '用命令行跑一下测试',
        '在终端里执行 npm run build',
        '写个 bash 脚本批量重命名',
        '用 powershell 查进程',
        'git commit 之后 push 到远端',
        'docker 起一个容器',
    ]) {
        assert.deepEqual(selectToolProfile(t), STRONG_PROFILE, `应判 strong: ${t}`)
    }
})

test('联网 / 外部数据信号 → 轻量档（web 检索已入 light 保留集，不再升级）', () => {
    // 2026-10-16 修正：web_search / web_fetch 已纳入 LIGHT_TOOL_IDS，「访问网站 / 爬取网页 /
    // 调接口拿数据」light 档即可完成（web_fetch 可调性由权限矩阵管），不再触发 strong 升级
    // （实测旧行为：『帮我访问网站…』首轮 light、pre-step 判 strong 后第二轮变 24 工具）。
    for (const t of [
        '联网查一下最新的汇率',
        '调用这个 api 拿数据',
        '用 curl 请求接口',
        '爬取这个网页的标题',
        '帮我访问网站这个网站，把标题，关键字，描述，拿出来',
        '通过 websocket 订阅推送',
    ]) {
        assert.deepEqual(selectToolProfile(t), LIGHT_PROFILE, `应判 light: ${t}`)
    }
})

test('并行 / 批量信号 → 强力档', () => {
    for (const t of [
        '并行处理这 10 个文件',
        '批量重命名这些图片',
        '循环处理每个目录下的 csv',
        '并发请求多个接口',
    ]) {
        assert.deepEqual(selectToolProfile(t), STRONG_PROFILE, `应判 strong: ${t}`)
    }
})

test('编排 / 多 agent / 调度信号 → 强力档', () => {
    for (const t of [
        '编排一个多步骤工作流',
        '派一个子代理去搜集资料',
        '用 cron 定时每天备份',
        '部署到生产环境',
        '写一个 pipeline 做 CI',
    ]) {
        assert.deepEqual(selectToolProfile(t), STRONG_PROFILE, `应判 strong: ${t}`)
    }
})

test('删文件意图 → 强力档（fs 工具集没有 delete 工具，删文件只能走 shell）', () => {
    // 2026-10-19：harness 的 fs 工具只有 read / read_image / write / edit，**没有 delete**，
    // 唯一删除手段是 shell（win32=pwsh / POSIX=bash），而 shell 仅 strong 可见。
    // 「帮我删除这个文件 E:\x\111.txt」停在 light 档 ⇒ 模型看不到任何删除手段
    // （用户侧表现：切成完全控制也删不掉 —— 那是权限轴，管不到「shell 被 light 摘掉」）。
    for (const t of [
        '帮我删除这个文件E:\\dasepWorkSpace1\\111.txt',
        '把这个 111.txt 删掉',
        '删除 E:/tmp/old.log',
        '删了 /tmp/a.txt',
        'delete the file /tmp/a.txt',
        'remove this file',
        '把这个目录整个移除',
    ]) {
        assert.deepEqual(selectToolProfile(t), STRONG_PROFILE, `应判 strong: ${t}`)
    }
})

test('删「数据 / 记录」不升级（业务表删除由 dasep_table_delete 在 light 完成）', () => {
    // 动词命中但宾语不是文件/路径 → 不升档，避免把工具集撑到 24 个白烧 token。
    for (const t of [
        '删除这条数据',
        '把这条记录删掉',
        '删除这个科目余额行',
        '删掉刚才那一条',
    ]) {
        assert.deepEqual(selectToolProfile(t), LIGHT_PROFILE, `应判 light: ${t}`)
    }
})

test('删文件意图同样受否定词约束', () => {
    assert.deepEqual(selectToolProfile('只读取，不要删除这个文件'), LIGHT_PROFILE)
})

test('大小写不敏感', () => {
    assert.deepEqual(selectToolProfile('NPM RUN BUILD'), STRONG_PROFILE)
    assert.deepEqual(selectToolProfile('Run a Bash script'), STRONG_PROFILE)
    // 'CALL THE API'：api 属已移除的联网族 → light（web_fetch 可完成，不再升级）
    assert.deepEqual(selectToolProfile('CALL THE API'), LIGHT_PROFILE)
})

test('词边界：避免 ASCII 子串误中', () => {
    // 'api' 不在 'capability' 里触发（且 api 已属移除的联网族 → light）
    assert.deepEqual(selectToolProfile('这个 capability 的语义是什么'), LIGHT_PROFILE)
    // 'git' 不在 'github' 里触发
    assert.deepEqual(selectToolProfile('把代码推到 github'), LIGHT_PROFILE)
    // 'api' 独立出现：联网族已移除 → light（web_fetch 可完成）
    assert.deepEqual(selectToolProfile('调用 api 接口'), LIGHT_PROFILE)
    // 'git' 独立出现：命令行族保留 → strong
    assert.deepEqual(selectToolProfile('用 git 提交'), STRONG_PROFILE)
})

test('toolsToHide：strong 不摘任何工具', () => {
    const names = ['read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'websearch', 'subagent_fork']
    assert.deepEqual(toolsToHide(names, 'strong'), [])
})

test('toolsToHide：light 摘除「全部 − 核心集」，且排序、只留已注册名', () => {
    const names = ['websearch', 'read', 'pwsh', 'write', 'edit', 'glob', 'grep', 'subagent_fork', 'unknownTool']
    // 核心集（文件五件套 + 办公高频）全保留；其余（含未在 LIGHT_TOOL_IDS 里的 unknownTool）摘除。
    // 注意输入里是 'websearch'（无下划线）≠ 'web_search'，不在核心集 → 仍摘除。
    const hidden = toolsToHide(names, 'light')
    // 顺序无业务意义（实现刻意不排序以减少开销），按集合比较
    assert.deepEqual([...hidden].sort(), ['pwsh', 'subagent_fork', 'unknownTool', 'websearch'].sort())
})

test('toolsToHide：办公高频新成员保留（看图 / 抓取 / 交互保留，web_search 与 todo_write 已移除）', () => {
    // light 核心集：read_image / web_fetch / ask_user_question / present 保留；
    // todo_write 2026-10-16 移除（模型看到就会自作主张写待办）；
    // web_search 2026-11-04 P0 下线（DSH 侧未注册）→ 一并从保留集移除，故应被摘除。
    // ⚠️ 输入不含 run_code：它不在 LIGHT_TOOL_IDS，toolsToHide 会摘它；「绝不裁 run_code」
    // 是 filterAssemblyTools 层的特判（ptc 模式唯一工具），不是本函数职责。
    const names = [
        'read', 'write', 'edit', 'glob', 'grep',
        'read_image', 'web_search', 'web_fetch',
        'todo_write', 'ask_user_question', 'present',
        'workflow', 'subagent', 'pwsh',
    ]
    const hidden = toolsToHide(names, 'light')
    assert.deepEqual([...hidden].sort(), ['pwsh', 'subagent', 'todo_write', 'web_search', 'workflow'].sort())
})

test('toolsToHide：未知工具名也会被摘（交集在调用方，不在本函数）', () => {
    // 本函数只按「是否在核心集」过滤，调用方负责与真实注册名求交集——
    // 这里验证「非核心即摘」的行为，确保 host 端 intersect 前集合正确。
    const hidden = toolsToHide(['read', 'write', 'edit', 'glob', 'grep', 'someFutureTool'], 'light')
    assert.deepEqual(hidden, ['someFutureTool'])
})

test('档位 id 与 effort 取值正确', () => {
    assert.equal(LIGHT_PROFILE.id, 'light')
    assert.equal(LIGHT_PROFILE.effort, 'low')
    assert.equal(STRONG_PROFILE.id, 'strong')
    assert.equal(STRONG_PROFILE.effort, 'high')
    // light 核心集 = 文件五件套 + 办公高频（看图/web 抓取/交互；todo 与 web_search 已移除）。
    // 2026-10-17 追加业务表四个工具：读（list）/ 落盘（export）/ 写（update / delete）。
    // 引用提问是最高频路径，两读必须常驻；**写两个也必须在** —— 引用一条数据后最常见的
    // 追问就是「改一下 / 删掉」，模型看不见工具就只能回「我无法操作」，链路在提示词前断掉。
    // 可见即可调（一致性铁律）：矩阵里 light 档没配 deny，写操作的管控在业务审批（建单）。
    // 2026-10-19 追加 skill：技能激活唯一入口，slash 命令的 intercept 消息就是
    // 「请调用技能 xxx」，light 下模型看不见它技能就永远激活不了。
    assert.deepEqual([...LIGHT_TOOL_IDS], [
        'read', 'write', 'edit', 'glob', 'grep',
        'read_image', 'web_fetch',
        'ask_user_question', 'present',
        'skill',
        'dasep_table_list', 'dasep_export_xlsx',
        'dasep_table_update', 'dasep_table_delete',
    ])
})

test('返回对象是稳定的两个常量（便于调用方引用比较）', () => {
    const a = selectToolProfile('你好')
    const b = selectToolProfile('   ')
    assert.equal(a, LIGHT_PROFILE)
    assert.equal(b, LIGHT_PROFILE)
    const id: ToolProfileId = a.id
    assert.equal(id, 'light')
})

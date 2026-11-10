/**
 * 给已安装的第三方插件 `@tencent-connect/dsh-qqbot` 打「按需出码」补丁。
 *
 * ## 为什么要打
 *
 * 插件在凭据缺失时，**插件加载即开始**扫码绑定：`apply()` → `ensureCredentials()` →
 * `service.start()`。QQ 连接器的二维码只有 ~2 分钟寿命，过期后状态机自动重建一次，
 * 于是**没人看的时候**宿主 stdout 也被刷成
 *
 *   [dasep-dsh] 二维码已过期，正在刷新…
 *   [dasep-dsh] 请使用手机 QQ 扫描上方二维码，完成机器人绑定。
 *   [dasep-dsh] 二维码显示异常？点击下方链接，用浏览器打开即可完成扫码：
 *
 * 上面这些提示是给**终端用户**看的（CLI / dsh web 运营者），桌面端有自己的绑定弹窗
 * （`QqBotBindDialog` 轮询 `/qqbot/im-qqbot/bind/state`），终端里的这份只剩噪音，
 * 而且把 dev 的控制台冲掉。
 *
 * ## 补丁语义（只改行为，不改协议）
 *
 * 1. `start()` 不再被开机路径调用：`ensureCredentials()` 返回 `service.result()`（挂起的
 *    最终结果），谁都不开启就永远不开始 —— 不打印、不联网、不重建二维码。
 * 2. `wireState()`（端内绑定页的 state 轮询）会 `touch()` 并在未启动时**懒启动**：
 *    弹窗一打开就出码，和以前一样。
 * 3. `refresh()` 在未启动时也懒启动（用户点「刷新二维码」首次即生效）。
 * 4. 每次重建二维码前检查心跳：超过 {@link BIND_IDLE_MS} 没有任何页面轮询，
 *    状态机自行停在 `idle` —— 弹窗关了就安静，再打开再出码。
 *
 * `start()` 结束时把 `startPromise` 归零，这样「关掉很久 → 再打开」能真正重新启动
 * （原实现只置空 `refreshCtl`，`start()` 从此变成空操作）。
 *
 * ## 用法
 *
 * ```
 * node scripts/patch-dsh-qqbot-lazy-bind.mjs            # 打补丁
 * node scripts/patch-dsh-qqbot-lazy-bind.mjs --check     # 只检查
 * node scripts/patch-dsh-qqbot-lazy-bind.mjs --profile dasep
 * ```
 *
 * 幂等：已打过（文件里有 `BIND_IDLE_MS` 标记）就跳过。插件重装/升级后需要再跑一次。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 没有任何页面轮询多久之后停止出码（毫秒）。绑定弹窗 1.5s 一轮，90s 足够判定「已关闭」。 */
const BIND_IDLE_MS = 90_000

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const profileArgIndex = args.indexOf('--profile')
const profile = profileArgIndex >= 0 ? args[profileArgIndex + 1] : 'dasep'

const pluginDist = join(
  homedir(),
  '.dasep',
  'dsh',
  'profiles',
  profile,
  'node_modules',
  '@tencent-connect',
  'dsh-qqbot',
  'dist',
)

/** 已打过补丁的判据：这个常量只由本补丁引入。 */
const MARKER = 'BIND_IDLE_MS'

/**
 * 逐条应用一组替换；任一条对不上就整体失败（宁可不动，也不要写出半套补丁）。
 * @param {string} file 目标文件
 * @param {{name: string, from: string, to: string}[]} edits 替换项
 * @param {string} [marker] 该文件的「已打过」判据（默认是 BIND_IDLE_MS，只存在于 binding-service.js）
 * @returns {1 | 0} 1 = 本次写了（或 --check 需要写），0 = 已经打过
 */
function patchFile(file, edits, marker = MARKER) {
  if (!existsSync(file)) throw new Error(`文件不存在：${file}`)
  const before = readFileSync(file, 'utf8')
  if (before.includes(marker)) {
    console.log(`已打过补丁，跳过：${file}`)
    return 0
  }
  let after = before
  let applied = 0
  for (const edit of edits) {
    // 逐条幂等：这条已经生效过（内容里已经有 to 的片段）就跳过，不再要求 from 还在。
    if (after.includes(edit.to)) continue
    if (!after.includes(edit.from)) throw new Error(`${file} 里找不到补丁点「${edit.name}」`)
    after = after.replace(edit.from, edit.to)
    applied += 1
  }
  if (applied === 0) {
    console.log(`已打过补丁，跳过：${file}`)
    return 0
  }
  if (checkOnly) {
    console.log(`需要打补丁：${file}（${String(applied)} 处）`)
    return 1
  }
  writeFileSync(file, after, 'utf8')
  console.log(`已打补丁：${file}（${String(applied)} 处）`)
  return 1
}

const serviceFile = join(pluginDist, 'setup', 'binding-service.js')
const routesFile = join(pluginDist, 'setup', 'bind-routes.js')
const setupFile = join(pluginDist, 'setup', 'index.js')

let touched = 0

touched += patchFile(serviceFile, [
  {
    name: '常量：空闲阈值',
    from: "import { renderQrSvgDataUrl } from \"./qr-svg.js\";\n",
    to:
      "import { renderQrSvgDataUrl } from \"./qr-svg.js\";\n" +
      '/** 没有任何页面轮询多久之后停止出码（毫秒） */\n' +
      `const ${MARKER} = ${String(BIND_IDLE_MS)};\n`,
  },
  {
    name: '字段：心跳与最终结果',
    from: '    disposed = false;\n    constructor(options) {',
    to:
      '    disposed = false;\n' +
      '    /** 最近一次「有页面在看」的时间；0 = 还没被打开过 */\n' +
      '    lastActivity = 0;\n' +
      '    /** 最终结果（凭据或 null）的 resolve；由 result() 挂上 */\n' +
      '    onSettled = undefined;\n' +
      '    activeResult = undefined;\n' +
      '    constructor(options) {',
  },
  {
    name: 'wireState：轮询即心跳',
    from:
      "    /** 序列化为线上协议 */\n" +
      '    wireState() {\n' +
      '        switch (this.phase.kind) {',
    to:
      "    /** 序列化为线上协议 */\n" +
      '    wireState() {\n' +
      '        // 页面还在轮询 ⇒ 续命（DOM 关掉后没人再调这里，出码自然停）\n' +
      '        this.touch();\n' +
      '        switch (this.phase.kind) {',
  },
  {
    name: '新增 touch / settle / result',
    from: '    /** 启动绑定流程（幂等） */\n    start() {',
    to:
      '    /** 页面心跳：打开绑定页即续命 */\n' +
      '    touch() {\n' +
      '        this.lastActivity = Date.now();\n' +
      '    }\n' +
      '    /** 交最终结果（凭据或 null） */\n' +
      '    settle(value) {\n' +
      '        const fn = this.onSettled;\n' +
      '        this.onSettled = undefined;\n' +
      '        fn?.(value);\n' +
      '    }\n' +
      '    /**\n' +
      '     * 最终结果的 Promise。**不调用 start() 就一直挂起** —— 开机路径拿它当返回值，\n' +
      '     * 于是「没人打开绑定页」时这里既不打印也不联网。\n' +
      '     */\n' +
      '    result() {\n' +
      '        if (this.activeResult === undefined) {\n' +
      '            this.activeResult = new Promise((resolve) => { this.onSettled = resolve; });\n' +
      '        }\n' +
      '        return this.activeResult;\n' +
      '    }\n' +
      '    /** 启动绑定流程（幂等；只在页面打开时才被调用） */\n' +
      '    start() {',
  },
  {
    name: 'start：心跳 + 结束归零',
    from:
      '        if (this.startPromise === null) {\n' +
      '            this.startPromise = this.run().finally(() => {\n' +
      '                this.refreshCtl = null;\n' +
      '            });\n' +
      '        }',
    to:
      '        this.touch();\n' +
      '        if (this.startPromise === null) {\n' +
      '            this.startPromise = this.run()\n' +
      '                .then((value) => { this.settle(value); return value; })\n' +
      '                .finally(() => {\n' +
      '                this.refreshCtl = null;\n' +
      '                // 归零才能「关掉很久之后重新打开」时真正重新启动\n' +
      '                this.startPromise = null;\n' +
      '            });\n' +
      '        }',
  },
  {
    name: 'refresh：未启动时懒启动',
    from:
      '    refresh() {\n' +
      '        if (this.disposed || this.startPromise === null)\n' +
      '            return;\n' +
      "        console.log('正在刷新二维码…\\n');",
    to:
      '    refresh() {\n' +
      '        this.touch();\n' +
      '        if (this.disposed)\n' +
      '            return;\n' +
      "        if (this.startPromise === null) {\n" +
      '            // 还没出过码：直接开始，而不是吞掉这次刷新\n' +
      '            void this.start();\n' +
      '            return;\n' +
      '        }\n' +
      "        console.log('正在刷新二维码…\\n');",
  },
  {
    name: 'run：空闲即停',
    from:
      '    async run() {\n' +
      '        while (!this.disposed) {\n' +
      '            const generation = ++this.runId;',
    to:
      '    async run() {\n' +
      '        while (!this.disposed) {\n' +
      `            if (this.lastActivity !== 0 && Date.now() - this.lastActivity > ${MARKER}) {\n` +
      '                // 没有页面在看了：停在 idle，不再重建二维码\n' +
      "                this.setPhase({ kind: 'idle' });\n" +
      "                return null;\n" +
      '            }\n' +
      '            const generation = ++this.runId;',
  },
])

touched += patchFile(routesFile, [
  {
    name: 'handleState：懒启动',
    from:
      '    sendJson(res, 200, service === null ? { phase: \'starting\' } : service.wireState());',
    to:
      '    if (service !== null) {\n' +
      '        // 端内绑定页打开 = 现在要看码：懒启动一次（没人打开时插件不会自己出码）\n' +
      '        service.touch?.();\n' +
      '        if (service.startPromise === null)\n' +
      '            void service.start();\n' +
      '    }\n' +
      "    sendJson(res, 200, service === null ? { phase: 'starting' } : service.wireState());",
  },
])

touched += patchFile(
  setupFile,
  [
    {
      name: 'ensureCredentials：不自动开码',
      from: '    return service.start();',
      to:
        '    // 不自动开码：终端二维码只在绑定页打开时才需要（桌面端有自己的弹窗）。\n' +
        '    // 这里返回最终结果 Promise，谁都不 start() 就一直挂起，不打印也不联网。\n' +
        '    return service.result();',
    },
    {
      // 桌面客户端在场时 DSH 宿主仍会被判成「非 Desktop」，终端呈现器照样往控制台打印
      // 二维码/过期提示（12:05–14:51 一直刷的就是这个）。真要靠控制台扫码才需要它，
      // 改成显式开关 QQBOT_BIND_TERMINAL=1，默认不打印。
      name: 'presenter：终端二维码默认关闭',
      from:
        '    if (!isDesktopHost()) {\n' +
        '        service.attach(createTerminalPresenter());\n' +
        '    }',
      to:
        '    // 不往控制台打印二维码：桌面端/网页版都有自己的绑定页，控制台刷屏只是噪音。\n' +
        '    // 要在终端扫码时显式设置 QQBOT_BIND_TERMINAL=1。\n' +
        "    if (!isDesktopHost() && process.env.QQBOT_BIND_TERMINAL === '1') {\n" +
        '        service.attach(createTerminalPresenter());\n' +
        '    }',
    },
  ],
  '不自动开码__逐条幂等判据占位（故意不匹配，靠单条 edit.to 判断是否已打过）',
)

console.log(`完成：${String(touched)} 个文件需要/已打补丁（profile=${profile}）`)

# Shell 删除改道回收站

> 状态：已落地（2026-10-19）｜实现：`scripts/patch-shell-trash.mjs` + `scripts/dasep-trash-preamble.ps1`
> 生效：`pnpm dev:all` 启动时对 vendor 编译产物打补丁，**重启 DSH 后生效**

## 1. 为什么不能只配权限矩阵

删文件这条路要过三道门，矩阵只管后两道：

| 门 | 谁在管 | 现状 |
|---|---|---|
| ① 工具进不进请求 | `dasep-desktop/src/lib/tool-profile.ts` 的 `LIGHT_TOOL_IDS` | `pwsh` / `bash` 仅 strong 档可见 |
| ② 工具准不准调 | `config/permission-matrix.json` 的 `policy.<mode>.tools.shell` | 完全控制 = allow |
| ③ 命令准不准跑 | `commandClasses`（`mutate` / `dangerous`） | `Remove-Item` = mutate |

两个硬约束决定了**必须改 vendor**：

1. **harness 的 fs 工具集没有 delete 工具**。`packages/fs/tool-fs` 只提供
   `read / read_image / write / edit`，`ctx.fs` 抽象类也没有 `unlink` / `remove` /
   `delete`。所以删文件唯一路径是 shell。
2. **`tools/pre-execute` 改不了命令**。`ToolExecutionInput.arguments` 是 `readonly`，
   `PreToolDecision` 只有 `allow / deny / cancel / ask`。插件能拦、能拒，**不能把
   `Remove-Item` 改写成回收站命令**。

于是只剩一条路：在命令真正交给 pwsh 之前动手。

## 2. 改在哪

`vendor/deepseek-harness/packages/shell/pwsh-local/lib/index.js` 的 `argv(spec)`：

```js
argv(spec) {
    return [this.pwshPath, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `${ENCODING_PREAMBLE}${DASEP_TRASH_PREAMBLE}${spec.command}`]
}
```

这是**所有** pwsh 执行的唯一收敛点：

- `pwsh-sandbox` 的 `confine()` 调 `this.argv(spec)`（子类复用父类方法）；
- `danger-full-access` 走 `super.execute()` → `argv()`；
- `tool-pwsh` / `tool-pwsh-persistent` 都经 `ctx.shell`，不自己 spawn。

`DASEP_TRASH_PREAMBLE` 是一段 PowerShell，用**同名函数**覆盖 `Remove-Item`：

```powershell
function Remove-Item { [CmdletBinding(SupportsShouldProcess=$true)] param(...) { ... } }
```

PowerShell 命令解析优先级 `alias > function > cmdlet`，所以 `rm` / `del` / `erase` /
`rd` / `rmdir` 这些别名解析到 `Remove-Item` 之后，命中的是函数，不是 cmdlet。
（本机 5.1 实测：五个入口全部命中。）

删除动作走：

```powershell
[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path, 'OnlyErrorDialogs', 'SendToRecycleBin')
[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($dir, 'OnlyErrorDialogs', 'SendToRecycleBin')
```

## 3. 语义（刻意选择）

| 行为 | 选择 | 理由 |
|---|---|---|
| 回收站 API 失败 | **报错、文件保留** | 用户要的是「删了能恢复」，回落成真删等于背叛语义 |
| UNC / 网络盘 | **拒绝** | SHFileOperation 装不进回收站，会直接永久删除 |
| 非空目录无 `-Recurse` | 报错 | 与原 cmdlet 语义一致，不放宽 |
| 通配符 | 函数内 `Resolve-Path` 展开 | `-LiteralPath` 原样传递，不展开 |
| `-WhatIf` / `-Confirm` | 支持 | `SupportsShouldProcess` |
| `-Include` / `-Exclude` | 报错不支持 | 声明了却不实现会**多删**，宁可拒绝 |
| `-Filter` | 支持 | 只对容器生效，展开后容器本身绝不作为目标 |

## 4. 边界（未覆盖）

| 路径 | 状态 | 说明 |
|---|---|---|
| `bash` 工具里的 `rm` | ❌ 未覆盖 | Windows 上 Git Bash 可用，模型若选 bash 会真删 |
| `[System.IO.File]::Delete()` | ❌ 绕过 | 直接 .NET 调用，不经过 `Remove-Item` |
| `cmd /c del` | ❌ 绕过 | cmd 的 `del` 本身也不进回收站 |
| `git clean -fd` | ❌ 绕过 | git 自己删，权限矩阵里归 dangerous |
| 批量 2000+ 文件 | ⚠️ 慢 | SHFileOperation 逐个进回收站；豆包实测 2125 个文件耗时明显 |

## 5. 开关与回滚

```bash
# 跳过补丁（本次启动）
DASEP_TRASH_PATCH=0 pnpm dev:all

# 单独执行
node scripts/patch-shell-trash.mjs
```

补丁是**幂等文本替换**：已打过则跳过；vendor 升级导致锚点失配时 **warn 并退出 0**
（fail-open，DSH 照常启动，删除退回直删）。

`pnpm build:dsh` 会重新生成 `lib/`，补丁被覆盖 —— 下次 `dev:all` 自动重打，无需手工。

## 6. 验证

```bash
node --test tests/shell-trash-patch.test.ts
```

人工验证：让模型删一个文件，然后去 Windows 资源管理器回收站看是否存在，或：

```powershell
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Get-ChildItem "C:\`$Recycle.Bin\$sid" -Force -Filter '$I*' |
  ForEach-Object {
    $b = [IO.File]::ReadAllBytes($_.FullName)
    [Text.Encoding]::Unicode.GetString($b, 28, $b.Length - 28).TrimEnd([char]0)
  }
```

$I 边车文件里就是原始路径 —— 能证明「哪个文件、从哪儿进的回收站」。
注意回收站是**按卷**的：删 `E:\*` 就查 `E:\$Recycle.Bin`，不是 `C:\$Recycle.Bin`。

## 6.1 三个已踩过的坑（改 preamble 前必读）

| 坑 | 症状 | 对策 |
|---|---|---|
| 同进程验证不算数 | 在已加载 `Microsoft.VisualBasic` 的会话里跑测试全过，真实 `powershell.exe -NoProfile -NonInteractive` 子进程却报「找不到类型」 | preamble 开头显式 `Add-Type -AssemblyName 'Microsoft.VisualBasic'`；**验证必须走真实子进程 spawn** |
| E: 卷上 VB 回收成功仍抛异常 | `FileSystem::DeleteFile` 把文件移进回收站后抛 `无法找到指定文件`（C: 卷不抛） | 异常不能当判据：以「原路径是否还在」为准，再回查该卷 `$Recycle.Bin` 的 `$I` 记录确认 |
| 改了 `.ps1` 却没生效 | 补丁幂等判定只看「是否已注入」，内容变了不重注入 | 补丁脚本现在比对常量内容，不一致即重注入并提示重启 |

## 6.2 重启前必看：`dev:all` 会复用旧 DSH

`scripts/dev-all.js` 发现首选端口已有 DSH 在监听时会**复用旧实例**（日志会打
`⚠️ 复用现有实例 ⇒ vendor 补丁不会作用于它`）。此时磁盘补丁进不了已运行的进程 ——
表现就是「我重启了 dev:all，删除还是直删」。要真正生效：

```bash
# 结束占用 18818 的进程（端口真值见 ~/.dasep/dsh/last-url.txt），再重跑
netstat -ano | findstr :18818
taskkill /PID <pid> /F
pnpm dev:all
```

## 7. 和权限矩阵的关系

补丁只改**删除方式**，不改**能不能删**：拦截仍在矩阵与沙箱围栏之前生效。
只读档 `shell: hide` ⇒ 模型看不到工具，连进函数的机会都没有；
可写档 `Remove-Item` 归 `mutate`（allow）；`Remove-Item -Recurse -Force` 归
`dangerous`（ask）。补丁把「允许删的那部分」变成「允许删且可恢复」。

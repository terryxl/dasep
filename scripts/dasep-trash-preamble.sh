# dasep trash preamble (bash / POSIX) —— 把 shell 删除改道回收站/废纸篓，不真删。
# 由 scripts/patch-shell-trash.mjs 注入到每条 `bash -c` 命令之前（与 pwsh 版配套，覆盖
# Windows 之外的 Linux / macOS）。
#
# 语义（与 scripts/dasep-trash-preamble.ps1 保持一致）：
#   - 覆盖所有删除命令：`rm`、`rmdir`、`del`、`unlink`（`rmdir`/`del`/`unlink` 复用到 `rm`
#     逻辑），把所有非选项参数当作路径，逐个送回收站；目录与文件一视同仁（回收站整体移动）；
#   - **fail-closed**：找不到回收站工具或移动失败即报错、返回非零，绝不回落成真删；
#   - 平台回收站：
#       macOS  → `osascript`（Finder delete，进废纸篓）；
#       Linux  → `gio trash`（GLib GIO），否则 `trash`（trash-cli）；
#   - 选项（-f / -r / -d / -i / -v 等）忽略：回收站删除不需要 -f，递归也由回收站整体移动承担。
#   （Windows 侧由覆盖 cmdlet `Remove-Item` 承接连带覆盖 `del`/`erase`/`rd`/`rmdir` 别名，见 ps1。）
#
# 边界（诚实说明，与 pwsh 版对称）：
#   - 只拦截命令名 `rm` / `rmdir` / `del` / `unlink`；显式绝对路径 `/bin/rm`、`command rm`
#     （以及 bash 内建的 `unset`、`find -delete` 等旁路）会绕过。
#   - Linux 无统一回收站 API：`gio trash` / `trash-cli` 都不可用时，删除会 fail-closed 报错
#     （不误删；如需在无桌面服务器上删除，应装 trash-cli 或临时放行）。
#   - 本机（Windows）无法实测 bash 路径，仅做语法与 fail-closed 兜底；请在真实 Linux / macOS
#     上验证。
rm() {
  local __d_targets=() __d_dash=0 __d_a __d_p __d_ok
  for __d_a in "$@"; do
    if [ "$__d_dash" = 1 ]; then __d_targets+=("$__d_a"); continue; fi
    case "$__d_a" in
      --) __d_dash=1 ;;
      -*) : ;;
      *) __d_targets+=("$__d_a") ;;
    esac
  done
  for __d_p in "${__d_targets[@]}"; do
    if [ ! -e "$__d_p" ] && [ ! -L "$__d_p" ]; then
      echo "dasep trash: cannot find '$__d_p'" >&2
      return 1
    fi
    __d_ok=0
    case "$(uname -s)" in
      Darwin)
        if command -v osascript >/dev/null 2>&1; then
          osascript -e "tell application \"Finder\" to delete POSIX file \"$__d_p\"" >/dev/null 2>&1 && __d_ok=1
        fi
        ;;
      Linux)
        if command -v gio >/dev/null 2>&1; then
          gio trash "$__d_p" >/dev/null 2>&1 && __d_ok=1
        elif command -v trash >/dev/null 2>&1; then
          trash "$__d_p" >/dev/null 2>&1 && __d_ok=1
        fi
        ;;
      *)
        echo "dasep trash: unsupported OS '$(uname -s)'; nothing deleted" >&2
        return 1
        ;;
    esac
    if [ "$__d_ok" = 0 ]; then
      echo "dasep trash: no working recycle-bin tool for '$__d_p'; NOT permanently deleting" >&2
      return 1
    fi
    if [ -e "$__d_p" ] || [ -L "$__d_p" ]; then
      echo "dasep trash: '$__d_p' still exists after trash attempt; NOT permanently deleting" >&2
      return 1
    fi
  done
  return 0
}
rmdir() { rm "$@"; }
del() { rm "$@"; }
unlink() { rm "$@"; }

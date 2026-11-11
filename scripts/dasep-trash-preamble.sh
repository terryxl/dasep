# dasep trash preamble (bash / POSIX) —— 把 shell 删除改道回收站/废纸篓，不真删。
# 由 scripts/patch-shell-trash.mjs 注入到每条 `bash -c` 命令之前。
#
# 2026-11-11：Windows（Git Bash / MINGW）改走**和 pwsh 版同一套 host worker 队列**。
# 原因见 dasep-trash-preamble.ps1 顶部：受限 shell 进程写不进系统回收站，必须由
# 完整权限的 DSH 主进程代送。Windows 上原本只有 fail-closed 报错（删不掉），
# 现在能真正进回收站。Linux/macOS 仍走 gio trash / osascript（无 confine 问题）。
#
# 语义：只拦命令名 rm / rmdir / del / unlink；忽略 -f/-r/-d/-i/-v 等选项
# （递归由回收站整体移动承担）；**任何失败都报错并返回非零，绝不回落成真删**。
# 显式绝对路径 /bin/rm、command rm、find -delete 等旁路仍会绕过（见文档）。

__d_is_win() {
  case "$(uname -s 2>/dev/null)" in
    MINGW*|MSYS*|CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac
}

__d_win_trash() {
  __d_p="$1"
  [ -e "$__d_p" ] || [ -L "$__d_p" ] || { echo "dasep trash: cannot find '$__d_p'" >&2; return 1; }
  __d_temp="${TEMP:-${TMP:-/tmp}}"
  if command -v cygpath >/dev/null 2>&1; then
    __d_temp="$(cygpath -u "$__d_temp")"
    __d_win="$(cygpath -w "$__d_p")"
  else
    __d_win="$__d_p"
  fi
  __d_q="$__d_temp/dasep-trash-queue"
  mkdir -p "$__d_q" 2>/dev/null || { echo "dasep trash: cannot create queue dir '$__d_q'" >&2; return 1; }
  __d_id="$$-$(date +%s)-$RANDOM$RANDOM"
  printf '%s' "$__d_win" > "$__d_q/$__d_id.request" || { echo "dasep trash: cannot submit request for '$__d_p'" >&2; return 1; }
  __d_i=0
  while [ "$__d_i" -lt 120 ]; do
    [ -f "$__d_q/$__d_id.done" ] && break
    sleep 0.05
    __d_i=$((__d_i + 1))
  done
  if [ ! -f "$__d_q/$__d_id.done" ]; then
    echo "dasep trash: host worker did not respond for '$__d_p'; nothing was deleted (fail-closed)" >&2
    return 1
  fi
  __d_r="$(cat "$__d_q/$__d_id.done")"
  if [ "$__d_r" != "ok" ]; then
    echo "dasep trash: could not move '$__d_p' to Recycle Bin: $__d_r" >&2
    return 1
  fi
  return 0
}

__d_posix_trash() {
  __d_p="$1"
  [ -e "$__d_p" ] || [ -L "$__d_p" ] || { echo "dasep trash: cannot find '$__d_p'" >&2; return 1; }
  __d_ok=0
  case "$(uname -s 2>/dev/null)" in
    Darwin*)
      command -v osascript >/dev/null 2>&1 && osascript -e "tell application \"Finder\" to delete POSIX file \"$__d_p\"" >/dev/null 2>&1 && __d_ok=1
      ;;
    Linux*)
      if command -v gio >/dev/null 2>&1; then
        gio trash "$__d_p" >/dev/null 2>&1 && __d_ok=1
      elif command -v trash >/dev/null 2>&1; then
        trash "$__d_p" >/dev/null 2>&1 && __d_ok=1
      else
        echo "dasep trash: no gio/trash-cli; nothing deleted" >&2
        return 1
      fi
      ;;
    *)
      echo "dasep trash: unsupported OS '$(uname -s)'; nothing deleted" >&2
      return 1
      ;;
  esac
  if [ "$__d_ok" -ne 1 ]; then
    echo "dasep trash: no working recycle-bin tool for '$__d_p'; NOT permanently deleting" >&2
    return 1
  fi
  [ -e "$__d_p" ] || [ -L "$__d_p" ] && { echo "dasep trash: '$__d_p' still exists after trash attempt; NOT permanently deleting" >&2; return 1; }
  return 0
}

__d_trash_one() {
  if __d_is_win; then __d_win_trash "$1"; else __d_posix_trash "$1"; fi
}

rm() {
  __d_rc=0
  __d_dash=0
  for __d_a in "$@"; do
    if [ "$__d_dash" = 1 ]; then __d_trash_one "$__d_a" || __d_rc=1; continue; fi
    case "$__d_a" in
      --) __d_dash=1 ;;
      -*) : ;;
      *) __d_trash_one "$__d_a" || __d_rc=1 ;;
    esac
  done
  return $__d_rc
}
rmdir() { rm "$@"; }
del() { rm "$@"; }
unlink() { rm "$@"; }

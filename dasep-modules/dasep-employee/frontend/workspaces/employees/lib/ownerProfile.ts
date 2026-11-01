/**
 * 本机真人昵称（左栏「我」双击修改后的值）的单一真相源。
 *
 * 为什么抽成独立模块：
 *  - 之前昵称只存在 `OwnerProfile` 组件内部 state，写了 localStorage 但**谁也读不到** ——
 *    单聊 / 群聊的发送者名字都硬编码成 `'我'`，改了昵称在聊天里毫无体现，看起来就像「存不下来」。
 *  - 这里用「模块级 store + 订阅」把读写收敛到一处：OwnerProfile 写入、TeamPanel（群聊发送者名）
 *    与任何需要展示真人名的地方读取，编辑后所有消费方即时刷新（同步 external store，免重挂载）。
 *
 * 落盘位置：`localStorage['dasep.employee.ownerNickname']`（纯本机偏好，不进 dasep.db）。
 * 读取失败（隐私模式 / 被禁用）回落默认 `我`。
 */

import { useSyncExternalStore } from 'react'

const NICK_KEY = 'dasep.employee.ownerNickname'
const DEFAULT_NICK = '我'

const listeners = new Set<() => void>()
let current = DEFAULT_NICK

function read(): string {
  try {
    const saved = window.localStorage.getItem(NICK_KEY)
    if (saved !== null && saved.trim() !== '') return saved
  } catch {
    /* 隐私模式等场景忽略 */
  }
  return DEFAULT_NICK
}

// 模块加载时即读一次（兜底；hook 挂载时也会再读，保证 SSR/首屏一致）。
current = read()

function emit(): void {
  for (const l of listeners) l()
}

/** 同步读取当前昵称（非 React 场景，如构造 sender 对象）。 */
export function getOwnerNickname(): string {
  return current
}

/** 写入并持久化；空值回落默认「我」。 */
export function setOwnerNickname(next: string): void {
  const value = next.trim() === '' ? DEFAULT_NICK : next.trim()
  current = value
  try {
    window.localStorage.setItem(NICK_KEY, value)
  } catch {
    /* 写入失败（配额/禁用）也不阻断，内存值仍生效 */
  }
  emit()
}

/** React 订阅 hook：组件挂载即拿到最新昵称，编辑后自动重渲染。 */
export function useOwnerNickname(): string {
  const subscribe = (onChange: () => void) => {
    listeners.add(onChange)
    return () => {
      listeners.delete(onChange)
    }
  }
  return useSyncExternalStore(subscribe, getOwnerNickname, getOwnerNickname)
}

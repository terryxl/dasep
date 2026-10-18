/**
 * 输入框草稿仓（`src/store/composerDraft.ts`）的回归。
 *
 * 这份状态直接决定三件事，判错都是「用户输入凭空消失 / 串窗」，所以逐条钉住：
 *  - 按窗口分桶：A 窗口打的字、挂的引用、加的附件，绝不能出现在 B 窗口；
 *  - 切页面（组件卸载）不丢：桶活在模块作用域，读回的还是同一份；
 *  - 重进进程才丢：这里只验证「没有落盘通道」——桶全在内存 Map 里，刷新即空（结构性保证）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addDraftAttachments,
  attachmentFileOf,
  clearDraftAttachments,
  draftOf,
  moveDraft,
  patchDraftAttachment,
  removeDraftAttachment,
  setDraftQuotes,
  setDraftText,
  updateDraftQuotes,
  type StagedAttachment,
} from '../src/store/composerDraft.ts'

/** 造一枚本地文件附件（不带 previewUrl：node 里没有 blob URL）。 */
function file(id: string, name = `${id}.txt`): StagedAttachment {
  return { id, name, size: 8, mediaType: 'text/plain', status: 'staged' }
}

/** 造一枚 `@` 引用工作区文件条目。 */
function ref(id: string, hostPath: string): StagedAttachment {
  return { id, name: hostPath.split('/').pop() ?? id, size: 0, mediaType: '', status: 'staged', hostPath }
}

test('文本：按窗口分桶，互不串窗', () => {
  setDraftText('sA', 'A 窗口的草稿')
  setDraftText('sB', 'B 窗口的草稿')
  assert.equal(draftOf('sA').text, 'A 窗口的草稿')
  assert.equal(draftOf('sB').text, 'B 窗口的草稿')
  assert.equal(draftOf('sC').text, '')
})

test('文本：改成空即删桶，读回共享空快照', () => {
  setDraftText('sEmpty', 'x')
  setDraftText('sEmpty', '')
  assert.equal(draftOf('sEmpty').text, '')
  // 空快照是同一个引用（useSyncExternalStore 靠它判断「没变」，否则无限重渲染）
  assert.equal(draftOf('sEmpty'), draftOf('sNeverTouched'))
})

test('引用：数组覆盖 / 函数更新，都只影响本窗口', () => {
  const q1 = { messageId: 'm1', seq: 3, role: 'user' as const, text: '上文' }
  setDraftQuotes('sQ1', [q1])
  setDraftQuotes('sQ2', [])
  updateDraftQuotes('sQ1', (cur) => [...cur, { ...q1, seq: 4, messageId: 'm2' }])
  assert.equal(draftOf('sQ1').quotes.length, 2)
  assert.equal(draftOf('sQ2').quotes.length, 0)
  // 返回同一数组 = 视为没变
  updateDraftQuotes('sQ1', (cur) => cur)
  assert.equal(draftOf('sQ1').quotes.length, 2)
})

test('附件：File 跟着桶走（切页回来还能上传）', () => {
  const f1 = new File(['hello'], 'a.txt', { type: 'text/plain' })
  addDraftAttachments('sAtt', [file('att1', 'a.txt')], new Map([['att1', f1]]))
  assert.equal(draftOf('sAtt').attachments.length, 1)
  assert.equal(attachmentFileOf('sAtt', 'att1'), f1)
  // 别的窗口看不到
  assert.equal(draftOf('sAtt2').attachments.length, 0)
  assert.equal(attachmentFileOf('sAtt2', 'att1'), undefined)
})

test('附件：`@` 引用按 hostPath 去重，本地文件同名不去重', () => {
  addDraftAttachments('sDedupe', [ref('r1', 'E:/ws/a.md')])
  addDraftAttachments('sDedupe', [ref('r2', 'E:/ws/a.md')])
  assert.equal(draftOf('sDedupe').attachments.length, 1)
  addDraftAttachments('sDedupe', [file('f1', 'b.txt'), file('f2', 'b.txt')])
  assert.equal(draftOf('sDedupe').attachments.length, 3)
})

test('附件：移除 / 标错 / 清空（清空要把 File 一起丢掉）', () => {
  const f = new File(['x'], 'x.bin')
  addDraftAttachments('sOps', [file('o1'), file('o2')], new Map([['o1', f]]))
  patchDraftAttachment('sOps', 'o2', { status: 'error', error: '上传失败' })
  assert.equal(draftOf('sOps').attachments[1].status, 'error')

  const gone = removeDraftAttachment('sOps', 'o2')
  assert.equal(gone?.id, 'o2')
  assert.equal(draftOf('sOps').attachments.length, 1)
  assert.equal(attachmentFileOf('sOps', 'o2'), undefined)

  const cleared = clearDraftAttachments('sOps')
  assert.equal(cleared.length, 1)
  assert.equal(draftOf('sOps').attachments.length, 0)
  assert.equal(attachmentFileOf('sOps', 'o1'), undefined)
})

test('清空附件不动正文与引用', () => {
  setDraftText('sKeep', '还没发出去的话')
  setDraftQuotes('sKeep', [{ messageId: null, seq: null, role: 'ai', text: '外部引用', from: 'external' }])
  addDraftAttachments('sKeep', [ref('k1', 'E:/ws/k.md')])
  clearDraftAttachments('sKeep')
  assert.equal(draftOf('sKeep').text, '还没发出去的话')
  assert.equal(draftOf('sKeep').quotes.length, 1)
  assert.equal(draftOf('sKeep').attachments.length, 0)
})

test('桶上限：超出后淘汰最久没动的那个，但不炸、不影响新桶', () => {
  for (let i = 0; i < 60; i += 1) setDraftText(`bulk-${i}`, `t${i}`)
  // 最早的若干桶被淘汰（上限 40），最近的必然还在
  assert.equal(draftOf('bulk-59').text, 't59')
  assert.equal(draftOf('bulk-0').text, '')
})

test('新建会话拿到真实 id：`""` 桶的草稿搬过去；目标有内容则保守不动', () => {
  setDraftText('', '提交途中又打的字')
  moveDraft('', 'real-1')
  assert.equal(draftOf('').text, '')
  assert.equal(draftOf('real-1').text, '提交途中又打的字')

  setDraftText('real-2', '已有的')
  setDraftText('', '新的')
  moveDraft('', 'real-2')
  assert.equal(draftOf('real-2').text, '已有的')
  assert.equal(draftOf('').text, '新的')
})

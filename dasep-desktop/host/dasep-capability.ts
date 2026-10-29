/**
 * dasep-capability — the single entry point for session capability (tool side × prompt side).
 *
 * ## Why this file exists (2026-10-17 user requirement: "tools and prompt bound together, one entry")
 *
 * Previously the tool side and the prompt side were two independent decision chains, each reading its
 * own source of truth, so they were bound to drift:
 *  - Tool side: `dasep-auto-tool-profile` (session-mode mirror + light/strong auto tier + matrix hide)
 *  - Prompt side: `dasep-prompt` (only read `getSandboxMode()`, did not know the session mode)
 *    → real incident: with chat-only mode the tools were already cleared, but the prompt still said
 *      "Current permission: workspace-write, you can write files directly" — the model was taught by
 *      contradictory input to say "saved" without actually saving.
 *
 * Current division of labor (only one decision; each consumer has its own landing point):
 *  - `resolveTurnCapability(agent)`: computes `{ chatMode, permission }` in one pass — the capability
 *    boundary the model actually has this turn. Both dasep-prompt (prompt section) and
 *    dasep-auto-tool-profile (wire tools / restrict / pre-execute rejection) start from this one decision.
 *  - `sessionIdOf(agent)`: the only way to map an agent to a SessionId (vendor `Agent.id` is the
 *    SessionId, with `session.id` as a fallback for compatibility).
 *  - `CHAT_ONLY_NOTICE`: single source of truth for the chat-only prompt text (consumed by dasep-prompt;
 *    not duplicated anywhere else).
 *
 * Constraint: this file performs **no IO / restrict / assembly rewriting** — that is the consumers' job.
 * The decision is a pure read; the two consumers each call it once per turn, same input yields the same
 * result (the mirror and tier stores are process-level singletons).
 */

import { getSandboxMode, getSessionChatMode, getSessionFormRef, type SandboxMode } from '@dasep-ai/common'

/** agent → DSH session id (same value as `dasep_session_meta.session_id`); returns '' when unavailable. */
export function sessionIdOf(agent: unknown): string {
  if (agent === null || typeof agent !== 'object') return ''
  const a = agent as { id?: unknown; session?: { id?: unknown } }
  if (typeof a.id === 'string' && a.id !== '') return a.id
  return typeof a.session?.id === 'string' ? a.session.id : ''
}

/** Get the agent from the assemble waterfall context (vendor `AssembleContext.scope` = agent). */
export function agentOfAssembleContext(context: unknown): object | undefined {
  const c = (context ?? {}) as { scope?: unknown; agent?: unknown; ctx?: { agent?: unknown } }
  const a = c.scope ?? c.agent ?? c.ctx?.agent
  return a !== null && typeof a === 'object' ? (a as object) : undefined
}

/** The capability boundary the model actually has this turn (the prompt and the tool list both follow it). */
export interface TurnCapability {
  /** Session mode: chat-only = zero tools + no approval prompts; task = constrained by the permission tier. */
  chatMode: 'chat' | 'task'
  /** Local sandbox permission tier (meaningful only in task mode; chat mode still returns it, the prompt does not consume it). */
  permission: SandboxMode
  /**
   * Whether this turn references a global data-mapping form (`<mcp>` / `<quote>` block with a form).
   *
   * The four business-table tools and the business-table prompt section share this single switch
   * (user requirement 2026-10-17: "only when the global data mapping is referenced do we add the
   * related tools and prompt text") — the tool side is cut by dasep-auto-tool-profile (wire tools),
   * the prompt side is appended by dasep-prompt; both read it here, neither sniffs on its own
   * (otherwise it would drift from the tool list again).
   *
   * The value comes from the in-process mirror `dasep-common#form-ref-store` written by the frontend
   * before each submit: assemble cannot see the current message (`AssembleContext` only has
   * scope/signal), and it fires before `agent/pre-step` — a host-side sniff would always be half a
   * beat late.
   */
  formRef: boolean
}

/**
 * Decide the capability for one turn. Same args → same result: the two consumers calling separately
 * get the same conclusion. Falls back to "task mode + current permission tier" when the agent cannot
 * be resolved (the conservative direction is to grant capability, not to remove it).
 */
export function resolveTurnCapability(agent: unknown): TurnCapability {
  const sessionId = sessionIdOf(agent)
  return {
    chatMode: getSessionChatMode(sessionId),
    // 档位按**会话**读（2026-10-29）：不传 sessionId 时 getSandboxMode 回落到默认档。
    permission: getSandboxMode(sessionId),
    formRef: getSessionFormRef(sessionId),
  }
}

/**
 * The "chat-only" prompt (single source of truth, injected as a context by dasep-prompt).
 * Direct, with an exit: tells the model it has no tools, forbids claiming things were executed,
 * and points the user to where they can switch back.
 */
export const CHAT_ONLY_NOTICE = [
  '[This session is in "chat-only" mode] You have no available tools: you cannot read or write files, execute commands, or access business forms or the network.',
  'Therefore:',
  '- Never say things like "I will save / write / create / execute..." or give file paths implying that an operation is happening or has happened — you cannot perform any operations.',
  '- If the user asks for an actual operation (e.g., saving a file), state it directly: this session is in chat-only mode and cannot perform operations. To run it, ask the user to click the "+" on the left of the input box → "Mode" → "Task mode" and re-submit the request.',
  '- Apart from the explanations above, answer only with text.',
].join('\n')

/**
 * First-turn correction notice after switching "chat-only → task mode" (consumed by dasep-prompt).
 *
 * Background (observed 2026-10-17 22:13): in a chat-only turn the model replied "currently in chat-only
 * mode…"; after switching back to task mode that sentence stays in the conversation history, and on the
 * next user question weak models simply echo their own previous framing — even though this turn's prompt
 * is already workspace-write and the wire tools are restored. The tool side and the prompt side are both
 * correct; what is missing is a statement that "the old chat-only notice is void".
 */
export const TASK_MODE_RESTORED_NOTICE = [
  '[Mode switched: chat-only → task mode] Any earlier replies in this conversation that said "chat-only / no tools / cannot perform operations" are now void.',
  'This session is now in task mode: you have tools available and can, within the current permission tier, read/write files, execute commands, and more.',
  'Follow this notice only — do not repeat the previous "chat-only" statements, and do not ask the user to "switch to task mode": the switch is already done.',
].join('\n')

/**
 * Uniform wording for rejecting business-table tools when this turn references no form
 * (pre-execute fallback).
 *
 * Consistent with the tool side: without a form reference the four `dasep_table_*` tools are not even
 * in the wire (already cut by assemble), so reaching here can only be a model hallucination — tell it
 * that table names can only come from reference blocks; do not let it guess.
 */
export const NO_FORM_REF_DENY_REASON =
  'This turn references no business form (global data mapping): the dasep_table_* tools are unavailable this turn. ' +
  'Ask the user to reference a specific form with "#form name" first (or use "Ask with reference" in the left tree of the global data mapping); do not guess form names from the message body, and do not retry.'

/**
 * Uniform wording for rejecting a skill tool when the session has not activated the skill
 * (pre-execute fallback).
 *
 * Consistent with the tool side: skill tools are only visible within the allow_tools union of skills
 * activated in this session (already cut by assemble, see skill-ref-store), so reaching here can only
 * be a model hallucination — guide it to activate the skill via the `skill` tool first, do not let it
 * guess tool parameters out of thin air.
 */
export const NO_SKILL_REF_DENY_REASON =
  'This tool belongs to an office skill, but this session has not activated that skill yet. ' +
  'First call the skill tool (name = skill id, e.g., doc-summary / ppt-maker) to activate the skill, then use its tools; ' +
  'do not retry the current call, and do not guess the parameters of other skill tools.'

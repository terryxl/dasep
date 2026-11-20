---
name: openapi-forge
description: OpenAPI contract producer. From one system address, probe for a native OpenAPI/Swagger spec (compile it if found), otherwise fall back to passive browser recording, and emit a draft OpenAPI 3.x contract (normalized path templates, redaction, risk hints, coverage report). Read-only observation, never types credentials, never uploads data.
triggers: [/openapi]
allow_tools: [openapi_probe_source, openapi_record_start, openapi_record_stop, openapi_build_spec, openapi_coverage_report, openapi_write_contract, openapi_import_contract, openapi_deploy_local_connector, openapi_set_local_credential, openapi_list_local_connectors, openapi_remove_local_connector, pwsh]
permission: workspace-write
risk: high
write_ops: true
output_format: contract/draft.json + contract-manifest.json + coverage-report.md
---

# openapi-forge

One address in, one reviewable and reproducible OpenAPI 3.x contract out. Production side only: upload, connectors and the MCP runtime layer are downstream.

## When to use

- A client hands over an address and nobody knows whether it has API docs (main case).
- The system ships its own spec: compile it directly.
- No spec at all: confirm the probe really missed, then record.
- After a system upgrade: regenerate and diff against the previous version.

**Not for** calling a single endpoint (just write the code).
**Never take a system this machine cannot reach.** If `unknown` and every attempt is a network failure (unreachable / timeout / DNS), say "this machine cannot reach that address" and stop. Do not send the user to another machine to run a capture script.

**Precondition: these tools must be in your tool list.** `openapi_probe_source` / `openapi_record_start` … exist only while this skill is active in the session (the skill is the gate — see `register.ts` `skillToolWhen`). If they are missing from your tool list, the session did not activate the skill: say so and ask the user to send the request again with `/openapi-forge`, then stop. Do **not** substitute `web.fetch` / `curl` / a sandbox Python script for the probe — those run in a different machine/network namespace, `localhost` there means the sandbox itself (connection refused), and any "no spec" conclusion drawn that way is a fault, not a finding. Same for "start recording by hand": the recorder is a host-side sidecar (real browser + real login), it cannot be replaced by scripts.

**Never ask "does your system have swagger?"** There is one entry point, an address. Classification is the probe's job.

## Routing (decided by the probe, invisible to the user)

| route | meaning | next |
|---|---|---|
| `native` | a usable spec exists (JSON/YAML, incl. Swagger 2.0) | `openapi_build_spec`, skip recording |
| `reverse` | confirmed no spec (all conventional URLs missed, or returned non-spec) | `openapi_record_start` |
| `unknown` | **the probe itself failed** (unreachable, timeout, parse error, 401/403 auth wall) | stop and ask for an address, an auth header, or a `specUrl`; **never** fall through to recording |

`unknown` is not `reverse`. A failed probe is not "no spec"; treating a fault as a finding invents a whole recording session.

## The seven steps

1. **`openapi_probe_source`** — `baseUrl` only. `native` → step 4; `reverse` → step 2; `unknown` → stop and ask.
   Detection is by content, not path: `/openapi.json` returning YAML still counts; never make the user convert first.
2. **`openapi_record_start`** — only when the probe missed. Opens a browser; **the user may log in themselves**, or `autoLogin: true` fills the form from the credential saved for that business system and clicks login.
   - `systemId` here is only the **workspace folder name** (and it is fine if it looks like a URL, e.g. `localhost-3000`): system ownership is normalized at steps 6–7 against the registered rows. Never ask the user to create a second business system because of such an identifier.
   - **Credential matching is deterministic**: `systemId` → `system_code` → same-origin as `targetUrl` (system `base_url`). Never try one system's password against another, and stop with an explicit error when nothing matches.
   - Credentials travel from the vault to the recorder **in memory only** — never into the corpus, logs or the returned session; the reply carries just a masked username.
   - Captcha / SMS / MFA: filling stops and the user takes over.
   **Do not ask "自动还是手动" as a plain-text question.** The two switches have their own home in
   **设置 · 契约生成** (persisted to `~/.dasep/openapi-forge/config.json` as `autoLogin` / `autoCrawl`):
   read the configured value and act on it. When that setting is already on, treat it as the user's
   decision already made — start the recording in that mode and only report the two facts below;
   asking again wastes a turn and contradicts the settings screen. Ask **only** when the setting is
   off and the choice genuinely changes the run (auto mode takes the window away from the user).

   **The 录制进度 question card is raised by the tool itself, not by you.** `openapi_record_start`
   pops an `ask_user_question` card (录制进度 / 我先去点新增修改 / 不补录，遍历完就生成 / 现在停止并生成)
   as soon as recording really starts, and hands you back `userChoice` + `nextStepHint`. So:
   - **never** write a choice question in the reply body — the card already exists;
   - after the tool returns, follow `nextStepHint` literally and just report status;
   - if `userChoice.answered === false` (timeout / skipped), report the recording state and the two
     facts, then wait for the user — do not pick an option on their behalf;
   - never call `ask_user_question` yourself for this decision (it would be a second card for the
     same question).
   Two modes:
   - **manual (default)**: you log in and click through the flows; the sidecar only listens.
   - **`autoCrawl: true`**: after `crawlWaitLoginSec` (default 20s, min 10s) the sidecar takes the window and walks the system: same-origin links breadth-first, **then the sidebar menu** — SPA menus are click targets, not `a[href]`, so link-only crawling reports "crawling" while the window never moves (`crawlMaxPages`, default 60). Add pages the user pasted via `extraUrls`. It **never clicks any button** — auto mode only turns pages; login/logout pages and file downloads are skipped. Anything behind a button (修改 / 删除 / 保存 …) is only captured in **manual** mode, where the user clicks it themselves and every xhr/fetch is recorded regardless of method (`crawlActions` is deprecated and ignored).
   **Say manual mode explicitly when you report progress.** Auto mode turns pages and nothing else: it never opens 新增/修改 dialogs, never opens a dropdown, so no form evidence exists afterwards. In manual mode tell the user exactly three things to do — open one 新增 and one 修改 dialog, and open at least one 下拉 so its options render — otherwise the contract cannot know required marks or which field is a relation.
   Either way every visited page also yields a `page-meta.ndjson` row (title, breadcrumb, table headers, `label`/`placeholder` field names, button texts) — evidence for field labels, not a place to invent text. Dialog rows (`form: true`) additionally carry `fields[].required`, native `<select>` options, and `role=listbox` option texts for custom dropdowns (Element / Ant style, where no `<select>` exists).

   **Two things the recording message must say out loud** (same words in the chat line and in the 录制进度 question card's description — the user has asked for this twice):
   1. 自动遍历只翻页面、点左侧菜单，**绝不点任何按钮**；
   2. 所以 **新增 / 修改 / 删除** 这类按钮背后的接口，**要你自己在页面上点一次**才录得到（自动模式不会替你点，也不会替你确认）。

   Do not describe auto mode as "它会帮你点一遍页面上的操作" — it does not touch buttons, and users plan their work around that sentence.
3. **`openapi_record_stop`** — stop, persist the corpus, return capture-quality stats (requests, kept, per-noise-class drops, hosts) plus `corpus-summary.json`. Large `dropped` is normal filtering; only `kept=0` is alarming (usually the user did not really operate).
4. **`openapi_build_spec`** — compile the draft; `evidence` is `native` or `har`.
   When topping up coverage, pass earlier corpus dirs via `corpusDirs` (new recordings append to the same dir by default, so a plain rebuild usually suffices).
   Check template normalization (`/order/12345` → `/order/{id}`); everything downstream inherits its errors.
   Field labels: when `page-meta.ndjson` exists, parameters / body / response properties whose name matches a DOM field name (`plant_id` ↔ `plantId`) get `x-field-labels: {plant_id: "工厂"}`, plus `x-page-title` and `x-page-columns` from the page that fired the request. A DOM control with no `name`/`id` gives no label — no match, no label, never guess.
   Form evidence (only from `form: true` dialog rows; a plain list page proves nothing):
   - The recorder scopes dialog rows to the **dialog subtree** (`role=dialog` / `aria-modal`, then modal-like containers), so the list page's search boxes never leak into the edit form. A control with no `name`/`id` is still recorded — `name: ''` + the container's label text + `control` (input / select / textarea / combobox) + `required`. That matters: 永逊MES has 102 inputs and not one `name` or `id`.
   - `x-required-source: "dom-form"` → `required` comes from the dialog (`required` / `aria-required` / a `*` in the label) and overrides the request-sample guess. A field with no `name` is attached **only** when its label uniquely equals the label already recorded for one body property; otherwise it is left out — a name is never invented from a label. Without dialog evidence it stays `"request-sample"`, which only means "every recorded submit carried this field" — it is **not** a required mark.
   - `x-refs: { 字段: {path, method, valueField, labelField, source} }` → the field's options come from that recorded GET. **Only the endpoint is stored, never the option snapshot**, so records created later still appear. `source` says how strong the match is: `select-options` (value and text both matched one field each), `select-options-loose` (text only matched by containment — front end decorated it), `listbox-labels` (custom dropdown, text matched and the value field is the only unique-and-complete one). A one-option dropdown is accepted only when the response returns exactly one row.
   - No match → nothing is written and the field stays a plain input. Never invent a relation, a required mark, or an endpoint to fill a gap.
   Also fills `x-mcp-tool-name` (rule-generated, globally unique), Chinese `summary`/`description`, `x-mcp-depends`, `x-desc-source` (`rule`/`llm`). The model only rewrites: invented paths, params or dependency targets are dropped and counted in `enhanceRejected`.
5. **`openapi_coverage_report`** — **always run; no report means no delivery.** Two modes:
   - `har`: numbers come from real traffic. Gaps = pages visited with zero requests in the attribution window; read them back to the user page by page.
   - `native`: no corpus. **Never fabricate a coverage percentage** (`mode:"native"`, `ratio:0` means "unmeasurable"). Report one gap: the endpoints prove the spec *declares* them, not that the implementation *serves* them.
6. **`openapi_write_contract`** — draft only; `approved` is a human decision, this skill has no right to set it. Output lands in `<workspace>/openapi-forge/<systemId>/contract/` (`draft.json` — the **single** contract file shared by the local connector, the settings-page import and commit; plus `contract-manifest.json` and version history). Never write a second `draft.yaml` copy: one contract, one file. `<workspace>` is **the working space the user selected for this conversation** (e.g. `dasepWorkSpace`), not the code repository and not Settings' `workspaceDir`. Everything this skill writes (corpus, build, coverage, draft, temp profiles) stays under it. A draft is **not** live yet: it only becomes the system's real contract at step 7.

   **Never copy, move or rewrite contract files by hand.** The forge directory name (`localhost-3000`) is only a workspace key; ownership is resolved inside the tools, so there is nothing to "move into the system's folder". Do not `read` a 2000-line `draft.json` and `write` it somewhere else, do not shell-copy `contract/` between two forge dirs, and do not re-create `draft.json` in `openapi-forge/<system_code>/` "so the system can see it". Legal paths, in order:
   - generated and already registered → step 7 `openapi_import_contract` (it merges + commits);
   - generated but not registered (identifier could not be folded onto a system row) → the **same** step 7 call: pass `systemId` + `forgeSystemId` and the tool **adopts** the workspace draft, no regeneration;
   - genuinely need a file copy for inspection → `pwsh` `Copy-Item` inside the workspace, never read+write through the model.
   Budget note: a 2871-line draft read in chunks burns the context and the idle watchdog, and it is exactly the turn shape that gets cut off.

7. **`openapi_import_contract`** — make it live, in one call (the same code path as the settings-page 提交 button): merge `draft.json` into the system's **single** official contract `~/.dasep/openapi-forge/contracts/<system>/contract.json`, flip the ledger row to `committed`, and retire that system's other committed rows to `superseded` (several 「已提交」rows are always resolved to the newest one).
   - **Which system, deterministically** (never guessing, never trying one by one): id → `system_code` → site origin (`baseUrl`) → the site address's `host-port` form (`http://localhost:3000` → `localhost-3000`). A `host-port` key only wins when exactly one registered system maps to it; ambiguity is reported, not resolved.
   - `systemId` may be the plain **forge identifier you used for recording** (e.g. `localhost-3000`); ownership is folded onto the real system row by the above rules. `baseUrl` narrows it further, and `forgeSystemId` names the workspace draft dir when they differ.
   - No draft row yet (the contract was generated while the identifier could not be folded)? The tool **adopts** the workspace `contract/draft.json` into that system and then commits — no regeneration needed.
   - Nothing matches → the error lists every registered system (`name｜id｜code｜address`). Show that list to the user and ask which one; **never** tell them to register a duplicate system just because the identifier looks like a URL.
   - After importing, 生成工具 is the existing `openapi_deploy_local_connector` (contract → ops → deployment manifest → op tools registered).
   - Deployment is also what the **MCP outbound exit** sees: those ops appear as MCP tools at the same-host `/mcp`
     (Streamable HTTP, `Authorization: Bearer <token>`; token at `~/.dasep/mcp/token.json`, shown in 设置 · 契约生成 → MCP 出口).
     Read ops run directly; **write ops (create / update / delete) always go through the approval gate** —
     the same `businessDispatchHandler` as the page buttons — so an MCP client gets `pending + ticket code`, never a write before approval. Say this only if the user asks about MCP / external clients; do not volunteer deployment advice.

## After step 6 — always ask, never assume

Writing `draft.json` finishes the *analysis*, not the delivery. **Every time `openapi_write_contract` succeeds, the reply must end with one question asking whether to import and generate**, with what will happen spelled out. Do not import, and do not deploy, without the user saying yes — importing overwrites the system's official contract file.

Say it in the user's language, short and concrete. For example:

> 契约已经生成：`contract/draft.json`（N 个接口，M 个表单字段，覆盖报告也出了）。
> 要不要我现在**导入并生成工具**？导入会把它合并进这个系统的正式契约（`~/.dasep/openapi-forge/contracts/<系统>/contract.json`，原有的接口会保留、同名以这次为准），然后把接口注册成可调用的工具。也可以只看不动 —— 你先看契约源码，确认了再说。

If the user already said "导入并生成" before the run started, skip the question and just report both results. If they decline, say plainly that the contract is still a draft and not live, and that nothing was written outside the workspace.

## Three sentences the delivery must state

- The contract covers what is navigable-and-walked (or spec-declared), **not the whole system's API**.
- No page triggers it, no recording observes it. Gaps are in `coverage-report.md`.
- `x-risk-level` is a **suggestion**; humans confirm it (`x-risk-reasons` says why).

## Traps we already hit (check these before blaming the data)

- **401 after a good recording**: the caller's auth header kind was unknown. `basic` / `bearer` / `apikey` / `login` (token obtained by a login call) are the supported kinds; a raw token in `authorization` without the scheme fails.
- **"视图找不到所属业务系统"**: two id spellings exist for one view (`openapi:sys-…` from the system row, `openapi:oas-…` from the reflected catalog). Match by the trailing `api_…` segment, not by the whole id.
- **Empty button list**: a list-only capture produces a `ResourceSpec` with just `list`. Write buttons come from ops that share the list path's prefix (`…/company/` + POST/PUT/DELETE); reading only `spec.ops` of the list entry always yields zero.
- **Required looks wrong**: request samples mark every field they always carry (including `id`, `modify_time`). Only `dom-form` evidence is real.
- **Relation fields never resolve**: they need a dialog row. Re-record in manual mode, open the dialog, open the dropdown — a rebuild on old corpus cannot invent the evidence.
- **Rebuild wipes hand edits**: manual names / order survive only when marked as manual in display evidence; machine evidence always wins otherwise. Say so before recompiling.
- **Identifier looks like a URL** (`localhost-3000`) and the import says "系统未登记": the identifier is a workspace key, not a system code. Do not register a duplicate system — pass the system's `systemId`/`system_code` (or `baseUrl`) and the tool folds ownership onto the existing row, adopting the already-generated draft.
- **"Help, I need the draft under the system's dir"**: you don't. 2026-11-19 实报：模型先 `运行命令` 失败、再 `read` 分段读 2871 行 `draft.json` 准备 `write` 重写，最后 94 秒零帧被静默看门狗掐掉。workspace 目录名只是 key，归属由工具内部解析；需要物理副本时用 `pwsh Copy-Item`，不要 read+write。
- **Version history explodes**: one delta file per rebuild is wrong. Keep a single `history/changes.json` with added/removed/changed node names, and skip the write entirely when the fingerprint is unchanged.

## Safety (hard rules)

- **Model activation is allowed on purpose** (the old `disable-model-invocation: true` was removed on 2026-11-18): users say "再录一次" in plain words, and a session that needs `/openapi-forge` every turn ends up with the stop tool out of reach mid-recording. Every tool still goes through the host's per-call approval gate; activation only controls *visibility*.
- While a recording session is open, `openapi_record_start` / `openapi_record_stop` stay visible **even without the skill being re-referenced** — never tell the user "先激活技能再停止" while a recorder is running; call the stop tool.

- Credentials are typed only when `autoLogin` is explicitly on; they are read from the vault, passed in memory, never persisted by this skill. No credential is ever tried against a system it does not belong to.
- No login state kept: temporary profile, deleted on stop. Users who want persistence enable "keep login" in Settings · Contract generation themselves.
- Corpus stays in the workspace: not uploaded, not shared, not in log bodies; kept by default.- Never call a write endpoint of the client system. Capture depends on the user's real clicks.
- Recording acts as the user; confirm the target address explicitly before starting.
- `autoCrawl` takes the window over from the user. If the setting is already on, that consent was
  given on the settings screen — do not re-ask in text; if it is off, confirm with a question card
  (`ask_user_question`) before enabling, prefer a small `crawlMaxPages` on the first run, and never
  whitelist a label that writes data.

## Done when

- `contract/draft.json` loads in a parser (OpenAPI 3.x)
- every endpoint has a globally unique `x-mcp-tool-name`; `x-desc-source` separates rule output from model rewrites
- every field that can be a relation carries `x-refs` pointing at an **endpoint** (no option snapshot), and every `required` says where it came from (`dom-form` / `request-sample`)
- fields with no evidence stay plain inputs — no invented relations, required marks or endpoints
- `contract-manifest.json` carries `specHash` / `corpusHash` / risk distribution / coverage summary (with `coverage.mode`)
- `coverage-report.md` is non-empty and lists gaps one by one (write "none" when there are none)
- the reply ends with the import-and-generate question (or reports an import the user asked for up front)

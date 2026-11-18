---
name: openapi-forge
description: OpenAPI contract producer. From one system address, probe for a native OpenAPI/Swagger spec (compile it if found), otherwise fall back to passive browser recording, and emit a draft OpenAPI 3.x contract (normalized path templates, redaction, risk hints, coverage report). Read-only observation, never types credentials, never uploads data.
triggers: [/openapi]
allow_tools: [openapi_probe_source, openapi_record_start, openapi_record_stop, openapi_build_spec, openapi_coverage_report, openapi_write_contract, openapi_deploy_local_connector, openapi_set_local_credential, openapi_list_local_connectors, openapi_remove_local_connector]
permission: workspace-write
risk: high
write_ops: true
output_format: contract/draft.json + contract-manifest.json + coverage-report.md
disable-model-invocation: true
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

**Never ask "does your system have swagger?"** There is one entry point, an address. Classification is the probe's job.

## Routing (decided by the probe, invisible to the user)

| route | meaning | next |
|---|---|---|
| `native` | a usable spec exists (JSON/YAML, incl. Swagger 2.0) | `openapi_build_spec`, skip recording |
| `reverse` | confirmed no spec (all conventional URLs missed, or returned non-spec) | `openapi_record_start` |
| `unknown` | **the probe itself failed** (unreachable, timeout, parse error, 401/403 auth wall) | stop and ask for an address, an auth header, or a `specUrl`; **never** fall through to recording |

`unknown` is not `reverse`. A failed probe is not "no spec"; treating a fault as a finding invents a whole recording session.

## The six steps

1. **`openapi_probe_source`** — `baseUrl` only. `native` → step 4; `reverse` → step 2; `unknown` → stop and ask.
   Detection is by content, not path: `/openapi.json` returning YAML still counts; never make the user convert first.
2. **`openapi_record_start`** — only when the probe missed. Opens a browser; **the user may log in themselves**, or `autoLogin: true` fills the form from the credential saved for that business system and clicks login.
   - **Credential matching is deterministic**: `systemId` → `system_code` → same-origin as `targetUrl` (system `base_url`). Never try one system's password against another, and stop with an explicit error when nothing matches.
   - Credentials travel from the vault to the recorder **in memory only** — never into the corpus, logs or the returned session; the reply carries just a masked username.
   - Captcha / SMS / MFA: filling stops and the user takes over.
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
   - `x-required-source: "dom-form"` → `required` comes from the dialog (`required` / `aria-required` / a `*` in the label) and overrides the request-sample guess. Without dialog evidence it stays `"request-sample"`, which only means "every recorded submit carried this field" — it is **not** a required mark.
   - `x-refs: { 字段: {path, method, valueField, labelField, source} }` → the field's options come from that recorded GET. **Only the endpoint is stored, never the option snapshot**, so records created later still appear. `source` says how strong the match is: `select-options` (value and text both matched one field each), `select-options-loose` (text only matched by containment — front end decorated it), `listbox-labels` (custom dropdown, text matched and the value field is the only unique-and-complete one). A one-option dropdown is accepted only when the response returns exactly one row.
   - No match → nothing is written and the field stays a plain input. Never invent a relation, a required mark, or an endpoint to fill a gap.
   Also fills `x-mcp-tool-name` (rule-generated, globally unique), Chinese `summary`/`description`, `x-mcp-depends`, `x-desc-source` (`rule`/`llm`). The model only rewrites: invented paths, params or dependency targets are dropped and counted in `enhanceRejected`.
5. **`openapi_coverage_report`** — **always run; no report means no delivery.** Two modes:
   - `har`: numbers come from real traffic. Gaps = pages visited with zero requests in the attribution window; read them back to the user page by page.
   - `native`: no corpus. **Never fabricate a coverage percentage** (`mode:"native"`, `ratio:0` means "unmeasurable"). Report one gap: the endpoints prove the spec *declares* them, not that the implementation *serves* them.
6. **`openapi_write_contract`** — draft only; `approved` is a human decision, this skill has no right to set it. Output lands in `<workspace>/openapi-forge/<systemId>/contract/` (`draft.json` — the **single** contract file shared by the local connector, the settings-page import and commit; plus `contract-manifest.json` and version history). Never write a second `draft.yaml` copy: one contract, one file. `<workspace>` is **the working space the user selected for this conversation** (e.g. `dasepWorkSpace`), not the code repository and not Settings' `workspaceDir`. Everything this skill writes (corpus, build, coverage, draft, temp profiles) stays under it. Only when the user imports the contract in **Settings · Business systems** is a copy placed in `~/.dasep/openapi-forge/contracts/` and made live.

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
- **Version history explodes**: one delta file per rebuild is wrong. Keep a single `history/changes.json` with added/removed/changed node names, and skip the write entirely when the fingerprint is unchanged.

## Safety (hard rules)

- Credentials are typed only when `autoLogin` is explicitly on; they are read from the vault, passed in memory, never persisted by this skill. No credential is ever tried against a system it does not belong to.
- No login state kept: temporary profile, deleted on stop. Users who want persistence enable "keep login" in Settings · Contract generation themselves.
- Corpus stays in the workspace: not uploaded, not shared, not in log bodies; kept by default.- Never call a write endpoint of the client system. Capture depends on the user's real clicks.
- Recording acts as the user; confirm the target address explicitly before starting.
- `autoCrawl` takes the window over from the user. Confirm before enabling, prefer a small `crawlMaxPages` on the first run, and never whitelist a label that writes data.

## Done when

- `contract/draft.json` loads in a parser (OpenAPI 3.x)
- every endpoint has a globally unique `x-mcp-tool-name`; `x-desc-source` separates rule output from model rewrites
- every field that can be a relation carries `x-refs` pointing at an **endpoint** (no option snapshot), and every `required` says where it came from (`dom-form` / `request-sample`)
- fields with no evidence stay plain inputs — no invented relations, required marks or endpoints
- `contract-manifest.json` carries `specHash` / `corpusHash` / risk distribution / coverage summary (with `coverage.mode`)
- `coverage-report.md` is non-empty and lists gaps one by one (write "none" when there are none)

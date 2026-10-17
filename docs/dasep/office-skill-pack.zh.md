# 基础办公技能包（9 技能）集成方案 · 修订版

> 目标：把「文档摘要 / 文档写作 / Word / PDF / Excel / PPT / 会议纪要 / 知识库问答 / 翻译」9 个
> Harness Skill 作为 **内置基础办公套件** 集成进 DASEP，**用户安装后自动拷贝到
> `~/.dasep/dsh/builtin-skills`（新增内置目录）**；**默认不注入模型上下文，仅当用户显式
> `/xxx` 或 `@` 引用时才加载**。`~/.dasep/dsh/skills` 保留给**用户自定义安装**（默认注入）。
> 每个技能 = SKILL.md + MCP 工具后端，并纳入既有 Skill 安全管控。
> 状态：**方案（待评审）**。**设计变更：内置技能不再进 `~/.dasep/dsh/skills`，改为独立内置目录 + 引用才启用（2026-10-17）**。

---

## 〇、设计决策（本次变更）

用户拍板的口径，与 DSH 既有原语一一对应（证据见 §一）：

| 用户诉求 | DSH 原语（已实读确认） |
|---|---|
| 走「他的预设」，不放 `~/.dasep/dsh/skills` | **`bundledSkillDir`**（`$DSH_BUNDLED_SKILL_DIR`）：source=`bundled`、`trustedHost:true` 首方信任，与用户目录隔离 |
| 另加一个内置目录 | `~/.dasep/dsh/builtin-skills/`（自动拷贝落位，独立于用户 `skills/`） |
| 默认不让扫描/注入 | 每个 SKILL.md 设 **`disable-model-invocation: true`** → 从模型侧工具/目录**排除** |
| `/引用 才能使用` | **`user-invocable: true`** → 仅出现在用户侧 `/` 命令目录，显式引用才加载正文 |

> **核心机制**：`dsh-skill` 注册表把「目录（catalog）」与「加载（load）」分离——技能只以
> name+description 进目录，**正文按需加载**（列举不读正文）。结合 invocation policy，
> 9 个内置技能既不污染模型上下文（modelInvocable=false），又能在用户 `/` 菜单中被引用加载。

---

## 一、现状与已具备的能力（证据）

| 能力 | 现状 | 依据（源码/文档实读） |
|---|---|---|
| 技能扫描根 | 已锁定：`~/.dasep/dsh/skills` + DSH 预设内置；`.agents` 禁止 | `docs/dasep/dsh-skill-scanning.zh.md`、`scripts/preset-dasep.yml` |
| 内置技能根 | **`bundledSkillDir`**（`$DSH_BUNDLED_SKILL_DIR`），source=`bundled`、trustedHost | `vendor/.../skill-filesystem/src/index.ts` `roots()`/`parseSkillFile` |
| 目录 vs 加载 | **分离**：目录=name+description；正文按需加载（列举不读正文） | `vendor/.../skill/skill/README.zh.md` |
| 调用策略 | `modelInvocable`（模型侧目录/工具）、`userInvocable`（用户侧命令）各自独立控制，4 组合 | `vendor/.../skill/skill/README.zh.md`、`skill-filesystem` `parseInvocationPolicy` |
| 现成办公技能 | **`@deepseek-ai/dsh-skill-office`** 已内置 office-docx/pptx/xlsx（LibreOffice Kit runtime + Python 结构检查器），但 invocation 硬编码 true/true | `vendor/.../skill-office/src/index.ts`、`README.zh.md` |
| 斜杠命令 | `/`、`@` 为 DSH 内置触发器；命令在 `dasep-common/src/command/config.ts` 登记，`dasep-input-gate` 在 `agent/pre-step` 分发 | `docs/dasep/command.zh.md` |
| Skill 安全 | `dasep-skill-registry`（入库闸门/风险/版本）、`dasep-skill-guard`（allow_tools→过滤+审批）、`dasep-audit`、`permission-matrix.json` 三档 | `dasep-plugins/asset-authorization/`、`config/permission-matrix.json` |
| 文档/音频/RAG 引擎 | `dasep-doc-engine`（node 解析）、`dasep-doc-pipeline`（切片+向量）、`dasep-rag-bridge`/`knowledge-ingest`/`store-vector`、byted-mediakit-audio | 仓库目录、README |

> 结论：**「目录可见、正文按需加载、模型不注入、用户引用才用」四个行为都是 DSH 原语**，
> 本方案只需：① 新增内置目录并注册为 `bundledSkillDir`；② 9 个 SKILL.md 设
> `disable-model-invocation: true` + `user-invocable: true`；③ 安装时自动拷贝落位。
> 不需要改 DSH 上游。

---

## 二、总体架构

```
[dasep-skill-pack/basic-office/<skill-id>/]      ← 仓库内打包资产（9 个技能）
        │  SKILL.md（frontmatter: disable-model-invocation:true, user-invocable:true,
        │             name/description/triggers/allow_tools/permission/risk/write_ops）
        │  tools.json（MCP 工具清单）  allow_tools（能力声明）
        ▼
scripts/build-skill-pack.js                      ← 校验 + 生成 skill-pack.json 清单 + 打进安装资源
        ▼
[首次启动] dasep-asset-hub.seedBuiltinPack()      ← 幂等拷贝 → ~/.dasep/dsh/builtin-skills/<skill-id>/
        ▼
preset-dasep.yml: skill-filesystem.bundledSkillDir = ~/.dasep/dsh/builtin-skills
        ▼
DSH skill-filesystem（source='bundled', trustedHost）→ 目录（name+description）
        │   模型侧（modelInvocable=false）→ 从工具/上下文排除【默认不注入】
        │   用户侧（userInvocable=true）→ `/` 菜单可见【/引用 才加载正文】
        ▼
dasep-skill-registry   入库闸门：静态扫描、风险、版本快照、白名单
dasep-skill-guard      allow_tools → 运行时工具过滤；写类强制审批
dasep-audit            加载/调用/审批全量落盘
```

**目录清单（更新后的锁定口径）**
- `~/.dasep/dsh/skills` —— **用户自定义安装**技能（默认注入，不变）
- `~/.dasep/dsh/builtin-skills` —— **dasep 内置 9 技能**（modelInvocable=false，仅用户 `/` 引用）【新增】
- `@deepseek-ai/dsh-agent-preset/.../skills` —— DSH 预设内置（不变）
- `.agents` 等其余一律禁止（不变）

**关键决策**
1. **内置技能落位**：`~/.dasep/dsh/builtin-skills/`，注册为 DSH `bundledSkillDir`（走「他的预设」，trustedHost）。
2. **自动部署归口**：扩展 `dasep-asset-hub` 增加 `seedBuiltinPack()`（幂等拷贝、版本、不覆盖用户改动）。
3. **默认不注入**：9 个 SKILL.md 均设 `disable-model-invocation: true`；`user-invocable: true`。
4. **docx/pptx/xlsx**：优先复用 `@deepseek-ai/dsh-skill-office` 的 runtime（LibreOffice Kit + 检查器）。
   但它硬编码 invocation=true——若要「3 个也仅用户引用」，改为在 `builtin-skills` 自建 dasep 版
   SKILL.md + 自己的 provider（复用其 assets、`modelInvocable:false`），见 §三注记。

---

## 三、9 技能 → 后端引擎映射

| # | 技能 id | 斜杠 | 核心 MCP 工具（后端） | 落地引擎（已有/待建） | 权限 | 风险 | 写文件 | 注入 |
|---|---|---|---|---|---|---|---|---|
| 1 | doc-summary | `/summary` | summarize_documents / extract_conclusions / extract_risks / quote_passage | `dasep-doc-engine` 解析 + LLM | read-only | 低 | 否 | 引用 |
| 2 | doc-write | `/draft` | draft_document / rewrite / polish / tone_apply / compliance_check | LLM + doc-engine（输出 Word） | workspace-write | 中 | **是** | 引用 |
| 3 | docx | `/docx` | word_create / read / batch_replace / template_fill / toc_generate / revision_compare / export | `dasep-doc-engine`/word 引擎（或复用 skill-office runtime） | workspace-write | 中 | **是** | 引用 |
| 4 | pdf-tool | `/pdf` | pdf_parse_ocr / split / merge / extract_table / extract_text / page_rotate / extract_image | pdf 引擎（禁止自动改加密 PDF） | workspace-write | 中 | **是** | 引用 |
| 5 | xlsx-analyze | `/table` | sheet_read / query / clean / formula / chart_desc / multi_merge_compare | sheet 能力；沙箱只读，不改原文件 | read-only | 低 | 否 | 引用 |
| 6 | ppt-maker | `/ppt` | ppt_outline / ppt_slides / ppt_notes / extract_ppt_points | ppt 引擎（可复用 skill-office / 对接企业母版） | workspace-write | 中 | **是** | 引用 |
| 7 | meeting-minutes | `/minutes` | transcribe_audio / minutes_structure / email_draft | byted-mediakit-audio 转写 + LLM | read-only | 低 | 否 | 引用 |
| 8 | kb-qa | `/kb` | kb_search（带引用）/ filter_by_permission | `dasep-rag-bridge` + `knowledge-ingest` + `store-vector` + `dasep-rbac` | read-only | 低 | 否 | 引用 |
| 9 | office-translate | `/translate` | translate_doc / batch_translate / term_align / preserve_table | LLM 翻译 + doc-engine（保留表格结构） | read-only | 低 | 否 | 引用 |

> **注（docx/pptx/xlsx）**：`@deepseek-ai/dsh-skill-office` 已含这三个技能（bundled、LibreOffice
> Kit runtime、Python 结构检查器），但代码里 invocation 硬编码 `true/true`。若要「3 个也默认不注入、
> 仅用户引用」，在 `builtin-skills` 自建 dasep 版 SKILL.md（`disable-model-invocation: true`），
> 用一个薄 provider 复用 `skill-office` 的 assets 并改 `modelInvocable:false`，不改 vendor。

---

## 四、分阶段实现步骤

### 阶段 0 —— 内置目录 + 自动部署骨架（核心，最先做）

1. 新建 `dasep-skill-pack/basic-office/<skill-id>/`，存放 9 个技能的**打包资产**：
   - `SKILL.md` frontmatter 必含：`name / description / disable-model-invocation: true /
     user-invocable: true / allow_tools / permission / risk / write_ops / output_format`；
   - `tools.json`（MCP 工具清单）、`allow_tools`（供 skill-guard 消费）。
2. 写 `scripts/build-skill-pack.js`：
   - 校验 frontmatter 完整、`disable-model-invocation`/`user-invocable` 正确、`allow_tools` 合法、
     无硬编码密钥 / shell / 高危域名；
   - 生成 `skill-pack.json`（id / version / risk / slash / tools / invocation）；
   - 打进**桌面安装资源**（Tauri `bundle/resources` 或 host assets）。
3. 扩展 `dasep-asset-hub`：实现 `seedBuiltinPack()`（幂等）：
   - 目标目录 `~/.dasep/dsh/builtin-skills/<skill-id>/`；
   - 不存在 → 拷贝；版本旧 → 备份后升级；**用户改动过的技能绝不覆盖**；失败落日志不阻断启动。
4. host bootstrap 在**装配 skill-filesystem 之前**调用 `seedBuiltinPack()`。
5. `preset-dasep.yml` 的 `skill-filesystem` 配置加 `bundledSkillDir: ~/.dasep/dsh/builtin-skills`
   （或注入 `$DSH_BUNDLED_SKILL_DIR`）；同步更新 `docs/dasep/dsh-skill-scanning.zh.md` 的目录锁清单。
6. `config/permission-matrix.json` 的 `protectedPaths` 增加 `~/.dasep/dsh/builtin-skills/**`
   （连同既有 `~/.dasep/dsh/skills/**`），防止运行时 Agent 篡改内置技能。

**验收**：全新环境首启后 `~/.dasep/dsh/builtin-skills` 出现 9 技能；模型侧工具/目录**不出现**这 9 个；
用户 `/` 菜单可见；`/summary` 等输入后才加载正文。

### 阶段 1 —— SKILL.md + 斜杠命令

7. 逐个补齐 9 个 `SKILL.md`（触发、依赖工具、权限策略、输出格式、审计要求）。
8. `dasep-skill-registry` 入库闸门扫描 `builtin-skills` + `skills` 两目录：读 frontmatter → 静态扫描 →
   标风险 → 版本快照 → 白名单（内置技能走 trusted 通道，仍留审计痕迹）。
9. 斜杠命令：内置技能因 `user-invocable: true` 天然进用户 `/` 菜单（ui-skill）；另在
   `dasep-common/src/command/config.ts` 登记 9 条 `CommandDescriptor`（`mode='intercept'`）兜底，
   执行器经 `ctx` 调用对应 MCP 工具。

### 阶段 2 —— MCP 工具后端（工作量最大）

10. 按 §三映射落地后端，**优先复用已有引擎**，缺失部分新建：
    - docx/pptx/xlsx → 复用 `skill-office` runtime（或 dasep-doc-engine / ppt 引擎 / sheet 能力）；
    - pdf-tool → pdf 引擎（解析 OCR/拆分合并/抽表/旋转/抽图；禁止自动改加密 PDF）；
    - xlsx-analyze → sheet 能力（沙箱只读）；
    - meeting-minutes → byted-mediakit-audio 转写 → 结构化纪要 + 邮件草稿；
    - kb-qa → `dasep-rag-bridge`（带引用）+ `knowledge-ingest`/`store-vector`（索引）+ `dasep-rbac`（按用户过滤）；
    - office-translate → LLM 翻译 + doc-engine（批量、保留表格、企业术语库）。
11. 每个技能的工具按 `allow_tools` 注册到 DSH，供 skill 上下文调用；tools.json 与 skill-guard 对齐。

### 阶段 3 —— 安全管控接线

12. `dasep-skill-guard`：按各 skill `allow_tools` 做运行时工具过滤器（permission-matrix 三档映射）。
13. 写类技能（doc-write / docx / pdf-tool / ppt-maker）接 `dasep-approval` 断点审批（强制）；
    只读技能（summary / xlsx / kb-qa / translate / minutes）默认关闭审批（可配置开启）。
14. 所有技能**加载 / 工具调用 / 审批记录**全量落 `dasep-audit`（append-only，hash chain）。

### 阶段 4 —— 验证

15. 端到端：`pnpm dev:all` → `builtin-skills` 9 技能就位、模型侧不注入、`/` 菜单可见、
    `/xxx` 才加载正文、调用链无 `.agents` dingtalk 干扰、权限/审批/审计正确。
16. 部署幂等 / 版本升级（备份）/ 卸载（删目录即移除，重启不复活）。
17. 验收清单见 §六。

### 阶段 5 —— 用户自定义安装通道（与内置并行）

18. `~/.dasep/dsh/skills` 保留为**用户自定义安装**：走 `dasep-asset-market` → `asset-hub` →
    `skill-registry` → `skill-guard` 落位，**默认注入**（`modelInvocable`/`userInvocable` 由安装者
    或管理员在 SKILL.md 决定）。增强套件（doc-compare / report-weekly / file-batch / task-breakdown /
    mail-assist）即走此通道。

---

## 五、每技能实现卡（模板示例：meeting-minutes）

```markdown
---
name: meeting-minutes
description: 音频/转写文本 → 结构化纪要（核心结论、待办、责任人、截止时间）+ 会后邮件草稿
disable-model-invocation: true   # 模型侧不注入【默认不让扫描】
user-invocable: true            # 用户侧 / 菜单可见【/引用 才加载】
triggers: [/minutes]
allow_tools: [transcribe_audio, minutes_structure, email_draft]
permission: read-only
risk: low
write_ops: false
output_format: 结构化纪要 + 待办清单 + 邮件草稿
audit: 加载记录 + 工具调用记录（append-only）
---
```

> 其余 8 个按 §三表填同模板；写类技能的 `permission: workspace-write`、`write_ops: true`、
> `risk: medium`，并强制审批。

---

## 六、验收清单（按项打勾）

- [ ] 全新环境首启，`~/.dasep/dsh/builtin-skills` 出现 9 个技能目录
- [ ] 模型侧工具/目录**不出现**这 9 个技能（`disable-model-invocation` 生效）
- [ ] 用户 `/` 菜单可见 9 条；输入 `/summary`、`/table`、`/minutes` 等才加载正文进上下文
- [ ] `~/.dasep/dsh/skills` 仍正常工作（用户自定义安装，默认注入）
- [ ] 调用链中**不出现** `.agents` 的 dingtalk 系技能
- [ ] 只读技能不产生写文件；写类技能（doc-write/docx/pdf-tool/ppt-maker）触发断点审批
- [ ] 静态扫描拒绝硬编码密钥 / shell / 高危外联的假技能（负向用例）
- [ ] `dasep-audit` 可查到：技能加载、工具调用、审批记录
- [ ] `~/.dasep/dsh/builtin-skills/**`（及 `skills/**`）在 protectedPaths，Agent 运行时不可篡改
- [ ] 部署幂等：重复启动不重复拷贝、不覆盖用户改动；升级走备份
- [ ] 卸载：删除技能目录即移除，重启不复活

---

## 七、里程碑排期（粗略）

| 阶段 | 内容 | 相对工作量 |
|---|---|---|
| 0 | 内置目录 + bundledSkillDir 注册 + 自动部署骨架 | ★★ |
| 1 | SKILL.md（含 invocation）+ 斜杠命令 + 注册闸门 | ★★ |
| 2 | MCP 工具后端（docx/pdf/xlsx/ppt/转写/RAG/翻译） | ★★★★★ |
| 3 | 安全接线（guard/approval/audit） | ★★★ |
| 4 | 验证 | ★★ |
| 5 | 用户自定义安装通道 / 增强套件 | ★（后续） |

> 若需加速，阶段 2 可按「先只读技能（summary/xlsx/kb-qa/translate/minutes），后写类技能」分两批。

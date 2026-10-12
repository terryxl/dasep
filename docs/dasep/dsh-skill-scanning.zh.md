# DSH 技能目录扫描治理（自建 dasep preset）

> 主题：DSH 默认会把 `~/.agents/skills`（豆包注入的 dingtalk 系技能）当作用户技能扫进 agent 上下文，
> 需要**屏蔽掉、但保留能力**。最终锁定口径：**只扫 `~/.dasep/dsh/skills` + DSH 预设内置技能目录，
> 其他地方禁止**。方案为**自建 dasep preset（不改 vendor）**。
> 状态：**已实施（2026-10-11）**。

---

## 一、背景与根因

用户发现：DSH 建会话后，把 `C:\Users\Administrator\.agents\skills\` 下 14 个 dingtalk 系技能
（aisearch / aitable / calendar / chat / contact / doc / drive / event / mail / minutes / misc /
shared / todo / wiki）作为用户技能注入模型上下文。这些是豆包注入到 `.agents` 的技能，DSH 不该扫。

根因（已读源码确认，只读未改 vendor）：
`vendor/deepseek-harness/packages/skill/skill-filesystem/src/index.ts`：

- 构造时 `agentsHome = config.agentsHome ?? process.env.DSH_AGENTS_HOME ?? ~/.agents`；
- `roots()` 默认扫**四类根**：`<projectRoot>/.dsh/skills`、`<projectRoot>/.agents/skills`、
  `<dshHome>/skills`、`<agentsHome>/skills`。
- 该插件由 **agent preset** 挂载；web-app 主补丁 `cordis.patch.yml` 的 `agent-preset-registry`
  里 `default: standard`，dasep 建会话 `createSession({})` 不传 preset → 命中 standard →
  standard.patch.yml 里 `skill-filesystem` **无 config** → 走默认根扫 `~/.agents`，dingtalk 即来源。

---

## 二、方案（选 B：自建 dasep preset，不改 vendor）

用户否决了直接改 vendor（担心升级覆盖），拍板**自建 dasep preset**。

**源文件 `scripts/preset-dasep.yml`**（从官方 `standard.patch.yml` 整段复制改 id，唯一差异是
给 `skill-filesystem` 配定制根；**顶层缩进必须是 4 空格**）：

```yaml
    - id: preset-dasep
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: dasep
        order: 1
        plugins:
          # …（与 standard 一致的 persona / tools / planning / compaction / delegation 等）
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              includeDefaultRoots: false
              customSkillDirs:
                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').homedir(), '.dasep', 'dsh', 'skills')
                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
```

关键点：

- `includeDefaultRoots: false`：**关掉默认四类根**（含 `~/.agents/skills`）——`.agents` 不再被扫。
- `customSkillDirs` 两个 `!!js` 表达式（运行时求值，非字符串）：
  1. `~/.dasep/dsh/skills`（用户技能目录，已建空目录）；
  2. `@deepseek-ai/dsh-agent-preset/.../skills`（DSH 预设内置技能目录，也纳入扫描）。

**顶层覆盖 base 的全局 skill-filesystem**（`preset-dasep.yml` 末尾，dev-all 生成的 profile 里按 id 覆盖）：

```yaml
- id: skill-filesystem
  name: '@deepseek-ai/dsh-skill-filesystem'
  config:
    includeDefaultRoots: false
    customSkillDirs: []
```

> 原因：base bundle 自带一个**全局** skill-filesystem（默认 `includeDefaultRoots:true` → 也扫
> `~/.agents`）。preset 内那份是独立实例、管不到 base 这份，故顶层按 id 覆盖它为空转，`.agents`
> 彻底不扫；真实技能只由 preset 内的那份提供（`~/.dasep/dsh/skills` + 预设内置）。

---

## 三、装配链（dev-all 生成 profile）

`scripts/dev-all.js` 的 `buildCordisPatch` 输出四块（`~/.dasep/dsh/profiles/dasep/cordis.patch.yml`）：

1. `agent-default-model` 行；
2. 顶层覆盖 `agent-preset-registry`：`default: dasep`（dasep 会话默认用我们的 preset，不再命中 standard）；
3. `insert` 块：active-packages include 行 + DASEP_HOST_PLUGINS（`dasep-models`、`dasep-prompt` 等 host 插件）
   + **`preset-dasep.yml` 原样拼入**（`presetYml.trimEnd() + '\n'`，不再整体加缩进）；
4. 顶层 `skill-filesystem` 覆盖行（见 §二）。

生成后验证过：profile line 10-13 `agent-preset-registry default: dasep`、line 28-32 `- id: preset-dasep`
4 空格缩进正确。

**技能目录总清单**（锁定）：
- `~/.dasep/dsh/skills`（用户技能，DASEP 侧放这里）
- `vendor/deepseek-harness/packages/preset/agent-preset/skills/`（DSH 预设内置）
- **其余一律禁止**（含 `~/.agents/skills`）。

---

## 四、踩坑记录（已修）

1. **`dev-all.js` 是 ESM 无 `__dirname`**：`PRESET_DASEP_FILE` 改为
   `join(dirname(fileURLToPath(import.meta.url)), 'preset-dasep.yml')`。
2. **preset-dasep.yml 初次生成丢顶层 4 空格** → DSH 报
   `YAMLException: bad indentation of a mapping entry (29:15)` → 用 PowerShell 重写保留 4 空格顶层缩进，
   dev-all 拼入逻辑改为原样拼接。

---

## 五、运行 / 验证

```bash
node scripts/dev-all.js --ensure-dsh-env   # 重写 profile（agent-preset-registry default:dasep + preset-dasep + 顶层 skill-filesystem 覆盖）
# 或直接 pnpm dev:all
```

- 确认 profile 含 `agent-preset-registry default: dasep`、`preset-dasep` 段、顶层 `skill-filesystem` 覆盖。
- 重开会话，调用链面板里**不再出现 dingtalk 系技能**；`~/.dasep/dsh/skills` 与预设内置技能正常可见。

---

## 六、相关文档

- DSH profile / overlay / 装配机制：`architecture.zh.md`、`plugin.zh.md`、`dsh-capability.zh.md`
- dev-all 脚本：`scripts/dev-all.js`（见 §三装配链）

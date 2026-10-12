# DASEP 仓库绝对路径动态化（可移植）

> 主题：`dasep-desktop/host/dasep-frontend.patch.yml` 等仓库文件曾写死 `E:/Project/dasep` 绝对路径，
> 用户要求**所有绝对目录都改**。方案：仓库文件用**占位符**，运行时由 `dev-all` / `make-overlay.mjs`
> 按当前项目根动态填充。
> 状态：**已实施（2026-10-11）**。

---

## 一、背景

`dasep-desktop/host/dasep-frontend.patch.yml` 写死了项目绝对路径（host 插件 `file://` URL + `distIndex`），
换机器/换目录即失效。用户要求全部动态化。

## 二、占位符方案

仓库文件不再写死项目路径，用两个占位符：

- `{{DESKTOP_URL}}` —— `file://` 形式（`pathToFileURL(DESKTOP_DIR).href`），用于 host 插件 `name`。
- `{{DESKTOP_PATH}}` —— 正斜杠绝对路径（`DESKTOP_DIR.replace(/\\/g,'/')`），用于 `distIndex`。

### `dasep-desktop/host/dasep-frontend.patch.yml`（仓库版）

```yaml
    - id: dasep-frontend
      name: '{{DESKTOP_URL}}/dasep-desktop/host/dasep-frontend.ts'
      config:
        distIndex: '{{DESKTOP_PATH}}/dasep-desktop/dist/index.html'
    - id: dasep-tools
      name: '{{DESKTOP_URL}}/dasep-desktop/host/dasep-tools.ts'
    # … dasep-workspaces 等同款
```

6 处 host file URL + 1 处 `distIndex` 全部占位符化。

## 三、填充方（两个入口，同一份替换逻辑）

### 1. `scripts/dev-all.js` → `writeRuntimePatch`

port 替换后追加：

```js
.replaceAll('{{DESKTOP_URL}}', pathToFileURL(DESKTOP_DIR).href)
.replaceAll('{{DESKTOP_PATH}}', DESKTOP_DIR.replace(/\\/g, '/'))
```

并校验**残留占位符**：替换完若仍含 `{{` 即报错（防止漏填）。

### 2. `scripts/make-overlay.mjs`（新增）

读仓库 patch → 换 port（默认 18818，可传 argv[2] / 环境变量）→ 填占位符 → 写
`~/.dasep/dsh/runtime/dasep-frontend.patch.yml` → stdout 输出路径。

```bash
node scripts/make-overlay.mjs [port]   # 生成运行时 overlay，路径打到 stdout
```

已运行验证：port 18818 + `file:///E:/Project/dasep/dasep-desktop/host/...` 填充正确。

## 四、其它绝对路径清理

- `dasep-desktop/package.json`：`dsh:setup` / `dsh:host` 的 `DSH_HOME` 由写死路径改为
  `%USERPROFILE%\.dasep\dsh`；`dsh:host` 先跑 `make-overlay.mjs` 再 `--patch` 运行时 overlay。
- `scripts/verify-docscan.ts`：`configDir: 'E:/Project/dasep/config'` → `fileURLToPath(new URL('../config', import.meta.url))`。

验证：两脚本 `node --check` 通过；Grep 确认 `dasep-desktop`、`scripts` 目录已无 `E:/Project/dasep` 残留
（运行时生成的 `~/.dasep/dsh/...` 由脚本填充，非仓库写死）。

---

## 五、相关文档

- host 插件挂载 / overlay：`plugin.zh.md`、`dsh-skill-scanning.zh.md`（§三装配链）
- dev-all 装配：`architecture.zh.md`

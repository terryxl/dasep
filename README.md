# DASEP 本地编译运行调试
> 前置依赖：Node.js >=20.x、pnpm，`npm install -g pnpm`
## 前置说明
- `source/deepseek-harness`：DSH上游内核
- `plugins/`：自定义cordis插件
- `scripts/build-plugins.js`：跨平台插件编译脚本
- `tsconfig.base.json`：项目全局TS基础配置
- `dasep.patch.yml`：DSH patch配置文件
- `saas/`：业务后端
> Windows提示：patch配置遇到相对路径异常，请改用**绝对路径**。
> ⚠️注意：`source/deepseek‑harness`存在lefthook git钩子postinstall报错；安装DSH依赖建议使用 `pnpm install --ignore‑scripts` 跳过钩子脚本。

## 本地编译&调试步骤
### 1. 编译 DSH 上游内核
```bash
cd source/deepseek-harness
pnpm install --ignore-scripts
pnpm run build
```
>【可选校验原生内核，不加载DASEP插件】
```bash
# web网页
pnpm dsh web
# 访问 [http://127.0.0.1:3080](http://127.0.0.1:3080)，验证完成后关闭进程
# 命令行cli（可选）
pnpm dsh cli
```

### 2. 编译自定义插件
> 修改插件源码后**必须重新编译并重启DSH进程；浏览器刷新不会重载node层插件**
> 项目根目录执行：

Mac / Linux
```bash
node ./scripts/build-plugins.js
```
Windows PowerShell / CMD
```powershell
node scripts\build-plugins.js
```
> 根package.json已经封装脚本，也可以统一使用：
```bash
# 编译全部插件
pnpm build:plugins
# 完整构建：DSH内核 + 全部插件
pnpm build
```

### 3. DSH加载插件启动网页调试
Mac / Linux
```bash
cd source/deepseek-harness
pnpm dsh web --patch ../../dasep.patch.yml
```
Windows PowerShell（使用绝对路径）
```powershell
cd source\deepseek-harness
pnpm dsh web --patch C:\your-project-root\DASEP\dasep.patch.yml
```
>浏览器访问：[http://127.0.0.1:3080](http://127.0.0.1:3080)
>CLI终端调试模式（适合排错）
```bash
# Mac / Linux
pnpm dsh cli --patch ../../dasep.patch.yml
# Windows
pnpm dsh cli --patch C:\your-project-root\DASEP\dasep.patch.yml
```

### 4. 启动SAAS业务后端
```bash
cd saas
cp .env.template .env
```
修改`.env`配置数据库、端口、服务通信token，启动saas服务。
>插件配置项：
- `dasep_base_url`：后端地址，例如 `[http://127.0.0.1:8080](http://127.0.0.1:8080)`
- `dasep_service_token`：插件与后端通信token
>配置在DSH网页插件设置界面填写，修改配置后重启DSH生效。

### 5. Tauri桌面客户端【可选，开发后期使用】
>优先web调试插件逻辑，不要一开始调试桌面外壳
```bash
cd desktop
pnpm install
pnpm tauri dev
```

## 常见问题
1. 修改插件代码行为不变：重新build插件，**重启DSH进程，网页刷新无效**
2. Windows插件加载失败：检查patch路径，优先使用绝对路径
3. 插件大量http报错：确认saas后端已启动，核对base_url与service_token
4. 看不到插件日志：查看DSH启动终端窗口
5. 执行pnpm install遇到lefthook报错：进入`source/deepseek‑harness`目录使用 `pnpm install --ignore‑scripts` 跳过postinstall钩子

>补充说明：项目使用根package.json的`workspaces`管理monorepo依赖，不再使用`pnpm‑workspace.yaml`。
>插件编译说明：每个插件目录拥有独立`tsconfig.json`，通过`extends`继承项目根`tsconfig.base.json`公共TS配置。
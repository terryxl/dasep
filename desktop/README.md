# DASE Desktop (Tauri‑Rust外壳)
> Tauri仅仅作为桌面GUI外壳，**业务内核仍然是 deepseek‑harness，不迁移业务逻辑进Rust**

## 架构说明
1. Rust(src‑tauri)：窗口管理、系统托盘、快捷键、自动更新、管控DSH子进程生命周期（启动、停止、异常重启）
2. WebView：访问本地服务 `http://127.0.0.1:3080`，页面完全复用DSH WebUI
3. 开发模式：使用本机node运行source/deepseek‑harness
4. 生产打包模式：使用tauri sidecar，附带预编译dsh可执行文件

## 开发命令
```bash
# 安装依赖
pnpm install
# tauri开发模式
pnpm tauri dev
# 构建安装包
pnpm tauri build
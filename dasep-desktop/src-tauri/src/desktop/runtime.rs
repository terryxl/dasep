//! 随包运行时（P3）—— release 形态下把只读 payload 的位置注入进程环境。
//!
//! 背景：目前实际运行靠 `dev-all.js` 在整仓源码目录起 3 个进程；打出的 exe 里
//! 原先只有主程序本体（`tauri.conf.json#bundle` 没有 resources），模块树、技能、
//! host 插件、runtime.json 全都找不到。P3 用 `bundle.resources` 把它们打进
//! `$RESOURCES/`，本模块在 setup 里把路径告诉 Node 侧。
//!
//! ★ dev 不生效：`$RESOURCES/runtime.json` 不存在时直接返回，绝不改 env、绝不
//!   spawn 任何子进程 —— dev 仍由 dev-all.js 拉起 host / DSH，两边不会抢端口。
//! ★ 只读安装目录：内置 node/python 的 venv **不能**在 Program Files 原地写，
//!   `dasep-runtime-bootstrap` 会按 digest 复制到 `~/.dasep/runtime/` 再用。
//! ★ start_backend 是 gated 的：只有 payload 里真的带了内置 node 与 DSH 入口
//!   才拉起；当前阶段 A 只固化静态资源，条件不满足时保持「由外部启动器拉起」，
//!   不会假装已经能独立运行（干净机验收见 docs/dasep/runtime-dependencies.zh.md §8）。

use std::path::{Path, PathBuf};
use tauri::Manager;

/// 把随包资源位置写进进程环境（仅 release payload 存在时）。
/// 返回是否进入「内置运行时」形态，供日志与后续 start_backend 判定。
pub fn inject_bundled_env(app: &tauri::App) -> bool {
    let Ok(resource_dir) = app.path().resource_dir() else {
        return false;
    };
    let runtime_json = resource_dir.join("runtime.json");
    if !runtime_json.exists() {
        // dev：tauri dev 的 resourceDir 是 target/debug，没有我们打的 payload
        return false;
    }

    // 绝对路径，Node 侧不必再猜 cwd / exe 位置。
    std::env::set_var("DASEP_RESOURCE_DIR", &resource_dir);
    // payload 布局：resources/runtime.json + resources/dependencies/，
    // 故 BUNDLED_RUNTIME 就指向 resourceDir 本身（bootstrap 从它读 runtime.json / 复制 dependencies）。
    std::env::set_var("DASEP_BUNDLED_RUNTIME", &resource_dir);
    // 模块根 / 技能根：host 的 ROOT 解析优先用它，源码树兜底。
    std::env::set_var("DASEP_MODULES_ROOT", resource_dir.join("dasep-modules"));
    std::env::set_var("DASEP_HOST_ROOT", resource_dir.join("host"));
    // release 禁止回落系统解释器（真源 policy.allowSystemFallback=dev-only 的实现前提）。
    std::env::set_var("DASEP_ENV", "production");

    eprintln!(
        "[boot] 随包运行时已注入：resourceDir={}, runtime.json={}",
        resource_dir.display(),
        runtime_json.display()
    );
    true
}

/// 可选的 DSH 拉起（gated）。
///
/// 前置：payload 里必须同时存在内置 node 与 DSH 入口；任一缺失就返回 None，
/// 由外部启动器（安装器 / 服务）负责，绝不静默 spawn 一个跑不起来的进程。
/// 内置 node 路径按 `runtimeExecutableCandidates('node')` 的约定：
/// `dependencies/node/node.exe`（win）/ `dependencies/node/bin/node`（unix）。
pub fn try_start_backend(resource_dir: &Path) -> Option<std::process::Child> {
    let node = bundled_node(resource_dir);
    let dsh_entry = resource_dir.join("dsh").join("bin").join("dsh.mjs");
    if !node.exists() || !dsh_entry.exists() {
        eprintln!(
            "[boot] 内置 DSH 运行时未随包（node={} entry={}），跳过 start_backend",
            node.display(),
            dsh_entry.display()
        );
        return None;
    }
    let home = dsh_home();
    std::process::Command::new(&node)
        .arg(&dsh_entry)
        .arg("--profile")
        .arg("dasep")
        .env("DSH_HOME", &home)
        .env("DASEP_RESOURCE_DIR", resource_dir)
        .current_dir(resource_dir)
        .spawn()
        .map_err(|e| eprintln!("[boot] start_backend 失败：{e}"))
        .ok()
}

#[cfg(target_os = "windows")]
fn bundled_node(resource_dir: &Path) -> PathBuf {
    resource_dir.join("dependencies").join("node").join("node.exe")
}

#[cfg(not(target_os = "windows"))]
fn bundled_node(resource_dir: &Path) -> PathBuf {
    resource_dir.join("dependencies").join("node").join("bin").join("node")
}

fn dsh_home() -> PathBuf {
    if let Ok(v) = std::env::var("DSH_HOME") {
        return PathBuf::from(v);
    }
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(base).join(".dasep").join("dsh")
}

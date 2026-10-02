use tauri::Manager;
use std::process::{Child, Command};

enum BackendSource {
    Dev,
    Release
}

/// DSH 数据统一目录：`~/.dasep/dsh`（与 dasep 自身数据同根 `.dasep`，子目录隔离）。
/// DeepSeek Harness 的数据根由 `$DSH_HOME` 环境变量决定（见 DSH `packages/util/home-paths`
/// 的 `resolveDshHome`：`$DSH_HOME`（非空白）> `~/.dsh`），这里在拉起 DSH 前注入，DSH 全部
/// 用户数据（profiles / credentials.yaml / cache / …）即落到 `~/.dasep/dsh`，不碰 DSH 源码。
fn dsh_home_path() -> String {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    home.join(".dasep").join("dsh").to_string_lossy().into_owned()
}

fn start_backend(app_handle: tauri::AppHandle) -> Child {
    let dsh_home = dsh_home_path();
    // 判断编译环境，区分开发/生产
    #[cfg(debug_assertions)]
    {
        // dev模式：调用本机node，路径向上定位到项目根目录 source/deepseek-harness
        let root = std::env::current_dir().unwrap();
        let mut p = Command::new("node");
        p.arg("./source/deepseek-harness/dist/cli.js")
            .arg("web")
            .env("DSH_HOME", &dsh_home)
            .current_dir(root.parent().unwrap());
        p.spawn().unwrap()
    }
    #[cfg(not(debug_assertions))]
    {
        // release 使用sidecar
        let sidecar_path = app_handle.sidecar("dsh").unwrap();
        Command::new(sidecar_path)
            .arg("web")
            .env("DSH_HOME", &dsh_home)
            .spawn()
            .unwrap()
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // 启动DSH后端子进程
            let _child = start_backend(app.handle().clone());
            Ok(())
        })
        .on_exit(|_app|{
            // todo: kill dsh子进程，防止残留
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

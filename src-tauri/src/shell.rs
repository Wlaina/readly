//! iPhone 上的“Readly 测试版”外壳（cargo feature `shell`，正式版不含这个文件）。
//!
//! 外壳只打包一个连接页（dev-shell/index.html），真正的界面从电脑上的预览服务（npm run dev:phone）加载，
//! 改完前端不用重新打包。Tauri 默认不让外部网页调用应用自己的命令，所以启动时把记住的电脑地址
//! 登记成 frontendDist，它就算“自家页面”；换地址要重开一次应用才生效。
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::utils::config::{FrontendDist, WebviewUrl};
use tauri::Url;

#[cfg(any(windows, target_os = "android"))]
const LAUNCHER: &str = "http://tauri.localhost/";
#[cfg(not(any(windows, target_os = "android")))]
const LAUNCHER: &str = "tauri://localhost/";

#[derive(Clone, Serialize, Deserialize)]
pub struct Target {
    /// 形如 http://192.168.1.5:1420/
    url: String,
    /// 电脑端显示的配对码
    code: String,
}

/// 启动时登记好的地址（只有它能调用应用的命令）
pub struct Active(Option<Target>);

/// 此时应用还没建好，拿不到 Tauri 的路径接口，自己拼：iOS 的 HOME 就是应用沙盒的根目录
fn store_path() -> Option<PathBuf> {
    let (key, sub) = if cfg!(windows) { ("APPDATA", "") } else { ("HOME", "Library/Application Support") };
    Some(PathBuf::from(std::env::var_os(key)?).join(sub).join("com.readly.reader.dev").join("shell.json"))
}

fn load() -> Option<Target> {
    let t: Target = serde_json::from_slice(&std::fs::read(store_path()?).ok()?).ok()?;
    parse(&t.url).ok()?;
    Some(t)
}

/// 只接受 http 地址，去掉路径和参数
fn parse(url: &str) -> Result<Url, String> {
    let mut u = Url::parse(url).map_err(|_| "地址不对".to_string())?;
    if u.scheme() != "http" || u.host().is_none() {
        return Err("地址不对".into());
    }
    u.set_path("/");
    u.set_query(None);
    u.set_fragment(None);
    Ok(u)
}

/// 在创建应用之前调用：窗口先开连接页，并把记住的地址登记为自家页面
pub fn prepare(ctx: &mut tauri::Context) -> Active {
    let target = load();
    let config = ctx.config_mut();
    let launcher = Url::parse(LAUNCHER).expect("launcher url");
    for w in &mut config.app.windows {
        w.url = WebviewUrl::CustomProtocol(launcher.clone());
    }
    if let Some(url) = target.as_ref().and_then(|t| parse(&t.url).ok()) {
        config.build.frontend_dist = Some(FrontendDist::Url(url));
    }
    Active(target)
}

#[tauri::command]
pub fn shell_target(active: tauri::State<'_, Active>) -> Option<Target> {
    active.0.clone()
}

/// 电脑那边开着吗、配对码对不对。用原生网络请求，第一次会弹出“查找本地网络设备”的授权
#[tauri::command]
pub async fn shell_probe(url: String, code: String) -> Result<(), String> {
    let mut u = parse(&url)?;
    u.set_path("/__readly");
    u.query_pairs_mut().append_pair("k", &code);
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(8))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    let r = client.get(u).send().await.map_err(|_| "连不上电脑".to_string())?;
    match r.status().as_u16() {
        200 if r.text().await.unwrap_or_default().trim() == "readly" => Ok(()),
        403 => Err("配对码不对".into()),
        429 => Err("输错太多次了，请在电脑上重开预览".into()),
        _ => Err("这个地址不是 Readly 的预览".into()),
    }
}

#[tauri::command]
pub fn shell_save(url: String, code: String) -> Result<(), String> {
    let t = Target { url: parse(&url)?.to_string(), code };
    let path = store_path().ok_or("找不到保存位置")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, serde_json::to_vec(&t).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

/// 换了地址要重开才生效；iOS 不能自己重启，只能先退出
#[tauri::command]
pub fn shell_exit() {
    std::process::exit(0)
}

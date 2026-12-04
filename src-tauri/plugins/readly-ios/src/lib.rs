//! Readly 的 iOS 原生功能（Swift 实现在 ios/Sources）。
//! 前端统一通过 `plugin:readly-ios|call` 调用：{ method, args } 转交给 Swift 里同名的方法。
//! 其他平台也会编译这个插件（只为生成权限），调用时直接返回 unsupported。

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_readly_ios);

#[cfg(target_os = "ios")]
struct Native<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "ios")]
#[tauri::command]
async fn call<R: Runtime>(
    app: tauri::AppHandle<R>,
    method: String,
    args: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    use tauri::Manager;
    let native = app.state::<Native<R>>();
    let args = args.unwrap_or_else(|| serde_json::Value::Object(Default::default()));
    native
        .0
        .run_mobile_plugin_async::<serde_json::Value>(&method, args)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
async fn call(method: String, args: Option<serde_json::Value>) -> Result<serde_json::Value, String> {
    let _ = (method, args);
    Err("unsupported".into())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("readly-ios")
        .invoke_handler(tauri::generate_handler![call])
        .setup(|_app, _api| {
            #[cfg(target_os = "ios")]
            {
                use tauri::Manager;
                let handle = _api.register_ios_plugin(init_plugin_readly_ios)?;
                _app.manage(Native(handle));
            }
            Ok(())
        })
        .build()
}

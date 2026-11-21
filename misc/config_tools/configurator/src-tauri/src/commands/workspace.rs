use tauri::WebviewWindow;

#[tauri::command]
pub fn get_home() -> Result<String, ()> {
    match dirs::home_dir() {
        None => Ok(String::new()),
        Some(path) => Ok(path.to_string_lossy().into_owned()),
    }
}

#[tauri::command]
pub fn open_devtools(window: WebviewWindow) {
    // Web Inspector is only compiled into debug builds. Keep the IPC command
    // registered in release so the frontend contract stays stable, but make it
    // a no-op instead of exposing a production debugging surface.
    #[cfg(debug_assertions)]
    window.open_devtools();
    #[cfg(not(debug_assertions))]
    let _ = window;
}

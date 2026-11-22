#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

mod commands;
mod config;
mod error;
mod fsutil;
mod scopes;
mod state;

struct StderrLogger;

impl log::Log for StderrLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::Level::Info
    }

    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            eprintln!("[{}] {}", record.level(), record.args());
        }
    }

    fn flush(&self) {}
}

static LOGGER: StderrLogger = StderrLogger;

#[cfg(feature = "e2e")]
fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state::AppState::new())
        .invoke_handler(tauri::generate_handler![
            commands::history::get_history,
            commands::history::add_history,
            commands::history::force_reset,
            commands::workspace::pick_workspace,
            commands::workspace::approve_workspace,
            commands::workspace::open_workspace,
            commands::workspace::pick_import_file,
            commands::workspace::e2e_set_dialog_response,
            commands::workspace::e2e_dialog_open_count,
            commands::workspace::e2e_grant_workspace,
            commands::workspace::e2e_grant_file,
            commands::workspace::get_home,
            commands::fs::acrn_read,
            commands::fs::acrn_write,
            commands::fs::acrn_read_dir,
            commands::fs::acrn_remove_file,
            commands::workspace::open_devtools
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(not(feature = "e2e"))]
fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state::AppState::new())
        .invoke_handler(tauri::generate_handler![
            commands::history::get_history,
            commands::history::add_history,
            commands::history::force_reset,
            commands::workspace::pick_workspace,
            commands::workspace::approve_workspace,
            commands::workspace::open_workspace,
            commands::workspace::pick_import_file,
            commands::workspace::get_home,
            commands::fs::acrn_read,
            commands::fs::acrn_write,
            commands::fs::acrn_read_dir,
            commands::fs::acrn_remove_file,
            commands::workspace::open_devtools
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn main() {
    // Without a logger the damaged-config diagnostics in config.rs are lost.
    let _ = log::set_logger(&LOGGER).map(|()| log::set_max_level(log::LevelFilter::Info));
    run();
}

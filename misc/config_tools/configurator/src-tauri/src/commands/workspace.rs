// SPDX-License-Identifier: BSD-3-Clause

use std::fs;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use crate::config::HistoryType;
use crate::error::{CommandError, CommandResult};
use crate::scopes::{is_root_path, paths_equal, resolve_workspace_path};
use crate::state::AppState;

#[cfg(feature = "e2e")]
pub(crate) fn e2e_enabled() -> bool {
    std::env::var("ACRN_CONFIGURATOR_E2E").as_deref() == Ok("1")
}

fn remember_working_folder(state: &AppState, canonical: &Path) {
    if let Ok(mut config) = state.config.lock() {
        config.add_history(HistoryType::WorkingFolder, canonical);
        let _ = config.save_config();
    }
}

fn canonical_directory(path: &str) -> CommandResult<PathBuf> {
    let canonical = fs::canonicalize(path)?;
    if !canonical.is_dir() {
        return Err(CommandError::NotADirectory(
            "The selected path is not a directory.".to_string(),
        ));
    }
    reject_root(&canonical)?;
    Ok(canonical)
}

fn reject_root(canonical: &Path) -> CommandResult<()> {
    if is_root_path(canonical) {
        return Err(CommandError::InvalidPath(
            "Choose a folder below the filesystem root.".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn history_has_workspace(state: &AppState, canonical: &Path) -> bool {
    let Ok(config) = state.config.lock() else {
        return false;
    };
    config
        .get_history(HistoryType::WorkingFolder)
        .iter()
        .any(|entry| {
            fs::canonicalize(entry)
                .map(|path| paths_equal(&path, canonical))
                .unwrap_or(false)
        })
}

pub fn history_allows_file(state: &AppState, canonical: &Path) -> bool {
    let Ok(config) = state.config.lock() else {
        return false;
    };
    config
        .get_history(HistoryType::Board)
        .iter()
        .chain(config.get_history(HistoryType::Scenario).iter())
        .any(|entry| {
            fs::canonicalize(entry)
                .map(|path| paths_equal(&path, canonical))
                .unwrap_or(false)
        })
}

/// Pick a working folder with the native dialog and grant read/write access to
/// its direct children.
#[tauri::command]
pub fn pick_workspace(app: AppHandle, state: State<'_, AppState>) -> CommandResult<Option<String>> {
    #[cfg(feature = "e2e")]
    let picked = if e2e_enabled() {
        let _ = &app;
        let mut dialog = state.e2e_dialog.lock()?;
        dialog.opens += 1;
        dialog.open.clone()
    } else {
        app.dialog()
            .file()
            .blocking_pick_folder()
            .and_then(|path| path.into_path().ok())
            .map(|path| path.to_string_lossy().into_owned())
    };
    #[cfg(not(feature = "e2e"))]
    let picked = app
        .dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|path| path.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned());
    let Some(path) = picked else {
        return Ok(None);
    };
    let canonical = canonical_directory(&path)?;
    state.fs_scopes.lock()?.grant_workspace(canonical.clone());
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

/// Approve a typed or default working folder. The native confirmation dialog is
/// the trust anchor; the path may be anywhere on the filesystem.
#[tauri::command]
pub fn approve_workspace(
    app: AppHandle,
    path: String,
    state: State<'_, AppState>,
) -> CommandResult<String> {
    let resolved = resolve_workspace_path(Path::new(&path))?;
    #[cfg(feature = "e2e")]
    let approved = if e2e_enabled() {
        let _ = &app;
        state.e2e_dialog.lock()?.confirm
    } else {
        app.dialog()
            .message(format!(
                "Allow ACRN Configurator to read and write configuration files\n\
                 directly inside this folder?\n\n{}",
                resolved.display()
            ))
            .title("Use This Folder")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Use This Folder".to_string(),
                "Cancel".to_string(),
            ))
            .blocking_show()
    };
    #[cfg(not(feature = "e2e"))]
    let approved = app
        .dialog()
        .message(format!(
            "Allow ACRN Configurator to read and write configuration files\n\
             directly inside this folder?\n\n{}",
            resolved.display()
        ))
        .title("Use This Folder")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Use This Folder".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if !approved {
        return Err(CommandError::NotApproved(
            "The working folder was not approved.".to_string(),
        ));
    }

    let canonical = grant_approved_workspace(&state, &resolved)?;
    Ok(canonical.to_string_lossy().into_owned())
}

/// Create and grant the folder the user approved in the confirmation dialog.
/// `resolved` is the canonical path the dialog showed; grant nothing if the
/// folder now resolves anywhere else, for example because a component was
/// replaced by a link while the dialog was open.
fn grant_approved_workspace(state: &AppState, resolved: &Path) -> CommandResult<PathBuf> {
    fs::create_dir_all(resolved)?;
    let canonical = fs::canonicalize(resolved)?;
    if !canonical.is_dir() {
        return Err(CommandError::NotADirectory(
            "The selected path is not a directory.".to_string(),
        ));
    }
    if !paths_equal(&canonical, resolved) {
        return Err(CommandError::InvalidPath(
            "The working folder changed while it was being approved.".to_string(),
        ));
    }
    reject_root(&canonical)?;
    state.fs_scopes.lock()?.grant_workspace(canonical.clone());
    remember_working_folder(state, &canonical);
    Ok(canonical)
}

/// Grant a working folder that is already present in the Rust-owned history.
#[tauri::command]
pub fn open_workspace(path: String, state: State<'_, AppState>) -> CommandResult<()> {
    let canonical = canonical_directory(&path)?;
    let mut scopes = state.fs_scopes.lock()?;
    if scopes.has_workspace(&canonical) {
        return Ok(());
    }
    if !history_has_workspace(&state, &canonical) {
        return Err(CommandError::OutsideWorkspace(
            "The folder is not in the Configurator's recent folders.".to_string(),
        ));
    }
    scopes.grant_workspace(canonical);
    Ok(())
}

/// Pick an external file (board or scenario) with the native dialog and grant
/// read-only access to exactly that file.
#[tauri::command]
pub fn pick_import_file(
    app: AppHandle,
    state: State<'_, AppState>,
    title: Option<String>,
    extensions: Option<Vec<String>>,
) -> CommandResult<Option<String>> {
    #[cfg(feature = "e2e")]
    let picked = if e2e_enabled() {
        let _ = &app;
        let _ = &title;
        let _ = &extensions;
        let mut dialog = state.e2e_dialog.lock()?;
        dialog.opens += 1;
        dialog.open.clone()
    } else {
        let extensions = extensions.unwrap_or_else(|| vec!["xml".to_string()]);
        let mut builder = app.dialog().file();
        if let Some(title) = title {
            builder = builder.set_title(title);
        }
        let extension_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        builder = builder.add_filter("Configurator files", &extension_refs);
        builder
            .blocking_pick_file()
            .and_then(|path| path.into_path().ok())
            .map(|path| path.to_string_lossy().into_owned())
    };
    #[cfg(not(feature = "e2e"))]
    let picked = {
        let extensions = extensions.unwrap_or_else(|| vec!["xml".to_string()]);
        let mut builder = app.dialog().file();
        if let Some(title) = title {
            builder = builder.set_title(title);
        }
        let extension_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        builder = builder.add_filter("Configurator files", &extension_refs);
        builder
            .blocking_pick_file()
            .and_then(|path| path.into_path().ok())
            .map(|path| path.to_string_lossy().into_owned())
    };
    let Some(path) = picked else {
        return Ok(None);
    };
    let canonical = fs::canonicalize(&path)?;
    if !canonical.is_file() {
        return Err(CommandError::NotAFile(
            "The selected path is not a file.".to_string(),
        ));
    }
    state.fs_scopes.lock()?.grant_file(canonical.clone());
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

/// Test hook used by the WebDriver suite. It is inert unless the application
/// was started with ACRN_CONFIGURATOR_E2E=1.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_set_dialog_response(
    open: Option<String>,
    confirm: bool,
    state: State<'_, AppState>,
) -> CommandResult<()> {
    if !e2e_enabled() {
        return Err(CommandError::E2eDisabled(
            "E2E grants are disabled.".to_string(),
        ));
    }
    let mut dialog = state.e2e_dialog.lock()?;
    dialog.open = open;
    dialog.confirm = confirm;
    Ok(())
}

/// Test hook used by the WebDriver suite to observe picker invocations.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_dialog_open_count(state: State<'_, AppState>) -> CommandResult<u64> {
    if !e2e_enabled() {
        return Err(CommandError::E2eDisabled(
            "E2E grants are disabled.".to_string(),
        ));
    }
    Ok(state.e2e_dialog.lock()?.opens)
}

/// Test hook used by the WebDriver suite. It is inert unless the application
/// was started with ACRN_CONFIGURATOR_E2E=1.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_grant_workspace(path: String, state: State<'_, AppState>) -> CommandResult<String> {
    if !e2e_enabled() {
        return Err(CommandError::E2eDisabled(
            "E2E grants are disabled.".to_string(),
        ));
    }
    let resolved = resolve_workspace_path(Path::new(&path))?;
    fs::create_dir_all(&resolved)?;
    let canonical = fs::canonicalize(&resolved)?;
    state.fs_scopes.lock()?.grant_workspace(canonical.clone());
    remember_working_folder(&state, &canonical);
    Ok(canonical.to_string_lossy().into_owned())
}

/// Test hook used by the WebDriver suite. It is inert unless the application
/// was started with ACRN_CONFIGURATOR_E2E=1.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_grant_file(path: String, state: State<'_, AppState>) -> CommandResult<String> {
    if !e2e_enabled() {
        return Err(CommandError::E2eDisabled(
            "E2E grants are disabled.".to_string(),
        ));
    }
    let canonical = fs::canonicalize(&path)?;
    if !canonical.is_file() {
        return Err(CommandError::NotAFile(
            "The selected path is not a file.".to_string(),
        ));
    }
    state.fs_scopes.lock()?.grant_file(canonical.clone());
    Ok(canonical.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn get_home() -> CommandResult<String> {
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

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    use super::*;
    use crate::config::UserConfig;
    use crate::scopes::FsScopes;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_directory(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "acrn-workspace-{}-{}-{}",
            name,
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        fs::canonicalize(path).unwrap()
    }

    fn test_state(directory: &Path) -> AppState {
        let config_path = directory.join("config.json");
        fs::write(&config_path, "{}").unwrap();
        AppState {
            config: Mutex::new(UserConfig::init(config_path)),
            fs_scopes: Mutex::new(FsScopes::default()),
            #[cfg(feature = "e2e")]
            e2e_dialog: Mutex::new(crate::state::E2eDialogState::default()),
        }
    }

    fn root() -> &'static str {
        if cfg!(windows) {
            "C:\\"
        } else {
            "/"
        }
    }

    #[test]
    fn existing_workspaces_cannot_be_the_filesystem_root() {
        assert_eq!(
            canonical_directory(root()).unwrap_err(),
            CommandError::InvalidPath("Choose a folder below the filesystem root.".to_string())
        );
    }

    #[test]
    fn approval_grants_and_records_the_new_folder() {
        let directory = temp_directory("approve");
        let state = test_state(&directory);
        let folder = directory.join("work");

        let granted = grant_approved_workspace(&state, &folder).unwrap();

        assert_eq!(granted, folder);
        assert!(folder.is_dir());
        assert!(state.fs_scopes.lock().unwrap().has_workspace(&folder));
        assert!(history_has_workspace(&state, &folder));
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn approval_does_not_follow_a_folder_replaced_by_a_link() {
        // The dialog showed `work`, which did not exist yet. Before the user
        // approved it, someone else created `work` as a link to another folder.
        let directory = temp_directory("approve-link");
        let state = test_state(&directory);
        let elsewhere = directory.join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        let shown = directory.join("work");
        std::os::unix::fs::symlink(&elsewhere, &shown).unwrap();

        assert_eq!(
            grant_approved_workspace(&state, &shown).unwrap_err(),
            CommandError::InvalidPath(
                "The working folder changed while it was being approved.".to_string()
            )
        );
        let scopes = state.fs_scopes.lock().unwrap();
        assert!(!scopes.has_workspace(&elsewhere));
        assert!(!scopes.has_workspace(&shown));
        drop(scopes);
        assert!(!history_has_workspace(&state, &elsewhere));
        fs::remove_dir_all(directory).unwrap();
    }
}

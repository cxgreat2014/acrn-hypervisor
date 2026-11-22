use std::fs::{self, File};
use std::io::prelude::*;
use std::path::PathBuf;

use tauri::State;

use crate::commands::workspace::history_allows_file;
use crate::error::CommandResult;
use crate::fsutil::{self, DirEntry};
use crate::state::AppState;

#[tauri::command]
pub fn acrn_read(file_path: &str, state: State<'_, AppState>) -> CommandResult<String> {
    let (canonical, allowed) = {
        let scopes = state.fs_scopes.lock().map_err(|e| e.to_string())?;
        let canonical = scopes.resolve_read_file(PathBuf::from(file_path).as_path())?;
        let allowed = scopes.can_read(&canonical);
        (canonical, allowed)
    };
    if !allowed && !history_allows_file(&state, &canonical) {
        return Err("Refusing to read a file outside the approved scopes.".to_string());
    }

    let mut file = File::open(&canonical).map_err(|e| e.to_string())?;
    let mut contents = String::new();
    file.read_to_string(&mut contents)
        .map_err(|e| e.to_string())?;
    Ok(contents)
}

#[tauri::command]
pub fn acrn_write(
    file_path: &str,
    contents: &str,
    state: State<'_, AppState>,
) -> CommandResult<()> {
    let target = state
        .fs_scopes
        .lock()
        .map_err(|e| e.to_string())?
        .resolve_write_target(PathBuf::from(file_path).as_path())?;
    fsutil::write_file(&target, contents)
}

#[tauri::command]
pub fn acrn_read_dir(path: &str, state: State<'_, AppState>) -> CommandResult<Vec<DirEntry>> {
    let canonical = state
        .fs_scopes
        .lock()
        .map_err(|e| e.to_string())?
        .resolve_read_dir(PathBuf::from(path).as_path())?;
    fsutil::read_dir(&canonical, false).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn acrn_remove_file(path: &str, state: State<'_, AppState>) -> CommandResult<()> {
    let target = state
        .fs_scopes
        .lock()
        .map_err(|e| e.to_string())?
        .resolve_write_target(PathBuf::from(path).as_path())?;
    fs::remove_file(&target).map_err(|e| e.to_string())
}

// SPDX-License-Identifier: BSD-3-Clause

use std::fs;
use std::path::Path;

use tauri::State;

use crate::commands::workspace::{history_allows_file, history_has_workspace};
use crate::config::HistoryType;
use crate::error::{CommandError, CommandResult};
use crate::state::AppState;

#[tauri::command]
pub fn get_history(history_type: HistoryType, state: State<'_, AppState>) -> CommandResult<String> {
    let config = state.config.lock()?;
    let history = config.get_history(history_type);
    // Filter out empty strings and history paths that no longer exist.
    let clean_history: Vec<&String> = match history_type {
        HistoryType::WorkingFolder => history
            .iter()
            .filter(|s| !s.is_empty())
            .filter(|s| Path::new(s).is_dir())
            .collect(),
        _ => history
            .iter()
            .filter(|s| !s.is_empty())
            .filter(|s| Path::new(s).is_file())
            .collect(),
    };

    let history_json_text =
        serde_json::to_string(&clean_history).unwrap_or_else(|_| String::from("[]"));
    Ok(history_json_text)
}

fn record_history(
    state: &AppState,
    history_type: HistoryType,
    history_path: &Path,
) -> CommandResult<()> {
    // Keep the complete read-modify-write sequence under one lock.
    let mut config = state.config.lock()?;
    config.add_history(history_type, history_path);
    config.save_config()
}

/// Record a path the session may already use. History grants access in later
/// sessions (acrn_read and open_workspace consult it), so a string from the
/// webview must not become an entry unless the path is already granted in
/// this session or already in the history. The canonical path is recorded.
fn add_history_entry(
    state: &AppState,
    history_type: HistoryType,
    history_path: &str,
) -> CommandResult<()> {
    let path_buf = Path::new(history_path);
    if !(path_buf.is_dir() || path_buf.is_file()) {
        return Err(CommandError::InvalidPath(
            "Not a validate dir or file path.".to_string(),
        ));
    }
    let canonical = fs::canonicalize(path_buf)?;
    let allowed = match history_type {
        HistoryType::WorkingFolder => {
            if !canonical.is_dir() {
                return Err(CommandError::NotADirectory(
                    "The selected path is not a directory.".to_string(),
                ));
            }
            let granted = state.fs_scopes.lock()?.has_workspace(&canonical);
            granted || history_has_workspace(state, &canonical)
        }
        HistoryType::Board | HistoryType::Scenario => {
            if !canonical.is_file() {
                return Err(CommandError::NotAFile(
                    "The path is not a file.".to_string(),
                ));
            }
            let granted = state.fs_scopes.lock()?.can_read(&canonical);
            granted || history_allows_file(state, &canonical)
        }
    };
    if !allowed {
        return Err(CommandError::OutsideWorkspace(
            "Refusing to record a path outside the approved scopes.".to_string(),
        ));
    }
    record_history(state, history_type, &canonical)
}

#[tauri::command]
pub fn add_history(
    history_type: HistoryType,
    history_path: String,
    state: State<'_, AppState>,
) -> CommandResult<()> {
    add_history_entry(&state, history_type, &history_path)
}

#[cfg(feature = "e2e")]
fn reset_history(state: &AppState) -> CommandResult<()> {
    if !crate::commands::workspace::e2e_enabled() {
        return Err(CommandError::E2eDisabled(
            "E2E grants are disabled.".to_string(),
        ));
    }
    let mut config = state.config.lock()?;
    config.force_reset()
}

/// Test hook used by the WebDriver suite to start from an empty history. It is
/// inert unless the application was started with ACRN_CONFIGURATOR_E2E=1.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn force_reset(state: State<'_, AppState>) -> CommandResult<()> {
    reset_history(&state)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;

    use super::*;
    use crate::config::UserConfig;
    use crate::fsutil::display_path;

    static TEST_DIRECTORY_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn test_directory(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "acrn-configurator-{}-{}-{}",
            name,
            std::process::id(),
            TEST_DIRECTORY_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn concurrent_history_writes_do_not_lose_entries() {
        const THREADS: usize = 4;
        const WRITES_PER_THREAD: usize = 8;

        let directory = test_directory("concurrent-history");
        let config_path = directory.join("config.json");
        fs::write(&config_path, "{}").unwrap();
        let state = Arc::new(AppState {
            config: Mutex::new(UserConfig::init(config_path)),
            fs_scopes: Mutex::new(crate::scopes::FsScopes::default()),
            #[cfg(feature = "e2e")]
            e2e_dialog: Mutex::new(crate::state::E2eDialogState::default()),
        });

        let handles: Vec<_> = (0..THREADS)
            .map(|thread_id| {
                let state = Arc::clone(&state);
                thread::spawn(move || {
                    for write_id in 0..WRITES_PER_THREAD {
                        let path = PathBuf::from(format!("scenario-{thread_id}-{write_id}.xml"));
                        record_history(&state, HistoryType::Scenario, &path).unwrap();
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }

        let config = state.config.lock().unwrap();
        let history = config.get_history(HistoryType::Scenario);
        assert_eq!(history.len(), THREADS * WRITES_PER_THREAD);
        for thread_id in 0..THREADS {
            for write_id in 0..WRITES_PER_THREAD {
                assert!(history.contains(&format!("scenario-{thread_id}-{write_id}.xml")));
            }
        }
        drop(config);
        fs::remove_dir_all(directory).unwrap();
    }

    fn test_state(directory: &Path) -> AppState {
        let config_path = directory.join("config.json");
        fs::write(&config_path, "{}").unwrap();
        AppState {
            config: Mutex::new(UserConfig::init(config_path)),
            fs_scopes: Mutex::new(crate::scopes::FsScopes::default()),
            #[cfg(feature = "e2e")]
            e2e_dialog: Mutex::new(crate::state::E2eDialogState::default()),
        }
    }

    #[cfg(feature = "e2e")]
    #[test]
    fn force_reset_is_inert_outside_e2e_runs() {
        if std::env::var("ACRN_CONFIGURATOR_E2E").as_deref() == Ok("1") {
            return;
        }
        let directory = fs::canonicalize(test_directory("force-reset")).unwrap();
        let state = test_state(&directory);
        state
            .config
            .lock()
            .unwrap()
            .add_history(HistoryType::WorkingFolder, &directory);

        assert_eq!(
            reset_history(&state).unwrap_err(),
            CommandError::E2eDisabled("E2E grants are disabled.".to_string())
        );
        assert_eq!(
            state
                .config
                .lock()
                .unwrap()
                .get_history(HistoryType::WorkingFolder)
                .len(),
            1
        );
        fs::remove_dir_all(directory).unwrap();
    }

    fn outside_workspace() -> CommandError {
        CommandError::OutsideWorkspace(
            "Refusing to record a path outside the approved scopes.".to_string(),
        )
    }

    #[test]
    fn history_does_not_grant_files_outside_the_scopes() {
        let directory = fs::canonicalize(test_directory("history-file-grant")).unwrap();
        let secret = directory.join("id_rsa");
        fs::write(&secret, "secret").unwrap();
        let state = test_state(&directory);
        let secret_path = secret.to_string_lossy().into_owned();

        for history_type in [HistoryType::Board, HistoryType::Scenario] {
            assert_eq!(
                add_history_entry(&state, history_type, &secret_path).unwrap_err(),
                outside_workspace()
            );
        }
        assert!(!history_allows_file(&state, &secret));
        assert!(state
            .config
            .lock()
            .unwrap()
            .get_history(HistoryType::Board)
            .is_empty());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_does_not_grant_unapproved_working_folders() {
        let directory = fs::canonicalize(test_directory("history-folder-grant")).unwrap();
        let folder = directory.join("work");
        fs::create_dir(&folder).unwrap();
        let state = test_state(&directory);

        assert_eq!(
            add_history_entry(
                &state,
                HistoryType::WorkingFolder,
                &folder.to_string_lossy()
            )
            .unwrap_err(),
            outside_workspace()
        );
        assert!(!history_has_workspace(&state, &folder));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_records_granted_paths_canonically() {
        let directory = fs::canonicalize(test_directory("history-granted")).unwrap();
        let workspace = directory.join("work");
        fs::create_dir(&workspace).unwrap();
        let scenario = workspace.join("scenario.xml");
        fs::write(&scenario, "<acrn-config/>").unwrap();
        let state = test_state(&directory);
        state
            .fs_scopes
            .lock()
            .unwrap()
            .grant_workspace(workspace.clone());
        let separator = std::path::MAIN_SEPARATOR;

        let indirect = workspace.join(".").join("scenario.xml");
        add_history_entry(&state, HistoryType::Scenario, &indirect.to_string_lossy()).unwrap();
        let folder = format!("{}{separator}", workspace.to_string_lossy());
        add_history_entry(&state, HistoryType::WorkingFolder, &folder).unwrap();

        // The history keeps the canonical path as the user reads it.
        let config = state.config.lock().unwrap();
        assert_eq!(
            config.get_history(HistoryType::Scenario),
            &[display_path(&scenario)]
        );
        assert_eq!(
            config.get_history(HistoryType::WorkingFolder),
            &[format!("{}{separator}", display_path(&workspace))]
        );
        drop(config);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_entries_can_be_recorded_again_without_a_session_grant() {
        // A recent Board or folder from an earlier session is readable through
        // the history alone; selecting it again must still move it to the top.
        let directory = fs::canonicalize(test_directory("history-again")).unwrap();
        let board = directory.join("nuc11.board.xml");
        fs::write(&board, "<acrn-config/>").unwrap();
        let state = test_state(&directory);
        state
            .config
            .lock()
            .unwrap()
            .add_history(HistoryType::Board, &board);
        state
            .config
            .lock()
            .unwrap()
            .add_history(HistoryType::WorkingFolder, &directory);

        add_history_entry(&state, HistoryType::Board, &board.to_string_lossy()).unwrap();
        add_history_entry(
            &state,
            HistoryType::WorkingFolder,
            &directory.to_string_lossy(),
        )
        .unwrap();
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_types_must_match_the_kind_of_path() {
        let directory = fs::canonicalize(test_directory("history-kind")).unwrap();
        let scenario = directory.join("scenario.xml");
        fs::write(&scenario, "<acrn-config/>").unwrap();
        let state = test_state(&directory);
        state
            .fs_scopes
            .lock()
            .unwrap()
            .grant_workspace(directory.clone());

        assert_eq!(
            add_history_entry(
                &state,
                HistoryType::WorkingFolder,
                &scenario.to_string_lossy()
            )
            .unwrap_err(),
            CommandError::NotADirectory("The selected path is not a directory.".to_string())
        );
        assert_eq!(
            add_history_entry(&state, HistoryType::Board, &directory.to_string_lossy())
                .unwrap_err(),
            CommandError::NotAFile("The path is not a file.".to_string())
        );
        fs::remove_dir_all(directory).unwrap();
    }
}

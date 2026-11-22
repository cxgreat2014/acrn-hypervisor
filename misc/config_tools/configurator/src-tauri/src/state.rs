use std::sync::Mutex;

use crate::config::UserConfig;
use crate::scopes::FsScopes;

#[derive(Debug, Default)]
pub struct E2eDialogState {
    pub open: Option<String>,
    pub confirm: bool,
    pub opens: u64,
}

#[derive(Debug)]
pub struct AppState {
    pub config: Mutex<UserConfig>,
    pub fs_scopes: Mutex<FsScopes>,
    pub e2e_dialog: Mutex<E2eDialogState>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            config: Mutex::new(UserConfig::new()),
            fs_scopes: Mutex::new(FsScopes::default()),
            e2e_dialog: Mutex::new(E2eDialogState::default()),
        }
    }
}

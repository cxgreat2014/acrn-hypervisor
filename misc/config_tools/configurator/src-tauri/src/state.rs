// SPDX-License-Identifier: BSD-3-Clause

use std::sync::Mutex;

use crate::config::UserConfig;
use crate::scopes::FsScopes;

#[cfg(feature = "e2e")]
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
    #[cfg(feature = "e2e")]
    pub e2e_dialog: Mutex<E2eDialogState>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            config: Mutex::new(UserConfig::new()),
            fs_scopes: Mutex::new(FsScopes::default()),
            #[cfg(feature = "e2e")]
            e2e_dialog: Mutex::new(E2eDialogState::default()),
        }
    }
}

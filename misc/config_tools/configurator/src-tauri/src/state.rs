use std::sync::Mutex;

use crate::config::UserConfig;

#[derive(Debug)]
pub struct AppState {
    pub config: Mutex<UserConfig>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            config: Mutex::new(UserConfig::new()),
        }
    }
}

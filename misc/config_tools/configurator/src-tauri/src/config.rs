// SPDX-License-Identifier: BSD-3-Clause

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};
use crate::fsutil::{display_path, write_file};
use crate::scopes::paths_equal;

#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
#[repr(u16)]
#[non_exhaustive]
pub enum HistoryType {
    WorkingFolder = 1,
    Board,
    Scenario,
}

#[derive(Serialize, Deserialize, Debug, Default)]
#[serde(default)]
pub struct History {
    pub working_folder: Vec<String>,
    pub board_file: Vec<String>,
    pub scenario_file: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Default)]
#[serde(default)]
pub struct ConfigData {
    pub history: History,
}

impl ConfigData {
    fn new() -> Self {
        Self::default()
    }

    pub fn serialize(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| ConfigData::default().serialize())
    }

    fn deserialize(config_json: &str) -> CommandResult<Self> {
        Ok(serde_json::from_str(config_json)?)
    }
}

/// Directory that holds `.acrn-configurator`: the E2E override, the user's
/// config directory, or the home directory, in that order.
fn config_base_dir(
    e2e_override: Option<PathBuf>,
    system: Option<PathBuf>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    e2e_override.or(system).or(home)
}

/// The WebDriver suites keep their history out of the user's profile:
/// Windows resolves the config directory through SHGetKnownFolderPath, which
/// ignores APPDATA. Only E2E builds started with ACRN_CONFIGURATOR_E2E=1 read
/// ACRN_CONFIGURATOR_CONFIG_DIR.
#[cfg(feature = "e2e")]
fn e2e_config_override() -> Option<PathBuf> {
    if std::env::var("ACRN_CONFIGURATOR_E2E").as_deref() != Ok("1") {
        return None;
    }
    std::env::var_os("ACRN_CONFIGURATOR_CONFIG_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[cfg(not(feature = "e2e"))]
fn e2e_config_override() -> Option<PathBuf> {
    None
}

fn is_separator(c: char) -> bool {
    c == '/' || c == std::path::MAIN_SEPARATOR
}

/// Strip trailing separators, but keep a path made only of separators (a
/// filesystem root) as it is.
fn trim_trailing_separators(path: &str) -> &str {
    let trimmed = path.trim_end_matches(is_separator);
    if trimmed.is_empty() {
        path
    } else {
        trimmed
    }
}

#[derive(Debug)]
pub struct UserConfig {
    pub config_write_enable: bool,
    pub config_path: PathBuf,
    pub config_data: ConfigData,
}

impl UserConfig {
    pub fn new() -> Self {
        match Self::ensure_config_file() {
            Ok(config_file_path) => Self::init(config_file_path),
            Err(e) => {
                log::warn!("get config file path error! error: {}", e);
                log::warn!("Use blank config and disable config write to start configurator.");
                Self {
                    config_write_enable: false,
                    config_path: Path::new(".").to_path_buf(),
                    config_data: ConfigData::new(),
                }
            }
        }
    }

    fn ensure_config_file() -> CommandResult<PathBuf> {
        let system = dirs::config_dir();
        if system.is_none() {
            log::info!("get config_dir error! fallback to get home_dir.");
        }
        let config_base = match config_base_dir(e2e_config_override(), system, dirs::home_dir()) {
            None => {
                return Err(CommandError::ConfigUnavailable(
                    "get config_dir and home_dir error!".to_string(),
                ));
            }
            Some(path) => path,
        };

        let config_dir = config_base.join(".acrn-configurator");
        log::info!("current config_dir is {}.", config_dir.display());
        if !config_dir.is_dir() {
            if let Err(e) = fs::create_dir_all(&config_dir) {
                log::warn!("Create configurator config dir failed, {}", e);
                return Err(e.into());
            }
        }

        let default_config_path = config_dir.join("config.json");
        if !default_config_path.is_file() {
            let empty_config = ConfigData::new();
            if let Err(e) = fs::write(&default_config_path, empty_config.serialize()) {
                return Err(e.into());
            }
        }
        Ok(default_config_path)
    }

    pub fn init(config_file_path: PathBuf) -> Self {
        let config_json = match fs::read_to_string(&config_file_path) {
            Ok(data) => data,
            Err(e) => {
                log::warn!("read config error! error: {}", e);
                log::warn!("Use default blank config to start due to read config failed.");
                return Self {
                    config_write_enable: false,
                    config_path: config_file_path,
                    config_data: ConfigData::new(),
                };
            }
        };

        let (config_data, config_write_enable) = match ConfigData::deserialize(&config_json) {
            Ok(config_data) => {
                log::info!("success load config: {}", config_data.serialize());
                (config_data, true)
            }
            Err(e) => {
                log::warn!("Deserialize json data error! error: {}", e);
                log::warn!("Preserve the damaged config and disable automatic config writes.");
                (ConfigData::new(), false)
            }
        };
        log::info!("Using config: {}", config_data.serialize());
        Self {
            config_write_enable,
            config_path: config_file_path,
            config_data,
        }
    }

    pub fn save_config(&self) -> CommandResult<()> {
        if !self.config_write_enable {
            return Err(CommandError::ConfigWriteDisabled(
                "Config writes are disabled to preserve the existing config file.".to_string(),
            ));
        }
        write_file(&self.config_path, &self.config_data.serialize()).map_err(|e| {
            log::warn!("Write config error! error:{}", e);
            e
        })
    }

    /// Record a path as the most recent entry of its history and drop older
    /// entries that name the same path. Working folders are stored with one
    /// trailing separator, the form the welcome page selects, so the bare
    /// canonical path that approve_workspace records and the separator form
    /// the frontend records do not appear twice.
    pub fn add_history(&mut self, history_type: HistoryType, history_path: &Path) {
        let mut path_string = display_path(history_path);
        if let HistoryType::WorkingFolder = history_type {
            let base = trim_trailing_separators(&path_string);
            path_string = if base.ends_with(is_separator) {
                base.to_string()
            } else {
                format!("{base}{}", std::path::MAIN_SEPARATOR)
            };
        }
        let key = PathBuf::from(trim_trailing_separators(&path_string));
        let history = match history_type {
            HistoryType::WorkingFolder => &mut self.config_data.history.working_folder,
            HistoryType::Board => &mut self.config_data.history.board_file,
            HistoryType::Scenario => &mut self.config_data.history.scenario_file,
        };
        // An entry written before the prefix was removed names the same path.
        history.retain(|entry| {
            let entry = display_path(Path::new(trim_trailing_separators(entry)));
            !paths_equal(Path::new(&entry), &key)
        });
        history.insert(0, path_string);
    }

    pub fn get_history(&self, history_type: HistoryType) -> &[String] {
        match history_type {
            HistoryType::WorkingFolder => &self.config_data.history.working_folder,
            HistoryType::Board => &self.config_data.history.board_file,
            HistoryType::Scenario => &self.config_data.history.scenario_file,
        }
    }

    #[cfg(feature = "e2e")]
    pub fn force_reset(&mut self) -> CommandResult<()> {
        self.config_data = ConfigData::new();
        self.config_write_enable = true;
        self.save_config()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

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

    #[cfg(windows)]
    #[test]
    fn a_working_folder_is_recorded_without_the_verbatim_prefix() {
        let directory = fs::canonicalize(test_directory("history-prefix")).unwrap();
        let prefixed = format!("{}\\", directory.to_string_lossy());
        assert!(prefixed.starts_with(r"\\?\"));
        let mut config = UserConfig::init(directory.join("config.json"));
        // As recorded by a version that kept the prefix.
        config.config_data.history.working_folder = vec![prefixed];

        config.add_history(HistoryType::WorkingFolder, &directory);

        let recorded = config.get_history(HistoryType::WorkingFolder);
        assert_eq!(recorded.len(), 1, "{recorded:?}");
        assert!(!recorded[0].starts_with(r"\\?\"), "{recorded:?}");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn damaged_history_is_not_overwritten() {
        let directory = test_directory("damaged-history");
        let config_path = directory.join("config.json");
        let damaged_config = "{\"history\":";
        fs::write(&config_path, damaged_config).unwrap();
        let mut config = UserConfig::init(config_path.clone());
        config.add_history(HistoryType::Scenario, Path::new("scenario.xml"));

        assert_eq!(
            config.save_config().unwrap_err(),
            CommandError::ConfigWriteDisabled(
                "Config writes are disabled to preserve the existing config file.".to_string()
            )
        );
        assert!(matches!(
            ConfigData::deserialize(damaged_config),
            Err(CommandError::ConfigCorrupt(_))
        ));
        assert_eq!(fs::read_to_string(&config_path).unwrap(), damaged_config);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn missing_history_fields_use_empty_defaults() {
        let directory = test_directory("partial-history");
        let config_path = directory.join("config.json");
        fs::write(
            &config_path,
            "{\"history\":{\"working_folder\":[\"/work\"]}}",
        )
        .unwrap();

        let config = UserConfig::init(config_path);

        assert!(config.config_write_enable);
        assert_eq!(config.get_history(HistoryType::WorkingFolder), &["/work"]);
        assert!(config.get_history(HistoryType::Board).is_empty());
        assert!(config.get_history(HistoryType::Scenario).is_empty());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn history_is_prepended_and_deduplicated() {
        let mut config = UserConfig {
            config_write_enable: true,
            config_path: PathBuf::new(),
            config_data: ConfigData::default(),
        };
        config.add_history(HistoryType::Board, Path::new("old.board.xml"));
        config.add_history(HistoryType::Board, Path::new("new.board.xml"));
        config.add_history(HistoryType::Board, Path::new("old.board.xml"));

        assert_eq!(
            config.get_history(HistoryType::Board),
            &["old.board.xml", "new.board.xml"]
        );
        assert!(config.get_history(HistoryType::WorkingFolder).is_empty());
        assert!(config.get_history(HistoryType::Scenario).is_empty());
    }

    #[test]
    fn config_base_prefers_the_e2e_override() {
        assert_eq!(
            config_base_dir(
                Some(PathBuf::from("/e2e/config")),
                Some(PathBuf::from("/home/u/.config")),
                Some(PathBuf::from("/home/u")),
            ),
            Some(PathBuf::from("/e2e/config"))
        );
    }

    #[test]
    fn config_base_falls_back_to_system_then_home() {
        assert_eq!(
            config_base_dir(
                None,
                Some(PathBuf::from("/home/u/.config")),
                Some(PathBuf::from("/home/u")),
            ),
            Some(PathBuf::from("/home/u/.config"))
        );
        assert_eq!(
            config_base_dir(None, None, Some(PathBuf::from("/home/u"))),
            Some(PathBuf::from("/home/u"))
        );
        assert_eq!(config_base_dir(None, None, None), None);
    }

    #[cfg(not(feature = "e2e"))]
    #[test]
    fn override_is_ignored_without_the_e2e_feature() {
        assert_eq!(e2e_config_override(), None);
    }

    #[test]
    fn working_folder_history_keeps_one_entry_per_folder() {
        let mut config = UserConfig {
            config_write_enable: true,
            config_path: PathBuf::new(),
            config_data: ConfigData::default(),
        };
        let separator = std::path::MAIN_SEPARATOR;
        let folder = std::env::temp_dir().join("acrn-work");
        let bare = folder.to_string_lossy().into_owned();
        let with_separator = format!("{bare}{separator}");

        config.add_history(HistoryType::WorkingFolder, Path::new(&bare));
        config.add_history(HistoryType::WorkingFolder, Path::new(&with_separator));
        assert_eq!(
            config.get_history(HistoryType::WorkingFolder),
            std::slice::from_ref(&with_separator)
        );

        // approve_workspace records the bare canonical path after the welcome
        // page recorded the separator form: still one entry, still the form
        // the welcome page selects.
        config.add_history(HistoryType::WorkingFolder, Path::new(&bare));
        assert_eq!(
            config.get_history(HistoryType::WorkingFolder),
            &[with_separator]
        );
    }
}

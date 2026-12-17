// SPDX-License-Identifier: BSD-3-Clause

use std::fmt;
use std::io;
use std::sync::PoisonError;

use serde::Serialize;

/// Error returned across the Tauri command boundary.
///
/// Every variant carries the exact user-visible message and serializes as
/// `{"code": "<snake_case>", "message": "<text>"}`. The codes are a stable
/// contract with `src/platform/tauri.ts`; add new variants instead of renaming
/// existing ones.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", content = "message", rename_all = "snake_case")]
pub enum CommandError {
    /// The path is outside every approved working folder or granted file.
    OutsideWorkspace(String),
    /// A write or removal names a file that is not a Configurator artifact.
    InvalidArtifactName(String),
    /// The path is empty, relative, a filesystem root, or cannot be resolved.
    InvalidPath(String),
    /// The path exists but is not a directory.
    NotADirectory(String),
    /// The path exists but is not a regular file.
    NotAFile(String),
    /// The user declined the native working-folder confirmation.
    NotApproved(String),
    /// The operating system reported that the path does not exist.
    NotFound(String),
    /// The operating system denied access to the path.
    PermissionDenied(String),
    /// Any other operating-system I/O failure.
    Io(String),
    /// The user config file is not valid JSON.
    ConfigCorrupt(String),
    /// Neither a config nor a home directory is available.
    ConfigUnavailable(String),
    /// History writes are disabled to protect an unreadable config file.
    ConfigWriteDisabled(String),
    /// A shared state lock was poisoned by a panicking command.
    LockPoisoned(String),
    /// A test-only E2E command was called without `ACRN_CONFIGURATOR_E2E=1`.
    #[cfg_attr(not(feature = "e2e"), allow(dead_code))]
    E2eDisabled(String),
}

impl CommandError {
    pub fn message(&self) -> &str {
        match self {
            Self::OutsideWorkspace(message)
            | Self::InvalidArtifactName(message)
            | Self::InvalidPath(message)
            | Self::NotADirectory(message)
            | Self::NotAFile(message)
            | Self::NotApproved(message)
            | Self::NotFound(message)
            | Self::PermissionDenied(message)
            | Self::Io(message)
            | Self::ConfigCorrupt(message)
            | Self::ConfigUnavailable(message)
            | Self::ConfigWriteDisabled(message)
            | Self::LockPoisoned(message)
            | Self::E2eDisabled(message) => message,
        }
    }
}

impl fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for CommandError {}

impl From<io::Error> for CommandError {
    fn from(error: io::Error) -> Self {
        let message = error.to_string();
        match error.kind() {
            io::ErrorKind::NotFound => Self::NotFound(message),
            io::ErrorKind::PermissionDenied => Self::PermissionDenied(message),
            _ => Self::Io(message),
        }
    }
}

impl From<serde_json::Error> for CommandError {
    fn from(error: serde_json::Error) -> Self {
        Self::ConfigCorrupt(error.to_string())
    }
}

impl<T> From<PoisonError<T>> for CommandError {
    fn from(error: PoisonError<T>) -> Self {
        Self::LockPoisoned(error.to_string())
    }
}

/// Result type used by every Tauri command.
pub type CommandResult<T> = Result<T, CommandError>;

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use serde_json::json;

    use super::*;

    fn assert_shape(error: CommandError, code: &str, message: &str) {
        assert_eq!(error.to_string(), message);
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            json!({"code": code, "message": message})
        );
    }

    #[test]
    fn every_variant_serializes_as_code_and_message() {
        let cases = [
            (
                CommandError::OutsideWorkspace("outside".into()),
                "outside_workspace",
            ),
            (
                CommandError::InvalidArtifactName("artifact".into()),
                "invalid_artifact_name",
            ),
            (CommandError::InvalidPath("path".into()), "invalid_path"),
            (
                CommandError::NotADirectory("directory".into()),
                "not_a_directory",
            ),
            (CommandError::NotAFile("file".into()), "not_a_file"),
            (CommandError::NotApproved("declined".into()), "not_approved"),
            (CommandError::NotFound("missing".into()), "not_found"),
            (
                CommandError::PermissionDenied("denied".into()),
                "permission_denied",
            ),
            (CommandError::Io("io".into()), "io"),
            (
                CommandError::ConfigCorrupt("corrupt".into()),
                "config_corrupt",
            ),
            (
                CommandError::ConfigUnavailable("unavailable".into()),
                "config_unavailable",
            ),
            (
                CommandError::ConfigWriteDisabled("disabled".into()),
                "config_write_disabled",
            ),
            (
                CommandError::LockPoisoned("poisoned".into()),
                "lock_poisoned",
            ),
            (CommandError::E2eDisabled("e2e".into()), "e2e_disabled"),
        ];
        for (error, code) in cases {
            let message = error.message().to_string();
            assert_shape(error, code, &message);
        }
    }

    #[test]
    fn io_errors_keep_their_text_and_map_their_kind() {
        let not_found = io::Error::new(io::ErrorKind::NotFound, "No such file");
        assert_shape(not_found.into(), "not_found", "No such file");
        let denied = io::Error::new(io::ErrorKind::PermissionDenied, "Permission denied");
        assert_shape(denied.into(), "permission_denied", "Permission denied");
        let other = io::Error::new(io::ErrorKind::InvalidData, "stream did not contain UTF-8");
        assert_shape(other.into(), "io", "stream did not contain UTF-8");
    }

    #[test]
    fn json_errors_are_reported_as_corrupt_config() {
        let error = serde_json::from_str::<serde_json::Value>("{").unwrap_err();
        let message = error.to_string();
        assert_shape(error.into(), "config_corrupt", &message);
    }

    #[test]
    fn poisoned_locks_keep_the_standard_message() {
        let mutex = Arc::new(Mutex::new(()));
        let poisoner = Arc::clone(&mutex);
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.lock().unwrap();
            panic!("poison the lock");
        })
        .join();
        let error = CommandError::from(mutex.lock().unwrap_err());
        assert_shape(
            error,
            "lock_poisoned",
            "poisoned lock: another task failed inside",
        );
    }
}

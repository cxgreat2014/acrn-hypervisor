// SPDX-License-Identifier: BSD-3-Clause

use std::fs;
use std::io;
use std::io::prelude::*;
use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;

use crate::error::{CommandError, CommandResult};

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> CommandResult<()> {
    Ok(fs::rename(source, destination)?)
}

#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> CommandResult<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // SAFETY: both buffers are NUL-terminated and remain alive for the call.
    let result = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(io::Error::last_os_error().into())
    } else {
        Ok(())
    }
}

/// Remove the `\\?\` prefix that `fs::canonicalize` adds on Windows from a
/// path on a drive, so that the path reads `C:\Users\...`.
///
/// The prefix stays on a path that is not on a drive (`\\?\UNC\...`) and on
/// a path too long to be used without it.
pub fn without_verbatim_prefix(text: &str) -> &str {
    const PREFIX: &str = r"\\?\";
    const MAX_PATH: usize = 260;
    let Some(rest) = text.strip_prefix(PREFIX) else {
        return text;
    };
    let bytes = rest.as_bytes();
    let on_drive =
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
    if on_drive && rest.len() < MAX_PATH {
        rest
    } else {
        text
    }
}

/// The text of a canonical path as the user sees it and as the history keeps
/// it. Every command canonicalizes the paths it receives again, so both
/// spellings name the same file.
pub fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        without_verbatim_prefix(&text).to_string()
    } else {
        text.into_owned()
    }
}

pub fn write_file(path: &Path, content: &str) -> CommandResult<()> {
    let file_name = path
        .file_name()
        .ok_or_else(|| {
            CommandError::InvalidPath(format!("Invalid destination path: {}", path.display()))
        })?
        .to_string_lossy();
    let temporary_path = path.with_file_name(format!(
        ".{}.{}.{}.tmp",
        file_name,
        std::process::id(),
        TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));

    let result = (|| {
        // create_new refuses to follow a pre-existing symlink or reuse another
        // writer's temporary file in a shared working folder.
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary_path)?;
        file.write_all(content.as_bytes())?;
        match fs::metadata(path) {
            Ok(metadata) => fs::set_permissions(&temporary_path, metadata.permissions())?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        file.sync_all()?;
        replace_file(&temporary_path, path)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temporary_path);
    }
    result
}

#[derive(Serialize)]
pub struct DirEntry {
    path: String,
    children: Option<Vec<DirEntry>>,
}

pub fn read_dir<P: AsRef<Path>>(path: P, recursive: bool) -> io::Result<Vec<DirEntry>> {
    let path = path.as_ref();
    let mut entries = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let path = entry.path();
        let children = if recursive && entry.file_type()?.is_dir() {
            Some(read_dir(&path, true)?)
        } else {
            None
        };
        let path = path
            .to_str()
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Path is not valid UTF-8: {}", path.display()),
                )
            })?
            .to_string();
        entries.push(DirEntry { path, children });
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_verbatim_prefix_is_removed_from_a_path_on_a_drive() {
        assert_eq!(
            without_verbatim_prefix(r"\\?\C:\Users\me\acrn-work\MyConfiguration"),
            r"C:\Users\me\acrn-work\MyConfiguration"
        );
    }

    #[test]
    fn other_paths_keep_their_text() {
        for path in [
            r"C:\Users\me\acrn-work",
            r"\\?\UNC\server\share\acrn-work",
            r"\\server\share\acrn-work",
            "/home/me/acrn-work",
            r"\\?\C:",
        ] {
            assert_eq!(without_verbatim_prefix(path), path);
        }
        let long = format!(r"\\?\C:\{}", "a".repeat(260));
        assert_eq!(without_verbatim_prefix(&long), long);
    }

    #[cfg(windows)]
    #[test]
    fn a_canonical_windows_path_is_shown_without_the_prefix() {
        let canonical = fs::canonicalize(std::env::temp_dir()).unwrap();
        assert!(canonical.to_string_lossy().starts_with(r"\\?\"));

        let shown = display_path(&canonical);

        assert!(!shown.starts_with(r"\\?\"), "{shown}");
        assert_eq!(fs::canonicalize(&shown).unwrap(), canonical);
    }

    fn test_directory(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "acrn-configurator-{}-{}-{}",
            name,
            std::process::id(),
            TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn write_file_replaces_contents_without_leaving_temporary_files() {
        let directory = test_directory("atomic-write");
        let destination = directory.join("scenario.xml");
        fs::write(&destination, "old scenario").unwrap();

        write_file(&destination, "new scenario").unwrap();

        assert_eq!(fs::read_to_string(&destination).unwrap(), "new scenario");
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn write_file_classifies_invalid_and_missing_destinations() {
        let root = if cfg!(windows) {
            Path::new("C:\\")
        } else {
            Path::new("/")
        };
        assert_eq!(
            write_file(root, "content").unwrap_err(),
            CommandError::InvalidPath(format!("Invalid destination path: {}", root.display()))
        );

        let directory = test_directory("missing-parent");
        let destination = directory.join("missing").join("scenario.xml");
        assert!(matches!(
            write_file(&destination, "content"),
            Err(CommandError::NotFound(_))
        ));
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn write_file_preserves_existing_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let directory = test_directory("preserve-permissions");
        let destination = directory.join("launch_user_vm_id1.sh");
        fs::write(&destination, "old script").unwrap();
        fs::set_permissions(&destination, fs::Permissions::from_mode(0o755)).unwrap();

        write_file(&destination, "new script").unwrap();

        assert_eq!(fs::read_to_string(&destination).unwrap(), "new script");
        assert_eq!(
            fs::metadata(&destination).unwrap().permissions().mode() & 0o777,
            0o755
        );
        fs::remove_dir_all(directory).unwrap();
    }
}

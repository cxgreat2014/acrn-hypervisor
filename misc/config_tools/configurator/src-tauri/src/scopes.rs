// SPDX-License-Identifier: BSD-3-Clause

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{CommandError, CommandResult};

/// Session-only filesystem grants.
///
/// `workspaces` are user-approved working folders. Their direct children can be
/// read, written and removed. `files` are exact read-only files explicitly
/// chosen through a native file picker or found in the history.
#[derive(Debug, Default)]
pub struct FsScopes {
    workspaces: HashSet<PathBuf>,
    files: HashSet<PathBuf>,
}

#[cfg(windows)]
pub fn paths_equal(left: &Path, right: &Path) -> bool {
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

#[cfg(not(windows))]
pub fn paths_equal(left: &Path, right: &Path) -> bool {
    left == right
}

fn is_workspace(workspaces: &HashSet<PathBuf>, path: &Path) -> bool {
    workspaces.iter().any(|root| paths_equal(root, path))
}

pub(crate) fn is_root_path(path: &Path) -> bool {
    path.parent().is_none()
}

fn is_allowed_artifact(name: &str) -> bool {
    name == "scenario.xml"
        || name == "config_summary.rst"
        || (name.starts_with("launch") && name.ends_with(".sh") && name.len() > 8)
        || (name.ends_with(".board.xml") && name.len() > ".board.xml".len())
}

/// Resolve a path that may not exist yet by canonicalizing its nearest
/// existing ancestor and appending the remaining components.
pub fn resolve_workspace_path(path: &Path) -> CommandResult<PathBuf> {
    if path.as_os_str().is_empty() {
        return Err(CommandError::InvalidPath(
            "The working folder path is empty.".to_string(),
        ));
    }
    if path.is_relative() {
        return Err(CommandError::InvalidPath(
            "The working folder must be an absolute path.".to_string(),
        ));
    }
    if path.exists() {
        let canonical = fs::canonicalize(path)?;
        if !canonical.is_dir() {
            return Err(CommandError::NotADirectory(
                "The selected path is not a directory.".to_string(),
            ));
        }
        if is_root_path(&canonical) {
            return Err(CommandError::InvalidPath(
                "Choose a folder below the filesystem root.".to_string(),
            ));
        }
        return Ok(canonical);
    }

    let mut ancestor = path.to_path_buf();
    let mut tail = Vec::new();
    while !ancestor.exists() {
        let component = ancestor
            .file_name()
            .ok_or_else(|| {
                CommandError::InvalidPath("Cannot resolve the working folder path.".to_string())
            })?
            .to_owned();
        if component == ".." || component == "." {
            return Err(CommandError::InvalidPath(
                "The working folder path contains an unresolved parent component.".to_string(),
            ));
        }
        tail.push(component);
        ancestor = ancestor
            .parent()
            .ok_or_else(|| {
                CommandError::InvalidPath("Cannot resolve the working folder path.".to_string())
            })?
            .to_path_buf();
    }

    let mut resolved = fs::canonicalize(&ancestor)?;
    for component in tail.into_iter().rev() {
        resolved.push(component);
    }
    if is_root_path(&resolved) {
        return Err(CommandError::InvalidPath(
            "Choose a folder below the filesystem root.".to_string(),
        ));
    }
    Ok(resolved)
}

impl FsScopes {
    pub fn grant_workspace(&mut self, path: PathBuf) {
        self.workspaces.insert(path);
    }

    pub fn grant_file(&mut self, path: PathBuf) {
        self.files.insert(path);
    }

    pub fn has_workspace(&self, path: &Path) -> bool {
        is_workspace(&self.workspaces, path)
    }

    pub fn resolve_read_file(&self, path: &Path) -> CommandResult<PathBuf> {
        let canonical = fs::canonicalize(path)?;
        if !canonical.is_file() {
            return Err(CommandError::NotAFile(
                "The path is not a file.".to_string(),
            ));
        }
        Ok(canonical)
    }

    pub fn can_read(&self, canonical: &Path) -> bool {
        if self.files.iter().any(|file| paths_equal(file, canonical)) {
            return true;
        }
        canonical
            .parent()
            .map(|parent| is_workspace(&self.workspaces, parent))
            .unwrap_or(false)
    }

    pub fn resolve_read_dir(&self, path: &Path) -> CommandResult<PathBuf> {
        let canonical = fs::canonicalize(path)?;
        if !canonical.is_dir() {
            return Err(CommandError::NotADirectory(
                "The path is not a directory.".to_string(),
            ));
        }
        if !is_workspace(&self.workspaces, &canonical) {
            return Err(CommandError::OutsideWorkspace(
                "The folder is not an approved working folder.".to_string(),
            ));
        }
        Ok(canonical)
    }

    pub fn resolve_write_target(&self, path: &Path) -> CommandResult<PathBuf> {
        let parent = path
            .parent()
            .ok_or_else(|| CommandError::InvalidPath("Invalid destination path.".to_string()))?;
        let name = path
            .file_name()
            .ok_or_else(|| CommandError::InvalidPath("Invalid destination path.".to_string()))?
            .to_string_lossy();
        if !is_allowed_artifact(&name) {
            return Err(CommandError::InvalidArtifactName(format!(
                "Refusing to write {name}: it is not a Configurator artifact."
            )));
        }
        let canonical_parent = fs::canonicalize(parent)?;
        if !is_workspace(&self.workspaces, &canonical_parent) {
            return Err(CommandError::OutsideWorkspace(
                "The destination is outside every approved working folder.".to_string(),
            ));
        }
        Ok(canonical_parent.join(name.as_ref()))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_directory(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "acrn-scopes-{}-{}-{}",
            name,
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn writes_only_allowed_artifacts_inside_workspaces() {
        let directory = temp_directory("write");
        let workspace = fs::canonicalize(&directory).unwrap();
        let mut scopes = FsScopes::default();
        scopes.grant_workspace(workspace.clone());

        assert!(scopes
            .resolve_write_target(&workspace.join("scenario.xml"))
            .is_ok());
        assert!(scopes
            .resolve_write_target(&workspace.join("launch_user_vm_id1.sh"))
            .is_ok());
        assert!(scopes
            .resolve_write_target(&workspace.join("nuc11.board.xml"))
            .is_ok());
        assert!(scopes
            .resolve_write_target(&workspace.join(".bashrc"))
            .is_err());
        assert!(scopes
            .resolve_write_target(&workspace.join("nested").join("scenario.xml"))
            .is_err());
        assert!(scopes
            .resolve_write_target(&workspace.parent().unwrap().join("scenario.xml"))
            .is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn reads_only_workspace_children_or_granted_files() {
        let directory = temp_directory("read");
        let workspace = fs::canonicalize(&directory).unwrap();
        let inside = workspace.join("scenario.xml");
        let outside = workspace.parent().unwrap().join("outside.xml");
        fs::write(&inside, "inside").unwrap();
        fs::write(&outside, "outside").unwrap();
        let mut scopes = FsScopes::default();
        scopes.grant_workspace(workspace.clone());

        assert!(scopes.can_read(&fs::canonicalize(&inside).unwrap()));
        assert!(!scopes.can_read(&fs::canonicalize(&outside).unwrap()));

        scopes.grant_file(fs::canonicalize(&outside).unwrap());
        assert!(scopes.can_read(&fs::canonicalize(&outside).unwrap()));
        fs::remove_file(outside).unwrap();
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_filesystem_roots() {
        let root = if cfg!(windows) {
            Path::new("C:\\")
        } else {
            Path::new("/")
        };
        assert!(resolve_workspace_path(root).is_err());
    }

    #[test]
    fn classifies_scope_errors_without_changing_their_text() {
        let directory = temp_directory("classify");
        let workspace = fs::canonicalize(&directory).unwrap();
        let scenario = workspace.join("scenario.xml");
        fs::write(&scenario, "scenario").unwrap();
        let mut scopes = FsScopes::default();
        scopes.grant_workspace(workspace.clone());
        let root = if cfg!(windows) {
            Path::new("C:\\")
        } else {
            Path::new("/")
        };

        assert_eq!(
            resolve_workspace_path(Path::new("")).unwrap_err(),
            CommandError::InvalidPath("The working folder path is empty.".to_string())
        );
        assert_eq!(
            resolve_workspace_path(Path::new("relative")).unwrap_err(),
            CommandError::InvalidPath("The working folder must be an absolute path.".to_string())
        );
        assert_eq!(
            resolve_workspace_path(root).unwrap_err(),
            CommandError::InvalidPath("Choose a folder below the filesystem root.".to_string())
        );
        assert_eq!(
            resolve_workspace_path(&scenario).unwrap_err(),
            CommandError::NotADirectory("The selected path is not a directory.".to_string())
        );
        // Windows collapses ".." in the text before it looks at the disk, so
        // "missing\..\child" names the workspace's "child". Linux resolves each
        // component, and "missing" does not exist.
        let through_missing =
            resolve_workspace_path(&workspace.join("missing").join("..").join("child"));
        if cfg!(windows) {
            assert_eq!(through_missing.unwrap(), workspace.join("child"));
        } else {
            assert_eq!(
                through_missing.unwrap_err(),
                CommandError::InvalidPath("Cannot resolve the working folder path.".to_string())
            );
        }
        assert_eq!(
            scopes.resolve_read_file(&workspace).unwrap_err(),
            CommandError::NotAFile("The path is not a file.".to_string())
        );
        assert_eq!(
            scopes.resolve_read_dir(&scenario).unwrap_err(),
            CommandError::NotADirectory("The path is not a directory.".to_string())
        );
        assert_eq!(
            scopes
                .resolve_read_dir(workspace.parent().unwrap())
                .unwrap_err(),
            CommandError::OutsideWorkspace(
                "The folder is not an approved working folder.".to_string()
            )
        );
        assert_eq!(
            scopes.resolve_write_target(root).unwrap_err(),
            CommandError::InvalidPath("Invalid destination path.".to_string())
        );
        assert_eq!(
            scopes
                .resolve_write_target(&workspace.join(".bashrc"))
                .unwrap_err(),
            CommandError::InvalidArtifactName(
                "Refusing to write .bashrc: it is not a Configurator artifact.".to_string()
            )
        );
        assert_eq!(
            scopes
                .resolve_write_target(&workspace.parent().unwrap().join("scenario.xml"))
                .unwrap_err(),
            CommandError::OutsideWorkspace(
                "The destination is outside every approved working folder.".to_string()
            )
        );
        let missing = scopes
            .resolve_read_file(&workspace.join("missing.xml"))
            .unwrap_err();
        assert!(matches!(missing, CommandError::NotFound(_)), "{missing:?}");
        assert_eq!(
            missing.message(),
            fs::canonicalize(workspace.join("missing.xml"))
                .unwrap_err()
                .to_string()
        );
        fs::remove_dir_all(directory).unwrap();
    }
}

//! The runtime scripts the JavaScript processes run, and their environment.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use ruvyxa_bundler::JsxRuntime;
use ruvyxa_diagnostics::Result;

use crate::{ServerConfig, project_env};

/// Locate one of the `ruvyxa` package runtime scripts.
///
/// Resolution order:
/// 1. `packages/ruvyxa/runtime/` from the current directory upwards, so the
///    framework monorepo runs its own working tree.
/// 2. `node_modules/ruvyxa/runtime/` from the project root upwards. The upward
///    walk is required: package managers hoist dependencies to the workspace
///    root, so an app at `apps/web` in a user monorepo has no local
///    `node_modules/ruvyxa`.
pub fn find_runtime_script(root: &Path, file_name: &str) -> Option<PathBuf> {
    if let Ok(cwd) = std::env::current_dir()
        && let Some(path) = find_upwards(&cwd, Path::new("packages/ruvyxa/runtime"), file_name)
    {
        return Some(path);
    }

    // `--root` defaults to `.`, whose only parent is the empty path: walked as
    // written, a hoisted install was never found and every command told the user
    // to reinstall the package.
    let root = ruvyxa_diagnostics::normalized_canonical_path(root);
    find_upwards(&root, Path::new("node_modules/ruvyxa/runtime"), file_name)
}

/// Walk `start` and each of its ancestors looking for `<dir>/<relative>/<file_name>`.
fn find_upwards(start: &Path, relative: &Path, file_name: &str) -> Option<PathBuf> {
    let mut current = start;
    loop {
        if let Some(path) = accepted_runtime_script(&current.join(relative), file_name) {
            return Some(path);
        }
        current = current.parent()?;
    }
}

/// Every runtime script this crate hands to a JavaScript runtime as its entry
/// point comes through here, and this is the whole of what is accepted:
///
/// - a regular file, once symlinks are resolved,
/// - whose name is exactly the script asked for,
/// - inside a directory named `runtime`.
///
/// The directory it is looked for in is built from the project root or the
/// working directory — both of which the developer controls, and neither of
/// which should be able to point a spawn at a file that
/// merely happens to be on disk under a name that looks right. A path that
/// resolves somewhere else, or to something that is not the script, is not
/// returned at all; the caller then reports the script as missing.
fn accepted_runtime_script(directory: &Path, file_name: &str) -> Option<PathBuf> {
    if file_name.is_empty()
        || !file_name.ends_with(".mjs")
        || file_name.contains(['/', '\\'])
        || file_name == "."
        || file_name == ".."
    {
        return None;
    }
    let candidate = directory.join(file_name);
    // Canonical, then without the `\?\` prefix Windows puts on it: Node
    // reads that prefix as a drive letter and refuses the entry point.
    let resolved =
        ruvyxa_diagnostics::without_verbatim_prefix(&std::fs::canonicalize(&candidate).ok()?);
    if !resolved.is_file() {
        return None;
    }
    if resolved.file_name()?.to_str()? != file_name {
        return None;
    }
    if resolved.parent()?.file_name()?.to_str()? != "runtime" {
        return None;
    }
    Some(resolved)
}

pub(crate) fn runtime_env(config: &ServerConfig) -> Result<BTreeMap<String, String>> {
    let mut env = project_env(&config.root)?;
    env.insert(
        "RUVYXA_JSX_RUNTIME".to_string(),
        jsx_runtime_name(config.jsx_runtime).to_string(),
    );
    env.insert(
        "RUVYXA_ES_TARGET".to_string(),
        config.es_target.as_str().to_string(),
    );
    env.insert(
        "RUVYXA_RUNTIME".to_string(),
        config.runtime.command().to_string(),
    );
    Ok(env)
}

/// Tell a rendering worker it is serving production, unless the project said so.
///
/// React ships two builds of itself and picks between them by reading
/// `process.env.NODE_ENV` at load. A worker started without the variable gets
/// the development build: slower, noisier, and — once a route renders through
/// the server-components pipeline — one that writes absolute source paths into
/// the Flight payload the browser receives. `ruvyxa dev` wants exactly that
/// build; `ruvyxa start` and `ruvyxa build` want the other one.
///
/// Only set when the project has not: an app that puts `NODE_ENV` in its `.env`
/// has said which it wants, and overriding that would be this framework
/// deciding for it.
pub fn apply_production_node_env(env: &mut BTreeMap<String, String>, production: bool) {
    if production {
        env.entry("NODE_ENV".to_string())
            .or_insert_with(|| "production".to_string());
    }
}

fn jsx_runtime_name(runtime: JsxRuntime) -> &'static str {
    match runtime {
        JsxRuntime::Classic => "classic",
        JsxRuntime::Automatic => "automatic",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A runtime script is accepted only where the package puts it, under the
    /// name asked for. A file of the right name in the wrong directory, a
    /// directory of the right name, or a name with a path in it must all come
    /// back as "not found" rather than as something to execute.
    #[test]
    fn a_runtime_script_is_only_accepted_from_a_runtime_directory() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("packages/ruvyxa/runtime");
        std::fs::create_dir_all(&runtime).unwrap();
        std::fs::write(runtime.join("worker-pool.mjs"), "export {};").unwrap();

        let found = accepted_runtime_script(&runtime, "worker-pool.mjs").unwrap();
        assert_eq!(found.file_name().unwrap(), "worker-pool.mjs");
        assert_eq!(found.parent().unwrap().file_name().unwrap(), "runtime");

        let elsewhere = temp.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("worker-pool.mjs"), "export {};").unwrap();
        assert!(accepted_runtime_script(&elsewhere, "worker-pool.mjs").is_none());

        std::fs::create_dir_all(runtime.join("dir.mjs")).unwrap();
        assert!(accepted_runtime_script(&runtime, "dir.mjs").is_none());

        assert!(accepted_runtime_script(&runtime, "../worker-pool.mjs").is_none());
        assert!(accepted_runtime_script(&runtime, "worker-pool.js").is_none());
        assert!(accepted_runtime_script(&runtime, "").is_none());
    }

    /// The upward walk stops at the first ancestor that has the script, and
    /// the path it returns is the resolved one, not the one it was asked
    /// about — so `root/../../x` cannot smuggle a location past the check.
    #[test]
    fn the_upward_walk_finds_the_nearest_packaged_script() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("node_modules/ruvyxa/runtime");
        std::fs::create_dir_all(&runtime).unwrap();
        std::fs::write(runtime.join("worker-pool.mjs"), "export {};").unwrap();
        let deep = temp.path().join("apps/site/src");
        std::fs::create_dir_all(&deep).unwrap();

        let found = find_upwards(
            &deep,
            Path::new("node_modules/ruvyxa/runtime"),
            "worker-pool.mjs",
        )
        .unwrap();
        assert_eq!(
            found,
            ruvyxa_diagnostics::without_verbatim_prefix(
                &std::fs::canonicalize(runtime.join("worker-pool.mjs")).unwrap()
            )
        );
        assert!(
            find_upwards(
                &deep,
                Path::new("node_modules/ruvyxa/runtime"),
                "missing.mjs"
            )
            .is_none()
        );
    }
}

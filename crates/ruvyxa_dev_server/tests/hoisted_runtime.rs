//! Finding the installed package from an application in a monorepo.
//!
//! A file of its own because the case depends on the working directory, which
//! every test in one binary shares.

use std::path::Path;

/// `--root` defaults to `.`, so this is `cd apps/web && ruvyxa build` where the
/// package manager hoisted `ruvyxa` to the workspace root.
#[test]
fn the_default_root_finds_a_hoisted_package() {
    let workspace = tempfile::tempdir().unwrap();
    let runtime = workspace.path().join("node_modules/ruvyxa/runtime");
    std::fs::create_dir_all(&runtime).unwrap();
    std::fs::write(runtime.join("hoisted-probe.mjs"), "export {};").unwrap();
    let app = workspace.path().join("apps/web");
    std::fs::create_dir_all(&app).unwrap();

    let before = std::env::current_dir().unwrap();
    std::env::set_current_dir(&app).unwrap();
    let found = ruvyxa_dev_server::find_runtime_script(Path::new("."), "hoisted-probe.mjs");
    // Windows refuses to delete the working directory.
    std::env::set_current_dir(before).unwrap();

    assert!(found.is_some(), "`.` stopped the search at the application");
}

//! `ruvyxa start` and `ruvyxa preview`: run the server the build wrote.
//!
//! It is the same program a self-hosted deployment runs, so there is nothing
//! here about how a request is answered. This module finds it, checks what can
//! be checked before it starts, and hands over.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command as ProcessCommand, Stdio};
use std::time::{Duration, Instant};

use anyhow::Context;
use ruvyxa_dev_server::JavaScriptRuntime;

use crate::*;

/// How long a server this process started may take to answer its first request.
const READY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long one request to it may take: the server's own render limit and slack.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// The server a build wrote, and the runtime that will run it.
pub(crate) struct ProductionServer {
    root: PathBuf,
    entry: PathBuf,
    runtime: JavaScriptRuntime,
}

impl ProductionServer {
    /// Find the server recorded in `build.json`.
    ///
    /// Read from there rather than looked for on disk: `deploy/` outlives a
    /// change of runtime, and serving whichever server is lying there would
    /// serve an older build without a word.
    pub(crate) fn locate(root: &Path, config: &ProjectConfig) -> anyhow::Result<Self> {
        let out_dir = root.join(config.out_dir());
        let built = fs::read(out_dir.join("build.json"))
            .ok()
            .and_then(|source| serde_json::from_slice::<serde_json::Value>(&source).ok())
            .and_then(|build| serde_json::from_value::<BuiltServer>(build["server"].clone()).ok())
            .map(|server| (server.runtime, out_dir.join(server.entry)))
            .filter(|(_, entry)| entry.is_file());
        let Some((built_for, entry)) = built else {
            return Err(missing_build(
                root,
                &out_dir,
                "has no server in it. The last build was made by an older Ruvyxa or did not finish",
            ));
        };
        // The Node server runs on all three runtimes; the other two are written
        // against their own runtime's API.
        let runtime = match built_for {
            JavaScriptRuntime::Node => config.javascript_runtime(),
            other => other,
        };
        if runtime != config.javascript_runtime() {
            println!(
                "  {} this build is for {}; run `ruvyxa build --runtime {}` to change it",
                warn_text("note"),
                runtime.command(),
                config.javascript_runtime().command(),
            );
        }
        Ok(Self {
            // Absolute, because the server is started inside the project.
            entry: std::path::absolute(entry)?,
            root: std::path::absolute(root)?,
            runtime,
        })
    }

    /// The command that runs it. Its `.env` files come from the project root.
    fn command(&self, host: &str, port: u16) -> ProcessCommand {
        let mut command = ProcessCommand::new(self.runtime.executable());
        command
            .args(self.runtime.script_args())
            .arg(&self.entry)
            .current_dir(&self.root)
            .env("HOST", host)
            .env("PORT", port.to_string())
            .env("NODE_ENV", "production");
        command
    }

    /// Start it on a free local port, for a command that needs to ask it things.
    pub(crate) fn launch(&self) -> anyhow::Result<RunningServer> {
        let port = free_port()?;
        let mut command = self.command("127.0.0.1", port);
        stopping_with_this_process(&mut command);
        RunningServer::start(command, port, "production")
    }
}

/// A server owned by this process and stopped with it.
pub(crate) struct RunningServer {
    child: Child,
    port: u16,
}

impl RunningServer {
    /// Start `ruvyxa dev` for the project at `root`.
    pub(crate) fn development(root: &Path) -> anyhow::Result<Self> {
        let port = free_port()?;
        let mut command = ProcessCommand::new(std::env::current_exe()?);
        command
            .arg("dev")
            .arg("--root")
            .arg(root)
            .args(["--host", "127.0.0.1", "--port", &port.to_string()])
            .stdin(Stdio::null());
        Self::start(command, port, "development")
    }

    fn start(mut command: ProcessCommand, port: u16, name: &str) -> anyhow::Result<Self> {
        let child = command
            .stdout(Stdio::null())
            .spawn()
            .with_context(|| format!("failed to run {}", command.get_program().display()))?;
        let mut server = Self { child, port };
        let deadline = Instant::now() + READY_TIMEOUT;
        loop {
            if server
                .get("/__ruvyxa/health")
                .is_ok_and(|status| status == 200)
            {
                return Ok(server);
            }
            if let Some(status) = server.child.try_wait()? {
                anyhow::bail!("the {name} server exited before it was ready ({status})");
            }
            anyhow::ensure!(
                Instant::now() < deadline,
                "the {name} server did not answer within {} seconds",
                READY_TIMEOUT.as_secs()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// `GET` a path, read the whole answer, and return its status.
    pub(crate) fn get(&self, path: &str) -> anyhow::Result<u16> {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port))?;
        stream.set_read_timeout(Some(REQUEST_TIMEOUT))?;
        write!(
            stream,
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAccept: text/html\r\nConnection: close\r\n\r\n",
            request_target(path),
            self.port
        )?;
        let mut reader = BufReader::new(stream);
        let mut status = String::new();
        reader.read_line(&mut status)?;
        let status = status
            .split(' ')
            .nth(1)
            .and_then(|code| code.parse().ok())
            .with_context(|| format!("no HTTP status in {status:?}"))?;
        reader.read_to_end(&mut Vec::new())?;
        Ok(status)
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        // Already gone is the only way either fails, and is what is wanted.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> anyhow::Result<u16> {
    Ok(TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?
        .local_addr()?
        .port())
}

/// A route path as it is written on the wire.
fn request_target(path: &str) -> String {
    use std::fmt::Write as _;

    path.bytes().fold(String::new(), |mut target, byte| {
        if byte.is_ascii_graphic() && !matches!(byte, b'%' | b'?' | b'#') {
            target.push(char::from(byte));
        } else {
            let _ = write!(target, "%{byte:02X}");
        }
        target
    })
}

/// Tie the server's life to this process, however this process ends.
///
/// The server stops when its standard input closes, and the operating system
/// closes the other end even when this process is killed outright.
fn stopping_with_this_process(command: &mut ProcessCommand) -> &mut ProcessCommand {
    command
        .stdin(Stdio::piped())
        .env("RUVYXA_STOP_ON_STDIN_CLOSE", "1")
}

/// Serve the production build until it is told to stop.
pub(crate) async fn start(args: ServerArgs) -> anyhow::Result<()> {
    let config = load_project_config(&args.root)?;
    ensure_build_output_exists(&args, &config)?;
    let (host, port) = resolve_bind_address(
        &args,
        &config,
        |key| std::env::var(key).ok(),
        PRODUCTION_DEFAULT_HOST,
    )?;
    let server = ProductionServer::locate(&args.root, &config)?;
    // Asked here because the answer names the process that holds the port,
    // which the server's own `EADDRINUSE` does not.
    ruvyxa_dev_server::ensure_port_is_free(&host, port).await?;

    print_header("Server");
    print_field("mode", accent("Production"));
    print_field("root", path_text(&args.root));
    print_field("runtime", accent(server.runtime.command()));
    print_field("server", path_text(&server.entry));
    println!();
    std::io::stdout().flush()?;

    run(server.command(&host, port), server.runtime).await
}

/// Become the server, so a supervisor's signals reach it directly.
#[cfg(unix)]
#[expect(clippy::unused_async, reason = "the Windows half waits")]
async fn run(mut command: ProcessCommand, runtime: JavaScriptRuntime) -> anyhow::Result<()> {
    use std::os::unix::process::CommandExt;

    Err(command.exec()).with_context(|| format!("failed to run {}", runtime.command()))
}

/// Run the server beside this process, which Windows cannot replace.
#[cfg(not(unix))]
async fn run(mut command: ProcessCommand, runtime: JavaScriptRuntime) -> anyhow::Result<()> {
    let mut child = stopping_with_this_process(&mut command)
        .spawn()
        .with_context(|| format!("failed to run {}", runtime.command()))?;
    // Ctrl-C reaches both processes. The server drains and exits; this one only
    // has to outlive it.
    tokio::spawn(async { while tokio::signal::ctrl_c().await.is_ok() {} });
    let status = tokio::task::spawn_blocking(move || {
        // `wait` closes the child's standard input first, which would stop it.
        let _open = child.stdin.take();
        child.wait()
    })
    .await??;
    std::process::exit(status.code().unwrap_or(1));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(build: &serde_json::Value, files: &[&str]) -> tempfile::TempDir {
        let project = tempfile::tempdir().expect("temp dir");
        let out_dir = project.path().join(".ruvyxa");
        fs::create_dir_all(&out_dir).expect("out dir");
        fs::write(out_dir.join("build.json"), build.to_string()).expect("build.json");
        for file in files {
            let file = out_dir.join(file);
            fs::create_dir_all(file.parent().expect("parent")).expect("directory");
            fs::write(file, "").expect("file");
        }
        project
    }

    fn config(runtime: &str) -> ProjectConfig {
        serde_json::from_value(serde_json::json!({ "runtime": runtime })).expect("config")
    }

    #[test]
    fn serves_the_server_the_last_build_recorded() {
        let build = serde_json::json!({
            "server": { "runtime": "bun", "entry": "deploy/bun/server/index.mjs" }
        });
        let project = project(
            &build,
            &[
                "deploy/bun/server/index.mjs",
                "deploy/node/server/index.mjs",
            ],
        );
        // An older node server is there too, and the project asks for node.
        let server = ProductionServer::locate(project.path(), &config("node")).expect("server");
        assert_eq!(server.runtime, JavaScriptRuntime::Bun);
        assert!(server.entry.is_absolute());
        assert!(server.entry.ends_with("deploy/bun/server/index.mjs"));
    }

    #[test]
    fn the_node_server_runs_on_the_runtime_the_project_asks_for() {
        let build = serde_json::json!({
            "server": { "runtime": "node", "entry": "deploy/node/server/index.mjs" }
        });
        let project = project(&build, &["deploy/node/server/index.mjs"]);
        for (name, runtime) in [
            ("node", JavaScriptRuntime::Node),
            ("bun", JavaScriptRuntime::Bun),
            ("deno", JavaScriptRuntime::Deno),
        ] {
            let server = ProductionServer::locate(project.path(), &config(name)).expect("server");
            assert_eq!(server.runtime, runtime);
        }
    }

    #[test]
    fn a_build_without_a_server_is_a_missing_build() {
        let recorded = serde_json::json!({
            "server": { "runtime": "node", "entry": "deploy/node/server/index.mjs" }
        });
        for (build, files) in [
            // Older than this command, or stopped before the server was written.
            (serde_json::json!({}), vec!["deploy/node/server/index.mjs"]),
            (serde_json::json!({ "server": null }), vec![]),
            // Deleted since.
            (recorded, vec![]),
        ] {
            let project = project(&build, &files);
            let error = ProductionServer::locate(project.path(), &config("node"))
                .err()
                .expect("nothing to serve")
                .to_string();
            assert!(error.contains("RUV1015"), "{error}");
            assert!(error.contains("ruvyxa build"), "{error}");
        }
    }

    #[test]
    fn request_targets_are_encoded() {
        assert_eq!(request_target("/a/b-1"), "/a/b-1");
        assert_eq!(request_target("/ก b?c#d%"), "/%E0%B8%81%20b%3Fc%23d%25");
    }
}

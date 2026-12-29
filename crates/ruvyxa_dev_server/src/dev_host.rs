//! The JavaScript process that answers requests under `ruvyxa dev`.
//!
//! It runs `runtime/dev-server.mjs`, which is the program a deployment runs
//! with routes compiled on demand. This side starts it, tells it what an edit
//! changed, and starts it again when it stops. Both sides write one JSON
//! message per line; the header of `dev-server.mjs` lists them.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::Mutex as SyncMutex;
use ruvyxa_diagnostics::{Result, RuvyxaError};
use ruvyxa_graph::RouteEntry;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, oneshot};
use tracing::{debug, info, warn};

use crate::hmr_tracker::HmrTracker;
use crate::runtime_scripts::{find_runtime_script, runtime_env};
use crate::{JavaScriptRuntime, ServerConfig};

/// Marks the lines of the process's standard output that are for this side.
const MESSAGE_PREFIX: &str = "@ruvyxa ";

/// Startup imports the project's config and instrumentation, which may connect
/// to something. A process that is still silent after this is stuck.
const START_TIMEOUT: Duration = Duration::from_secs(60);

/// Applying an update only drops compiled modules.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(10);

/// How long the process may finish its requests once its input closes.
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

/// What the process knows about the project, sent whole with every update.
#[derive(Default, Serialize)]
pub(crate) struct HostState {
    pub(crate) routes: Vec<RouteEntry>,
    /// Documents of client-rendered routes, by route id.
    pub(crate) shells: BTreeMap<String, String>,
    pub(crate) head: HeadFragments,
    /// The version of each browser bundle served, by route path.
    pub(crate) artifacts: BTreeMap<String, String>,
}

/// What goes into the head of every page.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HeadFragments {
    pub(crate) styles: String,
    pub(crate) asset_links: String,
}

/// The files one save changed.
#[derive(Serialize)]
pub(crate) struct Edit {
    pub(crate) paths: Vec<PathBuf>,
    /// The change can reach a route that never read these files: one of them is
    /// new, or gone.
    pub(crate) everything: bool,
}

/// Why there is no process to answer, or why it could not.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct HostFailure {
    pub(crate) code: Option<String>,
    pub(crate) message: String,
    pub(crate) stack: Option<String>,
    pub(crate) file: Option<String>,
}

impl HostFailure {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            ..Self::default()
        }
    }
}

#[derive(Deserialize)]
struct HostMessage {
    ready: Option<bool>,
    fatal: Option<HostFailure>,
    ack: Option<u64>,
    #[serde(default)]
    restart: bool,
    inputs: Option<CompiledRoute>,
}

/// The files a route was compiled from, so an edit to one names the route.
#[derive(Deserialize)]
struct CompiledRoute {
    route: String,
    version: String,
    files: Vec<PathBuf>,
}

enum Slot {
    Stopped,
    Running(Box<HostProcess>),
    /// Kept until something changes, so that a config that throws is not run
    /// again for every request a page makes.
    Failed(HostFailure),
}

pub(crate) struct DevHost {
    script: PathBuf,
    runtime: JavaScriptRuntime,
    env: BTreeMap<String, String>,
    settings: serde_json::Value,
    state: SyncMutex<HostState>,
    /// Held while the process starts and while it applies an update, so a
    /// request that arrives meanwhile is answered from the new state.
    slot: Mutex<Slot>,
    tracker: Arc<HmrTracker>,
}

impl DevHost {
    pub(crate) fn new(config: &ServerConfig, tracker: Arc<HmrTracker>) -> Result<Self> {
        let script = find_runtime_script(&config.root, "dev-server.mjs").ok_or_else(|| {
            RuvyxaError::Message(
                "`ruvyxa dev` needs runtime/dev-server.mjs; reinstall the ruvyxa package".into(),
            )
        })?;
        let mut env = runtime_env(config)?;
        env.insert("HOST".into(), "127.0.0.1".into());
        env.insert("RUVYXA_DRAIN_DELAY".into(), "0".into());
        env.insert("RUVYXA_STOP_ON_STDIN_CLOSE".into(), "1".into());
        Ok(Self {
            script,
            runtime: config.runtime,
            env,
            settings: serde_json::json!({
                "root": absolute(&config.root),
                "publicDir": absolute(&config.public_dir),
                "generatedDir": config.discovery_dir.as_deref().map(absolute),
                "runtime": config.runtime.command(),
                "policy": config.policy,
                "i18n": config.i18n,
                "prebundle": config.prebundle_dependencies,
            }),
            state: SyncMutex::new(HostState::default()),
            slot: Mutex::new(Slot::Stopped),
            tracker,
        })
    }

    /// The port the process listens on, starting it if it is not running.
    pub(crate) async fn port(&self) -> std::result::Result<u16, HostFailure> {
        let mut slot = self.slot.lock().await;
        match &mut *slot {
            Slot::Running(process) => {
                if process.is_running() {
                    return Ok(process.port);
                }
                warn!("the development server process stopped; starting it again");
            }
            Slot::Failed(failure) => return Err(failure.clone()),
            Slot::Stopped => {}
        }
        self.start(&mut slot).await
    }

    /// Change what the process knows, naming the edit behind it if there was
    /// one. Returns whether the process was replaced to apply it.
    pub(crate) async fn update(
        &self,
        edit: Option<&Edit>,
        change: impl FnOnce(&mut HostState),
    ) -> bool {
        let mut slot = self.slot.lock().await;
        change(&mut self.state.lock());
        let Slot::Running(process) = &mut *slot else {
            // The next request starts it, with the new state.
            *slot = Slot::Stopped;
            return false;
        };
        let update = {
            let state = self.state.lock();
            serde_json::json!({ "state": &*state, "changed": edit })
        };
        match process.apply(update).await {
            Ok(false) => return false,
            Ok(true) => info!("an edit changed what runs when the server starts; restarting it"),
            Err(error) => {
                warn!(%error, "the development server process did not take an update; restarting it");
            }
        }
        // A failure is kept in the slot, and shown to the next request.
        let _ = self.start(&mut slot).await;
        true
    }

    pub(crate) async fn stop(&self) {
        let mut slot = self.slot.lock().await;
        if let Slot::Running(process) = std::mem::replace(&mut *slot, Slot::Stopped) {
            process.stop().await;
        }
    }

    async fn start(&self, slot: &mut Slot) -> std::result::Result<u16, HostFailure> {
        if let Slot::Running(process) = std::mem::replace(slot, Slot::Stopped) {
            process.stop().await;
        }
        match self.launch().await {
            Ok(process) => {
                let port = process.port;
                *slot = Slot::Running(Box::new(process));
                Ok(port)
            }
            Err(failure) => {
                *slot = Slot::Failed(failure.clone());
                Err(failure)
            }
        }
    }

    async fn launch(&self) -> std::result::Result<HostProcess, HostFailure> {
        let failed = |action: &str, error: std::io::Error| {
            HostFailure::new(format!(
                "{} could not {action}: {error}",
                self.runtime.command()
            ))
        };
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))
            .and_then(|listener| listener.local_addr())
            .map_err(|error| failed("be given a port", error))?
            .port();
        let mut child = Command::new(self.runtime.executable())
            .args(self.runtime.script_args())
            .arg(&self.script)
            .envs(&self.env)
            .env("PORT", port.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| failed("start", error))?;
        let mut input = child.stdin.take().expect("stdin was piped");
        let output = child.stdout.take().expect("stdout was piped");

        let settings = {
            let mut settings = self.settings.clone();
            settings["state"] = serde_json::json!(&*self.state.lock());
            format!("{settings}\n")
        };
        input
            .write_all(settings.as_bytes())
            .await
            .map_err(|error| failed("read its settings", error))?;

        let acknowledgements = Acknowledgements::default();
        let (started, starting) = oneshot::channel();
        tokio::spawn(read_messages(
            output,
            started,
            Arc::clone(&acknowledgements),
            Arc::clone(&self.tracker),
        ));
        match tokio::time::timeout(START_TIMEOUT, starting).await {
            Ok(Ok(Ok(()))) => Ok(HostProcess {
                child,
                input,
                port,
                acknowledgements,
            }),
            Ok(Ok(Err(failure))) => Err(failure),
            Ok(Err(_)) => Err(HostFailure::new(
                "The development server stopped while starting. Its output is in the terminal.",
            )),
            Err(_) => Err(HostFailure::new(format!(
                "The development server did not start within {} seconds. \
                 Check instrumentation.ts and ruvyxa.config.ts for something that never finishes.",
                START_TIMEOUT.as_secs()
            ))),
        }
    }
}

/// Updates waiting for the process to say it applied them.
type Acknowledgements = Arc<SyncMutex<HashMap<u64, oneshot::Sender<bool>>>>;

struct HostProcess {
    child: Child,
    input: ChildStdin,
    port: u16,
    acknowledgements: Acknowledgements,
}

impl HostProcess {
    fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Returns whether the process has to be replaced for the update to hold.
    async fn apply(&mut self, mut update: serde_json::Value) -> std::io::Result<bool> {
        static NEXT_UPDATE: AtomicU64 = AtomicU64::new(1);

        let id = NEXT_UPDATE.fetch_add(1, Ordering::Relaxed);
        update["id"] = id.into();
        let (applied, applying) = oneshot::channel();
        self.acknowledgements.lock().insert(id, applied);
        self.input
            .write_all(format!("{update}\n").as_bytes())
            .await?;
        match tokio::time::timeout(UPDATE_TIMEOUT, applying).await {
            Ok(Ok(restart)) => Ok(restart),
            Ok(Err(_)) => Err(std::io::ErrorKind::BrokenPipe.into()),
            Err(_) => Err(std::io::ErrorKind::TimedOut.into()),
        }
    }

    async fn stop(self) {
        let Self {
            mut child, input, ..
        } = self;
        // Closing its input is how it is asked to stop.
        drop(input);
        if tokio::time::timeout(STOP_TIMEOUT, child.wait())
            .await
            .is_err()
        {
            debug!("the development server process did not stop in time; ending it");
            let _ = child.kill().await;
        }
    }
}

/// Read what the process writes until it ends. Lines that are not messages are
/// the project's own output.
async fn read_messages(
    output: ChildStdout,
    started: oneshot::Sender<std::result::Result<(), HostFailure>>,
    acknowledgements: Acknowledgements,
    tracker: Arc<HmrTracker>,
) {
    let mut started = Some(started);
    let mut lines = BufReader::new(output).split(b'\n');
    while let Ok(Some(line)) = lines.next_segment().await {
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end_matches('\r');
        let Some(message) = line
            .strip_prefix(MESSAGE_PREFIX)
            .and_then(|message| serde_json::from_str::<HostMessage>(message).ok())
        else {
            println!("{line}");
            continue;
        };
        if message.ready == Some(true)
            && let Some(started) = started.take()
        {
            let _ = started.send(Ok(()));
        }
        if let Some(failure) = message.fatal
            && let Some(started) = started.take()
        {
            let _ = started.send(Err(failure));
        }
        if let Some(applied) = message
            .ack
            .and_then(|id| acknowledgements.lock().remove(&id))
        {
            let _ = applied.send(message.restart);
        }
        if let Some(compiled) = message.inputs {
            tracker.register_versioned_route(&compiled.route, &compiled.version, &compiled.files);
        }
    }
    // Dropping the senders tells whoever waits that no answer is coming.
    acknowledgements.lock().clear();
}

fn absolute(path: &Path) -> String {
    ruvyxa_diagnostics::normalized_canonical_path(path)
        .display()
        .to_string()
}

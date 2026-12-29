//! The server behind `ruvyxa dev`.
//!
//! It watches the project, compiles browser modules, and tells the browser what
//! an edit changed. Pages, API routes, and files are answered by the program a
//! deployment runs, which [`dev_host`] keeps going and [`proxy`] passes
//! requests to. The crate also holds what `ruvyxa build` shares with it: the
//! JavaScript worker pool, style collection, and document assembly.

use std::collections::BTreeSet;
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::get;
use ruvyxa_bundler::JsxRuntime;
use ruvyxa_diagnostics::{Result, RuvyxaError};
use ruvyxa_graph::{
    DiscoverOptions, I18nRouting, RenderStrategy, RouteKind, RouteManifest, discover_routes,
};
use serde::Deserialize;
use tokio::sync::{SetOnce, broadcast};
use tracing::info;

mod action_reference;
mod cli_output;
mod client_bundles;
mod dev_host;
mod devtools;
mod env_file;
mod framework_endpoints;
mod hmr_endpoint;
mod hmr_message;
mod hmr_tracker;
mod html_document;
mod i18n;
mod origin;
mod port_binding;
mod postcss;
pub mod process;
mod proxy;
mod response;
mod router;
mod runtime_scripts;
mod static_assets;
mod style;
mod trace;
mod watcher;
mod worker_pool;
mod worker_protocol;

pub use action_reference::action_reference_id;
pub use env_file::project_env;
pub use hmr_tracker::{HmrEventType, HmrTracker, HmrUpdate};
pub use html_document::{
    BOOTSTRAP_ELEMENT_ID, CsrShell, bootstrap_data_block, csr_shell_html, escape_html,
    hydration_loader_source, hydration_loader_url, localize_document, rsc_payload_block,
    safe_json_for_script,
};
pub use port_binding::ensure_port_is_free;
pub use postcss::PostcssRunner;
pub use router::RadixRouter;
pub use runtime_scripts::{apply_production_node_env, find_runtime_script};
pub use static_assets::{
    DEFAULT_VIEWPORT_META, document_head_defaults, public_asset_links, style_head_tag,
};
pub use style::{StyleCollection, collect_styles, collect_styles_for_build, minify_css};
pub use worker_pool::{NodeWorkerPool, RenderSsgRequest};
pub use worker_protocol::{ServerReferenceSource, StaticParamSegment, StaticParamsRoute};

use cli_output::{accent, info, link, note, number, ok, path_text, print_field, print_header};
use client_bundles::ClientBundles;
use dev_host::{DevHost, HeadFragments};
use devtools::DevToolsMetrics;
use port_binding::{PORT_FALLBACK_SCAN_LIMIT, bind_listeners};
use watcher::{WatcherRuntime, format_update_elapsed, start_watcher, watch_paths};

/// The action payload ceiling a project that configures none is given.
///
/// `pub` because it is the *deployed* default as well as this host's:
/// `ruvyxa build` writes the effective security policy into `build.json` for
/// `createHandler` to read, and it wrote its own `1024 * 1024` there. Two
/// literals for one decision is how `defaultMaxWidth` shipped a deployment
/// that re-encoded images at a quality the project never chose, for the
/// projects that set no value and so have nothing in the manifest to correct
/// it. Held across the language boundary by
/// `tests/fixtures/request-body-limit-conformance.json`.
pub const MAX_ACTION_BODY_BYTES: usize = 1024 * 1024;
/// The API-route payload ceiling a project that configures none is given.
///
/// `pub` for the reason [`MAX_ACTION_BODY_BYTES`] is.
pub const MAX_API_BODY_BYTES: usize = 10 * 1024 * 1024;
/// Absolute upper bound for action payload buffering, regardless of project config.
pub const MAX_ACTION_BODY_LIMIT_BYTES: usize = 16 * 1024 * 1024;
/// Absolute upper bound for API payload buffering, regardless of project config.
pub const MAX_API_BODY_LIMIT_BYTES: usize = 256 * 1024 * 1024;
/// Server-action calls a client may make per window before it is refused.
///
/// `pub` for the reason [`MAX_ACTION_BODY_BYTES`] is.
pub const ACTION_RATE_LIMIT_MAX: usize = 600;
/// The window [`ACTION_RATE_LIMIT_MAX`] is counted over.
///
/// `pub` for the reason [`MAX_ACTION_BODY_BYTES`] is.
pub const ACTION_RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
// A default above the ceiling the config check enforces is a value no project
// could ask for and this host would use anyway. Checked at compile time rather
// than in a test, because there is no run in which it could differ.
const _: () = assert!(MAX_ACTION_BODY_BYTES <= MAX_ACTION_BODY_LIMIT_BYTES);
const _: () = assert!(MAX_API_BODY_BYTES <= MAX_API_BODY_LIMIT_BYTES);
const _: () = assert!(ACTION_RATE_LIMIT_MAX <= MAX_ACTION_RATE_LIMIT_REQUESTS);
pub const MAX_ACTION_RATE_LIMIT_REQUESTS: usize = 10_000;
pub const MAX_ACTION_RATE_LIMIT_WINDOW_SECS: u64 = 86_400;

/// JavaScript runtime used for Ruvyxa's config, render, and project worker processes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JavaScriptRuntime {
    #[default]
    Node,
    Bun,
    Deno,
}

impl JavaScriptRuntime {
    #[must_use]
    pub const fn command(self) -> &'static str {
        match self {
            Self::Node => "node",
            Self::Bun => "bun",
            Self::Deno => "deno",
        }
    }

    /// Arguments that must precede a JavaScript entry point for this runtime.
    ///
    /// Deno is permission-secure by default while Node and Bun are not. Ruvyxa's
    /// local tool processes execute trusted project config and need
    /// filesystem, environment, process, network, and native-addon access, so
    /// local development deliberately uses the equivalent unrestricted mode.
    #[must_use]
    pub const fn script_args(self) -> &'static [&'static str] {
        match self {
            Self::Node | Self::Bun => &[],
            Self::Deno => &["run", "-A", "--no-prompt", "--node-modules-dir=manual"],
        }
    }

    /// Executable used to launch the runtime process.
    ///
    /// Windows package-manager shims commonly expose Bun as `bun.cmd` instead
    /// of `bun.exe`. Launching the shim through `cmd.exe` can corrupt JSON
    /// arguments, so resolve the Bun package executable behind the shim first.
    ///
    /// After that comes the directory each runtime's own installer writes to.
    /// Both add it to `PATH`, and a shell that has not been restarted since —
    /// or a tool launched from one that never had it — sees neither the
    /// executable nor the shim. On the machine this was written on, Deno 2.9.5
    /// was installed at `~/.deno/bin/deno.exe` and `ruvyxa doctor` reported it
    /// missing, so `--runtime deno` could not be selected at all.
    #[must_use]
    pub fn executable(self) -> std::path::PathBuf {
        match self {
            Self::Node => std::path::PathBuf::from(self.command()),
            Self::Bun => {
                #[cfg(windows)]
                if let Some(executable) = bun_executable_from_path() {
                    return executable;
                }
                installer_home_executable(self)
                    .unwrap_or_else(|| std::path::PathBuf::from(self.command()))
            }
            Self::Deno => {
                #[cfg(windows)]
                if let Some(executable) = deno_executable_from_path() {
                    return executable;
                }
                installer_home_executable(self)
                    .unwrap_or_else(|| std::path::PathBuf::from(self.command()))
            }
        }
    }

    #[must_use]
    pub fn is_available(self) -> bool {
        // Bounded: a runtime that cannot answer `--version` promptly is not a
        // usable runtime, and this probe runs during `doctor` and during
        // runtime auto-detection, where hanging would strand the whole command.
        let mut command = std::process::Command::new(self.executable());
        command.arg("--version");
        crate::process::output_with_timeout(&mut command, crate::process::PROBE_TIMEOUT)
            .is_ok_and(|output| output.status.success())
    }

    /// Select the default JavaScript runtime for an installation.
    ///
    /// Node remains the preferred runtime for compatibility. Bun is selected
    /// only when Node is unavailable and Bun can be executed. If neither
    /// runtime is installed, keep Node as the diagnostic target so the
    /// resulting process error names the conventional runtime.
    ///
    /// Answered once per process. Every probe is a `--version` process spawn,
    /// and a single build asks this question from route discovery, style
    /// collection, bundling, and pre-rendering; the set of installed runtimes
    /// cannot change underneath one command, so asking again only costs
    /// spawns. A build of the demo used to spend a fifth of its warm total
    /// here.
    #[must_use]
    pub fn detect() -> Self {
        static DETECTED: std::sync::OnceLock<JavaScriptRuntime> = std::sync::OnceLock::new();
        *DETECTED.get_or_init(|| Self::detect_by(|runtime| runtime.is_available()))
    }

    /// The detection rule, asking `available` about one runtime at a time.
    ///
    /// The probe is consulted in preference order and stops at the first
    /// runtime that answers, so the ordinary case — Node installed — costs one
    /// spawn instead of three. Taking the probe as an argument is also what
    /// lets the rule be tested without three runtimes on the machine.
    #[must_use]
    pub fn detect_by(mut available: impl FnMut(Self) -> bool) -> Self {
        Self::DETECTION_ORDER
            .into_iter()
            .find(|runtime| available(*runtime))
            .unwrap_or(Self::Node)
    }

    #[must_use]
    pub fn from_availability(
        node_available: bool,
        bun_available: bool,
        deno_available: bool,
    ) -> Self {
        Self::detect_by(|runtime| match runtime {
            Self::Node => node_available,
            Self::Bun => bun_available,
            Self::Deno => deno_available,
        })
    }

    /// Preference order for auto-detection, stated once so the eager and lazy
    /// callers cannot come to disagree about it.
    const DETECTION_ORDER: [Self; 3] = [Self::Node, Self::Bun, Self::Deno];
}

/// Where a runtime's own installer puts it, under a home directory.
///
/// Split from the lookup so the rule can be tested without a home directory to
/// stand in for the real one. Bun installs to `~/.bun/bin` and Deno to
/// `~/.deno/bin`; both are named after the runtime, so the directory follows
/// from [`JavaScriptRuntime::command`] rather than from a second list that
/// could disagree with it.
fn runtime_home_executable(
    runtime: JavaScriptRuntime,
    home: &std::path::Path,
) -> Option<std::path::PathBuf> {
    let file = if cfg!(windows) {
        format!("{}.exe", runtime.command())
    } else {
        runtime.command().to_string()
    };
    let candidate = home
        .join(format!(".{}", runtime.command()))
        .join("bin")
        .join(file);
    candidate.is_file().then_some(candidate)
}

fn installer_home_executable(runtime: JavaScriptRuntime) -> Option<std::path::PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    runtime_home_executable(runtime, std::path::Path::new(&home))
}

#[cfg(windows)]
fn bun_executable_from_path() -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path) {
        let direct = directory.join("bun.exe");
        if direct.is_file() {
            return Some(direct);
        }
        if directory.join("bun.cmd").is_file() {
            let package_executable = directory.join("node_modules/bun/bin/bun.exe");
            if package_executable.is_file() {
                return Some(package_executable);
            }
        }
    }
    None
}

#[cfg(windows)]
fn deno_executable_from_path() -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path) {
        let direct = directory.join("deno.exe");
        if direct.is_file() {
            return Some(direct);
        }
        if directory.join("deno.cmd").is_file() {
            for candidate in [
                directory.join("node_modules/deno/deno.exe"),
                directory.join("node_modules/deno/node_modules/@deno/win32-x64/deno.exe"),
            ] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// A callback run with every freshly discovered route manifest.
///
/// The dev server owns route discovery and re-runs it when the watcher
/// invalidates its cache, which is exactly when generated artifacts derived
/// from the route set — today, the typed-routes declaration file — go stale.
/// Exposing the moment is cheaper and more correct than having the CLI watch
/// the same directory a second time and race the server's own scan.
///
/// A panic in the observer is caught and reported rather than allowed to take
/// the request down with it: this is a developer convenience running on the
/// request path, and a failure to write a `.d.ts` must not stop a page from
/// rendering.
#[derive(Clone)]
pub struct RouteManifestObserver(Arc<dyn Fn(&RouteManifest) + Send + Sync>);

impl RouteManifestObserver {
    pub fn new(observe: impl Fn(&RouteManifest) + Send + Sync + 'static) -> Self {
        Self(Arc::new(observe))
    }

    /// Hand a freshly discovered manifest to the observer.
    ///
    /// Public because an observer composes: `ruvyxa dev` installs one that
    /// regenerates both the typed-routes file and the discovery documents, and
    /// the composed observer forwards to the one it wraps.
    pub fn notify(&self, manifest: &RouteManifest) {
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.0)(manifest))).is_err() {
            tracing::warn!(
                "route manifest observer panicked; generated route artifacts may be stale"
            );
        }
    }
}

impl std::fmt::Debug for RouteManifestObserver {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("RouteManifestObserver")
    }
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub root: PathBuf,
    pub app_dir: PathBuf,
    pub public_dir: PathBuf,
    /// Where generated discovery files (`sitemap.xml`, `robots.txt`) are
    /// written, consulted after `public/`. A build publishes them instead.
    pub discovery_dir: Option<PathBuf>,
    pub host: String,
    pub port: u16,
    pub cache_route_manifest: bool,
    pub cache_css: bool,
    /// Additional project-relative global stylesheet files or directories.
    pub style_entries: Vec<PathBuf>,
    /// Compile the first page before a browser asks for it.
    pub prebundle_dependencies: bool,
    /// JavaScript runtime used by the server process and every worker.
    pub runtime: JavaScriptRuntime,
    pub jsx_runtime: JsxRuntime,
    /// The language level browser modules are written down to.
    pub es_target: ruvyxa_bundler::EsTarget,
    /// Show what went wrong in the browser.
    pub error_overlay: bool,
    /// Expose runtime route traces from the development diagnostics endpoint.
    pub debug_traces: bool,
    /// Apply Ruvyxa's default security response headers.
    pub security_headers: bool,
    /// The `runtime` and `security` settings a build records in `build.json`,
    /// handed to the server process as they are.
    pub policy: serde_json::Value,
    /// Notified whenever route discovery runs, so generated artifacts derived
    /// from the route set stay in step with it.
    pub route_manifest_observer: Option<RouteManifestObserver>,
    pub default_render_strategy: Option<RenderStrategy>,
    pub default_revalidate: Option<u64>,
    /// Validated file-system locale routing policy.
    pub i18n: Option<I18nRouting>,
    /// What the document of a client-rendered page says about the site.
    pub shell: CsrShell,
}

impl ServerConfig {
    pub fn dev(root: impl Into<PathBuf>, host: impl Into<String>, port: u16) -> Self {
        let root = root.into();
        Self {
            app_dir: root.join("app"),
            public_dir: root.join("public"),
            discovery_dir: None,
            root,
            host: host.into(),
            port,
            cache_route_manifest: true,
            cache_css: true,
            style_entries: Vec::new(),
            prebundle_dependencies: true,
            runtime: JavaScriptRuntime::detect(),
            jsx_runtime: JsxRuntime::Automatic,
            es_target: ruvyxa_bundler::EsTarget::EsNext,
            error_overlay: true,
            debug_traces: false,
            security_headers: true,
            policy: serde_json::Value::Null,
            route_manifest_observer: None,
            default_render_strategy: None,
            default_revalidate: None,
            i18n: None,
            shell: CsrShell::default(),
        }
    }
}

pub(crate) struct AppState {
    config: ServerConfig,
    reload_tx: broadcast::Sender<String>,
    runtime_cache: Arc<RuntimeCache>,
    worker_pool: Arc<NodeWorkerPool>,
    client_bundles: Arc<ClientBundles>,
    hmr_tracker: Arc<HmrTracker>,
    devtools: DevToolsMetrics,
    edit_traces: Arc<trace::TraceStore>,
    host: Arc<DevHost>,
    client: proxy::HostClient,
    /// Set once the project has been read, which the first request waits for.
    prepared: SetOnce<()>,
    /// Why the project's routes or styles could not be read, until an edit
    /// changes that.
    problem: Problem,
}

type Problem = Arc<parking_lot::RwLock<Option<Arc<RuvyxaError>>>>;

#[derive(Default)]
pub(crate) struct RuntimeCache {
    routes: tokio::sync::RwLock<CacheSlot<RouteCacheEntry>>,
    styles: tokio::sync::RwLock<CacheSlot<StyleCacheEntry>>,
    /// `<link>` tags derived from the public directory's contents.
    ///
    /// Resolved once and reused. `public_asset_links` stats the public directory
    /// to decide which tags to emit, and every page render called it — a
    /// blocking filesystem syscall on a Tokio worker thread, per request, for an
    /// answer that only changes when the watcher invalidates this cache.
    asset_links: tokio::sync::RwLock<CacheSlot<Arc<str>>>,
    /// The synthesized `route-manifest.json` body `ruvyxa dev` serves.
    ///
    /// Rebuilt only when something on disk changed. Building it asks the worker
    /// pool for every page route's browser bundle — the bundle's hash is the
    /// `artifactVersion` the client router compares against — and the browser
    /// fetches this table on every document load, so the answer was being
    /// recomputed across every route of the project for each one. On the demo
    /// that made a manifest request cost more than sixty milliseconds against a
    /// page's two tenths of one.
    client_routes: tokio::sync::RwLock<CacheSlot<Arc<str>>>,
}

/// One independently invalidated cache generation.
///
/// Filesystem work intentionally runs without holding the lock. The generation
/// prevents a result that started before a watcher invalidation from becoming
/// the new cached value after that invalidation has already completed.
#[derive(Debug)]
struct CacheSlot<T> {
    generation: u64,
    value: Option<T>,
}

impl<T> Default for CacheSlot<T> {
    fn default() -> Self {
        Self {
            generation: 0,
            value: None,
        }
    }
}

impl<T> CacheSlot<T> {
    fn with_value(value: T) -> Self {
        Self {
            generation: 0,
            value: Some(value),
        }
    }

    fn insert_if_current(&mut self, generation: u64, value: T) -> bool {
        if self.generation != generation || self.value.is_some() {
            return false;
        }
        self.value = Some(value);
        true
    }

    fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.value = None;
    }
}

#[derive(Clone)]
struct RouteCacheEntry {
    manifest: Arc<RouteManifest>,
    router: Arc<RadixRouter>,
}

impl RouteCacheEntry {
    fn new(manifest: RouteManifest) -> Self {
        let manifest = Arc::new(manifest);
        let router = Arc::new(RadixRouter::compile(&manifest));
        Self { manifest, router }
    }

    fn pair(&self) -> (Arc<RouteManifest>, Arc<RadixRouter>) {
        (Arc::clone(&self.manifest), Arc::clone(&self.router))
    }
}

#[derive(Debug, Clone)]
struct StyleCacheEntry {
    css: String,
    files: BTreeSet<PathBuf>,
}

impl RuntimeCache {
    fn with_manifest(manifest: RouteManifest) -> Self {
        Self {
            routes: tokio::sync::RwLock::new(CacheSlot::with_value(RouteCacheEntry::new(manifest))),
            styles: tokio::sync::RwLock::new(CacheSlot::default()),
            asset_links: tokio::sync::RwLock::new(CacheSlot::default()),
            client_routes: tokio::sync::RwLock::new(CacheSlot::default()),
        }
    }

    /// The cached client route table, or the generation a rebuild must install
    /// against.
    ///
    /// Split in two rather than taking a builder closure because building the
    /// table needs the whole [`AppState`] this cache is a field of. The
    /// generation is what stops a build that started before a watcher event
    /// from installing its stale answer afterwards.
    pub(crate) async fn cached_client_routes(&self) -> std::result::Result<Arc<str>, u64> {
        let cached = self.client_routes.read().await;
        match cached.value.as_ref() {
            Some(body) => Ok(Arc::clone(body)),
            None => Err(cached.generation),
        }
    }

    /// Install a table built against `generation`.
    ///
    /// `None` means the generation moved while it was being built, so the table
    /// describes a tree that has already changed and the caller has to build
    /// again rather than serve it.
    pub(crate) async fn store_client_routes(
        &self,
        generation: u64,
        body: Arc<str>,
    ) -> Option<Arc<str>> {
        let mut cached = self.client_routes.write().await;
        if let Some(existing) = cached.value.as_ref() {
            return Some(Arc::clone(existing));
        }
        cached
            .insert_if_current(generation, Arc::clone(&body))
            .then_some(body)
    }

    /// Drop the client route table alone.
    ///
    /// Called for *every* watcher event, including the selective ones that keep
    /// the route manifest and the collected CSS. Those are selective because a
    /// component edit changes neither — but it does change the bundle that
    /// component is in, and the table advertises that bundle's hash. Keeping it
    /// across such an edit tells the router the bundle it already has is
    /// current, and the soft navigation renders the code from before the save.
    pub(crate) async fn invalidate_client_routes(&self) {
        self.client_routes.write().await.invalidate();
    }

    /// Public-directory `<link>` tags, resolved on first use.
    async fn asset_links(&self, config: &ServerConfig) -> Arc<str> {
        loop {
            let generation = {
                let cached = self.asset_links.read().await;
                if let Some(links) = cached.value.as_ref() {
                    return Arc::clone(links);
                }
                cached.generation
            };

            // The directory scan touches the filesystem, so keep it off the async
            // worker thread like every other blocking read on this path.
            let public_dir = config.public_dir.clone();
            let links: Arc<str> =
                tokio::task::spawn_blocking(move || Arc::from(public_asset_links(&public_dir)))
                    .await
                    .unwrap_or_else(|_| Arc::from(""));

            let mut cached = self.asset_links.write().await;
            if let Some(links) = cached.value.as_ref() {
                return Arc::clone(links);
            }
            if cached.insert_if_current(generation, Arc::clone(&links)) {
                return links;
            }
        }
    }

    async fn router(
        &self,
        config: &ServerConfig,
    ) -> Result<(Arc<RouteManifest>, Arc<RadixRouter>)> {
        self.route_snapshot(config).await
    }

    /// Return route discovery and matching as one generation. `RadixRouter`
    /// stores manifest indices, so either value is meaningless without the
    /// other and they must never be cached or refreshed independently.
    async fn route_snapshot(
        &self,
        config: &ServerConfig,
    ) -> Result<(Arc<RouteManifest>, Arc<RadixRouter>)> {
        if !config.cache_route_manifest {
            let entry = RouteCacheEntry::new(discover_routes_off_thread(config).await?);
            observe_manifest(config, &entry.manifest);
            return Ok(entry.pair());
        }

        loop {
            let generation = {
                let cached = self.routes.read().await;
                if let Some(entry) = cached.value.as_ref() {
                    return Ok(entry.pair());
                }
                cached.generation
            };

            let discovered = RouteCacheEntry::new(discover_routes_off_thread(config).await?);
            let entry = {
                let mut cached = self.routes.write().await;
                if let Some(entry) = cached.value.as_ref() {
                    return Ok(entry.pair());
                }
                if !cached.insert_if_current(generation, discovered.clone()) {
                    continue;
                }
                discovered
            };
            observe_manifest(config, &entry.manifest);
            return Ok(entry.pair());
        }
    }

    /// The project's stylesheet, collected on first use.
    async fn styles(&self, config: &ServerConfig) -> Result<String> {
        if !config.cache_css {
            let css = collect_styles_off_thread(config).await?.css;
            return Ok(css);
        }

        loop {
            let generation = {
                let cached = self.styles.read().await;
                if let Some(styles) = cached.value.as_ref() {
                    return Ok(styles.css.clone());
                }
                cached.generation
            };

            let collection = collect_styles_off_thread(config).await?;
            let css = collection.css;
            let entry = StyleCacheEntry {
                css: css.clone(),
                files: collection
                    .files
                    .into_iter()
                    .map(|path| normalize_cache_path(&path))
                    .collect(),
            };
            let mut cached = self.styles.write().await;
            if let Some(styles) = cached.value.as_ref() {
                return Ok(styles.css.clone());
            }
            if cached.insert_if_current(generation, entry) {
                return Ok(css);
            }
        }
    }

    /// Invalidate cached CSS only when a watched event changed a CSS source
    /// collected for the current style graph. This preserves the style cache
    /// for component-only HMR updates.
    ///
    /// An empty slot is not the same question. The file set is only known once
    /// a collection has finished, so before that this cannot decide whether a
    /// change matters — and answering "it does not" is what lets a collection
    /// already in flight install CSS it read before the save. The generation is
    /// exactly the mechanism for revoking that right, so an empty slot is
    /// bumped rather than left alone.
    async fn invalidate_styles_for_paths(&self, paths: &[PathBuf]) -> bool {
        let changed = paths
            .iter()
            .map(|path| normalize_cache_path(path))
            .collect::<BTreeSet<_>>();
        let mut styles = self.styles.write().await;
        let Some(cached) = styles.value.as_ref() else {
            styles.invalidate();
            return true;
        };
        let intersects = !cached.files.is_disjoint(&changed);
        if intersects {
            styles.invalidate();
        }
        intersects
    }

    async fn invalidate(&self) {
        self.routes.write().await.invalidate();
        self.styles.write().await.invalidate();
        self.asset_links.write().await.invalidate();
        self.client_routes.write().await.invalidate();
    }
}

async fn discover_routes_off_thread(config: &ServerConfig) -> Result<RouteManifest> {
    let options = discover_options(config);
    tokio::task::spawn_blocking(move || discover_routes(options))
        .await
        .map_err(|error| RuvyxaError::Message(format!("Route discovery task failed: {error}")))?
}

async fn collect_styles_off_thread(config: &ServerConfig) -> Result<StyleCollection> {
    let root = config.root.clone();
    let app_dir = config.app_dir.clone();
    let entries = config.style_entries.clone();
    let runtime = config.runtime;
    tokio::task::spawn_blocking(move || collect_styles(&root, &app_dir, &entries, runtime))
        .await
        .map_err(|error| RuvyxaError::Message(format!("Style collection task failed: {error}")))?
}

fn normalize_cache_path(path: &Path) -> PathBuf {
    let absolute = if path.exists() {
        ruvyxa_diagnostics::normalized_canonical_path(path)
    } else if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|current_dir| current_dir.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };

    #[cfg(windows)]
    {
        PathBuf::from(absolute.to_string_lossy().to_ascii_lowercase())
    }
    #[cfg(not(windows))]
    {
        absolute
    }
}

/// Hand a freshly discovered manifest to the configured observer, if any.
fn observe_manifest(config: &ServerConfig, manifest: &RouteManifest) {
    if let Some(observer) = &config.route_manifest_observer {
        observer.notify(manifest);
    }
}

pub(crate) fn discover_options(config: &ServerConfig) -> DiscoverOptions {
    DiscoverOptions::new(&config.app_dir)
        .with_rendering_defaults(config.default_render_strategy, config.default_revalidate)
        .with_i18n(config.i18n.clone())
}

/// Read the project again and tell the server process.
///
/// Returns whether the process was replaced, because `edit` changed what only
/// runs when it starts.
pub(crate) async fn refresh_host(
    config: &ServerConfig,
    runtime_cache: &RuntimeCache,
    host: &DevHost,
    problem: &Problem,
    edit: Option<&dev_host::Edit>,
) -> bool {
    let read = async {
        let (manifest, _) = runtime_cache.route_snapshot(config).await?;
        let styles = runtime_cache.styles(config).await?;
        Ok::<_, RuvyxaError>((manifest, styles))
    };
    let (manifest, styles) = match read.await {
        Ok(read) => read,
        Err(error) => {
            tracing::error!(%error, "the project could not be read");
            *problem.write() = Some(Arc::new(error));
            return false;
        }
    };
    let asset_links = runtime_cache.asset_links(config).await;
    let head = HeadFragments {
        styles: style_head_tag(None, &styles) + html_document::hmr_client_script(),
        asset_links: asset_links.to_string(),
    };
    let shells = manifest
        .routes
        .iter()
        .filter(|route| {
            route.render.strategy == RenderStrategy::Csr && !route.path.contains(['[', '*'])
        })
        .map(|route| {
            let shell = csr_shell_html(
                &route.path,
                &html_document::dev_client_url(&route.path),
                "",
                &head.asset_links,
                &head.styles,
                &config.shell,
            );
            (route.id.clone(), shell)
        })
        .collect();
    let restarted = host
        .update(edit, |state| {
            state.routes.clone_from(&manifest.routes);
            state.shells = shells;
            state.head = head;
            state.artifacts.clear();
        })
        .await;
    *problem.write() = None;
    restarted
}

/// Assemble the route table: development tools here, everything else on to the
/// server process.
///
/// A project route never shadows a tool, because the fallback is asked last.
fn build_app_router(security_headers: bool, state: Arc<AppState>) -> Router {
    use framework_endpoints::{
        client_bundle, client_manifest, client_vendor, devtools_dashboard, devtools_data,
        hydration_loader, trace_ack_endpoint, trace_endpoint,
    };

    Router::new()
        .route("/__ruvyxa/client", get(client_bundle))
        .route("/__ruvyxa/hydration-loader.js", get(hydration_loader))
        .route("/__ruvyxa/client/route-manifest.json", get(client_manifest))
        .route("/__ruvyxa/client/vendor", get(client_vendor))
        .route(
            "/__ruvyxa/trace",
            get(trace_endpoint)
                .post(trace_ack_endpoint)
                .layer(DefaultBodyLimit::max(1_024)),
        )
        .route("/__ruvyxa/hmr", get(hmr_endpoint::hmr_ws))
        .route("/__ruvyxa/devtools", get(devtools_dashboard))
        .route("/__ruvyxa/devtools/data", get(devtools_data))
        .layer(axum::middleware::map_response(
            move |response: axum::response::Response| async move {
                response::finalize_security_headers(response, security_headers)
            },
        ))
        .fallback(proxy::handle_request)
        .with_state(state)
}

/// Resolve the configured host and port into one socket address.
fn resolve_bind_address(config: &ServerConfig) -> Result<SocketAddr> {
    format!("{}:{}", config.host, config.port)
        .to_socket_addrs()
        .map_err(|error| RuvyxaError::Message(format!("Invalid server address: {error}")))?
        .next()
        .ok_or_else(|| RuvyxaError::Message("Server address did not resolve".to_string()))
}

pub async fn serve(config: ServerConfig) -> Result<()> {
    let startup_started = Instant::now();
    let manifest = discover_routes(discover_options(&config))?;
    observe_manifest(&config, &manifest);
    info!(routes = manifest.routes.len(), "discovered routes");

    let (reload_tx, _) = broadcast::channel(64);
    let hmr_tracker = Arc::new(HmrTracker::new());
    hmr_tracker.populate_from_manifest(&manifest.routes);
    let host = Arc::new(DevHost::new(&config, Arc::clone(&hmr_tracker))?);
    let worker_pool = Arc::new(
        NodeWorkerPool::start_with_runtime(
            &config.root,
            runtime_scripts::runtime_env(&config)?,
            config.runtime,
        )
        .await?,
    );
    let state = Arc::new(AppState {
        reload_tx,
        runtime_cache: Arc::new(RuntimeCache::with_manifest(manifest.clone())),
        worker_pool: Arc::clone(&worker_pool),
        client_bundles: Arc::default(),
        hmr_tracker,
        devtools: DevToolsMetrics::default(),
        edit_traces: Arc::default(),
        host: Arc::clone(&host),
        client: proxy::host_client(),
        prepared: SetOnce::new(),
        problem: Problem::default(),
        config,
    });
    let config = &state.config;

    let _watcher = start_watcher(
        &config.root,
        &watch_paths(config),
        WatcherRuntime {
            config: config.clone(),
            reload_tx: state.reload_tx.clone(),
            runtime_cache: Arc::clone(&state.runtime_cache),
            worker_pool: Arc::clone(&worker_pool),
            client_bundles: Arc::clone(&state.client_bundles),
            hmr_tracker: Arc::clone(&state.hmr_tracker),
            edit_traces: Arc::clone(&state.edit_traces),
            host: Arc::clone(&host),
            problem: Arc::clone(&state.problem),
            tokio_handle: tokio::runtime::Handle::current(),
        },
    )?;

    // Not awaited: the address is ready to open now, and a request that comes
    // first waits for this.
    let preparing = Arc::clone(&state);
    tokio::spawn(async move {
        refresh_host(
            &preparing.config,
            &preparing.runtime_cache,
            &preparing.host,
            &preparing.problem,
            None,
        )
        .await;
        let _ = preparing.prepared.set(());
        // A failure is shown to the first request, and is in the terminal.
        let _ = preparing.host.port().await;
    });

    let address = resolve_bind_address(config)?;
    let (listeners, bound_address) =
        bind_listeners(config, address, PORT_FALLBACK_SCAN_LIMIT).await?;
    for listener in &listeners {
        if let Ok(bound) = listener.local_addr() {
            info!("Ruvyxa server listening on http://{bound}");
        }
    }
    print_server_ready(config, &manifest, bound_address, startup_started.elapsed());

    let app = build_app_router(config.security_headers, Arc::clone(&state))
        .into_make_service_with_connect_info::<SocketAddr>();
    let mut servers = tokio::task::JoinSet::new();
    for listener in listeners {
        servers.spawn(axum::serve(listener, app.clone()).into_future());
    }
    // Ends at the first signal. Nobody is load-balancing this process, and a
    // terminal that waits after Ctrl-C reads as a hang.
    let result = tokio::select! {
        () = shutdown_signal() => Ok(()),
        Some(stopped) = servers.join_next() => match stopped {
            Ok(result) => result,
            Err(error) => Err(std::io::Error::other(error)),
        },
    };
    servers.abort_all();
    tokio::join!(host.stop(), worker_pool.shutdown());
    result?;
    Ok(())
}

/// Wait for an interactive interrupt or the Unix termination signal.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};

        match signal(SignalKind::terminate()) {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = terminate.recv() => {}
                }
                return;
            }
            Err(error) => {
                tracing::warn!(%error, "failed to register SIGTERM handler; using Ctrl-C only");
            }
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

fn print_server_ready(
    config: &ServerConfig,
    manifest: &RouteManifest,
    address: SocketAddr,
    ready_in: Duration,
) {
    let url = local_display_url(config, address);
    let page_routes = manifest
        .routes
        .iter()
        .filter(|route| route.kind == RouteKind::Page)
        .count();
    let api_routes = manifest
        .routes
        .iter()
        .filter(|route| route.kind == RouteKind::Api)
        .count();

    print_header("Dev Server");
    print_field("mode", accent("Development"));
    print_field("local", link(&url));
    print_field("root", path_text(&config.root));
    print_field("app dir", path_text(&config.app_dir));
    print_field("public", path_text(&config.public_dir));
    print_field("routes", number(manifest.routes.len().to_string()));
    print_field("pages", info(page_routes.to_string()));
    print_field("api", note(api_routes.to_string()));
    print_field("hmr", ok("enabled"));
    print_field(
        "cache",
        accent(format!(
            "routes {}, css {}",
            cli_output::enabled_text(config.cache_route_manifest),
            cli_output::enabled_text(config.cache_css)
        )),
    );
    print_field("watch paths", number(watch_paths(config).len().to_string()));
    print_field("ready in", accent(format_update_elapsed(ready_in)));
    println!();
}

fn local_display_url(config: &ServerConfig, address: SocketAddr) -> String {
    let host = config.host.trim();
    let display_host = if host.eq_ignore_ascii_case("localhost")
        || host == "0.0.0.0"
        || host == "::"
        || host == "[::]"
        || address.ip().is_loopback()
    {
        "localhost".to_string()
    } else if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };

    format!("http://{}:{}", display_host, address.port())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env_file::parse_env_source;
    use crate::port_binding::port_conflict_diagnostic;
    use tokio::net::TcpListener;

    #[test]
    fn parses_env_sources() {
        let env = parse_env_source(
            r#"
            # ignored
            RUVYXA_PUBLIC_APP_NAME="Ruvyxa"
            DATABASE_URL='postgres://localhost/db'
            EMPTY=
            INVALID
            export EXPORTED_TOKEN=shell-style
            export=literal-export-key
            "#,
        );

        assert_eq!(
            env.get("RUVYXA_PUBLIC_APP_NAME"),
            Some(&"Ruvyxa".to_string())
        );
        assert_eq!(
            env.get("DATABASE_URL"),
            Some(&"postgres://localhost/db".to_string())
        );
        assert_eq!(env.get("EMPTY"), Some(&String::new()));
        assert!(!env.contains_key("INVALID"));
        // Shell-sourceable files prefix assignments with `export`; the prefix
        // is not part of the key.
        assert_eq!(env.get("EXPORTED_TOKEN"), Some(&"shell-style".to_string()));
        assert!(!env.contains_key("export EXPORTED_TOKEN"));
        assert_eq!(env.get("export"), Some(&"literal-export-key".to_string()));
    }

    /// A quoted value that spans lines is one value, not a truncation plus
    /// junk.
    ///
    /// A PEM key in `.env` is routine for the auth and deploy integrations this
    /// framework ships. A line-based parser gave `PRIVATE_KEY` the opening
    /// fence with its quote still attached, and then read the base64 body — it
    /// contains `=` — as further variables, which went into every worker
    /// process and into `build_dependency_hash`.
    #[test]
    fn parses_multi_line_and_commented_env_values() {
        let env = parse_env_source(
            "PRIVATE_KEY=\"-----BEGIN PRIVATE KEY-----\n\
             MIIBVgIBADAN+Bg==\n\
             -----END PRIVATE KEY-----\"\n\
             SINGLE='first\nsecond'\n\
             PORT=3000 # dev only\n\
             HASH=abc#def\n\
             QUOTED_HASH=\"a # b\"\n\
             AFTER=tail\n",
        );

        assert_eq!(
            env.get("PRIVATE_KEY"),
            Some(
                &"-----BEGIN PRIVATE KEY-----\nMIIBVgIBADAN+Bg==\n-----END PRIVATE KEY-----"
                    .to_string()
            )
        );
        // The base64 body carries `=`, so a line-based parser assigned it.
        assert!(!env.contains_key("MIIBVgIBADAN+Bg"));
        assert_eq!(env.get("SINGLE"), Some(&"first\nsecond".to_string()));
        // An unquoted trailing comment is not part of the value.
        assert_eq!(env.get("PORT"), Some(&"3000".to_string()));
        // A `#` with no whitespace before it is an ordinary character.
        assert_eq!(env.get("HASH"), Some(&"abc#def".to_string()));
        assert_eq!(env.get("QUOTED_HASH"), Some(&"a # b".to_string()));
        // Parsing resumed at the line after the multi-line value ended.
        assert_eq!(env.get("AFTER"), Some(&"tail".to_string()));
    }

    /// An unterminated quote takes one line, never the rest of the file.
    ///
    /// Consuming to end-of-file would turn one typo into "every variable below
    /// it disappeared", which is worse than the truncation it replaces.
    #[test]
    fn an_unterminated_quote_does_not_swallow_the_rest_of_the_env_file() {
        let env = parse_env_source("BROKEN=\"open\nNEXT=kept\n");

        assert_eq!(env.get("BROKEN"), Some(&"\"open".to_string()));
        assert_eq!(env.get("NEXT"), Some(&"kept".to_string()));
    }

    #[test]
    fn runtime_detection_prefers_node_then_bun_then_deno() {
        assert_eq!(
            JavaScriptRuntime::from_availability(true, true, true),
            JavaScriptRuntime::Node
        );
        assert_eq!(
            JavaScriptRuntime::from_availability(true, false, true),
            JavaScriptRuntime::Node
        );
        assert_eq!(
            JavaScriptRuntime::from_availability(false, true, true),
            JavaScriptRuntime::Bun
        );
        assert_eq!(
            JavaScriptRuntime::from_availability(false, false, true),
            JavaScriptRuntime::Deno
        );
        assert_eq!(
            JavaScriptRuntime::from_availability(false, false, false),
            JavaScriptRuntime::Node
        );
    }

    /// Each probe is a `<runtime> --version` process spawn, so the number of
    /// them is the cost of detection, not an implementation detail. Node
    /// answering has to end the question: the eager form asked all three on
    /// every call, and a warm build asks six times.
    #[test]
    fn detection_stops_probing_once_a_runtime_answers() {
        let mut probed = Vec::new();
        let selected = JavaScriptRuntime::detect_by(|runtime| {
            probed.push(runtime);
            runtime == JavaScriptRuntime::Node
        });
        assert_eq!(selected, JavaScriptRuntime::Node);
        assert_eq!(probed, vec![JavaScriptRuntime::Node]);

        let mut probed = Vec::new();
        let selected = JavaScriptRuntime::detect_by(|runtime| {
            probed.push(runtime);
            runtime == JavaScriptRuntime::Deno
        });
        assert_eq!(selected, JavaScriptRuntime::Deno);
        assert_eq!(
            probed,
            vec![
                JavaScriptRuntime::Node,
                JavaScriptRuntime::Bun,
                JavaScriptRuntime::Deno
            ]
        );
    }

    /// The answer is cached for the life of the process, so a second call must
    /// not spawn anything. Asserted through the public entry point because the
    /// cache is what callers actually get.
    #[test]
    fn repeated_detection_answers_from_the_first_probe() {
        let first = JavaScriptRuntime::detect();
        let second = JavaScriptRuntime::detect();
        assert_eq!(first, second);
    }

    #[tokio::test]
    async fn runtime_cache_reuses_manifest_until_invalidated() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(
            app.join("page.tsx"),
            "export default function Home() { return <main /> }",
        )
        .unwrap();

        let config = ServerConfig::dev(temp.path(), "localhost", 3000);
        let cache = RuntimeCache::default();

        assert_eq!(cache.router(&config).await.unwrap().0.routes.len(), 1);

        let about = app.join("about");
        std::fs::create_dir_all(&about).unwrap();
        std::fs::write(
            about.join("page.tsx"),
            "export default function About() { return <main /> }",
        )
        .unwrap();

        assert_eq!(cache.router(&config).await.unwrap().0.routes.len(), 1);
        cache.invalidate().await;
        assert_eq!(cache.router(&config).await.unwrap().0.routes.len(), 2);
    }

    #[test]
    fn cache_slot_rejects_work_started_before_invalidation() {
        let mut slot = CacheSlot::default();
        let stale_generation = slot.generation;

        slot.invalidate();

        assert!(!slot.insert_if_current(stale_generation, "stale"));
        assert!(slot.value.is_none());
        assert!(slot.insert_if_current(slot.generation, "fresh"));
        assert_eq!(slot.value, Some("fresh"));
    }

    #[tokio::test]
    async fn uncached_routes_compile_the_router_from_the_same_manifest_generation() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        let z_route = app.join("z");
        std::fs::create_dir_all(&z_route).unwrap();
        std::fs::write(
            z_route.join("page.tsx"),
            "export default function Zed() { return <main /> }",
        )
        .unwrap();

        let mut config = ServerConfig::dev(temp.path(), "localhost", 3000);
        config.cache_route_manifest = false;
        let initial = discover_routes(discover_options(&config)).unwrap();
        let cache = RuntimeCache::with_manifest(initial);

        // `/a` sorts before `/z`, shifting the original router's route index.
        // A router compiled from the startup manifest would now return `/a`
        // when asked to resolve `/z` against the freshly discovered manifest.
        let a_route = app.join("a");
        std::fs::create_dir_all(&a_route).unwrap();
        std::fs::write(
            a_route.join("page.tsx"),
            "export default function A() { return <main /> }",
        )
        .unwrap();

        let (manifest, router) = cache.router(&config).await.unwrap();
        let matched = router.find(&manifest, "/z").unwrap();

        assert_eq!(manifest.routes.len(), 2);
        assert_eq!(matched.route.path, "/z");
        assert!(matched.route.file.ends_with("z/page.tsx"));
    }

    /// The favicon link is derived from a filesystem stat, and every page render
    /// used to redo it. Caching it means the answer is computed once and only
    /// recomputed when the watcher invalidates the runtime cache.
    /// A runtime installed by its own installer has to be findable.
    ///
    /// Both installers write to `~/.<runtime>/bin` and add it to `PATH`, so a
    /// shell that has not been restarted since — or a tool launched from one
    /// that never had it — sees nothing on `PATH`. Deno 2.9.5 was installed
    /// exactly that way on the machine this was written on and `doctor`
    /// reported it missing, which also made `--runtime deno` unselectable.
    #[test]
    fn a_runtime_is_found_where_its_own_installer_puts_it() {
        let home = tempfile::tempdir().expect("temp dir");
        for runtime in [JavaScriptRuntime::Bun, JavaScriptRuntime::Deno] {
            assert_eq!(
                runtime_home_executable(runtime, home.path()),
                None,
                "{runtime:?} must not be claimed before it is installed"
            );

            let bin = home
                .path()
                .join(format!(".{}", runtime.command()))
                .join("bin");
            std::fs::create_dir_all(&bin).expect("bin dir");
            let file = if cfg!(windows) {
                format!("{}.exe", runtime.command())
            } else {
                runtime.command().to_string()
            };
            std::fs::write(bin.join(&file), []).expect("write");

            assert_eq!(
                runtime_home_executable(runtime, home.path()),
                Some(bin.join(&file)),
                "{runtime:?} must be found where its installer put it"
            );
        }
        // Node is not installed this way, and asking would only find a
        // directory nobody writes.
        assert_eq!(
            runtime_home_executable(JavaScriptRuntime::Node, home.path()),
            None
        );
    }

    #[tokio::test]
    async fn runtime_cache_resolves_public_asset_links_once_until_invalidated() {
        let temp = tempfile::tempdir().unwrap();
        let public = temp.path().join("public");
        std::fs::create_dir_all(&public).unwrap();

        let config = ServerConfig::dev(temp.path(), "localhost", 3000);
        let cache = RuntimeCache::default();

        assert_eq!(&*cache.asset_links(&config).await, "");

        // Adding the icon after the first resolution must not change the cached
        // answer, which is what proves the stat is not repeated per render.
        std::fs::write(public.join("ruvyxa.png"), [0u8; 4]).unwrap();
        assert_eq!(&*cache.asset_links(&config).await, "");

        cache.invalidate().await;
        assert!(
            cache.asset_links(&config).await.contains("/ruvyxa.png"),
            "invalidation must pick up the new asset"
        );

        // Repeat reads share the cached allocation.
        let first = cache.asset_links(&config).await;
        let second = cache.asset_links(&config).await;
        assert!(Arc::ptr_eq(&first, &second));
    }

    /// A save during the first style collection is not silently discarded.
    ///
    /// `styles()` reads the generation, drops the lock, collects off-thread,
    /// and installs only if the generation still matches — which is what makes
    /// a watcher event during a collection safe. `invalidate_styles_for_paths`
    /// used to skip the bump whenever the slot held no value, and an in-flight
    /// collection is precisely the state where it holds none. The collection
    /// then installed CSS it had read before the save, and the dev server
    /// served the previous stylesheet until the *next* CSS change — the shape
    /// of "my CSS edit did not show up, so I saved again and then it did".
    ///
    /// The interleaving is reproduced directly rather than raced: the two
    /// halves of `styles()` around its off-thread collection are the two
    /// `styles` accesses below, with the watcher event in between.
    #[tokio::test]
    async fn a_stylesheet_saved_during_a_collection_is_not_installed_stale() {
        let cache = Arc::new(RuntimeCache::default());
        let stylesheet = PathBuf::from("/project/styles/site.css");

        // First half of `styles()`: no cached value, so remember the generation
        // and start collecting.
        let generation = {
            let cached = cache.styles.read().await;
            assert!(cached.value.is_none(), "the slot must start empty");
            cached.generation
        };

        // The save lands while that collection is running.
        let watcher_cache = Arc::clone(&cache);
        let watched = stylesheet.clone();
        let invalidated = watcher_cache.invalidate_styles_for_paths(&[watched]).await;
        assert!(
            invalidated,
            "a change that cannot be checked against a file set has to be treated as relevant"
        );

        // Second half of `styles()`: the collection finishes holding the bytes
        // it read before the save, and must not become the cached answer.
        let stale = StyleCacheEntry {
            css: "body { color: navy; }".to_string(),
            files: BTreeSet::from([normalize_cache_path(&stylesheet)]),
        };
        let installed = cache
            .styles
            .write()
            .await
            .insert_if_current(generation, stale);
        assert!(
            !installed,
            "a collection that started before the save installed its stale CSS"
        );
        assert!(
            cache.styles.read().await.value.is_none(),
            "the slot must stay empty so the next request collects again"
        );
    }

    #[tokio::test]
    async fn runtime_cache_invalidates_styles_only_for_collected_dependencies() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        let styles = temp.path().join("styles");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&styles).unwrap();
        std::fs::write(app.join("page.tsx"), "import '../styles/site.css'").unwrap();
        let stylesheet = styles.join("site.css");
        std::fs::write(&stylesheet, "body { color: navy; }").unwrap();

        let config = ServerConfig::dev(temp.path(), "localhost", 3000);
        let cache = Arc::new(RuntimeCache::default());
        assert!(cache.styles(&config).await.unwrap().contains("navy"));

        let unrelated = app.join("page.tsx");
        let unchanged_cache = cache.clone();
        assert!(
            !unchanged_cache
                .invalidate_styles_for_paths(&[unrelated])
                .await
        );
        assert!(
            cache
                .styles
                .read()
                .await
                .value
                .as_ref()
                .is_some_and(|cached| cached.css.contains("navy"))
        );

        std::fs::write(&stylesheet, "body { color: teal; }").unwrap();
        let changed_cache = cache.clone();
        assert!(
            changed_cache
                .invalidate_styles_for_paths(&[stylesheet])
                .await
        );
        assert!(cache.styles(&config).await.unwrap().contains("teal"));

        cache.invalidate().await;
        assert!(cache.styles.read().await.value.is_none());
    }

    #[test]
    fn local_display_url_prefers_localhost_for_loopback() {
        let config = ServerConfig::dev(".", "localhost", 3001);
        let address = "[::1]:3001".parse().unwrap();

        assert_eq!(local_display_url(&config, address), "http://localhost:3001");
    }

    #[tokio::test]
    async fn bind_listeners_use_next_available_port_when_requested_port_is_busy() {
        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_address = occupied.local_addr().unwrap();
        if occupied_address.port() == u16::MAX {
            return;
        }

        let config = ServerConfig::dev(".", "127.0.0.1", occupied_address.port());
        let (_listeners, bound_address) =
            bind_listeners(&config, occupied_address, PORT_FALLBACK_SCAN_LIMIT)
                .await
                .unwrap();

        assert!(bound_address.port() > occupied_address.port());
        assert!(
            bound_address.port()
                <= occupied_address
                    .port()
                    .saturating_add(PORT_FALLBACK_SCAN_LIMIT)
        );
    }

    /// The default host must answer on both loopback families.
    ///
    /// `localhost` resolves to `::1` and `127.0.0.1`, and the server used to
    /// take whichever one the resolver returned first — `::1` on Windows. A
    /// browser falls back to the other family and never notices; `proxy_pass
    /// http://127.0.0.1:3000`, a container health probe, and `curl 127.0.0.1`
    /// do not, and got "connection refused" from a server that was serving
    /// perfectly well.
    ///
    /// Connections are opened rather than listeners inspected, because the
    /// claim is about reachability, and both have to be on one port: two
    /// families on two ports is the same failure wearing a different shape.
    #[tokio::test]
    async fn the_default_host_accepts_connections_on_every_loopback_family() {
        use tokio::net::TcpStream;

        // Nothing to prove on a host that cannot serve IPv6 loopback at all.
        let Ok(probe) = TcpListener::bind("[::1]:0").await else {
            return;
        };
        drop(probe);

        let config = ServerConfig::dev(".", "localhost", 0);
        let requested = resolve_bind_address(&config).unwrap();
        let (listeners, bound_address) =
            bind_listeners(&config, requested, PORT_FALLBACK_SCAN_LIMIT)
                .await
                .unwrap();
        let port = bound_address.port();

        let bound: Vec<SocketAddr> = listeners
            .iter()
            .map(|listener| listener.local_addr().unwrap())
            .collect();
        assert!(
            bound.iter().all(|address| address.port() == port),
            "every loopback family must answer on one port, got {bound:?}"
        );

        for address in [
            SocketAddr::from(([127, 0, 0, 1], port)),
            SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)),
        ] {
            assert!(
                TcpStream::connect(address).await.is_ok(),
                "the default host must be reachable at {address}"
            );
        }
    }

    /// The reported bug: another project holds `127.0.0.1:3000`, Ruvyxa binds
    /// `[::1]:3000` because that is what `localhost` resolved to first, both
    /// succeed, and `http://localhost:3000` reaches whichever server the
    /// browser's resolver happens to pick. A port is only free when it is free
    /// on every address the host answers to.
    #[tokio::test]
    async fn bind_listeners_move_on_when_the_other_loopback_family_is_taken() {
        let Ok(occupied) = TcpListener::bind("127.0.0.1:0").await else {
            return;
        };
        let port = occupied.local_addr().unwrap().port();
        if port == u16::MAX {
            return;
        }
        // Nothing to prove on a host that cannot serve IPv6 loopback at all.
        let Ok(probe) = TcpListener::bind(("::1".parse::<std::net::IpAddr>().unwrap(), 0)).await
        else {
            return;
        };
        drop(probe);

        let config = ServerConfig::dev(".", "localhost", port);
        let requested: SocketAddr = format!("[::1]:{port}").parse().unwrap();
        let (_listeners, bound_address) =
            bind_listeners(&config, requested, PORT_FALLBACK_SCAN_LIMIT)
                .await
                .unwrap();

        assert_ne!(
            bound_address.port(),
            port,
            "the IPv4 loopback holder must push the server to another port"
        );
    }

    #[test]
    fn port_conflict_diagnostic_reports_scanned_range() {
        let config = ServerConfig::dev(".", "localhost", 3000);
        let address = "127.0.0.1:3000".parse().unwrap();
        let error = std::io::Error::new(std::io::ErrorKind::AddrInUse, "in use");
        let diagnostic =
            port_conflict_diagnostic(&config, address, &error, PORT_FALLBACK_SCAN_LIMIT);

        assert_eq!(diagnostic.code, "RUV1201");
        assert!(diagnostic.explanation.contains("localhost:3000"));
        assert!(diagnostic.explanation.contains("3100"));
        assert!(
            diagnostic
                .suggested_fix
                .as_deref()
                .unwrap()
                .contains("3000-3100")
        );
    }

    /// Every path `build_app_router` registers is in the shared contract.
    ///
    /// The two request hosts drifted silently once already: `/__ruvyxa/action`
    /// was registered here and had no counterpart in `serverless-handler.mjs`,
    /// so every deployed server action answered 404 while working under
    /// `ruvyxa dev`. The check above reads the contract outwards; this reads
    /// the route chain inwards, so an endpoint added here has to be described
    /// for the other host too.
    ///
    /// Read from the source for the same reason: axum cannot enumerate its own
    /// paths. The route chain is a literal list, so reading it is exact.
    #[test]
    fn every_registered_route_is_in_the_endpoint_contract() {
        let contract: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/framework-endpoint-conformance.json"
        ))
        .expect("the framework endpoint contract must be valid JSON");
        let mut served = contract["endpoints"]
            .as_array()
            .expect("endpoints must be an array")
            .iter()
            .filter(|endpoint| endpoint["native"].as_str() != Some("none"))
            .map(|endpoint| endpoint["path"].as_str().expect("path must be a string"))
            .collect::<Vec<_>>();

        let source = include_str!("lib.rs");
        let (_, body) = source
            .split_once("fn build_app_router(")
            .expect("build_app_router must exist");
        let body = body
            .split_once("\nfn ")
            .map_or(body, |(function, _)| function);
        let mut registered = body
            .split(".route(")
            .skip(1)
            .map(|fragment| {
                fragment
                    .trim_start()
                    .strip_prefix('"')
                    .and_then(|rest| rest.split_once('"'))
                    .expect("every framework route must be registered as a literal path")
                    .0
            })
            .collect::<Vec<_>>();

        served.sort_unstable();
        registered.sort_unstable();
        assert_eq!(
            registered, served,
            "the router and tests/fixtures/framework-endpoint-conformance.json disagree"
        );
    }
}

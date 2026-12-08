//! Static prerendering: turning routes into HTML files at build time.
//!
//! A prerender job is one route path with one set of resolved parameters. Jobs
//! are produced from the route manifest (expanding `getStaticParams` where a
//! route has dynamic segments), rendered through a pool of JavaScript workers,
//! and written under the prerender output directory.
//!
//! Two properties matter more than speed here and constrain the code:
//!
//! - **Path safety.** A parameter value becomes a filesystem path, so every
//!   segment is validated before it is joined ([`is_unsafe_prerender_segment`]).
//!   A route that would escape the output directory fails the build.
//! - **Cache correctness.** A cached artifact is keyed by everything that can
//!   change its HTML — route inputs, client assets, and the stable subset of
//!   `process.env` — so a hit cannot serve HTML the current inputs would not
//!   produce.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Context;
use ruvyxa_dev_server::{JavaScriptRuntime, escape_html};
use ruvyxa_graph::{HydrationMode, RenderStrategy, RouteEntry, RouteManifest, RouteParams};
use tracing::info;

use crate::*;

pub(crate) const MAX_PRERENDER_PARALLELISM: usize = 4;
pub(crate) const MAX_CONFIGURED_PRERENDER_PARALLELISM: usize = 8;
pub(crate) const WINDOWS_RENAME_RETRY_COUNT: usize = 5;

/// A route that was pre-rendered at build time.
#[derive(Debug)]
pub(crate) struct PrerenderedRoute {
    pub(crate) path: String,
    pub(crate) strategy: RenderStrategy,
    pub(crate) revalidate: Option<u64>,
    pub(crate) html_file: PathBuf,
    pub(crate) artifact_cache_hit: bool,
}

#[derive(Clone)]
pub(crate) struct PrerenderArtifactCache {
    pub(crate) directory: PathBuf,
    pub(crate) dependency_hash: String,
    pub(crate) render_context_hash: String,
    pub(crate) fingerprints: Arc<ArtifactFingerprintCache>,
    pub(crate) enabled: bool,
}

/// How many cached artifacts the pre-render phase has read.
///
/// Test-only, and the reason it exists is the finding it gates: a pre-scan used
/// to decide "does any render need a Node process?" by calling
/// `load_prerender_artifact` for every job and discarding the answer, so a
/// fully warm build read and JSON-parsed each artifact — whole rendered
/// document included — twice. Only [`render_prerender_job`] reaches the counter,
/// and only [`prerender_static_routes`] reaches that, so a single test owns it.
#[cfg(test)]
pub(crate) static PRERENDER_ARTIFACT_READS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

/// Read one cached artifact, through the crate's single counted seam.
fn read_prerender_artifact(cache: &PrerenderArtifactCache, job: &PrerenderJob) -> Option<String> {
    #[cfg(test)]
    PRERENDER_ARTIFACT_READS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    load_prerender_artifact(cache, job)
}

/// What every pre-rendered document carries in its `<head>` besides its own
/// metadata.
///
/// The two travel together because a baked page has to end up with the head the
/// live renderer composes. `ruvyxa dev` renders through a pipeline that injects
/// both; a page pre-rendered at build time is served from disk with nobody left
/// to add either, and the two documents then differ. That is how the icon link
/// went missing from production only — every browser fell back to
/// `/favicon.ico`, and every production page load logged a 404 that development
/// never showed.
#[derive(Debug, Clone)]
pub(crate) struct PrerenderHead {
    pub(crate) asset_links: Arc<str>,
    /// The finished stylesheet tag, not the rule text: a build links the asset
    /// it emitted, so a baked page and a request-time render reference the same
    /// file rather than one carrying a copy of the CSS the other links.
    pub(crate) styles: Arc<str>,
    /// What a client-rendered shell says about the site.
    ///
    /// Read only by [`csr_shell_html`]. Every other document is produced by a
    /// render that composes its own title and description from the page's
    /// `meta` export, and a site-wide default written over that would replace
    /// what the page said with something less specific.
    pub(crate) shell: CsrShell,
}

/// The site-level metadata a client-rendered shell carries.
///
/// A CSR route is never rendered on the server, so nothing composes a `<head>`
/// for it: the shell shipped `<title>Loading...</title>` with no description
/// and no `lang`, and that is the document every crawler and every link preview
/// saw. None of it can be per-page — the page's own `meta` lives in a component
/// that only runs in the browser — but the project's `site` config already says
/// these three things, and saying them is strictly better than saying nothing.
#[derive(Debug, Clone, Default)]
pub(crate) struct CsrShell {
    pub(crate) title: Option<Arc<str>>,
    pub(crate) description: Option<Arc<str>>,
    pub(crate) language: Option<Arc<str>>,
}

impl CsrShell {
    pub(crate) fn from_site(site: &SiteConfigOptions) -> Self {
        Self {
            title: site.title.as_deref().map(Arc::from),
            description: site.description.as_deref().map(Arc::from),
            language: site.language.as_deref().map(Arc::from),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) enum PrerenderJobKind {
    Csr,
    Render {
        route_file: PathBuf,
        mode: &'static str,
        /// Whether this route renders through the React Server Components
        /// pipeline. Carried on the job rather than re-read from the page,
        /// because the route graph already decided it and a second reader
        /// would be a second answer.
        server_components: bool,
    },
}

#[derive(Debug, Clone)]
pub(crate) struct PrerenderJob {
    pub(crate) route_path: String,
    pub(crate) render_path: String,
    pub(crate) params: RouteParams,
    pub(crate) strategy: RenderStrategy,
    pub(crate) revalidate: Option<u64>,
    pub(crate) kind: PrerenderJobKind,
    /// What the route is composed of — `route_composition_hash`. Part of the
    /// artifact key, because the worker records only the modules it read: a
    /// layout or loading boundary added since the last build is in no record,
    /// and without this the warm build served the page without it.
    pub(crate) composition: String,
}

/// Pre-render all SSG, ISR, and PPR routes at build time.
///
/// For each qualifying route:
/// - SSG static routes: rendered once, saved as `.html`
/// - SSG dynamic routes (with `getStaticParams`): calls the export to discover params, renders each
/// - ISR routes: same as SSG but metadata records the revalidation interval
/// - PPR routes: renders the static shell (Suspense fallbacks, not dynamic content)
/// - CSR routes: emits a minimal shell HTML (no server rendering)
///
/// Returns a list of all pre-rendered routes with their metadata.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn prerender_static_routes(
    root: &Path,
    app_dir: &Path,
    manifest: &RouteManifest,
    prerender_dir: &Path,
    client_report: &Path,
    head: PrerenderHead,
    build: &BuildConfigOptions,
    cache: RuvyxaBuildCache<'_>,
    runtime: JavaScriptRuntime,
    show_progress: bool,
    started_worker_pool: Option<Arc<ruvyxa_dev_server::NodeWorkerPool>>,
) -> anyhow::Result<Vec<PrerenderedRoute>> {
    let routes_to_prerender = routes_to_prerender(manifest);

    if routes_to_prerender.is_empty() {
        return Ok(Vec::new());
    }

    fs::create_dir_all(prerender_dir)?;
    let client_assets = Arc::new(load_prerender_client_assets(client_report)?);
    let i18n = manifest.i18n.clone();

    let parallelism = prerender_parallelism(build.parallelism, routes_to_prerender.len());
    let worker_env = build_worker_env(root, build, runtime)?;
    let render_context_hash =
        prerender_context_hash(root, &head, &client_assets, build, &worker_env);
    let artifact_cache = PrerenderArtifactCache {
        directory: cache.directory.to_path_buf(),
        dependency_hash: cache.dependency_hash.to_string(),
        render_context_hash,
        fingerprints: Arc::new(ArtifactFingerprintCache::default()),
        enabled: build.prerender_cache.unwrap_or(true),
    };
    // Do not pay Node process startup on a warm build whose static routes are
    // all served from the validated artifact cache. Dynamic static-parameter
    // discovery still needs a worker before jobs can be enumerated; ordinary
    // static/CSR routes start one only when a render cache miss remains.
    //
    // The caller is given the chance to have started that pool already, because
    // nothing about it depends on the phases in between — see
    // [`start_static_params_worker_pool`].
    //
    // The pool is held behind a cell rather than decided up front. A pre-scan
    // used to answer "will any render miss the cache?" by *doing the work* —
    // loading and JSON-parsing every artifact, whole rendered document
    // included, and throwing the answer away. `any()` short-circuits on the
    // first miss, so a cold build paid one extra load and a fully warm build
    // paid one per page: the entire cost landed on the case the pre-scan was
    // added to make fast.
    let needs_static_params_worker = needs_static_params_worker(&routes_to_prerender);
    let worker_pool = Arc::new(LazyPrerenderWorkerPool::new(
        root,
        worker_env,
        parallelism,
        runtime,
    ));
    if let Some(started) = started_worker_pool {
        worker_pool.adopt(started);
    }

    let prerendered = async {
        let mut jobs = Vec::new();
        let static_params_routes = Arc::new(
            manifest
                .routes
                .iter()
                .map(|entry| ruvyxa_dev_server::StaticParamsRoute {
                    path: entry.path.clone(),
                    id: entry.id.clone(),
                })
                .collect::<Vec<_>>(),
        );
        let mut static_param_tasks = (0..routes_to_prerender.len())
            .map(|_| None)
            .collect::<Vec<Option<StaticParamsTask>>>();

        // Static-parameter discovery is independent per dynamic route and the
        // worker pool already bounds execution. Start all requests together,
        // then await them in manifest order below to preserve deterministic
        // errors and job ordering.
        if needs_static_params_worker {
            let permits = Arc::new(tokio::sync::Semaphore::new(parallelism));
            // Enumerating the jobs needs project code run, so this is the one
            // caller that starts the pool without waiting for a cache miss.
            let worker_pool = worker_pool.get().await?.clone();
            for (index, route) in routes_to_prerender.iter().enumerate() {
                if !route.render.has_static_params || !route_has_dynamic_segments(&route.path) {
                    continue;
                }
                let worker_pool = worker_pool.clone();
                let root = root.to_path_buf();
                let route = (*route).clone();
                let routes = static_params_routes.clone();
                let permits = permits.clone();
                static_param_tasks[index] = Some(tokio::spawn(async move {
                    let _permit = permits.acquire_owned().await.map_err(|_| {
                        anyhow::anyhow!("Static-parameter concurrency limiter closed")
                    })?;
                    resolve_static_params(&worker_pool, &root, &route, routes.as_slice()).await
                }));
            }
        }

        for (route_index, route) in routes_to_prerender.into_iter().enumerate() {
            let composition = route_composition_hash(root, app_dir, route, build)?;
            match route.render.strategy {
                RenderStrategy::Csr => {
                    jobs.push(PrerenderJob {
                        route_path: route.path.clone(),
                        render_path: route.path.clone(),
                        params: RouteParams::new(),
                        strategy: RenderStrategy::Csr,
                        revalidate: None,
                        kind: PrerenderJobKind::Csr,
                        composition,
                    });
                }
                RenderStrategy::Ssg | RenderStrategy::Isr | RenderStrategy::Ppr => {
                    // For dynamic routes with getStaticParams, resolve static paths first
                    let paths_to_render = if route.render.has_static_params
                        && route_has_dynamic_segments(&route.path)
                    {
                        let task = static_param_tasks[route_index].take().ok_or_else(|| {
                            anyhow::anyhow!(
                                "Static-parameter task was not initialized for {}",
                                route.path
                            )
                        })?;
                        match task.await {
                            Ok(Ok(paths)) => paths,
                            Ok(Err(error)) => {
                                abort_static_param_tasks(&mut static_param_tasks).await;
                                return Err(error);
                            }
                            Err(error) => {
                                abort_static_param_tasks(&mut static_param_tasks).await;
                                return Err(anyhow::anyhow!(
                                    "getStaticParams worker task panicked for {}: {error}",
                                    route.path
                                ));
                            }
                        }
                    } else if !route_has_dynamic_segments(&route.path) {
                        // Pure static route — render the single path
                        vec![StaticRouteParams {
                            path: route.path.clone(),
                            params: RouteParams::new(),
                        }]
                    } else if let Some(paths) =
                        locale_static_paths(manifest.i18n.as_ref(), &route.path)
                    {
                        // A locale-only dynamic route has a finite path set in
                        // config, so users do not need boilerplate
                        // getStaticParams() just to enumerate locales.
                        paths
                    } else {
                        // Dynamic route without getStaticParams — skip (will be rendered at request time)
                        continue;
                    };

                    let mode = match route.render.strategy {
                        RenderStrategy::Ppr => "ppr",
                        _ => "full",
                    };
                    for static_route in paths_to_render {
                        jobs.push(PrerenderJob {
                            route_path: route.path.clone(),
                            render_path: static_route.path,
                            params: static_route.params,
                            strategy: route.render.strategy,
                            revalidate: route.render.revalidate,
                            kind: PrerenderJobKind::Render {
                                route_file: route.file.clone(),
                                mode,
                                server_components: route.render.server_components,
                            },
                            composition: composition.clone(),
                        });
                    }
                }
                _ => {}
            }
        }

        // Before scheduling: the jobs below run in parallel, and two writing
        // one document would race for it.
        let jobs = dedupe_prerender_jobs(jobs, manifest)?;
        let parallelism = prerender_parallelism(build.parallelism, jobs.len());
        let total_jobs = jobs.len();
        let mut completed_jobs = 0usize;
        let mut pending = tokio::task::JoinSet::new();
        let mut jobs = jobs.into_iter().enumerate();
        let mut prerendered = Vec::new();

        let progress = ProgressTrack::start(show_progress, "prerender", total_jobs);
        loop {
            while pending.len() < parallelism {
                let Some((index, job)) = jobs.next() else {
                    break;
                };
                let worker_pool = worker_pool.clone();
                let root = root.to_path_buf();
                let app_dir = app_dir.to_path_buf();
                let prerender_dir = prerender_dir.to_path_buf();
                let client_assets = client_assets.clone();
                let head = head.clone();
                let artifact_cache = artifact_cache.clone();
                let i18n = i18n.clone();
                pending.spawn(async move {
                    render_prerender_job(
                        worker_pool.as_ref(),
                        &root,
                        &app_dir,
                        &prerender_dir,
                        &client_assets,
                        &head,
                        &job,
                        &artifact_cache,
                        i18n.as_ref(),
                    )
                    .await
                    .map(|route| (index, route))
                });
            }

            let Some(result) = pending.join_next().await else {
                break;
            };
            prerendered.push(
                result
                    .map_err(|error| anyhow::anyhow!("pre-render worker panicked: {error}"))??,
            );
            completed_jobs += 1;
            progress.set(completed_jobs);
        }
        // Dropping the track is what clears its line; doing it explicitly keeps
        // the clear where the loop ends rather than wherever the scope does.
        drop(progress);

        prerendered.sort_by_key(|(index, _)| *index);
        let prerendered = prerendered
            .into_iter()
            .map(|(_, route)| route)
            .collect::<Vec<_>>();

        // Write pre-render manifest for the production server
        let prerender_manifest = serde_json::json!({
            "routes": prerendered.iter().map(|p| serde_json::json!({
                "path": p.path,
                "strategy": format!("{:?}", p.strategy).to_lowercase(),
                "revalidate": p.revalidate,
                "htmlFile": p.html_file.file_name().and_then(|n| n.to_str()).unwrap_or_default(),
                "cacheHit": p.artifact_cache_hit,
            })).collect::<Vec<_>>()
        });
        fs::write(
            prerender_dir.join("manifest.json"),
            serde_json::to_string_pretty(&prerender_manifest)?,
        )?;

        info!(
            prerendered = prerendered.len(),
            "pre-rendered static routes"
        );

        Ok(prerendered)
    }
    .await;
    // Whatever the cell ended up holding — the pool the caller handed over, the
    // one static-parameter discovery started, or the one the first cache miss
    // started — is the one shut down. `NodeWorkerPool` has no `Drop`, and a
    // retired worker is no longer in `workers`, so `shutdown()` is the only
    // owner that reaches its process.
    worker_pool.shutdown().await;
    prerendered
}

/// Page routes this build will attempt to pre-render.
fn routes_to_prerender(manifest: &RouteManifest) -> Vec<&RouteEntry> {
    use ruvyxa_graph::RouteKind;

    manifest
        .routes
        .iter()
        .filter(|route| {
            route.kind == RouteKind::Page
                && matches!(
                    route.render.strategy,
                    RenderStrategy::Ssg
                        | RenderStrategy::Isr
                        | RenderStrategy::Ppr
                        | RenderStrategy::Csr
                )
        })
        .collect()
}

/// Does enumerating this build's pre-render jobs require running project code?
///
/// A dynamic route's paths come from its own `generateStaticParams`, so there
/// is no list of jobs until a worker has run it. Every other route's jobs
/// follow from the manifest alone.
fn needs_static_params_worker(routes_to_prerender: &[&RouteEntry]) -> bool {
    routes_to_prerender
        .iter()
        .any(|route| route.render.has_static_params && route_has_dynamic_segments(&route.path))
}

/// Start the worker pool pre-rendering will need, before the phase that needs it.
///
/// On a fully cached build this process start *was* the pre-render phase: 158ms
/// of 263ms, after which every render came from the artifact cache and the pool
/// enumerated jobs and nothing else. It cannot be skipped — the jobs are not
/// knowable without running project code — but it also depends on nothing the
/// build does in between, so the caller starts it next to work already in
/// flight and hands the pool to [`prerender_static_routes`].
///
/// `None` when no route needs one. Pre-rendering then starts a pool only if a
/// render actually misses the cache, exactly as before.
pub(crate) async fn start_static_params_worker_pool(
    root: &Path,
    manifest: &RouteManifest,
    build: &BuildConfigOptions,
    runtime: JavaScriptRuntime,
) -> anyhow::Result<Option<Arc<ruvyxa_dev_server::NodeWorkerPool>>> {
    let routes = routes_to_prerender(manifest);
    if routes.is_empty() || !needs_static_params_worker(&routes) {
        return Ok(None);
    }
    // The same size pre-rendering would have chosen, so starting early cannot
    // hand the phase a differently sized pool than it would have built.
    let parallelism = prerender_parallelism(build.parallelism, routes.len());
    let worker_env = build_worker_env(root, build, runtime)?;
    start_prerender_worker_pool(root, &worker_env, parallelism, runtime)
        .await
        .map(Some)
}

/// The pre-render worker pool, started at most once and only when something
/// actually needs a Node process.
///
/// Two properties this type exists to hold, both of which were previously
/// spread across the phase:
///
/// - **A fully cached build starts no worker.** That used to be decided by a
///   pre-scan which answered the question by doing the work — loading and
///   parsing every cached artifact, entire rendered document included, and
///   discarding it. The cell answers it instead, by never being initialised.
/// - **`parallelism` concurrent misses start one pool, not `parallelism`.**
///   `OnceCell::get_or_try_init` runs the initialiser under its own lock, so
///   the losing tasks await the winner's pool rather than spawning their own.
///
/// [`shutdown`](Self::shutdown) reaches whatever the cell ended up holding.
/// `NodeWorkerPool` has no `Drop`, and a *retired* worker is no longer in its
/// `workers` list, so nothing else can reach that worker's process.
pub(crate) struct LazyPrerenderWorkerPool {
    cell: tokio::sync::OnceCell<Arc<ruvyxa_dev_server::NodeWorkerPool>>,
    root: PathBuf,
    worker_env: BTreeMap<String, String>,
    parallelism: usize,
    runtime: JavaScriptRuntime,
}

impl LazyPrerenderWorkerPool {
    pub(crate) fn new(
        root: &Path,
        worker_env: BTreeMap<String, String>,
        parallelism: usize,
        runtime: JavaScriptRuntime,
    ) -> Self {
        Self {
            cell: tokio::sync::OnceCell::new(),
            root: root.to_path_buf(),
            worker_env,
            parallelism,
            runtime,
        }
    }

    /// Take ownership of a pool the caller started ahead of this phase.
    ///
    /// Ownership matters more than reuse here: an adopted pool is the one
    /// [`shutdown`](Self::shutdown) closes, so the caller does not have to.
    pub(crate) fn adopt(&self, pool: Arc<ruvyxa_dev_server::NodeWorkerPool>) {
        let _ = self.cell.set(pool);
    }

    /// The pool, starting it if this is the first caller to need one.
    pub(crate) async fn get(&self) -> anyhow::Result<&Arc<ruvyxa_dev_server::NodeWorkerPool>> {
        self.cell
            .get_or_try_init(|| {
                start_prerender_worker_pool(
                    &self.root,
                    &self.worker_env,
                    self.parallelism,
                    self.runtime,
                )
            })
            .await
    }

    /// Whether a Node process was ever started for this phase.
    #[cfg(test)]
    pub(crate) fn started(&self) -> bool {
        self.cell.get().is_some()
    }

    pub(crate) async fn shutdown(&self) {
        if let Some(pool) = self.cell.get() {
            pool.shutdown().await;
        }
    }
}

pub(crate) async fn start_prerender_worker_pool(
    root: &Path,
    worker_env: &BTreeMap<String, String>,
    parallelism: usize,
    runtime: JavaScriptRuntime,
) -> anyhow::Result<std::sync::Arc<ruvyxa_dev_server::NodeWorkerPool>> {
    Ok(std::sync::Arc::new(
        ruvyxa_dev_server::NodeWorkerPool::start_with_size_and_runtime(
            root,
            worker_env.clone(),
            Some(parallelism),
            runtime,
        )
        .await
        .map_err(|error| anyhow::anyhow!(error.to_string()))?,
    ))
}

/// The environment a build-time Node worker renders under.
///
/// A worker is a separate process with no view of `ruvyxa.config.ts`, so every
/// build option a renderer needs travels as an environment variable. Shared by
/// pre-rendering and by the server-components client build for the same reason
/// the two must agree: a route pre-rendered under one JSX runtime and hydrated
/// under another produces a mismatch nothing else reports.
pub(crate) fn build_worker_env(
    root: &Path,
    build: &BuildConfigOptions,
    runtime: JavaScriptRuntime,
) -> anyhow::Result<BTreeMap<String, String>> {
    let jsx_runtime = parse_jsx_runtime(build.jsx_runtime.as_deref())?;
    let mut worker_env = ruvyxa_dev_server::project_env(root)?;
    worker_env.insert(
        "RUVYXA_JSX_RUNTIME".to_string(),
        match jsx_runtime {
            ruvyxa_bundler::JsxRuntime::Classic => "classic".to_string(),
            ruvyxa_bundler::JsxRuntime::Automatic => "automatic".to_string(),
        },
    );
    // `compiler.mjs` is the other half of `build.target`. It reads the value
    // from here for the same reason it reads `RUVYXA_JSX_RUNTIME` from here.
    worker_env.insert(
        "RUVYXA_ES_TARGET".to_string(),
        crate::client_bundle::parse_es_target(build.es_target.as_ref())?
            .as_str()
            .to_string(),
    );
    worker_env.insert("RUVYXA_RUNTIME".to_string(), runtime.command().to_string());
    // A build renders production output, so its workers load React's production
    // build. Without this a pre-rendered server-components page carried the
    // development payload, absolute source paths and all.
    ruvyxa_dev_server::apply_production_node_env(&mut worker_env, true);
    Ok(worker_env)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn render_prerender_job(
    worker_pool: &LazyPrerenderWorkerPool,
    root: &Path,
    app_dir: &Path,
    prerender_dir: &Path,
    client_assets: &BTreeMap<String, PrerenderClientAssets>,
    head: &PrerenderHead,
    job: &PrerenderJob,
    artifact_cache: &PrerenderArtifactCache,
    i18n: Option<&ruvyxa_graph::I18nRouting>,
) -> anyhow::Result<PrerenderedRoute> {
    let Some(html_path) = prerender_html_path(prerender_dir, &job.render_path) else {
        anyhow::bail!(
            "RUV1205 Prerender path `{}` for route `{}` cannot be written inside the build output. \
             Return static params that map to plain URL segments.",
            job.render_path,
            job.route_path
        );
    };
    if let Some(parent) = html_path.parent() {
        fs::create_dir_all(parent)?;
    }

    let mut artifact_cache_hit = false;
    let html = match &job.kind {
        PrerenderJobKind::Csr => csr_shell_html(&job.route_path, client_assets, head),
        PrerenderJobKind::Render {
            route_file,
            mode,
            server_components,
        } => {
            if artifact_cache.enabled
                && let Some(html) = read_prerender_artifact(artifact_cache, job)
            {
                artifact_cache_hit = true;
                html
            } else {
                // The first miss is what starts a Node process; a build whose
                // every render is a hit never reaches this line.
                let worker_pool = worker_pool.get().await?;
                let result = worker_pool
                    .render_ssg_isolated(ruvyxa_dev_server::RenderSsgRequest {
                        project_root: root,
                        app_dir,
                        page_file: Path::new(route_file),
                        request_path: &job.render_path,
                        route_path: &job.route_path,
                        params: &job.params,
                        mode,
                        server_components: *server_components,
                    })
                    .await
                    .map_err(|error| {
                        anyhow::anyhow!("Pre-rendering failed for {}: {error}", job.render_path)
                    })?;
                if !result.ok {
                    let message = ruvyxa_diagnostics::worker_failure_message(result.message);
                    // `unwrap_or_default()` here was an empty string, and the
                    // hand-written `{code} {message}` then printed a leading
                    // space; when the worker *did* report a code its message
                    // already opened with it and both were printed.
                    let code = result.code.unwrap_or_else(|| "RUV1205".to_string());
                    anyhow::bail!(
                        "Pre-rendering failed for {}: {}",
                        job.render_path,
                        ruvyxa_diagnostics::label_with_code(&code, &message)
                    );
                }
                let cache_record = cacheable_render(result.dependency_hash, result.inputs);
                let rsc_payload = result.rsc_payload;
                let html = result.html.ok_or_else(|| {
                    anyhow::anyhow!(
                        "Pre-rendering failed for {}: worker completed without HTML",
                        job.render_path
                    )
                })?;
                let html = inject_prerender_head(&html, head);
                let html = inject_prerender_client_assets(
                    &html,
                    client_assets,
                    &job.route_path,
                    &job.render_path,
                    &job.params,
                    rsc_payload.as_deref(),
                );
                if artifact_cache.enabled
                    && let Some((dependency_hash, inputs)) = cache_record
                {
                    let mut stable_inputs = stable_prerender_inputs(root, app_dir, &inputs);
                    // Canonical before it goes in: `route_file` is spelled
                    // relative to the working directory, not to `root`, and
                    // `stable_prerender_inputs` reads a relative path as
                    // root-relative — under `--root examples/demo` that named
                    // `examples/demo/…/examples/demo/app/page.tsx`, a file that
                    // does not exist, and the page itself was silently left
                    // out of the record it was cached against.
                    stable_inputs.push(canonical_route_file(root, route_file));
                    store_prerender_artifact(
                        artifact_cache,
                        job,
                        &dependency_hash,
                        &stable_inputs,
                        &html,
                    );
                }
                html
            }
        }
    };

    let html = ruvyxa_dev_server::localize_document(
        &html,
        i18n,
        &job.route_path,
        &job.render_path,
        &job.params,
    );
    fs::write(&html_path, html)?;
    Ok(PrerenderedRoute {
        path: job.render_path.clone(),
        strategy: job.strategy,
        revalidate: job.revalidate,
        html_file: html_path,
        artifact_cache_hit,
    })
}

/// Where the pre-rendered not-found document is written inside the build
/// output.
///
/// `404.html` at the publish root is the name every static host already looks
/// for — Netlify, Vercel, Cloudflare Pages, GitHub Pages, S3 website hosting
/// and `python -m http.server` all serve it for an unmatched path without being
/// configured to. One file therefore answers both halves of a deploy: a
/// static-only publish gets a real 404 page for free, and a function build
/// carries the same bytes for [`createHandler`] to return.
pub(crate) const NOT_FOUND_DOCUMENT_FILE: &str = "404.html";

/// The route path the not-found document is rendered under.
///
/// Reserved rather than real: it is never routed to, and it exists so the
/// renderer, the artifact cache key, and `localize_document` all have the same
/// stable identity to work from. The dev and `start` hosts render the same file
/// under the same reserved path.
const NOT_FOUND_ROUTE_PATH: &str = "/__ruvyxa/not-found";

/// The project's own `app/not-found.tsx`, if it has one.
/// What the not-found document is composed of: the files directly in `app/`.
///
/// It has no route entry to derive a composition from, and what wraps it — the
/// root layout and template — lives at the app root, so adding one there has to
/// reach the key. Every root file is named, which can only invalidate an entry
/// that was still valid, never keep one that is not.
fn not_found_composition(app_dir: &Path) -> anyhow::Result<String> {
    let mut names = Vec::new();
    for entry in
        fs::read_dir(app_dir).with_context(|| format!("failed to list {}", app_dir.display()))?
    {
        let entry = entry?;
        if entry.file_type()?.is_file() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    names.sort();
    Ok(content_hash(&names.join("\n")))
}

pub(crate) fn root_not_found_file(app_dir: &Path) -> Option<PathBuf> {
    ["not-found.tsx", "not-found.jsx"]
        .into_iter()
        .map(|name| app_dir.join(name))
        .find(|candidate| candidate.is_file())
}

/// What rendering the not-found document needs besides where to put it.
///
/// The same four values [`prerender_static_routes`] takes, grouped because they
/// are decided together by the build and read together here.
pub(crate) struct NotFoundPrerender<'a> {
    pub(crate) build: &'a BuildConfigOptions,
    pub(crate) cache: RuvyxaBuildCache<'a>,
    pub(crate) runtime: JavaScriptRuntime,
    pub(crate) i18n: Option<&'a ruvyxa_graph::I18nRouting>,
    /// Whether this build emits documents at all. A `--server-only` artifact
    /// serves no HTML, so there is nothing for a not-found page to be part of.
    pub(crate) documents: bool,
}

/// Pre-render `app/not-found.tsx` into `prerender/404.html`.
///
/// An unmatched URL is the one request every deployed application receives and
/// no route owns, and until this existed the answer was the string `Not Found`
/// with no layout, no styles, and no way for a project to change it — while the
/// same application under `ruvyxa dev` rendered its own page. The document is
/// baked rather than rendered per request because the two hosts that would have
/// to render it are a CDN with no function at all and a function that may not
/// be able to read a file, and one string satisfies both.
///
/// Rendered without the RSC pipeline and without a client bundle, matching what
/// the dev and `start` hosts compose for the same file: the client router has
/// no route for this URL, so a script that tried to hydrate one would replace
/// the document with an empty tree.
///
/// Returns the written file, or `None` when the project has no not-found page.
pub(crate) async fn prerender_not_found_document(
    root: &Path,
    app_dir: &Path,
    prerender_dir: &Path,
    head: &PrerenderHead,
    context: NotFoundPrerender<'_>,
) -> anyhow::Result<Option<PathBuf>> {
    let NotFoundPrerender {
        build,
        cache,
        runtime,
        i18n,
        documents,
    } = context;
    if !documents {
        return Ok(None);
    }
    let Some(route_file) = root_not_found_file(app_dir) else {
        return Ok(None);
    };

    let worker_env = build_worker_env(root, build, runtime)?;
    let client_assets = BTreeMap::new();
    let artifact_cache = PrerenderArtifactCache {
        directory: cache.directory.to_path_buf(),
        dependency_hash: cache.dependency_hash.to_string(),
        render_context_hash: prerender_context_hash(root, head, &client_assets, build, &worker_env),
        fingerprints: Arc::new(ArtifactFingerprintCache::default()),
        enabled: build.prerender_cache.unwrap_or(true),
    };
    let job = PrerenderJob {
        route_path: NOT_FOUND_ROUTE_PATH.to_string(),
        render_path: NOT_FOUND_ROUTE_PATH.to_string(),
        params: RouteParams::new(),
        strategy: RenderStrategy::Ssg,
        revalidate: None,
        kind: PrerenderJobKind::Render {
            route_file: route_file.clone(),
            mode: "full",
            server_components: false,
        },
        composition: not_found_composition(app_dir)?,
    };

    let cached = artifact_cache
        .enabled
        .then(|| load_prerender_artifact(&artifact_cache, &job))
        .flatten();
    let html = match cached {
        Some(html) => html,
        None => {
            // One worker, because there is exactly one document: the pool this
            // build already used for routes has been dropped by now, and a
            // project whose not-found page is unchanged never reaches this arm.
            let worker_pool = start_prerender_worker_pool(root, &worker_env, 1, runtime).await?;
            // Every exit from here shuts the pool down, including the success
            // one. `NodeWorkerPool` has no `Drop`, and a worker that retired
            // mid-phase is owned by a detached drain task that only `shutdown()`
            // joins — so dropping the pool leaves an orphaned `node` process
            // holding handles on the build directory, which on Windows is
            // exactly what makes the next build's renames fail.
            let rendered = render_not_found_document(
                &worker_pool,
                root,
                app_dir,
                &route_file,
                head,
                &artifact_cache,
                &job,
            )
            .await;
            worker_pool.shutdown().await;
            rendered?
        }
    };

    let html = ruvyxa_dev_server::localize_document(
        &html,
        i18n,
        NOT_FOUND_ROUTE_PATH,
        NOT_FOUND_ROUTE_PATH,
        &RouteParams::new(),
    );
    fs::create_dir_all(prerender_dir)?;
    let document = prerender_dir.join(NOT_FOUND_DOCUMENT_FILE);
    fs::write(&document, html)?;
    Ok(Some(document))
}

/// Render the not-found document on one worker, and store its artifact.
///
/// Extracted so every exit — the transport error, the worker's own failure
/// report, a completion with no HTML, and success — is a `Result` returned to
/// one caller that shuts the pool down afterwards.
#[allow(clippy::too_many_arguments)]
async fn render_not_found_document(
    worker_pool: &ruvyxa_dev_server::NodeWorkerPool,
    root: &Path,
    app_dir: &Path,
    route_file: &Path,
    head: &PrerenderHead,
    artifact_cache: &PrerenderArtifactCache,
    job: &PrerenderJob,
) -> anyhow::Result<String> {
    let result = worker_pool
        .render_ssg_isolated(ruvyxa_dev_server::RenderSsgRequest {
            project_root: root,
            app_dir,
            page_file: route_file,
            request_path: NOT_FOUND_ROUTE_PATH,
            route_path: NOT_FOUND_ROUTE_PATH,
            params: &RouteParams::new(),
            mode: "full",
            server_components: false,
        })
        .await
        .map_err(|error| anyhow::anyhow!("Pre-rendering not-found.tsx failed: {error}"))?;
    if !result.ok {
        let message = ruvyxa_diagnostics::worker_failure_message(result.message);
        let code = result.code.unwrap_or_else(|| "RUV1205".to_string());
        anyhow::bail!(
            "Pre-rendering not-found.tsx failed: {}",
            ruvyxa_diagnostics::label_with_code(&code, &message)
        );
    }
    let html = result
        .html
        .ok_or_else(|| anyhow::anyhow!("Pre-rendering not-found.tsx completed without HTML"))?;
    let html = inject_prerender_head(&html, head);
    if artifact_cache.enabled
        && let Some((dependency_hash, inputs)) =
            cacheable_render(result.dependency_hash, result.inputs)
    {
        let mut inputs = stable_prerender_inputs(root, app_dir, &inputs);
        // Canonical before it goes in, as for every route above.
        inputs.push(canonical_route_file(root, route_file));
        store_prerender_artifact(artifact_cache, job, &dependency_hash, &inputs, &html);
    }
    Ok(html)
}

/// What a rendered document can be cached against, if the worker said.
///
/// Both halves or nothing. A worker that reports no renderer identity has not
/// said which renderer produced the document, and one that reports no inputs
/// has not said what it read; the store used to invent
/// `"worker-legacy-renderer"` for the first and an empty list for the second,
/// so the entry claimed an identity nobody had and depended on files nobody
/// named. Missing means the render is not cacheable.
pub(crate) fn cacheable_render(
    dependency_hash: Option<String>,
    inputs: Option<Vec<PathBuf>>,
) -> Option<(String, Vec<PathBuf>)> {
    Some((dependency_hash.filter(|hash| !hash.is_empty())?, inputs?))
}

/// Resolve the worker's reported input paths into canonical project paths.
///
/// Every path returned is canonical, on every branch. `store_prerender_artifact`
/// keys its cached artifact by exactly what this returns and does not
/// canonicalize again, so a branch that answered with an unresolved path would
/// key the same file two ways depending on how the worker happened to report it.
pub(crate) fn stable_prerender_inputs(
    root: &Path,
    app_dir: &Path,
    inputs: &[PathBuf],
) -> Vec<PathBuf> {
    let project_root = ruvyxa_diagnostics::normalized_canonical_path(root);
    let staging_root = app_dir.parent().and_then(Path::parent);
    inputs
        .iter()
        .map(|input| {
            // The Node worker reports project-relative paths so metadata stays
            // portable across staging directories. Resolve those paths against
            // the project root before touching the process CWD; otherwise a
            // build launched outside the project silently fingerprints nothing
            // and can never reuse prerender artifacts.
            let input = if input.is_absolute() {
                input.clone()
            } else {
                root.join(input)
            };
            let input = ruvyxa_diagnostics::normalized_canonical_path(&input);
            if input.strip_prefix(&project_root).is_ok() {
                return input;
            }
            staging_root
                .and_then(|staging_root| {
                    input.strip_prefix(staging_root).ok().map(|relative| {
                        let relative = relative.strip_prefix("server").unwrap_or(relative);
                        // Normalized like the branch above it. `root` is the
                        // `--root` value as the CLI received it, so rejoining
                        // onto it reintroduces whatever spelling the caller
                        // typed — and this value is a cache key.
                        ruvyxa_diagnostics::normalized_canonical_path(&root.join(relative))
                    })
                })
                .unwrap_or(input)
        })
        .collect()
}

/// Resolve static params for a dynamic SSG route by calling getStaticParams
/// via the SSG renderer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StaticRouteParams {
    pub(crate) path: String,
    pub(crate) params: RouteParams,
}

pub(crate) type StaticParamsTask = tokio::task::JoinHandle<anyhow::Result<Vec<StaticRouteParams>>>;

pub(crate) async fn abort_static_param_tasks(tasks: &mut [Option<StaticParamsTask>]) {
    for task in tasks.iter().flatten() {
        task.abort();
    }
    for task in tasks.iter_mut().filter_map(Option::take) {
        let _ = task.await;
    }
}

pub(crate) async fn resolve_static_params(
    worker_pool: &ruvyxa_dev_server::NodeWorkerPool,
    root: &Path,
    route: &RouteEntry,
    routes: &[ruvyxa_dev_server::StaticParamsRoute],
) -> anyhow::Result<Vec<StaticRouteParams>> {
    let segments = static_param_segments(&route.path);
    let result = worker_pool
        .resolve_static_params(root, &route.file, &route.path, &segments, routes)
        .await
        .map_err(|error| anyhow::anyhow!("getStaticParams failed for {}: {error}", route.path))?;
    if !result.ok {
        // Spelled with positional `{}` rather than `{code} {message}`, which is
        // why the shape-matching gate never saw it: same defect, different
        // syntax. An absent code was the empty string here, so the message
        // opened with a stray space.
        let code = result.code.unwrap_or_else(|| "RUV1205".to_string());
        let message = ruvyxa_diagnostics::worker_failure_message(result.message);
        anyhow::bail!(
            "getStaticParams failed for {}: {}",
            route.path,
            ruvyxa_diagnostics::label_with_code(&code, &message)
        );
    }
    let params_list = result.params.unwrap_or_default();

    params_list
        .iter()
        .map(|value| {
            let params = value.clone();
            Ok(StaticRouteParams {
                path: static_route_path(&route.path, &params)?,
                params,
            })
        })
        .collect()
}

pub(crate) fn static_param_segments(
    route_path: &str,
) -> Vec<ruvyxa_dev_server::StaticParamSegment> {
    route_path
        .split('/')
        .filter_map(|segment| {
            if segment.starts_with("[[...") && segment.ends_with("]]") {
                Some(ruvyxa_dev_server::StaticParamSegment {
                    name: segment[5..segment.len() - 2].to_string(),
                    catch_all: true,
                    optional: true,
                })
            } else if segment.starts_with("[...") && segment.ends_with(']') {
                Some(ruvyxa_dev_server::StaticParamSegment {
                    name: segment[4..segment.len() - 1].to_string(),
                    catch_all: true,
                    optional: false,
                })
            } else if segment.starts_with('[') && segment.ends_with(']') {
                Some(ruvyxa_dev_server::StaticParamSegment {
                    name: segment[1..segment.len() - 1].to_string(),
                    catch_all: false,
                    optional: false,
                })
            } else {
                None
            }
        })
        .collect()
}

pub(crate) fn static_route_path(route_path: &str, params: &RouteParams) -> anyhow::Result<String> {
    let mut segments = Vec::new();
    for segment in route_path
        .trim_matches('/')
        .split('/')
        .filter(|segment| !segment.is_empty())
    {
        if segment.starts_with('[')
            && segment.ends_with(']')
            && !segment.starts_with("[...")
            && !segment.starts_with("[[...")
        {
            let name = &segment[1..segment.len() - 1];
            let value = params
                .get(name)
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| {
                    anyhow::anyhow!("getStaticParams is missing '{name}' for route {route_path}")
                })?;
            validate_static_path_segment(value, name, route_path)?;
            segments.push(value.to_string());
        } else if segment.starts_with("[...") && segment.ends_with(']') {
            let name = &segment[4..segment.len() - 1];
            let Some(value) = params.get(name) else {
                anyhow::bail!("getStaticParams is missing '{name}' for route {route_path}");
            };
            let values = value.as_array().ok_or_else(|| {
                anyhow::anyhow!(
                    "getStaticParams for {route_path} must return a string array for catch-all '{name}'"
                )
            })?;
            if values.is_empty() {
                anyhow::bail!(
                    "getStaticParams returned an empty catch-all '{name}' for route {route_path}"
                );
            }
            for value_segment in values {
                let value_segment = value_segment.as_str().ok_or_else(|| {
                    anyhow::anyhow!(
                        "getStaticParams for {route_path} must return strings in catch-all '{name}'"
                    )
                })?;
                validate_static_path_segment(value_segment, name, route_path)?;
                segments.push(value_segment.to_string());
            }
        } else if segment.starts_with("[[...") && segment.ends_with("]]") {
            let name = &segment[5..segment.len() - 2];
            let Some(value) = params.get(name) else {
                continue;
            };
            let values = value.as_array().ok_or_else(|| {
                anyhow::anyhow!(
                    "getStaticParams for {route_path} must return a string array for optional catch-all '{name}'"
                )
            })?;
            for value_segment in values {
                let value_segment = value_segment.as_str().ok_or_else(|| {
                    anyhow::anyhow!(
                        "getStaticParams for {route_path} must return strings in optional catch-all '{name}'"
                    )
                })?;
                validate_static_path_segment(value_segment, name, route_path)?;
                segments.push(value_segment.to_string());
            }
        } else {
            segments.push(segment.to_string());
        }
    }
    Ok(if segments.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", segments.join("/"))
    })
}

pub(crate) fn validate_static_path_segment(
    value: &str,
    name: &str,
    route_path: &str,
) -> anyhow::Result<()> {
    if value.is_empty() || matches!(value, "." | "..") || value.contains(['/', '\\', '?', '#']) {
        anyhow::bail!(
            "getStaticParams returned unsafe value '{value}' for '{name}' in route {route_path}"
        );
    }
    Ok(())
}

pub(crate) fn route_has_dynamic_segments(route_path: &str) -> bool {
    route_path
        .split('/')
        .any(|segment| segment.starts_with('[') && segment.ends_with(']'))
}

pub(crate) fn locale_static_paths(
    i18n: Option<&ruvyxa_graph::I18nRouting>,
    route_path: &str,
) -> Option<Vec<StaticRouteParams>> {
    let i18n = i18n?;
    let marker = format!("[{}]", i18n.locale_param);
    let dynamic = route_path
        .split('/')
        .filter(|segment| segment.starts_with('[') && segment.ends_with(']'))
        .collect::<Vec<_>>();
    if dynamic.as_slice() != [marker.as_str()] {
        return None;
    }
    Some(
        i18n.locales
            .iter()
            .map(|locale| StaticRouteParams {
                path: route_path.replace(&marker, locale),
                params: RouteParams::from([(
                    i18n.locale_param.clone(),
                    serde_json::Value::String(locale.clone()),
                )]),
            })
            .collect(),
    )
}

/// Generate the output HTML file path for a pre-rendered route.
/// Map a render path to the file that stores its pre-rendered HTML.
///
/// Returns `None` when the path cannot be mapped inside `prerender_dir`.
/// Render paths for dynamic routes come from the app's own `getStaticParams()`,
/// so a parameter value such as `..` would otherwise write outside the build
/// output. Mirrors `prerenderRelativePath` in `serverless-handler.mjs`, which
/// reads these files back at request time.
/// One job per output document, decided before any job runs.
///
/// Jobs render in parallel and each writes `<render path>/index.html`, so two
/// that land on one file raced and whichever finished last was the page that
/// shipped. That happens three ordinary ways: a static `app/blog/new` beside a
/// `[slug]` whose params include `new`; `getStaticParams` returning the same
/// params twice; and two paths that differ only in case, which are one file on
/// Windows and default macOS.
///
/// Within a document the route the server would match for that path keeps it
/// — `RadixRouter`, the same precedence a request gets, so the pre-rendered
/// page is the one a live render would produce. The same route twice keeps its
/// first job. Anything else has no right answer and is an error naming both
/// sides: paths that differ only in case, or a path no claimant would be
/// served for. Kept jobs stay in the order their document was first scheduled.
pub(crate) fn dedupe_prerender_jobs(
    jobs: Vec<PrerenderJob>,
    manifest: &RouteManifest,
) -> anyhow::Result<Vec<PrerenderJob>> {
    // The document a render path writes, case-folded: what the filesystem
    // would treat as one file on the hosts that fold case.
    fn document_key(render_path: &str) -> String {
        render_path
            .split('/')
            .filter(|segment| !segment.is_empty())
            .collect::<Vec<_>>()
            .join("/")
            .to_lowercase()
    }

    let mut groups: Vec<Vec<PrerenderJob>> = Vec::new();
    let mut group_of: BTreeMap<String, usize> = BTreeMap::new();
    for job in jobs {
        let key = document_key(&job.render_path);
        match group_of.get(&key) {
            Some(&index) => groups[index].push(job),
            None => {
                group_of.insert(key, groups.len());
                groups.push(vec![job]);
            }
        }
    }

    let mut router = None;
    let mut kept = Vec::with_capacity(groups.len());
    for group in groups {
        let first = &group[0];
        let exact = |job: &PrerenderJob| {
            job.render_path
                .split('/')
                .filter(|segment| !segment.is_empty())
                .collect::<Vec<_>>()
                .join("/")
        };
        if let Some(other) = group.iter().find(|job| exact(job) != exact(first)) {
            anyhow::bail!(
                "RUV1205 Pre-render paths `{}` (route `{}`) and `{}` (route `{}`) differ only in \
                 case, so they are one file on Windows and macOS and whichever rendered last \
                 would ship. Return static params whose paths differ by more than case.",
                first.render_path,
                first.route_path,
                other.render_path,
                other.route_path
            );
        }
        if group.iter().all(|job| job.route_path == first.route_path) {
            kept.push(
                group
                    .into_iter()
                    .next()
                    .expect("a group holds its first job"),
            );
            continue;
        }
        let router =
            router.get_or_insert_with(|| ruvyxa_dev_server::RadixRouter::compile(manifest));
        let served = router
            .find(manifest, &first.render_path)
            .map(|matched| matched.route.path.clone());
        match group
            .iter()
            .position(|job| Some(&job.route_path) == served.as_ref())
        {
            Some(winner) => kept.push(group.into_iter().nth(winner).expect("found above")),
            None => {
                let other = group
                    .iter()
                    .find(|job| job.route_path != first.route_path)
                    .expect("more than one route claims this document");
                anyhow::bail!(
                    "RUV1205 Routes `{}` and `{}` both pre-render `{}`, and neither is the route \
                     a request for that path is served by, so there is no right page to write. \
                     Remove the path from one route's static params.",
                    first.route_path,
                    other.route_path,
                    first.render_path
                );
            }
        }
    }
    Ok(kept)
}

pub(crate) fn prerender_html_path(prerender_dir: &Path, route_path: &str) -> Option<PathBuf> {
    let mut html_path = prerender_dir.to_path_buf();
    for segment in route_path.split('/') {
        if segment.is_empty() {
            continue;
        }
        if is_unsafe_prerender_segment(segment) {
            return None;
        }
        html_path.push(segment);
    }
    Some(html_path.join("index.html"))
}

pub(crate) fn is_unsafe_prerender_segment(segment: &str) -> bool {
    if segment == "." || segment == ".." {
        return true;
    }
    segment
        .chars()
        .any(|character| matches!(character, '/' | '\\' | ':') || character.is_control())
}

/// Generate a minimal CSR shell HTML document.
pub(crate) fn csr_shell_html(
    route_path: &str,
    client_assets: &BTreeMap<String, PrerenderClientAssets>,
    head: &PrerenderHead,
) -> String {
    let assets = client_assets.get(route_path);
    let preload_links = assets
        .as_ref()
        .map(|assets| module_preload_links(&assets.preloads))
        .unwrap_or_default();
    let client_src = assets.map(|assets| assets.src.clone()).unwrap_or_else(|| {
        format!(
            "/__ruvyxa/client/{}.js",
            route_path.trim_start_matches('/').replace('/', "__")
        )
    });
    // A shell has no render behind it, so everything a document normally gets
    // from its page has to come from the project's `site` config or not at all.
    let lang = head
        .shell
        .language
        .as_deref()
        .map(|language| format!(r#" lang="{}""#, escape_html(language)))
        .unwrap_or_default();
    let title = head.shell.title.as_deref().unwrap_or("Loading…");
    let description = head
        .shell
        .description
        .as_deref()
        .map(|description| {
            format!(
                "\n  <meta name=\"description\" content=\"{}\" />",
                escape_html(description)
            )
        })
        .unwrap_or_default();
    format!(
        r#"<!doctype html>
<html{lang}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{title}</title>{description}
  {asset_links}
  {styles}
  {preload_links}
  {bootstrap}
</head>
<body>
  <div id="__ruvyxa"></div>
  <noscript>This page is rendered in the browser and needs JavaScript enabled.</noscript>
  <script type="module" src="{client_src}"></script>
</body>
</html>"#,
        title = escape_html(title),
        asset_links = head.asset_links,
        styles = head.styles,
        client_src = escape_html(&client_src),
        // `params` is empty rather than the route's: this shell is written once
        // per route pattern, not per request, so it has no concrete parameters
        // to carry. The client bundle falls back to reading `location`.
        bootstrap = ruvyxa_dev_server::bootstrap_data_block(&RouteParams::new(), route_path, true),
    )
}

/// Put into a rendered document what the live renderer would have added.
///
/// The order matches `render_page_ssg`'s head — links, then the stylesheet —
/// so the two documents differ only where they have to.
pub(crate) fn inject_prerender_head(html: &str, head: &PrerenderHead) -> String {
    let head_tags = format!(
        "{}{}",
        ruvyxa_dev_server::document_head_defaults(html, &head.asset_links),
        head.styles
    );
    let lower = html.to_ascii_lowercase();
    if let Some(head_end) = lower.find("</head>") {
        let mut output = String::with_capacity(html.len() + head_tags.len());
        output.push_str(&html[..head_end]);
        output.push_str(&head_tags);
        output.push_str(&html[head_end..]);
        return output;
    }

    format!("<!doctype html><html><head>{head_tags}</head><body>{html}</body></html>")
}

#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct PrerenderClientAssets {
    pub(crate) src: String,
    pub(crate) preloads: Vec<String>,
    pub(crate) hydration: HydrationMode,
    pub(crate) hydration_loader: Option<String>,
}

/// What to say about a client build report that exists and cannot be used.
///
/// One sentence for three failures, because the answer to all three is the
/// same: the file is not the report, and nothing downstream can tell the
/// difference between "no routes ship a bundle" and "this document could not be
/// read".
fn unusable_client_report(client_report: &Path) -> String {
    format!(
        "{} is present but is not a readable client build report; delete it and \
         rebuild rather than pre-rendering documents with no client script",
        client_report.display()
    )
}

/// Read each route's browser assets out of the client build report.
///
/// `client_report` is the file itself, not the directory holding it: the report
/// lives at the build root as `client-report.json`, outside the public
/// `client/` directory it used to sit in. See `CLIENT_BUILD_REPORT_FILE`.
///
/// A missing file is an empty map, and only a missing file is. Absence stays
/// tolerated because a build that emits no client half legitimately writes no
/// report, and because the two other Rust readers of this file answer it the
/// same way. Every other failure is an error naming the path, because an empty
/// map makes [`inject_prerender_client_assets`] hand every document back
/// unchanged — no bootstrap block, no `<script type="module">` — on a build that
/// reports success. `output_audit` cannot see it either: it looks for references
/// that do not resolve, and a document that references *nothing* has none. The
/// three readers of this same file that already separate the two answers are
/// `prebuilt_client_assets` in `ruvyxa_dev_server`, `read_cache_observation` in
/// `bench.rs`, and `loadClientAssets` in
/// `packages/ruvyxa/runtime/adapter-runner.mjs`.
pub(crate) fn load_prerender_client_assets(
    client_report: &Path,
) -> anyhow::Result<BTreeMap<String, PrerenderClientAssets>> {
    let source = match fs::read_to_string(client_report) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(BTreeMap::new());
        }
        Err(error) => {
            return Err(anyhow::Error::new(error).context(unusable_client_report(client_report)));
        }
    };
    let manifest = serde_json::from_str::<serde_json::Value>(&source)
        .with_context(|| unusable_client_report(client_report))?;
    let routes = manifest
        .get("routes")
        .and_then(|routes| routes.as_array())
        .ok_or_else(|| anyhow::anyhow!(unusable_client_report(client_report)))?;

    Ok(routes
        .iter()
        .filter_map(|route| {
            let path = route.get("path")?.as_str()?.to_string();
            let src = route.get("src")?.as_str()?.to_string();
            let preloads = route
                .get("sharedChunks")
                .and_then(|chunks| chunks.as_array())
                .into_iter()
                .flatten()
                .filter_map(|chunk| chunk.get("src").and_then(|src| src.as_str()))
                .map(str::to_string)
                .collect();
            let hydration = route
                .get("hydration")
                .cloned()
                .and_then(|value| serde_json::from_value(value).ok())
                .unwrap_or_default();
            let hydration_loader = route
                .get("hydrationLoader")
                .and_then(|value| value.as_str())
                .map(str::to_string);
            Some((
                path,
                PrerenderClientAssets {
                    src,
                    preloads,
                    hydration,
                    hydration_loader,
                },
            ))
        })
        .collect())
}

pub(crate) fn module_preload_links(preloads: &[String]) -> String {
    preloads
        .iter()
        .map(|src| {
            let src = escape_html(src);
            format!(r#"<link rel="modulepreload" href="{src}">"#)
        })
        .collect()
}

pub(crate) fn inject_prerender_client_assets(
    html: &str,
    client_assets: &BTreeMap<String, PrerenderClientAssets>,
    route_path: &str,
    request_path: &str,
    params: &RouteParams,
    rsc_payload: Option<&str>,
) -> String {
    let Some(assets) = client_assets.get(route_path) else {
        return html.to_string();
    };
    let deferred = matches!(
        assets.hydration,
        HydrationMode::Idle | HydrationMode::Visible
    );
    let preload_links = if deferred {
        String::new()
    } else {
        module_preload_links(&assets.preloads)
    };
    let script_src = assets.hydration_loader.as_deref().map_or_else(
        || assets.src.clone(),
        |loader| ruvyxa_dev_server::hydration_loader_url(loader, &assets.src, assets.hydration),
    );
    // A pre-rendered server-components route carries its payload in the file:
    // the HTML on disk is served without ever running a renderer, so nothing
    // downstream could add it later.
    let scripts = format!(
        r#"{}{}<script type="module" src="{}"></script>"#,
        rsc_payload
            .map(ruvyxa_dev_server::rsc_payload_block)
            .unwrap_or_default(),
        ruvyxa_dev_server::bootstrap_data_block(params, request_path, false),
        escape_html(&script_src)
    );
    let lower = html.to_ascii_lowercase();
    if let (Some(head_end), Some(body_end)) = (lower.find("</head>"), lower.rfind("</body>"))
        && head_end <= body_end
    {
        let mut output = String::with_capacity(html.len() + preload_links.len() + scripts.len());
        output.push_str(&html[..head_end]);
        output.push_str(&preload_links);
        output.push_str(&html[head_end..body_end]);
        output.push_str(&scripts);
        output.push_str(&html[body_end..]);
        return output;
    }

    format!("<!doctype html><html><head>{preload_links}</head><body>{html}{scripts}</body></html>")
}

// `inline_script_json` lived here: it serialized a value and handed the result
// to `ruvyxa_dev_server::safe_json_for_script` before either of this module's
// two writers passed it on. Both now hand `bootstrap_data_block` the value
// itself and it does the serializing and escaping, so the helper had no callers
// and, more to the point, no reason to exist — a payload that escapes itself
// cannot be embedded unescaped.

/// What keeps the read-count gate from being satisfied by accident.
///
/// [`PRERENDER_ARTIFACT_READS`] counts [`read_prerender_artifact`], not the
/// loader underneath it, so `a_fully_warm_prerender_reads_each_artifact_once…`
/// can only see reads that go through the wrapper. Restoring the deleted
/// pre-scan *exactly as it was originally written* — a `jobs.iter().any(…)`
/// calling the loader directly — reads every artifact twice again and leaves
/// that test **green**; this was verified by doing it, not reasoned about. A
/// counter on the wrapper alone is therefore a gate with a hole, and the hole
/// is shaped precisely like the regression the gate exists to catch.
///
/// Widening the counter to the loader itself is not the fix: the loader is
/// also called directly by
/// `prerender_artifact_cache_reuses_and_invalidates_dependency_content`, and a
/// process-global counter read by an exact `assert_eq!` would then depend on
/// which tests happen to be running beside it.
#[cfg(test)]
mod artifact_read_seam_tests {
    /// The uncounted loader keeps the two call sites it is allowed.
    ///
    /// The allowed two are [`read_prerender_artifact`] — the counted seam every
    /// render goes through — and [`prerender_not_found_document`], which reads
    /// one artifact once, outside the loop the counter measures. A third is a
    /// read the gate cannot see.
    #[test]
    fn the_uncounted_artifact_loader_keeps_its_two_call_sites() {
        // Split so this file's own scan does not match the needle it defines.
        let needle = concat!("load_prerender_", "artifact(");
        let sites = include_str!("prerender.rs").matches(needle).count();
        assert_eq!(
            sites, 2,
            "a direct call to the uncounted loader is invisible to the \
             read-count gate: route it through read_prerender_artifact, or \
             raise this number together with the reason the new site is one \
             the warm-build read count must not include"
        );
    }
}

#[cfg(test)]
mod csr_shell_tests {
    use super::*;

    /// The shell is not rendered from the route tree, so the client bootstrap
    /// has to be told to mount rather than hydrate. Without the flag React
    /// hydrates against markup that cannot match and reports #418.
    /// What a crawler, a link preview, and a reader with JavaScript off get
    /// from a route that is never rendered on the server.
    ///
    /// All three used to get the same thing: a blank page titled `Loading...`.
    /// The page's own metadata is unreachable here — it lives in a component
    /// that only runs in the browser — but the project already declares these
    /// three values, and a shell that repeats them says something true.
    #[test]
    fn csr_shell_carries_what_the_site_declares() {
        let html = csr_shell_html(
            "/hooks",
            &BTreeMap::new(),
            &PrerenderHead {
                asset_links: Arc::from(""),
                styles: Arc::from(""),
                shell: CsrShell {
                    title: Some(Arc::from("Stress Lab")),
                    description: Some(Arc::from("A \"quoted\" description")),
                    language: Some(Arc::from("th")),
                },
            },
        );

        assert!(html.contains("<title>Stress Lab</title>"), "{html}");
        assert!(html.contains(r#"<html lang="th">"#), "{html}");
        assert!(
            html.contains("needs JavaScript"),
            "a shell must say so: {html}"
        );
        assert!(
            html.contains(r#"content="A &quot;quoted&quot; description""#),
            "config text is author input and has to be escaped: {html}"
        );
    }

    /// A project that declares none of it still gets a valid document.
    #[test]
    fn csr_shell_without_site_config_keeps_a_title_and_no_empty_attributes() {
        let html = csr_shell_html(
            "/hooks",
            &BTreeMap::new(),
            &PrerenderHead {
                asset_links: Arc::from(""),
                styles: Arc::from(""),
                shell: CsrShell::default(),
            },
        );

        assert!(
            html.contains("<html>"),
            "no lang means no attribute: {html}"
        );
        assert!(!html.contains("<meta name=\"description\""), "{html}");
        assert!(html.contains("<title>"), "{html}");
    }

    #[test]
    fn csr_shell_marks_itself_as_not_server_rendered() {
        let html = csr_shell_html(
            "/hooks",
            &BTreeMap::new(),
            &PrerenderHead {
                asset_links: Arc::from(""),
                styles: Arc::from(""),
                shell: CsrShell::default(),
            },
        );

        assert!(
            html.contains(r#""csr":true"#),
            "shell must flag itself for the client bootstrap: {html}"
        );
        // A data block, not an executable script. This writer was missed when
        // the other three were converted, because it names only the path and
        // the CSR flag — a search for the route-params global did not find it.
        assert!(
            html.contains(r#"<script type="application/json" id="__ruvyxa-bootstrap">"#),
            "{html}"
        );
        assert!(!html.contains("<script>"), "{html}");
    }
}

//! The browser bundles `ruvyxa dev` compiles, kept until an edit reaches them.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use ruvyxa_diagnostics::{Diagnostic, Result, RuvyxaError};
use ruvyxa_graph::{RouteEntry, RouteKind, RouteParams};
use serde::Serialize;

use crate::AppState;

/// One route's browser bundle.
pub(crate) struct ClientBundle {
    pub(crate) route_path: String,
    pub(crate) script: String,
    /// A hash of the script. Development has no build to name it after.
    pub(crate) version: String,
}

impl ClientBundle {
    fn new(route_path: String, script: String) -> Self {
        let version = blake3::hash(script.as_bytes()).to_hex()[..16].to_string();
        Self {
            route_path,
            script,
            version,
        }
    }

    /// The script, with the line that tells the router which version it is.
    ///
    /// Without it the router takes the bundle for a stale one, and every soft
    /// navigation becomes a page load.
    pub(crate) fn stamped(&self) -> String {
        // A JSON string is a JavaScript string.
        let route = serde_json::json!(self.route_path);
        let version = serde_json::json!(self.version);
        format!(
            "{}\n;(globalThis.__RUVYXA_ROUTE_ARTIFACTS__ ||= {{}})[{route}] = {version};\n",
            self.script
        )
    }
}

/// Compiled bundles by route path. There is one per route, so nothing is
/// evicted.
#[derive(Default)]
pub(crate) struct ClientBundles {
    bundles: Mutex<HashMap<String, Arc<ClientBundle>>>,
    /// Moves on every edit, so a compile that began before one is not kept.
    generation: AtomicU64,
    hits: AtomicU64,
    misses: AtomicU64,
}

/// What the devtools page shows about the bundles held.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientBundlesSnapshot {
    entries: usize,
    hits: u64,
    misses: u64,
    routes: Vec<String>,
}

impl ClientBundles {
    fn get(&self, route_path: &str) -> Option<Arc<ClientBundle>> {
        let found = self.bundles.lock().get(route_path).cloned();
        let counter = if found.is_some() {
            &self.hits
        } else {
            &self.misses
        };
        counter.fetch_add(1, Ordering::Relaxed);
        found
    }

    fn insert(&self, generation: u64, bundle: &Arc<ClientBundle>) {
        let mut bundles = self.bundles.lock();
        if self.generation.load(Ordering::Acquire) == generation {
            bundles.insert(bundle.route_path.clone(), Arc::clone(bundle));
        }
    }

    /// Forget the bundles of `routes`, or every bundle for `None`.
    pub(crate) fn invalidate(&self, routes: Option<&[String]>) {
        let mut bundles = self.bundles.lock();
        self.generation.fetch_add(1, Ordering::AcqRel);
        match routes {
            Some(routes) => bundles.retain(|path, _| !routes.contains(path)),
            None => bundles.clear(),
        }
    }

    pub(crate) fn snapshot(&self) -> ClientBundlesSnapshot {
        let mut routes = self.bundles.lock().keys().cloned().collect::<Vec<_>>();
        routes.sort_unstable();
        ClientBundlesSnapshot {
            entries: routes.len(),
            hits: self.hits.load(Ordering::Relaxed),
            misses: self.misses.load(Ordering::Relaxed),
            routes,
        }
    }
}

/// The browser bundle of the page at `path`: a route path as the pages name it,
/// or a URL.
pub(crate) async fn client_bundle(state: &AppState, path: &str) -> Result<Arc<ClientBundle>> {
    let (manifest, router) = state.runtime_cache.router(&state.config).await?;
    let route = manifest
        .routes
        .iter()
        .find(|route| route.path == path)
        .or_else(|| router.find(&manifest, path).map(|found| found.route))
        .ok_or_else(|| {
            Diagnostic::new("RUV1303", "Client route was not found")
                .explain(
                    "The browser requested a hydration bundle for a route that does not exist.",
                )
                .suggest("Reload the page so the client bundle URL matches the current route.")
        })?;
    if route.kind != RouteKind::Page {
        return Err(
            Diagnostic::new("RUV1304", "Client bundle requested for a non-page route")
                .explain("Only page routes can produce a hydration bundle.")
                .at_file(&route.file)
                .suggest("Request a client bundle for a page route instead.")
                .into(),
        );
    }
    if let Some(bundle) = state.client_bundles.get(&route.path) {
        return Ok(bundle);
    }
    let generation = state.client_bundles.generation.load(Ordering::Acquire);
    let bundle = Arc::new(ClientBundle::new(
        route.path.clone(),
        compile(state, route).await?,
    ));
    state.client_bundles.insert(generation, &bundle);
    Ok(bundle)
}

async fn compile(state: &AppState, route: &RouteEntry) -> Result<String> {
    // One bundle serves every URL of a route; the page carries the parameters.
    let response = state
        .worker_pool
        .render_client(
            &state.config.root,
            &state.config.app_dir,
            &route.file,
            &route.path,
            &route.path,
            &RouteParams::new(),
            route.render.server_components,
        )
        .await?;
    if !response.ok {
        let code = response.code.unwrap_or_else(|| "RUV1300".to_string());
        let mut explanation = response
            .message
            .unwrap_or_else(|| "Client bundling failed without an error message".to_string());
        if let Some(stack) = response.stack {
            explanation = format!("{explanation}\n\n{stack}");
        }
        return Err(
            Diagnostic::new("RUV1300", "Client hydration bundling failed")
                .explain(ruvyxa_diagnostics::label_with_code(&code, &explanation))
                .suggest(
                    "Check the page component, its browser-safe imports, and React dependencies.",
                )
                .into(),
        );
    }
    if let Some(inputs) = &response.inputs {
        match &response.inputs_version {
            Some(version) => {
                state
                    .hmr_tracker
                    .register_versioned_client_route(&route.path, version, inputs)
            }
            None => state.hmr_tracker.register_client_route(&route.path, inputs),
        }
    }
    response.script.ok_or_else(|| {
        RuvyxaError::Message("Client renderer completed without script output".to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bundle(route: &str) -> Arc<ClientBundle> {
        Arc::new(ClientBundle::new(
            route.to_string(),
            "export {}".to_string(),
        ))
    }

    #[test]
    fn a_stamp_names_the_version_of_the_script_it_follows() {
        let bundle = bundle("/a\"b\u{2028}");
        let stamped = bundle.stamped();
        assert!(stamped.starts_with(&bundle.script));
        assert_eq!(
            bundle.version,
            blake3::hash(bundle.script.as_bytes()).to_hex()[..16]
        );
        let stamp = &stamped[bundle.script.len()..];
        assert_eq!(
            stamp.trim(),
            format!(
                ";(globalThis.__RUVYXA_ROUTE_ARTIFACTS__ ||= {{}})[\"/a\\\"b\u{2028}\"] = \"{}\";",
                bundle.version
            )
        );
    }

    #[test]
    fn an_edit_drops_only_the_routes_it_reaches() {
        let bundles = ClientBundles::default();
        bundles.insert(0, &bundle("/"));
        bundles.insert(0, &bundle("/about"));
        bundles.invalidate(Some(&["/about".to_string()]));
        assert!(bundles.get("/").is_some());
        assert!(bundles.get("/about").is_none());
        bundles.invalidate(None);
        assert!(bundles.get("/").is_none());
    }

    #[test]
    fn a_compile_that_began_before_an_edit_is_not_kept() {
        let bundles = ClientBundles::default();
        bundles.invalidate(Some(&["/other".to_string()]));
        bundles.insert(0, &bundle("/"));
        assert!(bundles.get("/").is_none());
        bundles.insert(1, &bundle("/"));
        assert!(bundles.get("/").is_some());
    }
}

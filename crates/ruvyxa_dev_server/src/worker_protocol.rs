//! The NDJSON request/response protocol spoken to a Node worker.
//!
//! One JSON document per line over the worker's stdin and stdout. This is the
//! wire format `packages/ruvyxa/runtime/worker-pool.mjs` reads and writes, so
//! every field name here is a cross-language contract: renaming one in this
//! file alone leaves the worker silently ignoring it, which reads downstream as
//! a route that renders without its parameters rather than as an error.
//!
//! Serialization only. Which worker a request goes to, how long it may take,
//! and what happens when one dies belong to `worker_pool.rs`; how a response is
//! demultiplexed back to its caller belongs there too. Keeping the format apart
//! from the policy is what makes the contract readable next to the JavaScript
//! half.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use ruvyxa_graph::RouteParams;
use serde::{Deserialize, Serialize};

static REQUEST_COUNTER: AtomicU64 = AtomicU64::new(1);

pub(crate) fn next_request_id() -> String {
    REQUEST_COUNTER.fetch_add(1, Ordering::Relaxed).to_string()
}

// --- Public Request/Response Types ---

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WorkerRequest {
    #[serde(rename = "client")]
    Client {
        id: String,
        #[serde(rename = "projectRoot")]
        project_root: String,
        #[serde(rename = "appDir")]
        app_dir: String,
        #[serde(rename = "pageFile")]
        page_file: String,
        #[serde(rename = "requestPath")]
        request_path: String,
        /// Route pattern (`/blog/[slug]`), not the concrete URL. It keys the
        /// worker's bundle cache and the browser's client-route registry, so a
        /// per-URL value would make every dynamic request a cache miss and
        /// register a route the client router can never look up.
        #[serde(rename = "routePath")]
        route_path: String,
        params: RouteParams,
        /// Build the browser bundle for a server-components route: the client
        /// modules the payload references, not the page itself.
        #[serde(rename = "serverComponents")]
        server_components: bool,
    },
    /// Compile one shared browser module — React and its family.
    ///
    /// A build gives every route one shared chunk; an on-demand bundle has no
    /// cross-route analysis to build one from, so each would otherwise inline
    /// its own React and a soft navigation would render a component from one
    /// copy into a root owned by another.
    #[serde(rename = "clientVendor")]
    ClientVendor {
        id: String,
        #[serde(rename = "projectRoot")]
        project_root: String,
        name: String,
    },
    /// Ask for a server-components route's browser entry *source*, not a bundle.
    ///
    /// The build compiles it with the Rust bundler, which is where `NODE_ENV`
    /// folding, tree-shaking, minification, and the chunk budget live. The
    /// source has to come from the worker because only the `react-server` graph
    /// knows which of a route's modules are client references.
    #[serde(rename = "rscClientEntry")]
    RscClientEntry {
        id: String,
        #[serde(rename = "projectRoot")]
        project_root: String,
        #[serde(rename = "appDir")]
        app_dir: String,
        #[serde(rename = "pageFile")]
        page_file: String,
        #[serde(rename = "routePath")]
        route_path: String,
    },
    #[serde(rename = "invalidate")]
    Invalidate {
        id: String,
        paths: Vec<String>,
        #[serde(rename = "traceId", skip_serializing_if = "Option::is_none")]
        trace_id: Option<String>,
    },
    #[serde(rename = "ping")]
    Ping { id: String },
    /// Withdraw a request the host is no longer listening to.
    ///
    /// It names the id of the work being abandoned rather than carrying one of
    /// its own, and the worker answers it with nothing at all: the host has no
    /// pending entry for a cancel, so any frame written for one would be
    /// delivered to — and read as — a response to the request it names.
    ///
    /// Without it a disconnect was a statement about the host's own bookkeeping
    /// and nothing more. The worker's stream loop is bounded only by *idle* time
    /// between chunks, which an SSE or long-poll response never reaches, so an
    /// abandoned stream ran forever. The worker aborts the request's
    /// `AbortController`, which reaches both the `Request.signal` the route
    /// handler holds and the reader draining its response body.
    ///
    /// A cancel for an id the worker has already answered is a no-op: the
    /// worker drops its entry when the terminal frame is written. Ids come from
    /// [`next_request_id`], a monotonic counter, so a later request can never
    /// reuse a cancelled one's id and inherit its abort.
    #[serde(rename = "cancel")]
    Cancel { id: String },
    /// Pre-render a page (used for ISR background revalidation at runtime).
    #[serde(rename = "ssg")]
    Ssg {
        id: String,
        #[serde(rename = "projectRoot")]
        project_root: String,
        #[serde(rename = "appDir")]
        app_dir: String,
        #[serde(rename = "pageFile")]
        page_file: String,
        #[serde(rename = "requestPath")]
        request_path: String,
        /// Route pattern (`/blog/[slug]`), not the concrete URL. It keys the
        /// worker's bundle cache and the browser's client-route registry, so a
        /// per-URL value would make every dynamic request a cache miss and
        /// register a route the client router can never look up.
        #[serde(rename = "routePath")]
        route_path: String,
        params: RouteParams,
        /// "full" | "ppr" — controls whether to wait for all content or just the shell.
        mode: String,
        /// Build-only isolation: reload the module without discarding the compiled bundle cache.
        fresh: bool,
        /// Render through the React Server Components pipeline.
        #[serde(rename = "serverComponents")]
        server_components: bool,
    },
    /// Resolve static route parameters during production builds.
    #[serde(rename = "staticParams")]
    StaticParams {
        id: String,
        #[serde(rename = "projectRoot")]
        project_root: String,
        #[serde(rename = "pageFile")]
        page_file: String,
        #[serde(rename = "routePath")]
        route_path: String,
        segments: Vec<StaticParamSegment>,
        routes: Vec<StaticParamsRoute>,
    },
}

impl WorkerRequest {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Client { id, .. }
            | Self::Invalidate { id, .. }
            | Self::Ping { id, .. }
            | Self::Cancel { id, .. }
            | Self::Ssg { id, .. }
            | Self::ClientVendor { id, .. }
            | Self::RscClientEntry { id, .. }
            | Self::StaticParams { id, .. } => id,
        }
    }

    /// Whether serving this request makes the worker import a bundle under a
    /// fresh module URL, permanently adding one module graph to its ESM
    /// registry.
    pub(crate) fn retains_an_isolated_module_graph(&self) -> bool {
        matches!(self, Self::Ssg { fresh: true, .. })
    }
}

/// Route metadata passed to build-time parameter discovery.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticParamsRoute {
    pub path: String,
    pub id: String,
}

/// Dynamic segment metadata used to normalize the single-segment shorthand.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticParamSegment {
    pub name: String,
    pub catch_all: bool,
    pub optional: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerResponse {
    pub id: String,
    pub ok: bool,
    pub html: Option<String>,
    pub script: Option<String>,
    pub code: Option<String>,
    pub message: Option<String>,
    pub stack: Option<String>,
    /// Distinct module URLs retained by the worker's ESM registry. Node cannot
    /// evict them; the host uses this telemetry to retire the process safely
    /// before normal dev/HMR rebuilds grow memory without bound.
    pub retained_module_urls: Option<usize>,
    pub params: Option<Vec<RouteParams>>,
    /// Content hash of the compiled SSG dependency graph.
    pub dependency_hash: Option<String>,
    /// Version of the normalized dependency set in `inputs`. When the request
    /// supplied the same known version, a current worker omits `inputs` to
    /// avoid repeated NDJSON work.
    pub inputs_version: Option<String>,
    /// Absolute source files used by the compiled bundle.
    pub inputs: Option<Vec<PathBuf>>,
    /// `'use server'` modules the browser graph reaches, with the source that
    /// must stand in for each of them there.
    ///
    /// The build compiles that graph with the Rust bundler, which would
    /// otherwise walk the real file — server code, in the action lane, and
    /// rejected as `RUV1820` the moment a client component imports it. The text
    /// travels rather than the rule so there is one implementation of what a
    /// server reference looks like.
    #[serde(rename = "serverReferences")]
    pub server_references: Option<Vec<ServerReferenceSource>>,
    /// Browser entry source for a server-components route, from `rscClientEntry`.
    pub entry_source: Option<String>,
    /// React Flight payload for a server-components render.
    ///
    /// Distinct from `flight` above, which carries Ruvyxa's own JSON route-data
    /// envelope and has nothing to do with React's wire format. Both names are
    /// on the wire because both things exist; naming this one `flight` too
    /// would have made one of the two silently win.
    pub rsc_payload: Option<String>,
}

/// One `'use server'` module and the source a browser graph must see instead.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ServerReferenceSource {
    /// The `ruv:s_…` id the module's exports are registered under.
    pub id: String,
    /// Absolute path of the real module, as the compiling graph resolved it.
    pub file: PathBuf,
    /// The stand-in source: references that post their arguments to the server.
    pub source: String,
}

/// Read the request id out of a serialized frame.
///
/// Both this module's tests and the pool's read it: a frame the pool wrote is
/// the only place its generated id is observable, and parsing it in two places
/// is how the two suites would come to disagree about the field name.
#[cfg(test)]
pub(crate) fn request_id_of(frame: &str) -> String {
    serde_json::from_str::<serde_json::Value>(frame.trim())
        .expect("worker frames must be valid JSON")["id"]
        .as_str()
        .expect("invalidate frames carry a string id")
        .to_string()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    /// Every request that can render a page carries the server-components
    /// opt-in, under the name the worker reads.
    ///
    /// The two are separate variants but one decision: `ssg` pre-renders and
    /// `client` builds the browser bundle. A route that reached only one of them
    /// would render its payload and ship a bundle with nothing to hydrate.
    #[test]
    fn every_page_request_carries_the_server_components_opt_in() {
        let ssg = WorkerRequest::Ssg {
            id: "2".to_string(),
            project_root: "/project".to_string(),
            app_dir: "/project/app".to_string(),
            page_file: "/project/app/page.tsx".to_string(),
            request_path: "/".to_string(),
            route_path: "/".to_string(),
            params: BTreeMap::new(),
            mode: "full".to_string(),
            fresh: true,
            server_components: true,
        };
        let client = WorkerRequest::Client {
            id: "3".to_string(),
            project_root: "/project".to_string(),
            app_dir: "/project/app".to_string(),
            page_file: "/project/app/page.tsx".to_string(),
            request_path: "/".to_string(),
            route_path: "/".to_string(),
            params: BTreeMap::new(),
            server_components: true,
        };

        for request in [ssg, client] {
            let json = serde_json::to_value(&request).unwrap();
            assert_eq!(
                json.get("serverComponents"),
                Some(&serde_json::Value::Bool(true)),
                "{json}"
            );
        }
    }

    /// The browser entry for a server-components route comes back as source,
    /// not as a bundle: the build compiles it with the Rust bundler.
    #[test]
    fn the_rsc_client_entry_request_asks_for_a_route_by_pattern() {
        let request = WorkerRequest::RscClientEntry {
            id: "4".to_string(),
            project_root: "/project".to_string(),
            app_dir: "/project/app".to_string(),
            page_file: "/project/app/blog/[slug]/page.tsx".to_string(),
            route_path: "/blog/[slug]".to_string(),
        };
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json["type"], "rscClientEntry");
        assert_eq!(json["routePath"], "/blog/[slug]");
        assert_eq!(json["pageFile"], "/project/app/blog/[slug]/page.tsx");
    }

    /// A cancel names the request it withdraws, under the id field every other
    /// frame uses, because that is the only id the worker has to abort by.
    #[test]
    fn a_cancel_carries_the_id_of_the_request_it_withdraws() {
        let request = WorkerRequest::Cancel {
            id: "412".to_string(),
        };
        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(value["type"], "cancel");
        assert_eq!(value["id"], "412");
        assert_eq!(request.id(), "412");

        // Never retried: a retry would re-cancel a request that is already gone,
        // and the pool has nothing to wait for on this frame in the first place.
    }

    /// Cancellation aborts by id, so an id must never name two requests.
    ///
    /// The abort reaching a *retried* request that reused an id would cancel
    /// work the host is still waiting for, and it would do so only under the
    /// load that produces retries. The counter is monotonic, which makes reuse
    /// impossible — this pins that property rather than trusting it, because it
    /// is the whole reason cancellation can be keyed on the id alone.
    #[test]
    fn request_ids_are_never_reused() {
        let ids: Vec<u64> = (0..1_000)
            .map(|_| {
                next_request_id()
                    .parse()
                    .expect("request ids are decimal counter values")
            })
            .collect();

        // Strictly increasing, so no id this process ever issues can repeat —
        // including across the interleaving of other tests sharing the counter.
        assert!(
            ids.windows(2).all(|pair| pair[1] > pair[0]),
            "request ids must increase strictly: {ids:?}"
        );
    }
}

//! The development endpoints under `/__ruvyxa/`.
//!
//! Browser modules, the route table they are found by, traces, and the devtools
//! page. The endpoints a deployment has too, such as server actions, are not
//! here: the server process answers them.
//! `tests/fixtures/framework-endpoint-conformance.json` lists both kinds.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use ruvyxa_diagnostics::Result;
use ruvyxa_graph::{RouteEntry, RouteKind, RouteParams};
use serde::{Deserialize, Serialize};
use tracing::error;

use crate::devtools::dashboard_html;
use crate::html_document::{dev_client_url, hydration_loader_source};
use crate::origin::is_cross_site;
use crate::response::json_response;
use crate::worker_protocol::WorkerResponse;
use crate::{AppState, client_bundles, trace};

#[derive(Debug, Deserialize)]
pub(crate) struct ClientBundleQuery {
    path: String,
}

/// Which shared browser module `/__ruvyxa/client/vendor` should answer with.
#[derive(Debug, Deserialize)]
pub(crate) struct ClientVendorQuery {
    name: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct TraceQuery {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    kind: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
struct TraceAck {
    trace_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditTraceResponse {
    contract: &'static str,
    schema_version: u32,
    traces: Vec<trace::EditTrace>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeTrace {
    path: String,
    matched: bool,
    route: Option<RouteEntry>,
    params: RouteParams,
    runtime: &'static str,
    assets: TraceAssets,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceAssets {
    public_dir: String,
    app_dir: String,
}

/// The browser router's route table, so a soft navigation works as it does in a
/// build.
///
/// Every bundle is compiled to answer this, because the router compares the
/// bundle it holds against the version named here. The answer is kept until a
/// file changes.
pub(crate) async fn client_manifest(State(state): State<Arc<AppState>>) -> Response {
    let body = loop {
        let generation = match state.runtime_cache.cached_client_routes().await {
            Ok(body) => break body,
            Err(generation) => generation,
        };
        let (body, artifacts) = build_route_manifest(&state).await;
        let stored = state
            .runtime_cache
            .store_client_routes(generation, Arc::from(body.as_str()))
            .await;
        if let Some(stored) = stored {
            // The Flight endpoint answers for exactly the versions named here.
            state
                .host
                .update(None, |state| state.artifacts = artifacts)
                .await;
            break stored;
        }
    };
    typed_response(
        "application/json; charset=utf-8",
        "no-store",
        body.to_string(),
    )
}

fn typed_response(
    content_type: &'static str,
    cache_control: &'static str,
    body: impl IntoResponse,
) -> Response {
    let headers = [
        (header::CONTENT_TYPE, content_type),
        (header::CACHE_CONTROL, cache_control),
    ];
    (headers, body).into_response()
}

/// The route table, and the bundle version it names for each route path.
async fn build_route_manifest(state: &Arc<AppState>) -> (String, BTreeMap<String, String>) {
    let Ok((manifest, _)) = state
        .runtime_cache
        .router(&state.config)
        .await
        .inspect_err(|error| {
            error!(%error, "client manifest request failed");
        })
    else {
        return (
            serde_json::json!({ "routes": [] }).to_string(),
            BTreeMap::new(),
        );
    };
    let eligible = manifest
        .routes
        .iter()
        .filter(|route| route.kind == RouteKind::Page && route.render.ships_client_bundle())
        .cloned()
        .collect::<Vec<_>>();

    // One route's entry needs its bundle compiled, and the routes are
    // independent, so they run across the pool rather than one after another. In
    // sequence this was the largest stall of a dev session: the first request of
    // the day compiled every page's browser bundle end to end before answering.
    // Bounded by the pool, because more in flight than there are workers only
    // queues on one of them while keeping more compilation output alive.
    let mut pending = tokio::task::JoinSet::new();
    let mut entries = vec![serde_json::Value::Null; eligible.len()];
    let mut next = 0;
    let concurrency = state.worker_pool.size().min(eligible.len().max(1));
    loop {
        while pending.len() < concurrency && next < eligible.len() {
            let state = Arc::clone(state);
            let route = eligible[next].clone();
            let index = next;
            next += 1;
            pending.spawn(async move { (index, route_manifest_entry(&state, &route).await) });
        }
        let Some(joined) = pending.join_next().await else {
            break;
        };
        match joined {
            Ok((index, Some(entry))) => entries[index] = entry,
            Ok((_, None)) => {}
            Err(error) => error!(%error, "client manifest entry task failed"),
        }
    }

    // Order is the manifest's, not the order the compiles finished, so the same
    // project always answers with the same bytes.
    let routes = entries
        .into_iter()
        .filter(|entry| !entry.is_null())
        .collect::<Vec<_>>();
    let artifacts = routes
        .iter()
        .filter_map(|entry| {
            let field = |name: &str| entry[name].as_str().map(str::to_string);
            Some((field("path")?, field("artifactVersion")?))
        })
        .collect();
    (
        serde_json::json!({ "routes": routes }).to_string(),
        artifacts,
    )
}

/// What a route's own source says about how the browser should talk to it.
///
/// Both facts come from one read and one parse because both callers need the
/// read and one of them needed both facts; asking twice re-parsed the module to
/// answer a second question about bytes already in hand.
#[derive(Clone, Copy)]
struct RouteModuleFacts {
    /// `export function flight(context)` — the route produces a payload the
    /// client router can fetch instead of a document.
    flight: bool,
    /// The `'use cache'` module directive.
    uses_cache: bool,
}

/// Read a route's source and answer both questions about it.
///
/// A file that cannot be read is an error, not `false`: most routes export no
/// `flight`, so a default would look like an answer.
async fn route_module_facts(file: &std::path::Path) -> std::io::Result<RouteModuleFacts> {
    let source = tokio::fs::read_to_string(file).await?;
    let module = ruvyxa_bundler::ast::parse_module(&source);
    Ok(RouteModuleFacts {
        flight: ruvyxa_bundler::ast::has_named_runtime_export(&source, &module, "flight"),
        uses_cache: ruvyxa_bundler::reference_manifest::has_module_directive(&source, "use cache"),
    })
}

/// One route's line in the dev route table, or `None` when its bundle could not
/// be produced — a route the browser cannot navigate to is left out rather than
/// advertised.
async fn route_manifest_entry(
    state: &Arc<AppState>,
    route: &ruvyxa_graph::RouteEntry,
) -> Option<serde_json::Value> {
    let bundle = client_bundles::client_bundle(state, &route.path)
        .await
        .ok()?;
    // A route whose source cannot be read is left out, exactly as one whose
    // bundle could not be produced is. Defaulting to an empty source instead
    // advertised the route with `flight: false` and `cache: false`, so the
    // browser router stopped asking for payloads a route does in fact produce
    // and nothing recorded why.
    let facts = match route_module_facts(&route.file).await {
        Ok(facts) => facts,
        Err(error) => {
            error!(%error, file = %route.file.display(), "route source read failed");
            return None;
        }
    };
    let mut entry = serde_json::json!({
        "path": route.path,
        "src": dev_client_url(&route.path),
        "artifactVersion": bundle.version,
        "flight": facts.flight,
        "cache": facts.uses_cache,
    });
    // Held to the same shape the build writes, in `write_client_route_manifest`:
    // present only when true.
    if route.render.server_components {
        entry["serverComponents"] = serde_json::Value::Bool(true);
    }
    Some(entry)
}

/// One of the modules every browser bundle imports by URL, such as React.
pub(crate) async fn client_vendor(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ClientVendorQuery>,
) -> Response {
    let answer = state
        .worker_pool
        .render_client_vendor(&state.config.root, &query.name)
        .await;
    match answer {
        // Not kept by the browser: a stale copy after its package changes would
        // be a second React on the page.
        Ok(WorkerResponse {
            ok: true,
            script: Some(script),
            ..
        }) => typed_response("text/javascript; charset=utf-8", "no-store", script),
        Ok(response) => {
            error!(code = ?response.code, message = ?response.message, name = %query.name, "shared browser module failed");
            (StatusCode::NOT_FOUND, "Unknown shared browser module").into_response()
        }
        Err(error) => {
            error!(%error, name = %query.name, "shared browser module worker failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(crate) async fn client_bundle(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ClientBundleQuery>,
) -> Response {
    match client_bundles::client_bundle(&state, &query.path).await {
        Ok(bundle) => {
            state
                .devtools
                .record_bundle(&bundle.route_path, bundle.script.len());
            typed_response(
                "text/javascript; charset=utf-8",
                "no-store",
                bundle.stamped(),
            )
        }
        Err(error) => {
            error!(%error, path = %query.path, "client bundle request failed");
            let message = error.to_string();
            // A browser reports a script that answered 500 as a load failure and
            // nothing else, so the page would look finished while nothing on it
            // works. The overlay listens on the hot reload socket.
            if state.config.error_overlay {
                let _ = state.reload_tx.send(crate::hmr_message::hmr_issue_payload(
                    "RUV1300",
                    &message,
                    &query.path,
                ));
            }
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                format!("console.error({});", serde_json::json!(message)),
            )
                .into_response()
        }
    }
}

pub(crate) async fn hydration_loader() -> Response {
    typed_response(
        "text/javascript; charset=utf-8",
        "no-cache",
        hydration_loader_source(),
    )
}

pub(crate) async fn devtools_dashboard() -> Response {
    typed_response("text/html; charset=utf-8", "no-store", dashboard_html())
}

pub(crate) async fn devtools_data(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if is_cross_site(&headers) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let routes = match state.runtime_cache.router(&state.config).await {
        Ok((manifest, _)) => manifest
            .routes
            .iter()
            .map(|route| {
                serde_json::json!({
                    "path": route.path,
                    "kind": format!("{:?}", route.kind).to_lowercase(),
                    "strategy": format!("{:?}", route.render.strategy).to_lowercase(),
                    "file": route.file.strip_prefix(&state.config.root)
                        .unwrap_or(&route.file).display().to_string(),
                })
            })
            .collect::<Vec<_>>(),
        Err(error) => {
            error!(%error, "devtools route snapshot failed");
            Vec::new()
        }
    };
    let snapshot = state.devtools.snapshot(
        serde_json::Value::Array(routes),
        state.client_bundles.snapshot(),
    );
    let mut response = json_response(StatusCode::OK, &snapshot);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(crate) async fn trace_endpoint(
    State(state): State<Arc<AppState>>,
    Query(query): Query<TraceQuery>,
) -> Response {
    if !state.config.debug_traces {
        return StatusCode::NOT_FOUND.into_response();
    }
    if query.kind.as_deref() == Some("edits") {
        let snapshot = EditTraceResponse {
            contract: "ruvyxa.edit-trace",
            schema_version: 1,
            traces: state.edit_traces.snapshot(query.path.as_deref()),
        };
        let mut response = json_response(StatusCode::OK, &snapshot);
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }
    if query.kind.is_some() {
        return (StatusCode::BAD_REQUEST, "Unknown trace kind").into_response();
    }
    let Some(path) = query.path.as_deref() else {
        return (StatusCode::BAD_REQUEST, "Trace path is required").into_response();
    };
    match runtime_trace(&state, path).await {
        Ok(trace) => json_response(StatusCode::OK, &trace),
        Err(error) => {
            error!(%error, path, "runtime trace request failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("console.error({:?});", error.to_string()),
            )
                .into_response()
        }
    }
}

async fn runtime_trace(state: &AppState, path: &str) -> Result<RuntimeTrace> {
    let (manifest, router) = state.runtime_cache.router(&state.config).await?;
    let (route, params) = router
        .find(&manifest, path)
        .map(|found| (Some(found.route.clone()), found.params))
        .unwrap_or_default();
    Ok(RuntimeTrace {
        path: path.to_string(),
        matched: route.is_some(),
        route,
        params,
        runtime: "dev",
        assets: TraceAssets {
            public_dir: state.config.public_dir.display().to_string(),
            app_dir: state.config.app_dir.display().to_string(),
        },
    })
}

pub(crate) async fn trace_ack_endpoint(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !state.config.debug_traces {
        return StatusCode::NOT_FOUND.into_response();
    }
    if is_cross_site(&headers) {
        return (
            StatusCode::FORBIDDEN,
            "Cross-origin trace acknowledgement blocked",
        )
            .into_response();
    }
    let acknowledgement = match serde_json::from_slice::<TraceAck>(&body) {
        Ok(value) if valid_trace_id(&value.trace_id) => value,
        _ => {
            return (StatusCode::BAD_REQUEST, "Invalid trace acknowledgement").into_response();
        }
    };
    if !state
        .edit_traces
        .record(&acknowledgement.trace_id, "browser", "message received")
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    StatusCode::NO_CONTENT.into_response()
}

fn valid_trace_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trace_acknowledgements_require_lowercase_w3c_ids() {
        assert!(valid_trace_id("0123456789abcdef0123456789abcdef"));
        assert!(!valid_trace_id("0123456789ABCDEF0123456789ABCDEF"));
        assert!(!valid_trace_id("0123456789abcdef"));
        assert!(!valid_trace_id("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"));

        assert!(
            serde_json::from_str::<TraceAck>(r#"{"traceId":"0123456789abcdef0123456789abcdef"}"#)
                .is_ok()
        );
        assert!(
            serde_json::from_str::<TraceAck>(
                r#"{"traceId":"0123456789abcdef0123456789abcdef","extra":true}"#
            )
            .is_err()
        );
    }
}

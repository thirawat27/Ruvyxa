//! Passing a request on to the [`DevHost`](crate::dev_host::DevHost).
//!
//! Everything that is not a development tool is answered by the server a
//! deployment runs, so nothing here decides what a page, an API route, or a
//! public file answers. The one thing added is the error overlay.

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{Body, to_bytes};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Request, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use hyper_util::client::legacy::{Client, connect::HttpConnector};
use hyper_util::rt::TokioExecutor;
use tracing::error;

use crate::cli_output::{accent, dim, paint};
use crate::dev_host::HostFailure;
use crate::html_document::{diagnostic_overlay, failure_overlay, hmr_client_script};
use crate::response::{error_page_response, finalize_security_headers};
use crate::watcher::format_update_elapsed;
use crate::{AppState, RuvyxaError};

/// Marks a response that is a [`HostFailure`] rather than an answer.
const ERROR_HEADER: &str = "x-ruvyxa-dev-error";

/// Who connected. The process behind this one only ever sees this one connect.
const PEER_HEADER: &str = "x-ruvyxa-dev-peer";

/// A failure is a message and a stack.
const MAX_FAILURE_BYTES: usize = 1024 * 1024;

/// Headers that describe one connection, not the request or response on it.
const CONNECTION_HEADERS: [HeaderName; 8] = [
    header::CONNECTION,
    header::PROXY_AUTHENTICATE,
    header::PROXY_AUTHORIZATION,
    header::TE,
    header::TRAILER,
    header::TRANSFER_ENCODING,
    header::UPGRADE,
    header::EXPECT,
];

pub(crate) type HostClient = Client<HttpConnector, Body>;

pub(crate) fn host_client() -> HostClient {
    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    Client::builder(TokioExecutor::new())
        // Below the server's own keep-alive, so this side closes first.
        .pool_idle_timeout(Duration::from_secs(30))
        .build(connector)
}

pub(crate) async fn handle_request(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request<Body>,
) -> Response {
    let started = Instant::now();
    let method = request.method().to_string();
    let path = request.uri().path().to_string();
    let action = (path == "/__ruvyxa/action").then(|| request.uri().clone());

    let response = answer(&state, peer, request).await;

    if let Some(uri) = action {
        record_action(&state, &uri, started.elapsed(), &response);
    }
    if should_log(&path) {
        println!(
            "{} {} {} {} {} {} {}",
            paint("◌", "1;32"),
            paint(method, "1;32"),
            paint(path, "1;37"),
            dim("→"),
            status_text(response.status()),
            dim("·"),
            accent(format_update_elapsed(started.elapsed()))
        );
    }
    response
}

async fn answer(state: &AppState, peer: SocketAddr, request: Request<Body>) -> Response {
    let overlay = state.config.error_overlay && accepts_html(request.headers());
    state.prepared.wait().await;
    // A project whose routes or styles cannot be read has nothing to render.
    if let Some(problem) = state.problem.read().clone() {
        return problem_response(state, &problem, overlay);
    }
    let port = match state.host.port().await {
        Ok(port) => port,
        Err(failure) => return failure_response(state, &failure, overlay),
    };
    let request = match outgoing(request, port, peer) {
        Ok(request) => request,
        Err(error) => {
            return own_response(
                state,
                (StatusCode::BAD_REQUEST, error.to_string()).into_response(),
            );
        }
    };
    let (mut parts, body) = match state.client.request(request).await {
        Ok(response) => response.into_parts(),
        Err(error) => {
            error!(%error, "the development server process did not answer");
            let failure = HostFailure {
                message: "The development server process stopped before it answered. \
                          Its output is in the terminal."
                    .into(),
                ..HostFailure::default()
            };
            return failure_response(state, &failure, overlay);
        }
    };
    let body = Body::new(body);
    if parts.headers.contains_key(ERROR_HEADER) {
        let report = to_bytes(body, MAX_FAILURE_BYTES).await;
        let failure = match report.map(|body| serde_json::from_slice(&body)) {
            Ok(Ok(failure)) => failure,
            unreadable => {
                error!(
                    ?unreadable,
                    "the development server process sent an unreadable error"
                );
                HostFailure {
                    message: "The request failed, and its error could not be read. \
                              The development server's output is in the terminal."
                        .into(),
                    ..HostFailure::default()
                }
            }
        };
        return failure_response(state, &failure, overlay);
    }
    remove_connection_headers(&mut parts.headers);
    Response::from_parts(parts, body)
}

fn outgoing(
    request: Request<Body>,
    port: u16,
    peer: SocketAddr,
) -> axum::http::Result<Request<Body>> {
    let (mut parts, body) = request.into_parts();
    let target = parts
        .uri
        .path_and_query()
        .map_or("/", |target| target.as_str());
    parts.uri = Uri::builder()
        .scheme("http")
        .authority(format!("127.0.0.1:{port}"))
        .path_and_query(target)
        .build()?;
    parts.version = axum::http::Version::HTTP_11;
    remove_connection_headers(&mut parts.headers);
    parts
        .headers
        .insert(PEER_HEADER, HeaderValue::try_from(peer.ip().to_string())?);
    Ok(Request::from_parts(parts, body))
}

fn remove_connection_headers(headers: &mut HeaderMap) {
    for name in &CONNECTION_HEADERS {
        headers.remove(name);
    }
    headers.remove("keep-alive");
}

/// What a deployment answers for a route that threw, or in a browser what went
/// wrong.
fn failure_response(state: &AppState, failure: &HostFailure, overlay: bool) -> Response {
    let overlay = overlay.then(|| failure_overlay(failure, &state.config.root));
    internal_error(state, overlay)
}

fn problem_response(state: &AppState, problem: &RuvyxaError, overlay: bool) -> Response {
    let overlay = overlay.then(|| match problem {
        RuvyxaError::Diagnostic(diagnostic) => diagnostic_overlay(diagnostic),
        problem => failure_overlay(
            &HostFailure {
                message: problem.to_string(),
                ..HostFailure::default()
            },
            &state.config.root,
        ),
    });
    internal_error(state, overlay)
}

fn internal_error(state: &AppState, overlay: Option<String>) -> Response {
    const STATUS: StatusCode = StatusCode::INTERNAL_SERVER_ERROR;
    let response = overlay.map_or_else(
        || (STATUS, "Internal Server Error").into_response(),
        // With the hot reload client, so the page returns once it is fixed.
        |overlay| error_page_response(STATUS, overlay + hmr_client_script()),
    );
    own_response(state, response)
}

fn own_response(state: &AppState, response: Response) -> Response {
    finalize_security_headers(response, state.config.security_headers)
}

fn accepts_html(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|accept| accept.to_str().ok())
        .is_some_and(|accept| accept.contains("text/html"))
}

fn record_action(state: &AppState, uri: &Uri, elapsed: Duration, response: &Response) {
    let Ok(axum::extract::Query(query)) =
        axum::extract::Query::<std::collections::BTreeMap<String, String>>::try_from_uri(uri)
    else {
        return;
    };
    let field = |name: &str| query.get(name).map_or("", String::as_str);
    let failed = response.status().is_client_error() || response.status().is_server_error();
    state
        .devtools
        .record_action(field("path"), field("name"), elapsed, failed);
}

/// Pages and API calls. Files and the framework's own requests are noise.
fn should_log(path: &str) -> bool {
    if path.starts_with("/__ruvyxa/") {
        return false;
    }
    path == "/api" || path.starts_with("/api/") || Path::new(path).extension().is_none()
}

fn status_text(status: StatusCode) -> String {
    let color = if status.is_success() {
        "1;32"
    } else if status.is_redirection() {
        "1;36"
    } else if status.is_client_error() {
        "1;33"
    } else {
        "1;31"
    };
    paint(status.as_u16().to_string(), color)
}

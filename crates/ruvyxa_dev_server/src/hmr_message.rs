//! The messages `ruvyxa dev` sends to a browser over the HMR socket.
//!
//! `tests/fixtures/hmr-contract.json` is the contract the browser half reads.

use std::sync::atomic::{AtomicU64, Ordering};

use crate::hmr_tracker::{HmrEventType, HmrUpdate};
use crate::trace;

/// Serialize the HMR wire message in one place so the watcher, browser runtime,
/// and shared contract fixture cannot drift independently.
static NEXT_HMR_SEQUENCE: AtomicU64 = AtomicU64::new(1);

pub(crate) fn hmr_update_kind(update: &HmrUpdate, paths: &[String]) -> &'static str {
    if update.full_reload {
        return "restart";
    }
    match update.event_type {
        HmrEventType::CssUpdate => "css",
        HmrEventType::ComponentUpdate => {
            let server_route = paths.iter().any(|path| {
                path.split('/').any(|segment| segment == "server")
                    || path.ends_with("/action.ts")
                    || path.ends_with("/action.js")
                    || path.ends_with("/route.ts")
                    || path.ends_with("/route.js")
            });
            if server_route {
                "server-route"
            } else {
                "client-boundary"
            }
        }
        HmrEventType::FullReload => "restart",
    }
}

/// An HMR issues message for a failure that no file change produced.
///
/// A client bundle is built when the browser asks for it, not when a file is
/// saved, so a bundling failure had no watcher event to travel on. It was
/// answered with a 500 on the script URL — which a browser reports as a script
/// that failed to load and nothing more — while the document around it stayed a
/// perfectly ordinary 200. The page then sat there server-rendered and inert,
/// and the only trace of the real error was a line in the terminal.
///
/// Sent over the channel the overlay already listens on, with `fullReload`
/// false: reloading would re-request the same failing bundle and do it again.
pub(crate) fn hmr_issue_payload(code: &str, message: &str, route: &str) -> String {
    let sequence = NEXT_HMR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    serde_json::json!({
        "protocol": "ruvyxa.hmr",
        "protocolVersion": 1,
        "sequence": sequence,
        "traceId": trace::edit_id(std::slice::from_ref(&route.to_string())),
        "traceAck": false,
        "type": "issues",
        "kind": "issues",
        "modules": [],
        "paths": [],
        "affectedRoutes": [route],
        "fullReload": false,
        "issues": [{ "code": code, "message": message }],
    })
    .to_string()
}

pub(crate) fn hmr_payload(
    update: &HmrUpdate,
    paths: &[String],
    trace_id: &str,
    trace_ack: bool,
    issue: Option<(&'static str, &'static str)>,
) -> String {
    let sequence = NEXT_HMR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let (message_type, kind) = if issue.is_some() {
        ("issues", "issues")
    } else {
        let kind = hmr_update_kind(update, paths);
        if kind == "restart" {
            ("restart", kind)
        } else {
            ("partial", kind)
        }
    };
    let mut payload = serde_json::json!({
        "protocol": "ruvyxa.hmr",
        "protocolVersion": 1,
        "sequence": sequence,
        "traceId": trace_id,
        "traceAck": trace_ack,
        "type": message_type,
        "kind": kind,
        "modules": paths,
        "paths": paths,
        "affectedRoutes": update.affected_routes,
        "fullReload": update.full_reload,
    });
    if let Some((code, message)) = issue {
        payload["issues"] = serde_json::json!([{ "code": code, "message": message }]);
    }
    payload.to_string()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn hmr_payload_matches_the_shared_wire_contract() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/hmr-contract.json"))
                .unwrap();
        assert_eq!(fixture["protocol"], "ruvyxa.hmr");
        assert_eq!(fixture["protocolVersion"], 1);
        assert_eq!(fixture["fallback"], "reload");
        let required_fields = fixture["requiredFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|field| field.as_str().unwrap())
            .collect::<BTreeSet<_>>();

        for event in fixture["messages"].as_array().unwrap() {
            let (event_type, full_reload, path) = match event["event"].as_str().unwrap() {
                "css" => (HmrEventType::CssUpdate, false, "app/global.css"),
                "client" => (HmrEventType::ComponentUpdate, false, "app/Button.tsx"),
                "server" => (HmrEventType::ComponentUpdate, false, "app/server/data.ts"),
                "structural" => (HmrEventType::FullReload, true, "app/layout.tsx"),
                "failure" => (HmrEventType::FullReload, true, "app/page.tsx"),
                kind => panic!("unknown fixture HMR event: {kind}"),
            };
            let update = HmrUpdate {
                affected_routes: vec!["/docs".to_string()],
                full_reload,
                changed_files: vec![PathBuf::from(path)],
                event_type,
            };
            let payload: serde_json::Value = serde_json::from_str(&hmr_payload(
                &update,
                &[path.to_string()],
                "0123456789abcdef0123456789abcdef",
                false,
                (event["event"] == "failure").then_some((
                    "RUV1706",
                    "Worker cache invalidation failed; workers were restarted.",
                )),
            ))
            .unwrap();
            let actual_fields: BTreeSet<&str> = payload
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            assert!(required_fields.is_subset(&actual_fields));
            assert_eq!(payload["protocol"], fixture["protocol"]);
            assert_eq!(payload["protocolVersion"], fixture["protocolVersion"]);
            assert_eq!(payload["traceId"], "0123456789abcdef0123456789abcdef");
            assert_eq!(payload["type"], event["type"]);
            assert_eq!(payload["kind"], event["kind"]);
            if event["event"] == "failure" {
                assert_eq!(payload["issues"][0]["code"], "RUV1706");
                assert_eq!(payload["fullReload"], true);
            }
            assert!(
                payload["sequence"]
                    .as_u64()
                    .is_some_and(|sequence| sequence > 0)
            );
        }
    }
}

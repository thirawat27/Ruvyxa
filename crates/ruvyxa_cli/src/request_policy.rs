//! What the server that answers requests has to know from the config.

use ruvyxa_graph::I18nRouting;

use crate::ProjectConfig;

/// The `runtime` and `security` settings, as `build.json` records them.
///
/// `ruvyxa dev` hands the same value to the same server program, so a rule or a
/// limit cannot hold in one and not the other.
pub(crate) fn request_policy(
    config: &ProjectConfig,
    i18n: Option<&I18nRouting>,
) -> serde_json::Value {
    serde_json::json!({
            "runtime": {
                "middleware": config.middleware,
                "headers": config.headers,
                "redirects": config.redirects,
                "rewrites": config.rewrites,
                "proxy": config.proxy,
                "i18n": i18n,
                "image": {
                    "onDemand": config.images.on_demand.enabled(),
                    "maxWidth": config.images.on_demand.max_width(),
                    // What an absent `q` resolves to.
                    "quality": config.images.quality,
                    "sizes": config.images.variant_widths
                }
            },
            "security": {
                "actionLimit": config.security.action_body_limit_bytes.unwrap_or(ruvyxa_dev_server::MAX_ACTION_BODY_BYTES),
                "apiLimit": config.security.api_body_limit_bytes.unwrap_or(ruvyxa_dev_server::MAX_API_BODY_BYTES),
                "actionRateLimit": {
                    "max": config.security.action_rate_limit.as_ref().and_then(|value| value.max).unwrap_or(ruvyxa_dev_server::ACTION_RATE_LIMIT_MAX),
                    "window": config.security.action_rate_limit.as_ref().and_then(|value| value.window).unwrap_or(ruvyxa_dev_server::ACTION_RATE_LIMIT_WINDOW.as_secs())
                },
                "sameOrigin": config.security.same_origin_actions.unwrap_or(true),
                "fetchMeta": config.security.fetch_metadata_actions.unwrap_or(true),
                "trustedProxyIps": config.security.trusted_proxy_ips,
                "headers": config.security.security_headers.unwrap_or(true)
            }
    })
}

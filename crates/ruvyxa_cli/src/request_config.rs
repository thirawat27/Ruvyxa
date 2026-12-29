//! The parts of `ruvyxa.config.ts` that decide how a request is answered.
//!
//! Nothing here acts on them. The config renderer has checked the patterns, and
//! the server that answers requests reads them from the policy made of these.

use std::collections::BTreeMap;
use std::net::IpAddr;

use serde::{Deserialize, Serialize};

/// Top-level middleware configuration block.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MiddlewareConfig {
    /// Built-in middleware to enable.
    #[serde(default)]
    pub(crate) builtin: BuiltinMiddlewareConfig,
}

/// Built-in middleware toggles and config.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BuiltinMiddlewareConfig {
    /// Enable CORS middleware.
    #[serde(default)]
    pub(crate) cors: Option<CorsConfig>,

    /// Enable request/response timing headers.
    #[serde(default = "default_true")]
    pub(crate) timing: bool,

    /// Enable request logging.
    #[serde(default = "default_true")]
    #[serde(rename = "log")]
    pub(crate) logging: bool,

    /// Rate limiting configuration.
    #[serde(default)]
    #[serde(rename = "rate")]
    pub(crate) rate_limit: Option<RateLimitConfig>,

    /// Custom response headers applied to all responses.
    #[serde(default)]
    pub(crate) headers: BTreeMap<String, String>,
}

impl Default for BuiltinMiddlewareConfig {
    fn default() -> Self {
        Self {
            cors: None,
            timing: true,
            logging: true,
            rate_limit: None,
            headers: BTreeMap::new(),
        }
    }
}

impl BuiltinMiddlewareConfig {
    /// Refuse values a browser or a client could turn against the project.
    ///
    /// The server reads these at the first request, which is too late to say a
    /// limit of zero or a credentialed `*` is a mistake.
    pub(crate) fn validate(&self) -> anyhow::Result<()> {
        for (name, value) in &self.headers {
            if !is_token(name) || !is_header_value(value) {
                anyhow::bail!(
                    "RUV1602 config field `middleware.builtin.headers` has an invalid header `{name}`"
                );
            }
        }
        if let Some(cors) = &self.cors {
            if cors.credentials && cors.origins.iter().any(|origin| origin == "*") {
                anyhow::bail!(
                    "RUV1602 config field `middleware.builtin.cors.credentials` cannot be enabled with the wildcard origin `*`; list the allowed origins"
                );
            }
            for (field, values) in [("methods", &cors.methods), ("headers", &cors.headers)] {
                if let Some(value) = values.iter().find(|value| !is_token(value)) {
                    anyhow::bail!(
                        "RUV1602 config field `middleware.builtin.cors.{field}` has an invalid value `{value}`"
                    );
                }
            }
        }
        if let Some(rate) = &self.rate_limit {
            if rate.max_requests == 0 || rate.window_secs == 0 {
                anyhow::bail!(
                    "RUV1601 config fields `middleware.builtin.rate.max` and `window` must be greater than zero"
                );
            }
            let header = rate.key_by.strip_prefix("header:");
            if rate.key_by != "ip" && !header.is_some_and(is_token) {
                anyhow::bail!(
                    "RUV1602 config field `middleware.builtin.rate.key` must be `ip` or `header:<name>`, got `{}`",
                    rate.key_by
                );
            }
        }
        Ok(())
    }
}

/// Whether `value` is an HTTP token: what a method or a header name may be.
fn is_token(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

/// Whether `value` can be sent as a header value.
fn is_header_value(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte == b'\t' || (b' '..=b'~').contains(&byte))
}

/// CORS configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CorsConfig {
    /// Allowed origins. Use `["*"]` for permissive.
    #[serde(default)]
    pub(crate) origins: Vec<String>,

    /// Allowed methods, advertised on a preflight response.
    ///
    /// Empty when the project named none, and an empty list sends no
    /// `Access-Control-Allow-Methods` header at all: a project has to name the
    /// methods it allows.
    #[serde(default)]
    pub(crate) methods: Vec<String>,

    /// Allowed headers.
    #[serde(default)]
    pub(crate) headers: Vec<String>,

    /// Whether to allow credentials.
    #[serde(default)]
    pub(crate) credentials: bool,

    /// Max age for preflight cache (seconds).
    #[serde(default = "default_cors_max_age")]
    pub(crate) max_age: u64,
}

/// Rate limiting configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RateLimitConfig {
    /// Maximum requests per window.
    #[serde(rename = "max")]
    pub(crate) max_requests: usize,

    /// Window duration in seconds.
    #[serde(rename = "window")]
    pub(crate) window_secs: u64,

    /// Key extraction: "ip", "header:X-Api-Key", etc.
    #[serde(default = "default_rate_key")]
    #[serde(rename = "key")]
    pub(crate) key_by: String,
}

fn default_true() -> bool {
    true
}

fn default_cors_max_age() -> u64 {
    86400
}

fn default_rate_key() -> String {
    "ip".to_string()
}

/// A condition on something other than the path.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RouteCondition {
    #[serde(rename = "type")]
    pub(crate) kind: ConditionKind,
    /// Not used by `host`. Header keys compare case-insensitively.
    #[serde(default)]
    pub(crate) key: Option<String>,
    /// A regex the whole value must match; named captures become parameters.
    #[serde(default)]
    pub(crate) value: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ConditionKind {
    Header,
    Cookie,
    Query,
    Host,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HeaderEntry {
    pub(crate) key: String,
    pub(crate) value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HeaderRule {
    pub(crate) source: String,
    pub(crate) headers: Vec<HeaderEntry>,
    #[serde(default)]
    pub(crate) has: Vec<RouteCondition>,
    #[serde(default)]
    pub(crate) missing: Vec<RouteCondition>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RedirectRule {
    pub(crate) source: String,
    pub(crate) destination: String,
    #[serde(default)]
    pub(crate) permanent: Option<bool>,
    /// Overrides `permanent`; one of the two is required.
    #[serde(default)]
    pub(crate) status_code: Option<u16>,
    #[serde(default)]
    pub(crate) has: Vec<RouteCondition>,
    #[serde(default)]
    pub(crate) missing: Vec<RouteCondition>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RewriteRule {
    pub(crate) source: String,
    pub(crate) destination: String,
    #[serde(default)]
    pub(crate) has: Vec<RouteCondition>,
    #[serde(default)]
    pub(crate) missing: Vec<RouteCondition>,
}

/// `rewrites()` in its three phases. The config renderer reduces a bare list
/// to `afterFiles`, so this side only ever sees the object form.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RewritePhases {
    #[serde(default)]
    pub(crate) before_files: Vec<RewriteRule>,
    #[serde(default)]
    pub(crate) after_files: Vec<RewriteRule>,
    #[serde(default)]
    pub(crate) fallback: Vec<RewriteRule>,
}

/// One `proxy.matcher` entry. The renderer reduces a bare string to
/// `{ source }`, so this side only ever sees the object form.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MatcherEntry {
    pub(crate) source: String,
    #[serde(default)]
    pub(crate) has: Vec<RouteCondition>,
    #[serde(default)]
    pub(crate) missing: Vec<RouteCondition>,
}

/// The `proxy` block as the config renderer reports it.
///
/// `handler` is a function in `ruvyxa.config.ts` and stays in the compiled
/// config module; the renderer forwards `true` so this side knows one exists.
/// An absent `matcher` means the proxy runs on every request.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProxyConfig {
    #[serde(default)]
    pub(crate) matcher: Option<Vec<MatcherEntry>>,
    #[serde(default)]
    pub(crate) handler: Option<bool>,
}

/// Whether `value` is an address or a range such as `10.0.0.0/8`.
pub(crate) fn is_ip_or_range(value: &str) -> bool {
    let (address, length) = value
        .split_once('/')
        .map_or((value, None), |(address, length)| (address, Some(length)));
    let Ok(address) = address.trim().parse::<IpAddr>() else {
        return false;
    };
    let longest = if address.is_ipv4() { 32 } else { 128 };
    length.is_none_or(|length| {
        length
            .trim()
            .parse::<u8>()
            .is_ok_and(|bits| bits <= longest)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn builtin(value: serde_json::Value) -> anyhow::Result<()> {
        serde_json::from_value::<BuiltinMiddlewareConfig>(value)
            .unwrap()
            .validate()
    }

    #[test]
    fn refuses_middleware_values_that_could_disable_protection() {
        for value in [
            serde_json::json!({ "cors": { "origins": ["*"], "credentials": true } }),
            serde_json::json!({ "cors": { "origins": ["https://a.example"], "methods": ["NOT A METHOD"] } }),
            serde_json::json!({ "cors": { "origins": ["https://a.example"], "headers": ["bad header"] } }),
            serde_json::json!({ "rate": { "max": 0, "window": 60 } }),
            serde_json::json!({ "rate": { "max": 10, "window": 0 } }),
            serde_json::json!({ "rate": { "max": 10, "window": 60, "key": "forwarded" } }),
            serde_json::json!({ "rate": { "max": 10, "window": 60, "key": "header:" } }),
            serde_json::json!({ "rate": { "max": 10, "window": 60, "key": "header:bad name" } }),
            serde_json::json!({ "headers": { "bad name": "x" } }),
            serde_json::json!({ "headers": { "x-split": "a\r\nset-cookie: b" } }),
        ] {
            assert!(builtin(value.clone()).is_err(), "{value}");
        }
    }

    #[test]
    fn accepts_ordinary_middleware_values() {
        for value in [
            serde_json::json!({}),
            serde_json::json!({ "cors": { "origins": ["*"], "methods": ["GET"], "headers": ["*"] } }),
            serde_json::json!({ "cors": { "origins": ["https://a.example"], "credentials": true } }),
            serde_json::json!({ "rate": { "max": 10, "window": 60 } }),
            serde_json::json!({ "rate": { "max": 10, "window": 60, "key": "header:x-api-key" } }),
            serde_json::json!({ "headers": { "x-frame-options": "DENY", "x-empty": "" } }),
        ] {
            assert!(builtin(value.clone()).is_ok(), "{value}");
        }
    }

    #[test]
    fn a_trusted_proxy_is_an_address_or_a_range() {
        for value in [
            "10.0.0.9",
            " 10.0.0.9 ",
            "10.1.2.3/8",
            "2001:db8::/32",
            "::1",
            "::1/128",
        ] {
            assert!(is_ip_or_range(value), "{value}");
        }
        for value in [
            "",
            "localhost",
            "10.0.0.0/33",
            "10.0.0.0/",
            "::1/129",
            "10.0.0/8",
            "/8",
        ] {
            assert!(!is_ip_or_range(value), "{value}");
        }
    }
}

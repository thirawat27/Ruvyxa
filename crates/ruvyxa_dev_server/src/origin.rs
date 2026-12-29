//! Refusing the development endpoints to other sites open in the same browser.

use axum::http::{HeaderMap, header};

/// Whether a request to a development endpoint came from another site.
///
/// A browser sends `Origin` on every WebSocket handshake and cross-origin
/// request, so one without it is a tool such as curl and is allowed. Without
/// this, any page open in the developer's browser could connect to the hot
/// reload socket and read which files change.
pub(crate) fn is_cross_site(headers: &HeaderMap) -> bool {
    let text = |name| {
        headers
            .get(name)
            .and_then(|value: &axum::http::HeaderValue| value.to_str().ok())
    };
    let Some(origin) = headers.get(header::ORIGIN) else {
        return text("sec-fetch-site").is_some_and(|site| site.eq_ignore_ascii_case("cross-site"));
    };
    let origin_host = origin
        .to_str()
        .ok()
        .and_then(|origin| origin.split_once("://"))
        .map(|(_, host)| host);
    // The host is what a page cannot forge. The scheme is not compared, because
    // a proxy that ends TLS in front of this server is not visible here.
    match (origin_host, text("host")) {
        (Some(origin), Some(host)) => host.is_empty() || !origin.eq_ignore_ascii_case(host),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(name, value)| {
                (
                    axum::http::HeaderName::from_static(name),
                    axum::http::HeaderValue::from_static(value),
                )
            })
            .collect()
    }

    #[test]
    fn only_the_page_this_server_sent_is_same_site() {
        let host = ("host", "localhost:3000");
        for (sent, refused) in [
            (vec![host, ("origin", "http://localhost:3000")], false),
            (vec![host, ("origin", "https://LOCALHOST:3000")], false),
            (vec![host, ("origin", "http://localhost:4000")], true),
            (vec![host, ("origin", "https://attacker.example")], true),
            (vec![host, ("origin", "null")], true),
            (vec![host, ("origin", "")], true),
            (vec![("origin", "http://localhost:3000")], true),
            (vec![host], false),
            (vec![host, ("sec-fetch-site", "same-origin")], false),
            (vec![host, ("sec-fetch-site", "cross-site")], true),
        ] {
            assert_eq!(is_cross_site(&headers(&sent)), refused, "{sent:?}");
        }
    }
}

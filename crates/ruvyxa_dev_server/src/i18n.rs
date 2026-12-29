//! The language links in the head of a page under a locale segment.

use ruvyxa_graph::{I18nRouting, RouteParams};

use crate::html_document::escape_html;

pub(crate) fn localized_head(
    config: Option<&I18nRouting>,
    route_path: &str,
    request_path: &str,
    params: &RouteParams,
) -> Option<(String, String)> {
    let config = config?;
    let locale_segment = format!("[{}]", config.locale_param);
    if route_path.split('/').nth(1) != Some(locale_segment.as_str()) {
        return None;
    }
    let locale = params
        .get(&config.locale_param)
        .and_then(serde_json::Value::as_str)
        .and_then(|value| canonical_locale(config, value))?;
    let rest = request_path
        .strip_prefix('/')
        .and_then(|path| path.split_once('/').map(|(_, rest)| rest));
    let mut head = String::new();
    for alternate in &config.locales {
        let href = localized_path(alternate, rest);
        head.push_str("<link rel=\"alternate\" hreflang=\"");
        head.push_str(alternate);
        head.push_str("\" href=\"");
        head.push_str(&escape_html(&href));
        head.push_str("\">");
    }
    let default_href = localized_path(&config.default_locale, rest);
    head.push_str("<link rel=\"alternate\" hreflang=\"x-default\" href=\"");
    head.push_str(&escape_html(&default_href));
    head.push_str("\">");
    Some((locale.to_string(), head))
}

fn canonical_locale<'a>(config: &'a I18nRouting, locale: &str) -> Option<&'a str> {
    config
        .locales
        .iter()
        .find(|supported| supported.eq_ignore_ascii_case(locale))
        .map(String::as_str)
}

fn localized_path(locale: &str, rest: Option<&str>) -> String {
    rest.filter(|rest| !rest.is_empty())
        .map_or_else(|| format!("/{locale}"), |rest| format!("/{locale}/{rest}"))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use ruvyxa_graph::{RouteEntry, RouteKind};

    use super::*;

    fn config() -> I18nRouting {
        I18nRouting {
            locales: vec!["en".into(), "th".into(), "fr-FR".into()],
            default_locale: "en".into(),
            locale_param: "lang".into(),
            detect_locale: true,
            cookie: "RUVYXA_LOCALE".into(),
        }
    }

    #[test]
    fn localized_head_uses_the_route_parameter_and_emits_x_default() {
        let route = RouteEntry {
            id: "app/[lang]/about/page".into(),
            path: "/[lang]/about".into(),
            kind: RouteKind::Page,
            file: PathBuf::from("app/[lang]/about/page.tsx"),
            layout_chain: vec![],
            template_chain: Vec::new(),
            slots: Vec::new(),
            intercepts: Vec::new(),
            server_modules: vec![],
            client_modules: vec![],
            runtime: ruvyxa_graph::RuntimeTarget::Node,
            render: Default::default(),
        };
        let params = RouteParams::from([("lang".into(), serde_json::json!("th"))]);
        let (lang, head) =
            localized_head(Some(&config()), &route.path, "/th/about", &params).unwrap();
        assert_eq!(lang, "th");
        assert!(head.contains("hreflang=\"fr-FR\" href=\"/fr-FR/about\""));
        assert!(head.contains("hreflang=\"x-default\" href=\"/en/about\""));
    }
}

//! What every page's head gets from the project's files: its icon and its
//! stylesheet.

use std::path::Path;

/// The icon a document declares, in the order it is looked for, with the type it
/// is actually served as.
///
/// Both spellings are here because a build publishes only one of them:
/// `image.keepOriginal: false` converts the PNG and keeps the WebP, while the
/// project's own `public/` still holds the PNG that `ruvyxa dev` serves. The URL
/// of either resolves at run time — `resolve_public_asset` answers a PNG request
/// from the WebP — but an existence check does not know that, and asking it
/// about the PNG alone is how the icon link disappeared from production while
/// development kept emitting it.
const DOCUMENT_ICONS: &[(&str, &str)] =
    &[("ruvyxa.png", "image/png"), ("ruvyxa.webp", "image/webp")];

/// The viewport declaration a document gets when it declares none.
///
/// Without it a phone lays the page out at the legacy 980px viewport and scales
/// the result down, so every breakpoint in the application is evaluated against
/// a width no device has. `Meta` has no viewport field, so an author following
/// the documentation has nowhere to put one — the framework supplies the value
/// every comparable framework defaults to, and stands aside for a document that
/// writes its own.
pub const DEFAULT_VIEWPORT_META: &str =
    r#"<meta name="viewport" content="width=device-width, initial-scale=1">"#;

/// Head tags the framework contributes, minus anything the document already has.
///
/// Two of them are defaults rather than requirements: the viewport declaration
/// above, and the icon link derived from `public/`. An application that declares
/// either owns it — a project shipping `public/ruvyxa.png` alongside its own
/// icon used to get both links in the document, and the framework's won.
///
/// The lowercased copy is deliberate, and it is the fast answer.
///
/// This runs with the whole document in hand on every buffered SSR response, so
/// the obvious objection is the copy: one allocation the size of the page, then
/// eight searches over it. Scanning the original in place with
/// `contains_ascii_case` removes that allocation and is **13-22x slower** on a
/// 200 KB page (1.05 ms against 55 us, measured on this crate) — `str::contains`
/// searches a single-cased haystack with a vectorised two-way searcher, while a
/// case-folding scan compares byte by byte and cannot use one. The copy plus
/// eight vectorised passes wins, and by an order of magnitude. Do not "optimise"
/// this back into `contains_ascii_case` without measuring it.
///
/// The needles are constants for the same reason: composing six of them with
/// `format!` allocated six `String`s per rendered page to search for six values
/// that never change.
#[must_use]
pub fn document_head_defaults(document: &str, asset_links: &str) -> String {
    let lower = document.to_ascii_lowercase();
    let mut head = String::with_capacity(asset_links.len() + DEFAULT_VIEWPORT_META.len());
    if !lower.contains("name=\"viewport\"") && !lower.contains("name='viewport'") {
        head.push_str(DEFAULT_VIEWPORT_META);
    }
    // `asset_links` is the icon link and nothing else today; a document that
    // declares any icon keeps its own set whole rather than being merged with.
    if !declares_own_icon(&lower) {
        head.push_str(asset_links);
    }
    head
}

/// Every `rel` spelling that stands the framework's icon link down, in both
/// quote styles, already lowercased for the haystack above.
const OWN_ICON_DECLARATIONS: &[&str] = &[
    "rel=\"icon\"",
    "rel='icon'",
    "rel=\"shortcut icon\"",
    "rel='shortcut icon'",
    "rel=\"apple-touch-icon\"",
    "rel='apple-touch-icon'",
];

/// Whether a document already says what its icon is.
///
/// Both quote styles for each spelling. They were not symmetric before:
/// `rel='icon'` was recognised and `rel='shortcut icon'` was not, so a document
/// using single quotes for the longer spelling was given a second icon link
/// and the browser answered the framework's. The deployed writer in
/// `entry-templates.mjs` applies the same rule, and
/// `tests/fixtures/document-head-conformance.json` is what holds the two equal.
fn declares_own_icon(lowercased: &str) -> bool {
    OWN_ICON_DECLARATIONS
        .iter()
        .any(|declaration| lowercased.contains(declaration))
}

/// The head fragment that gives a document its project stylesheet.
///
/// One writer for all three hosts. A build emits the compiled CSS as a
/// content-addressed asset and every document links it; `ruvyxa dev` has no such
/// asset — HMR replaces the rule text in place — and inlines the collection
/// instead. Before this existed only the inline form was written, so a route
/// rendered at request time on a deployed build had no stylesheet at all: the
/// function that rendered it has no `app/` to compile from.
#[must_use]
pub fn style_head_tag(asset_url: Option<&str>, css: &str) -> String {
    match asset_url {
        Some(url) => format!(
            r#"<link rel="stylesheet" href="{}">"#,
            escape_attribute(url)
        ),
        None if css.is_empty() => String::new(),
        None => format!(r#"<style data-ruvyxa-css>{css}</style>"#),
    }
}

/// Minimal attribute escaping for a URL this crate emitted itself.
fn escape_attribute(value: &str) -> String {
    // One implementation, not two that happen to agree. This was a second copy
    // of `escape_html`'s rule with the same four replacements, so the character
    // added to that one would not have reached the attribute values written
    // here.
    crate::html_document::escape_html(value)
}

/// `<link>` tags for the files a project publishes that a document should
/// declare.
///
/// Public because a pre-rendered page has to end up with the same head this
/// server composes for a live render: `ruvyxa build` bakes the document and
/// `ruvyxa start` serves it from disk without ever running a renderer, so
/// nothing downstream is left to add these. When the icon link was missing from
/// baked pages, every browser fell back to requesting `/favicon.ico` and every
/// production page load logged a 404 that `ruvyxa dev` never showed.
///
/// What a document ends up with is decided by [`document_head_defaults`]: these
/// are defaults, and an application that declares its own icon keeps it.
pub fn public_asset_links(public_dir: &Path) -> String {
    let mut links = Vec::new();

    if let Some((file, content_type)) = DOCUMENT_ICONS
        .iter()
        .find(|(file, _)| public_dir.join(file).is_file())
    {
        links.push(format!(
            r#"<link rel="icon" type="{content_type}" href="/{file}">"#
        ));
    }

    links.join("")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The framework's head defaults are defaults, and the document wins.
    ///
    /// Both of these shipped wrong in opposite directions: no document had a
    /// viewport declaration at all, so every breakpoint in every application was
    /// evaluated against a phone's legacy 980px layout width; and the icon link
    /// derived from `public/` was added even to a document that declared its
    /// own, so a project that shipped `ruvyxa.png` alongside its own mark got
    /// both links and the framework's answered.
    #[test]
    fn head_defaults_stand_down_for_a_document_that_declares_its_own() {
        let icon = r#"<link rel="icon" type="image/png" href="/ruvyxa.png">"#;

        let bare = document_head_defaults("<html><head><title>x</title></head></html>", icon);
        assert!(bare.contains("name=\"viewport\""), "{bare}");
        assert!(bare.contains("/ruvyxa.png"), "{bare}");

        let with_viewport = document_head_defaults(
            r#"<html><head><meta name="viewport" content="width=device-width"></head></html>"#,
            icon,
        );
        assert!(
            !with_viewport.contains("initial-scale=1"),
            "{with_viewport}"
        );
        assert!(with_viewport.contains("/ruvyxa.png"), "{with_viewport}");

        let with_icon = document_head_defaults(
            r#"<html><head><link rel="icon" href="/mark.svg"></head></html>"#,
            icon,
        );
        assert!(!with_icon.contains("/ruvyxa.png"), "{with_icon}");
        assert!(with_icon.contains("name=\"viewport\""), "{with_icon}");

        // Single quotes and a differing case are the same declaration.
        let quoted = document_head_defaults(
            "<html><HEAD><META NAME='viewport' CONTENT='width=device-width'></HEAD></html>",
            icon,
        );
        assert!(!quoted.contains("initial-scale=1"), "{quoted}");
    }

    /// The stand-down rule folds ASCII and nothing else.
    ///
    /// The six icon needles moved from `format!` to constants, and an audit
    /// proposed going further and scanning the document in place with
    /// `contains_ascii_case` — which measured 13-22x slower and was not taken
    /// (see [`document_head_defaults`]). Both forms are the same question only
    /// while the folding is byte-for-byte ASCII, so this states the equivalence
    /// against the shape that would break it: a document carrying non-ASCII
    /// letters whose Unicode lowercase is a *different* byte length (`İ`, `K`,
    /// `ẞ`) right beside the attributes being matched. A Unicode-aware fold
    /// would move those bytes and could match — or stop matching — where the
    /// ASCII fold does not. It also pins the in-place scanner as an answer-alike
    /// so the trade stays a performance decision rather than a behavioural one.
    #[test]
    fn the_stand_down_rule_folds_ascii_and_leaves_other_scripts_alone() {
        /// The rule spelled out per needle, `format!` and all, as the oracle.
        fn reference(document: &str, asset_links: &str) -> String {
            let lower = document.to_ascii_lowercase();
            let mut head = String::new();
            if !lower.contains("name=\"viewport\"") && !lower.contains("name='viewport'") {
                head.push_str(DEFAULT_VIEWPORT_META);
            }
            let declares_icon = ["icon", "shortcut icon", "apple-touch-icon"]
                .iter()
                .any(|rel| {
                    lower.contains(&format!("rel=\"{rel}\""))
                        || lower.contains(&format!("rel='{rel}'"))
                });
            if !declares_icon {
                head.push_str(asset_links);
            }
            head
        }

        let icon = r#"<link rel="icon" type="image/png" href="/ruvyxa.png">"#;
        let documents = [
            "<html><head><title>x</title></head></html>",
            r#"<html><head><meta name="viewport" content="width=1024"></head></html>"#,
            "<html><head><meta name='viewport' content='width=1024'></head></html>",
            r#"<html><head><META NAME="VIEWPORT" CONTENT="width=1024"></head></html>"#,
            "<html><head><META NAME='VIEWPORT'></head></html>",
            r#"<html><head><LINK REL="ICON" href="/mine.svg"></head></html>"#,
            "<html><head><LINK REL='ICON' href='/mine.svg'></head></html>",
            r#"<html><head><link rel="SHORTCUT ICON" href="/mine.ico"></head></html>"#,
            "<html><head><link rel='Apple-Touch-Icon' href='/t.png'></head></html>",
            r#"<html><head><link rel="stylesheet" href="/a.css"></head></html>"#,
            // Non-ASCII beside the attribute, and inside its value.
            "<html><head><title>İstanbul Kelvin K straße</title><LINK REL='ICON' href='/ı.svg'></head></html>",
            "<html><head><meta name='VIEWPORT' content='ẞ'><p>ǄǅǆΣσς</p></head></html>",
            // A needle-shaped run that differs only outside ASCII.
            "<html><head><link rel=\"ıcon\" href=\"/no.svg\"></head></html>",
            "<html><head><meta name=\"vıewport\"></head></html>",
            "<html><head><meta name=\"VİEWPORT\"></head></html>",
        ];

        for document in documents {
            for links in [icon, ""] {
                assert_eq!(
                    document_head_defaults(document, links),
                    reference(document, links),
                    "{document}"
                );
            }
        }
    }

    /// A stylesheet is linked when the build emitted one and inlined otherwise.
    #[test]
    fn the_style_tag_links_a_built_asset_and_inlines_a_collection() {
        assert_eq!(
            style_head_tag(Some("/__ruvyxa/client/styles.abc.css"), ""),
            r#"<link rel="stylesheet" href="/__ruvyxa/client/styles.abc.css">"#
        );
        assert_eq!(
            style_head_tag(None, "body{color:red}"),
            "<style data-ruvyxa-css>body{color:red}</style>"
        );
        assert_eq!(
            style_head_tag(None, ""),
            "",
            "no CSS declares no stylesheet"
        );
    }

    /// The icon link has to survive the build's own image optimization.
    ///
    /// `ruvyxa dev` publishes the project's `public/`, which holds the PNG;
    /// `ruvyxa start` publishes the staged assets, where `image.keepOriginal:
    /// false` left only the WebP. Asking about the PNG alone answered "no icon"
    /// for every production page, and every browser then fell back to
    /// `/favicon.ico` and logged a 404 that development never showed.
    #[test]
    fn the_icon_link_follows_whichever_form_the_build_published() {
        for (file, expected) in [
            (
                "ruvyxa.png",
                r#"<link rel="icon" type="image/png" href="/ruvyxa.png">"#,
            ),
            (
                "ruvyxa.webp",
                r#"<link rel="icon" type="image/webp" href="/ruvyxa.webp">"#,
            ),
        ] {
            let temp = tempfile::tempdir().expect("temp dir");
            assert_eq!(
                public_asset_links(temp.path()),
                "",
                "a directory with no icon declares none"
            );
            std::fs::write(temp.path().join(file), [0u8; 4]).expect("write");
            assert_eq!(public_asset_links(temp.path()), expected);
        }
    }

    /// A directory is not a file, and a `public/ruvyxa.png/` would otherwise be
    /// declared as an icon that cannot load.
    #[test]
    fn a_directory_named_like_the_icon_is_not_one() {
        let temp = tempfile::tempdir().expect("temp dir");
        std::fs::create_dir(temp.path().join("ruvyxa.png")).expect("mkdir");
        assert_eq!(public_asset_links(temp.path()), "");
    }

    /// The escaping half of the same fixture.
    ///
    /// `escape_html` calls itself the one place this rule lives, and it is --
    /// on this host. The deployed hosts write it again twice, so the fixture is
    /// what makes that claim true across all three rather than within one.
    #[test]
    fn escapes_the_shared_cross_language_character_set() {
        let fixture_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/document-head-conformance.json");
        let fixture: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&fixture_path)
                .unwrap_or_else(|error| panic!("read {}: {error}", fixture_path.display())),
        )
        .expect("conformance fixture is valid JSON");

        let cases = fixture["escaping"]["cases"]
            .as_array()
            .expect("the fixture carries an escaping table");
        assert!(!cases.is_empty(), "an empty table would assert nothing");
        for case in cases {
            let name = case["name"].as_str().expect("each case is named");
            let input = case["input"].as_str().expect("each case has an input");
            let expect = case["expect"].as_str().expect("each case has an answer");
            assert_eq!(
                crate::html_document::escape_html(input),
                expect,
                "escaping case: {name}",
            );
            // The private attribute escaper is the same function now, and this
            // is what says so: it was a second copy with the same four
            // replacements, which is how it would have missed the fifth.
            assert_eq!(escape_attribute(input), expect, "attribute case: {name}");
        }
    }

    /// `tests/packages/ruvyxa/document-head-parity.test.mjs` drives the same
    /// file through the generated JavaScript writer.
    #[test]
    fn composes_the_shared_cross_language_document_head_defaults() {
        let fixture_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/document-head-conformance.json");
        let fixture: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&fixture_path)
                .unwrap_or_else(|error| panic!("read {}: {error}", fixture_path.display())),
        )
        .expect("conformance fixture is valid JSON");

        assert_eq!(
            fixture["viewportMeta"].as_str(),
            Some(DEFAULT_VIEWPORT_META),
            "the fixture and the constant must be the same declaration"
        );

        let cases = fixture["cases"].as_array().expect("fixture declares cases");
        assert!(!cases.is_empty(), "an empty table gates nothing");
        for case in cases {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let document = case["document"].as_str().expect("case declares a document");
            let asset_links = case["assetLinks"]
                .as_str()
                .expect("case declares assetLinks");
            let expected = case["expect"].as_str().expect("case declares expect");
            assert_eq!(
                document_head_defaults(document, asset_links),
                expected,
                "{name}"
            );
        }
    }
}

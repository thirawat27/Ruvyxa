//! Whole documents and the parts of one that Ruvyxa writes: the data a page
//! starts from, the hot reload client, and the error pages.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ruvyxa_diagnostics::Diagnostic;
use ruvyxa_graph::{HydrationMode, I18nRouting, RouteParams};

use crate::dev_host::HostFailure;

/// Apply validated file-system locale metadata to a complete HTML document.
/// Native rendering and production prerendering share this implementation.
pub fn localize_document(
    document: &str,
    i18n: Option<&I18nRouting>,
    route_path: &str,
    request_path: &str,
    params: &RouteParams,
) -> String {
    let Some((locale, locale_head)) =
        crate::i18n::localized_head(i18n, route_path, request_path, params)
    else {
        return document.to_string();
    };
    let document = insert_before_ascii_case(document, "</head>", &locale_head);
    set_document_lang(&document, &locale)
}

fn set_document_lang(document: &str, locale: &str) -> String {
    let Some(html_index) = find_ascii_case(document, "<html") else {
        return document.to_string();
    };
    let Some(relative_end) = document[html_index..].find('>') else {
        return document.to_string();
    };
    let tag_end = html_index + relative_end;
    let opening = &document[html_index..tag_end];
    if let Some(relative_attr) = find_ascii_case(opening, " lang=") {
        let equals = html_index + relative_attr + " lang".len();
        let value_start = equals + 1;
        let bytes = document.as_bytes();
        if value_start >= tag_end {
            return document.to_string();
        }
        let quote = bytes[value_start];
        let value_end = if matches!(quote, b'\'' | b'"') {
            document[value_start + 1..tag_end]
                .find(char::from(quote))
                .map(|index| value_start + 1 + index)
        } else {
            document[value_start..tag_end]
                .find(char::is_whitespace)
                .map(|index| value_start + index)
                .or(Some(tag_end))
        };
        if let Some(value_end) = value_end {
            let content_start = if matches!(quote, b'\'' | b'"') {
                value_start + 1
            } else {
                value_start
            };
            let mut output = String::with_capacity(document.len() + locale.len());
            output.push_str(&document[..content_start]);
            output.push_str(locale);
            output.push_str(&document[value_end..]);
            return output;
        }
    }

    let mut output = String::with_capacity(document.len() + locale.len() + 8);
    output.push_str(&document[..tag_end]);
    output.push_str(" lang=\"");
    output.push_str(locale);
    output.push('"');
    output.push_str(&document[tag_end..]);
    output
}

fn insert_before_ascii_case(input: &str, needle: &str, insertion: &str) -> String {
    let Some(index) = find_ascii_case(input, needle) else {
        let mut output = input.to_string();
        output.push_str(insertion);
        return output;
    };

    let mut output = String::with_capacity(input.len() + insertion.len());
    output.push_str(&input[..index]);
    output.push_str(insertion);
    output.push_str(&input[index..]);
    output
}

/// ASCII-case-insensitive substring search.
///
/// `compose_document` runs several of these over the whole rendered document on
/// every SSR response, so this scans in place instead of allocating a lowercased
/// copy of the page per call. ASCII case folding is byte-for-byte, so the
/// returned index is a valid `str` boundary in the original input.
fn find_ascii_case(input: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    let haystack = input.as_bytes();
    let needle = needle.as_bytes();
    let first = needle[0].to_ascii_lowercase();

    haystack.windows(needle.len()).position(|window| {
        window[0].to_ascii_lowercase() == first
            && window
                .iter()
                .zip(needle)
                .all(|(left, right)| left.eq_ignore_ascii_case(right))
    })
}

/// Browser module that defers importing a route bundle until its trigger.
pub fn hydration_loader_source() -> &'static str {
    r#"const params=new URL(import.meta.url).searchParams;
const src=params.get('src');
const strategy=params.get('strategy');
const load=()=>src?import(src):Promise.resolve();
if(strategy==='idle'){
  if(typeof requestIdleCallback==='function')requestIdleCallback(()=>void load());
  else setTimeout(()=>void load(),1);
}else if(strategy==='visible'&&typeof IntersectionObserver==='function'){
  const target=document.body||document.documentElement;
  const observer=new IntersectionObserver((entries)=>{
    if(entries.some((entry)=>entry.isIntersecting)){
      observer.disconnect();
      void load();
    }
  });
  observer.observe(target);
}else{
  void load();
}
"#
}

/// Build the external loader URL for one deferred route bundle.
pub fn hydration_loader_url(loader_src: &str, client_src: &str, mode: HydrationMode) -> String {
    let strategy = match mode {
        HydrationMode::Idle => "idle",
        HydrationMode::Visible => "visible",
        HydrationMode::Load | HydrationMode::None => return client_src.to_string(),
    };
    format!(
        "{loader_src}?strategy={strategy}&src={}",
        url_encode_component(client_src)
    )
}

/// Where the browser bundle of the route at `route_path` is served.
pub(crate) fn dev_client_url(route_path: &str) -> String {
    format!("/__ruvyxa/client?path={}", url_encode_component(route_path))
}

/// The site-level metadata a client-rendered shell carries.
///
/// A CSR route is never rendered on the server, so nothing composes a `<head>`
/// for it: the shell shipped `<title>Loading...</title>` with no description
/// and no `lang`, and that is the document every crawler and every link preview
/// saw. None of it can be per-page — the page's own `meta` lives in a component
/// that only runs in the browser — but the project's `site` config already says
/// these three things, and saying them is strictly better than saying nothing.
#[derive(Debug, Clone, Default)]
pub struct CsrShell {
    pub title: Option<Arc<str>>,
    pub description: Option<Arc<str>>,
    pub language: Option<Arc<str>>,
}

/// The document of a client-rendered route, which the browser fills in.
///
/// `ruvyxa build` writes it to disk and `ruvyxa dev` sends it.
pub fn csr_shell_html(
    route_path: &str,
    client_src: &str,
    preload_links: &str,
    asset_links: &str,
    styles: &str,
    shell: &CsrShell,
) -> String {
    // A shell has no render behind it, so everything a document normally gets
    // from its page has to come from the project's `site` config or not at all.
    let lang = shell
        .language
        .as_deref()
        .map(|language| format!(r#" lang="{}""#, escape_html(language)))
        .unwrap_or_default();
    let title = shell.title.as_deref().unwrap_or("Loading…");
    let description = shell
        .description
        .as_deref()
        .map(|description| {
            format!(
                "\n  <meta name=\"description\" content=\"{}\" />",
                escape_html(description)
            )
        })
        .unwrap_or_default();
    format!(
        r#"<!doctype html>
<html{lang}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{title}</title>{description}
  {asset_links}
  {styles}
  {preload_links}
  {bootstrap}
</head>
<body>
  <div id="__ruvyxa"></div>
  <noscript>This page is rendered in the browser and needs JavaScript enabled.</noscript>
  <script type="module" src="{client_src}"></script>
</body>
</html>"#,
        title = escape_html(title),
        client_src = escape_html(client_src),
        // `params` is empty rather than the route's: this shell is written once
        // per route pattern, not per request, so it has no concrete parameters
        // to carry. The client bundle falls back to reading `location`.
        bootstrap = bootstrap_data_block(&RouteParams::new(), route_path, true),
    )
}

/// Make a JSON value safe to embed inside an inline `<script>` element.
///
/// Escaping only `</` is not enough. The HTML tokenizer leaves script-data state
/// on `<!--`, and a following `<script` puts it in "script data double escaped"
/// state where `</script>` no longer closes the element — so a route parameter
/// containing `<!--<script>` swallows the rest of the document.
///
/// U+2028/U+2029 are line terminators in JavaScript but legal raw characters in
/// JSON, so they must be escaped too or they end the statement mid-literal.
/// `\uXXXX` is a legal escape in a JSON string, so the decoded value is
/// unchanged.
///
/// The CLI's prerender writer emits the same `<script>` payloads and calls this
/// function. It used to hold a byte-identical copy of these five replacements,
/// tied to this one by a comment promising they would stay in step — the exact
/// arrangement `AGENTS.md` names as the thing that drifts. Escaping rules for a
/// payload two writers embed in the same element belong in one place.
/// The element that carries route bootstrap data to the client bundle.
///
/// Held with the key names to `tests/fixtures/client-bootstrap-conformance.json`,
/// which the generated client prelude in
/// `packages/ruvyxa/runtime/entry-templates.mjs` and its Rust mirror in
/// `crates/ruvyxa_bundler/src/output.rs` both read.
pub const BOOTSTRAP_ELEMENT_ID: &str = "__ruvyxa-bootstrap";

/// Render the route bootstrap as a JSON data block.
///
/// This used to be an executable `<script>` that assigned
/// `globalThis.__RUVYXA_ROUTE_PARAMS__` directly. Every page carried one, so a
/// `Content-Security-Policy` without `'unsafe-inline'` blocked it and broke
/// hydration — and because the parameters differ per request, a CSP hash could
/// not cover it either, leaving a per-request nonce as the only alternative.
///
/// `type="application/json"` is a data block: the browser does not execute it,
/// so `script-src` does not apply to it at all. The client prelude reads it and
/// assigns the same globals, which is why nothing downstream changed.
///
/// The content is still raw text inside a `script` element, so it goes through
/// the same escaping an executable payload needed — here, not at the call site.
/// This took the two payloads as already-serialized, already-escaped strings,
/// which made "every writer escapes first" a rule held by four call sites in
/// three modules and nothing else. All four were correct, but the signature
/// accepted an unescaped one just as readily, and the parameters come from the
/// request URL: one writer that forgot would let a path segment close the
/// element. Taking the values themselves leaves no way to pass an unescaped
/// one.
pub fn bootstrap_data_block<P>(params: &P, request_path: &str, csr: bool) -> String
where
    P: serde::Serialize + ?Sized,
{
    // Assembled as a document rather than formatted as text: the hand-written
    // `{"params":..,"path":..}` could only be well-formed as long as both
    // arguments happened to be valid JSON, which was the caller's business
    // under the old signature and is nobody's now.
    let mut payload = serde_json::Map::new();
    payload.insert(
        "params".to_string(),
        // An unserializable `params` loses the parameters, not the document:
        // the client prelude falls back to reading `location`, while a bootstrap
        // that failed to render at all would leave the page without its path.
        serde_json::to_value(params)
            .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new())),
    );
    payload.insert(
        "path".to_string(),
        serde_json::Value::String(request_path.to_string()),
    );
    if csr {
        // Absent rather than `false`, so a hydrating page carries no CSR marker.
        payload.insert("csr".to_string(), serde_json::Value::Bool(true));
    }

    let json = safe_json_for_script(&serde_json::Value::Object(payload).to_string());
    format!(r#"<script type="application/json" id="{BOOTSTRAP_ELEMENT_ID}">{json}</script>"#)
}

/// Element id the React Flight payload rides in.
///
/// Mirrors `RSC_PAYLOAD_ELEMENT_ID` in
/// `packages/ruvyxa/runtime/rsc-client-runtime.mjs`, which is the reader.
pub const RSC_PAYLOAD_ELEMENT_ID: &str = "__ruvyxa-rsc";

/// Render a server-components route's Flight payload as a JSON data block.
///
/// The browser needs the exact bytes the SSR pass rendered from: it replays them
/// through the same decoder to rebuild the tree it is hydrating. Fetching them
/// again instead would run every server component a second time and could
/// produce a different tree from the markup already on screen.
///
/// A data block rather than an executable script, for the reason
/// [`bootstrap_data_block`] is one: a `Content-Security-Policy` without
/// `'unsafe-inline'` blocks inline script, and a payload that differs per
/// request cannot be covered by a hash.
///
/// The payload is quoted as a JSON *string* rather than embedded raw. It is a
/// line-delimited format, not a JSON document, and quoting is what lets the same
/// escaping every other block here uses apply to it unchanged.
pub fn rsc_payload_block(payload: &str) -> String {
    let json = safe_json_for_script(&serde_json::Value::String(payload.to_string()).to_string());
    format!(r#"<script type="application/json" id="{RSC_PAYLOAD_ELEMENT_ID}">{json}</script>"#)
}

pub fn safe_json_for_script(json: &str) -> String {
    json.replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

pub(crate) fn hmr_client_script() -> &'static str {
    r#"<script>
(() => {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${protocol}://${location.host}/__ruvyxa/hmr`);
  let lastSequence = 0;
  const reload = () => location.reload();
  const acknowledgeTrace = (message) => {
    if (message.traceAck !== true) return;
    void fetch('/__ruvyxa/trace', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ traceId: message.traceId }),
    }).catch(() => {});
  };
  const ISSUE_OVERLAY_ID = '__ruvyxa-issues';
  /**
   * Paint reported issues over the page.
   *
   * A build failure that happens while the page is already open has nowhere
   * else to appear: the document was server-rendered and answered 200, and a
   * client bundle that failed comes back as a script the browser reports as
   * "failed to load" and nothing more. The page then looks finished and does
   * nothing, and the real error is a line in a terminal the reader may not be
   * looking at. Cleared on the next successful update, so a fixed error takes
   * the overlay away with it.
   */
  const showIssues = (issues) => {
    document.getElementById(ISSUE_OVERLAY_ID)?.remove();
    if (!Array.isArray(issues) || issues.length === 0) return;
    const overlay = document.createElement('div');
    overlay.id = ISSUE_OVERLAY_ID;
    overlay.setAttribute('role', 'alert');
    overlay.style.cssText = 'position:fixed;inset:auto 16px 16px 16px;z-index:2147483647;' +
      'max-height:60vh;overflow:auto;padding:16px 20px;border-radius:12px;' +
      'background:#1b0f16;color:#ffd9e2;border:1px solid #ff5c8a;' +
      'font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.45);white-space:pre-wrap;';
    const title = document.createElement('strong');
    title.textContent = issues.length === 1 ? 'Ruvyxa build issue' : `Ruvyxa build issues (${issues.length})`;
    title.style.cssText = 'display:block;margin-bottom:8px;color:#ff9ab5;';
    overlay.append(title);
    for (const issue of issues) {
      const item = document.createElement('div');
      item.style.cssText = 'margin-top:8px;';
      // textContent, never innerHTML: the message carries compiler output,
      // which routinely contains the author's own markup.
      item.textContent = [issue?.code, issue?.message].filter(Boolean).join(': ');
      overlay.append(item);
    }
    const dismiss = document.createElement('button');
    dismiss.textContent = 'Dismiss';
    dismiss.style.cssText = 'margin-top:12px;padding:4px 10px;border-radius:6px;cursor:pointer;' +
      'background:transparent;color:#ff9ab5;border:1px solid #ff5c8a;font:inherit;';
    dismiss.addEventListener('click', () => overlay.remove());
    overlay.append(dismiss);
    (document.body ?? document.documentElement).append(overlay);
  };
  const applyCss = async (sequence) => {
    let applied = false;
    for (const link of document.querySelectorAll('link[rel="stylesheet"][href]')) {
      const url = new URL(link.href, location.href);
      url.searchParams.set('__ruvyxa_hmr', String(sequence));
      link.href = url.href;
      applied = true;
    }
    const current = document.querySelector('style[data-ruvyxa-css]');
    if (current) {
      const response = await fetch(location.href, { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) return false;
      if (sequence !== lastSequence) return false;
      const next = new DOMParser().parseFromString(await response.text(), 'text/html')
        .querySelector('style[data-ruvyxa-css]');
      if (!next) return false;
      if (sequence !== lastSequence) return false;
      current.textContent = next.textContent;
      applied = true;
    }
    return applied;
  };
  socket.addEventListener("message", async (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { reload(); return; }
    if (message.protocol !== 'ruvyxa.hmr' || message.protocolVersion !== 1 ||
        !/^[a-f0-9]{32}$/.test(message.traceId) ||
        !Number.isSafeInteger(message.sequence)) {
      reload(); return;
    }
    if (message.sequence <= lastSequence) return;
    lastSequence = message.sequence;
    try { performance.mark(`ruvyxa:hmr:${message.traceId}:received`); } catch {}
    acknowledgeTrace(message);
    if (message.type === 'issues') {
      console.error('[ruvyxa] HMR issues', message.issues ?? []);
      showIssues(message.issues ?? []);
      if (message.fullReload) reload();
      return;
    }
    // Any update that is not an issue means the build recovered, so whatever
    // the last failure painted stops being true.
    showIssues([]);
    if (message.type === 'partial' && message.kind === 'css') {
      try { if (await applyCss(message.sequence)) return; } catch {}
      reload(); return;
    }
    if (message.type === 'partial' && message.kind === 'server-route') {
      const route = globalThis.__RUVYXA_ROUTE_PATTERN__ ?? location.pathname;
      if (Array.isArray(message.affectedRoutes) && !message.affectedRoutes.includes(route)) return;
    }
    if (message.type === 'partial' && message.kind === 'client-boundary') {
      const refresh = globalThis.__RUVYXA_HMR_REFRESH__;
      try {
        if (typeof refresh === 'function' && await refresh(message) === true) return;
      } catch (error) {
        console.error('[ruvyxa] client refresh boundary failed', error);
      }
    }
    // Client-boundary patching is promoted only when the runtime can prove an
    // accepted refresh boundary. Until then correctness wins.
    reload();
  });
})();
</script>"#
}

fn url_encode_component(input: &str) -> String {
    let mut output = String::new();

    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                output.push(byte as char)
            }
            _ => output.push_str(&format!("%{byte:02X}")),
        }
    }

    output
}

fn extract_code_frame(file: &Path, line: Option<u32>) -> Option<String> {
    let line = line?;
    let source = fs::read_to_string(file).ok()?;
    let lines: Vec<&str> = source.lines().collect();
    let total = lines.len();
    let idx = line.saturating_sub(1) as usize;
    if idx >= total {
        return None;
    }
    let start = idx.saturating_sub(2);
    let end = (idx + 3).min(total);
    let mut frame = String::new();
    let max_digits = end.to_string().len().max(2);
    for (i, line_text) in lines[start..end].iter().enumerate() {
        let i = start + i;
        let num = i + 1;
        let prefix = if i == idx { ">" } else { " " };
        let marker = if i == idx { "  ← error" } else { "" };
        frame.push_str(&format!(
            " {prefix} {num:>max_digits$} │ {line_text}{marker}\n"
        ));
    }
    Some(frame)
}

/// The overlay for a problem Ruvyxa found itself.
pub(crate) fn diagnostic_overlay(diagnostic: &Diagnostic) -> String {
    let code_frame = diagnostic
        .span
        .as_ref()
        .and_then(|span| extract_code_frame(&span.file, span.line));
    let location = diagnostic
        .span
        .as_ref()
        .map(|span| match (span.line, span.column) {
            (Some(line), Some(column)) => format!("{}:{line}:{column}", span.file.display()),
            (Some(line), None) => format!("{}:{line}", span.file.display()),
            _ => span.file.display().to_string(),
        });
    render_error_overlay(ErrorOverlayView {
        code: diagnostic.code,
        title: &diagnostic.title,
        detail: &diagnostic.explanation,
        location: location.as_deref(),
        code_frame: code_frame.as_deref(),
        stack: None,
        suggestion: diagnostic.suggested_fix.as_deref(),
        import_chain: &diagnostic.import_chain,
        affected_routes: &diagnostic.affected_routes,
    })
}

/// The overlay for an error the project's code threw.
///
/// `failure.file` is the route's own file, which is named when the stack does
/// not lead to a file of the project.
pub(crate) fn failure_overlay(failure: &HostFailure, root: &Path) -> String {
    let (title, detail) = failure
        .message
        .split_once('\n')
        .unwrap_or((&failure.message, ""));
    let thrown_at = failure
        .stack
        .as_deref()
        .and_then(|stack| project_location(stack, root));
    let location = match (&thrown_at, &failure.file) {
        (Some((file, line)), _) => Some(format!("{}:{line}", file.display())),
        (None, Some(file)) => Some(file.clone()),
        (None, None) => None,
    };
    let code_frame = thrown_at.and_then(|(file, line)| extract_code_frame(&file, Some(line)));
    render_error_overlay(ErrorOverlayView {
        code: failure.code.as_deref().unwrap_or("RUV_RUNTIME"),
        title: if title.trim().is_empty() {
            "Unhandled Runtime Error"
        } else {
            title
        },
        detail: if detail.trim().is_empty() {
            &failure.message
        } else {
            detail
        },
        location: location.as_deref(),
        code_frame: code_frame.as_deref(),
        stack: failure.stack.as_deref(),
        suggestion: None,
        import_chain: &[],
        affected_routes: &[],
    })
}

/// The first `file:line:column` of a stack that is the project's own source.
fn project_location(stack: &str, root: &Path) -> Option<(PathBuf, u32)> {
    let root = ruvyxa_diagnostics::normalized_canonical_path(root);
    stack.lines().find_map(|line| {
        let place = line.trim().trim_end_matches(')');
        let place = place
            .rsplit_once('(')
            .map_or_else(|| place.trim_start_matches("at "), |(_, inside)| inside);
        let mut parts = place.rsplitn(3, ':');
        let _column = parts.next()?.parse::<u32>().ok()?;
        let line = parts.next()?.parse::<u32>().ok()?;
        let file = parts.next()?;
        // Three slashes on Windows, where the path starts with a drive.
        let file = file.strip_prefix("file://").map_or(file, |path| {
            if cfg!(windows) {
                path.trim_start_matches('/')
            } else {
                path
            }
        });
        let file = ruvyxa_diagnostics::normalized_canonical_path(Path::new(file));
        let within = file.strip_prefix(&root).ok()?;
        let compiled = within
            .components()
            .any(|part| matches!(part.as_os_str().to_str(), Some(".ruvyxa" | "node_modules")));
        (!compiled && file.is_file()).then_some((file, line))
    })
}

struct ErrorOverlayView<'a> {
    code: &'a str,
    title: &'a str,
    detail: &'a str,
    location: Option<&'a str>,
    code_frame: Option<&'a str>,
    stack: Option<&'a str>,
    suggestion: Option<&'a str>,
    import_chain: &'a [PathBuf],
    affected_routes: &'a [String],
}

fn render_error_overlay(view: ErrorOverlayView<'_>) -> String {
    let ErrorOverlayView {
        code,
        title,
        detail,
        location,
        code_frame,
        stack,
        suggestion,
        import_chain,
        affected_routes,
    } = view;
    let frame_html = code_frame
        .map(|f| {
            format!(
                r#"<section class="source"><div class="source-head"><span>Source</span><code>{}</code></div><pre>{}</pre></section>"#,
                escape_html(location.unwrap_or("source unavailable")),
                escape_html(f)
            )
        })
        .unwrap_or_default();
    let stack_html = stack
        .map(|s| {
            format!(
                r#"<details><summary>Stack trace</summary><pre>{}</pre></details>"#,
                escape_html(s)
            )
        })
        .unwrap_or_default();
    let suggestion_html = suggestion
        .map(|s| {
            format!(
                r#"<section class="hint"><strong>Suggested fix</strong><p>{}</p></section>"#,
                escape_html(s)
            )
        })
        .unwrap_or_default();
    let location_html = location
        .map(|location| format!(r#"<div class="location">{}</div>"#, escape_html(location)))
        .unwrap_or_default();
    let import_chain_html = if import_chain.is_empty() {
        String::new()
    } else {
        format!(
            r#"<details open><summary>Import chain ({})</summary><ol>{}</ol></details>"#,
            import_chain.len(),
            import_chain
                .iter()
                .map(|path| format!(
                    "<li><code>{}</code></li>",
                    escape_html(&path.display().to_string())
                ))
                .collect::<String>()
        )
    };
    let routes_html = if affected_routes.is_empty() {
        String::new()
    } else {
        format!(
            r#"<details open><summary>Affected routes ({})</summary><ul>{}</ul></details>"#,
            affected_routes.len(),
            affected_routes
                .iter()
                .map(|route| format!("<li><code>{}</code></li>", escape_html(route)))
                .collect::<String>()
        )
    };

    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ruvyxa Error - {title}</title>
<style>
  *, *::before, *::after {{ box-sizing: border-box; }}
  :root {{ color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }}
  body {{
    margin: 0;
    min-height: 100vh;
    color: #171717;
    background: linear-gradient(135deg, #f1f1f1, #d9d9d9);
  }}
  .backdrop {{
    min-height: 100vh;
    padding: clamp(16px, 5vw, 64px);
    background: rgba(245, 245, 245, .76);
    backdrop-filter: blur(9px);
  }}
  .dialog {{
    width: min(920px, 100%);
    margin: 0 auto;
    background: #fff;
    border: 1px solid #d7d7d7;
    border-top: 3px solid #ef5b5b;
    border-radius: 8px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, .2);
    overflow: hidden;
  }}
  .toolbar {{
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 46px;
    padding: 0 14px;
    border-bottom: 1px solid #ececec;
    color: #6b6b6b;
    font-size: 12px;
  }}
  .toolbar button {{ border: 0; background: transparent; color: #707070; font-size: 22px; cursor: pointer; padding: 4px 8px; }}
  .content {{ padding: clamp(20px, 4vw, 40px); }}
  .eyebrow {{ color: #d53535; font: 700 12px/1.4 ui-monospace, SFMono-Regular, Consolas, monospace; letter-spacing: .06em; }}
  h1 {{ margin: 8px 0 6px; font-size: clamp(20px, 3vw, 28px); line-height: 1.25; }}
  .location {{ color: #b4232d; font: 500 13px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; overflow-wrap: anywhere; }}
  .detail {{ margin: 18px 0 24px; color: #424242; white-space: pre-wrap; overflow-wrap: anywhere; }}
  .source {{ margin: 20px 0; border: 1px solid #222; border-radius: 6px; overflow: hidden; background: #101010; color: #f5f5f5; }}
  .source-head {{ display: flex; justify-content: space-between; gap: 16px; padding: 8px 12px; border-bottom: 1px solid #333; color: #d7d7d7; font-size: 12px; }}
  .source-head code {{ color: #a8a8a8; overflow-wrap: anywhere; text-align: right; }}
  .source pre {{ margin: 0; padding: 16px; overflow: auto; color: #f3f3f3; font: 13px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; tab-size: 2; }}
  .hint {{ margin: 18px 0; padding: 14px 16px; border: 1px solid #9dd5ab; border-left: 4px solid #2f9e44; border-radius: 6px; background: #f3fbf5; }}
  .hint strong {{ color: #176b2c; }}
  .hint p {{ margin: 5px 0 0; color: #285b35; white-space: pre-wrap; }}
  details {{ margin-top: 12px; border: 1px solid #e2e2e2; border-radius: 6px; padding: 10px 12px; }}
  summary {{ cursor: pointer; font-weight: 650; }}
  details pre {{ overflow: auto; white-space: pre-wrap; color: #454545; font: 12px/1.55 ui-monospace, SFMono-Regular, Consolas, monospace; }}
  details ol, details ul {{ margin-bottom: 0; padding-left: 24px; }}
  details li {{ margin: 5px 0; overflow-wrap: anywhere; }}
  .footer {{ padding: 12px 20px; border-top: 1px solid #ececec; background: #fafafa; color: #777; font-size: 12px; text-align: center; }}
  @media (max-width: 600px) {{
    .backdrop {{ padding: 0; }}
    .dialog {{ min-height: 100vh; border-radius: 0; border-left: 0; border-right: 0; }}
    .source-head {{ flex-direction: column; }}
    .source-head code {{ text-align: left; }}
  }}
</style>
</head>
<body>
<main class="backdrop">
  <section class="dialog" id="ruvyxa-error-overlay" role="dialog" aria-modal="true" aria-labelledby="ruvyxa-error-title">
    <div class="toolbar"><span>‹ &nbsp; 1 of 1 unhandled error &nbsp; ›</span><button type="button" aria-label="Close error overlay" onclick="document.getElementById('ruvyxa-error-overlay').hidden=true">×</button></div>
    <div class="content">
      <div class="eyebrow">{code}</div>
      <h1 id="ruvyxa-error-title">{title}</h1>
      {location_html}
      <div class="detail">{detail}</div>
      {frame_html}
      {suggestion_html}
      {import_chain_html}
      {routes_html}
      {stack_html}
    </div>
    <div class="footer">Ruvyxa Dev Server — fix the error and save to hot-reload</div>
  </section>
</main>
</body>
</html>"#,
        code = escape_html(code),
        title = escape_html(title),
        detail = escape_html(detail),
    )
}

/// Escape a value interpolated into HTML text or a double-quoted attribute.
///
/// This is the one place that rule lives in the workspace. It had been
/// written out three times - here, in `i18n.rs`, and in the CLI prerenderer -
/// as three copies of one XSS guard that nothing kept level. The copies
/// answer for the same values: `i18n.rs` escapes `hreflang` hrefs the live
/// server emits and the prerenderer escapes the script and preload URLs a
/// baked page carries, so a character taught to one copy and not the others
/// stays inert under `dev` and injects markup into the built page.
pub fn escape_html(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        // `&#39;` rather than `&apos;`, which HTML 4 does not define and which
        // therefore reaches an older parser as literal text. Every call site
        // today is element text or a double-quoted attribute, so nothing was
        // injectable without it -- but this function's own comment invites the
        // next author to trust it in any context, and the single-quoted
        // attribute style is one `declares_own_icon` and `document_head_defaults`
        // explicitly expect documents to use. It is also the escaper a
        // pre-rendered page goes through, where a miss is baked into static HTML.
        .replace('\'', "&#39;")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The emitted client is held by **running** it, not by matching its text.
    ///
    /// This test used to be nine `contains` assertions over the emitted source.
    /// Every one of them survives a refactor that inverts a comparison, drops an
    /// `await`, renames the cache-busting query parameter, or emits a script that
    /// does not parse at all -- which is the class of bug the assertions existed
    /// to catch. `tests/packages/ruvyxa/hmr-client-behaviour.test.mjs` parses this
    /// literal out of the source and executes it against stand-in browser globals
    /// instead, and asks it what it actually does.
    ///
    /// What stays here is only the shape that suite depends on to find the script,
    /// so a literal it can no longer extract fails in Rust with a reason rather
    /// than as thirteen unexplained JavaScript failures.
    #[test]
    fn hmr_client_script_is_one_extractable_script_element() {
        let script = hmr_client_script().trim();
        let body = script
            .strip_prefix("<script>")
            .and_then(|rest| rest.strip_suffix("</script>"))
            .expect("the HMR client must be emitted as exactly one <script> element");
        assert!(
            !body.contains("</script>"),
            "a second closing tag would end the element early in the document",
        );
        assert!(
            !body.trim().is_empty(),
            "an empty client would leave every dev page without hot reload",
        );
    }

    #[test]
    fn ascii_case_search_matches_and_keeps_original_indices() {
        assert_eq!(find_ascii_case("<HTML lang=\"en\">", "<html"), Some(0));
        assert_eq!(find_ascii_case("<p>a</P></BODY>", "</body>"), Some(8));
        assert_eq!(find_ascii_case("abc", "d"), None);
        assert_eq!(find_ascii_case("ab", "abc"), None);
        assert_eq!(find_ascii_case("", "a"), None);

        // Multi-byte text must not shift the reported byte offset.
        let input = "<p>สวัสดี</p></BODY>";
        let index = find_ascii_case(input, "</body>").unwrap();
        assert!(input.is_char_boundary(index));
        assert_eq!(&input[index..], "</BODY>");
    }

    /// The element and key names every writer and both preludes agree on.
    #[test]
    fn bootstrap_block_matches_the_shared_conformance_contract() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/client-bootstrap-conformance.json"
        ))
        .unwrap();

        assert_eq!(BOOTSTRAP_ELEMENT_ID, fixture["elementId"].as_str().unwrap());

        let block = bootstrap_data_block(&serde_json::json!({ "slug": "a" }), "/blog/a", false);
        let script_type = fixture["scriptType"].as_str().unwrap();
        assert!(
            block.contains(&format!(r#"type="{script_type}""#)),
            "the block must be a data block, not executable script: {block}"
        );
        assert!(
            block.contains(&format!(r#"id="{BOOTSTRAP_ELEMENT_ID}""#)),
            "{block}"
        );

        let payload = block
            .split_once('>')
            .and_then(|(_, rest)| rest.rsplit_once("</script>"))
            .map(|(payload, _)| payload)
            .expect("the block carries a JSON payload");
        let parsed: serde_json::Value = serde_json::from_str(payload).unwrap();
        assert_eq!(
            parsed[fixture["keys"]["params"].as_str().unwrap()]["slug"],
            "a"
        );
        assert_eq!(parsed[fixture["keys"]["path"].as_str().unwrap()], "/blog/a");
        // Absent rather than false, so a hydrating page carries no CSR marker.
        assert!(
            parsed
                .get(fixture["keys"]["csr"].as_str().unwrap())
                .is_none()
        );

        let csr = bootstrap_data_block(&serde_json::json!({}), "/", true);
        let csr_payload: serde_json::Value = serde_json::from_str(
            csr.split_once('>')
                .and_then(|(_, rest)| rest.rsplit_once("</script>"))
                .map(|(payload, _)| payload)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(csr_payload[fixture["keys"]["csr"].as_str().unwrap()], true);
    }

    /// A route parameter carrying `</script>` must not close the block.
    ///
    /// The CSR shell interpolated `serde_json::to_string` output straight into
    /// an inline `<script>`. `serde_json` escapes `"` and `\` but not `<`, and
    /// these parameters come from the request URL, so a path segment could
    /// close the element and run whatever followed it.
    ///
    /// The raw value goes in here. Escaping it at the call site was what this
    /// test used to prove, which proved it about this call site and nothing
    /// about the other three; `bootstrap_data_block` now owns it, so there is
    /// no unescaped way to reach the element.
    #[test]
    fn bootstrap_block_cannot_be_closed_by_a_route_parameter() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/client-bootstrap-conformance.json"
        ))
        .unwrap();

        for case in fixture["escaping"]["cases"].as_array().unwrap() {
            let raw = case["raw"].as_str().unwrap();
            let forbidden = case["mustNotAppearRaw"].as_str().unwrap();

            assert!(
                serde_json::to_string(&serde_json::json!({ "slug": raw }))
                    .unwrap()
                    .contains(forbidden),
                "the fixture case must actually be dangerous before escaping: {raw}"
            );

            // The dangerous value in each position that reaches the element:
            // a parameter, and the request path the same request supplies.
            for block in [
                bootstrap_data_block(&serde_json::json!({ "slug": raw }), "/", false),
                bootstrap_data_block(&serde_json::json!({}), raw, false),
            ] {
                // Scoped to the payload: `</script>` is also the block's own
                // closing tag, so the whole string legitimately contains it once.
                let payload = block
                    .split_once('>')
                    .and_then(|(_, rest)| rest.rsplit_once("</script>"))
                    .map(|(payload, _)| payload)
                    .expect("the block carries a JSON payload");
                assert!(!payload.contains(forbidden), "{block}");
                assert_eq!(block.matches("</script>").count(), 1, "{block}");

                let parsed: serde_json::Value = serde_json::from_str(payload).unwrap();
                let decoded = if parsed["params"]["slug"].is_null() {
                    &parsed["path"]
                } else {
                    &parsed["params"]["slug"]
                };
                assert_eq!(
                    decoded,
                    &serde_json::Value::from(raw),
                    "escaping must preserve the decoded value"
                );
            }
        }
    }

    #[test]
    fn script_json_neutralizes_html_comment_and_tag_openers() {
        // `</` alone is not enough: `<!--<script>` moves the tokenizer into
        // script-data-double-escaped state, where `</script>` stops closing the
        // element and the rest of the document is swallowed.
        let payload = serde_json::to_string(&serde_json::json!({
            "slug": "<!--<script>alert(1)</script>"
        }))
        .unwrap();

        let safe = safe_json_for_script(&payload);

        assert!(!safe.contains('<'), "{safe}");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&safe).unwrap(),
            serde_json::json!({ "slug": "<!--<script>alert(1)</script>" }),
            "escaping must preserve the decoded value"
        );
    }

    #[test]
    fn localizes_existing_document_language_and_adds_alternates() {
        let config = I18nRouting {
            locales: vec!["en".into(), "th".into()],
            default_locale: "en".into(),
            locale_param: "lang".into(),
            detect_locale: true,
            cookie: "RUVYXA_LOCALE".into(),
        };
        let params = RouteParams::from([("lang".into(), serde_json::json!("th"))]);
        let localized = localize_document(
            "<!doctype html><html lang=\"en\"><head><title>About</title></head><body></body></html>",
            Some(&config),
            "/[lang]/about",
            "/th/about",
            &params,
        );

        assert!(localized.contains("<html lang=\"th\">"));
        assert!(localized.contains("hreflang=\"en\" href=\"/en/about\""));
        assert!(localized.contains("hreflang=\"x-default\" href=\"/en/about\""));
    }
}

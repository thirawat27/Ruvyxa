//! What a `headers()` rule may put on the wire.
//!
//! Parameters come from the decoded path, so a rule can produce text no header
//! can carry. `tests/fixtures/route-rules-conformance.json` holds this and the
//! TypeScript host to one answer.

/// The name and value to send, or `None` when the name is not a header name.
///
/// Every character of the value outside printable ASCII is percent-encoded as
/// UTF-8, everything else is sent as written.
pub(crate) fn wire_header(
    (_, (name, value)): (String, (String, String)),
) -> Option<(String, String)> {
    axum::http::HeaderName::from_bytes(name.as_bytes()).ok()?;
    let mut text = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte == b'\t' || (0x20..=0x7e).contains(&byte) {
            text.push(char::from(byte));
        } else {
            text.push_str(&format!("%{byte:02X}"));
        }
    }
    Some((name, text))
}

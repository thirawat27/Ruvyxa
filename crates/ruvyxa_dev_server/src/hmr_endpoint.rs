//! The development WebSocket that tells a browser to refresh.
//!
//! `lib.rs` owns the router that mounts it; the origin check on the handshake
//! and the bound on what a peer may send live here.

use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::State;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};

use crate::AppState;
use crate::action_security::hmr_origin_is_cross_site;
use crate::response::with_security_headers;

/// Largest frame a peer may send.
///
/// The socket only writes, so nothing legitimate comes near it. tungstenite's
/// own defaults are a 64 MiB message and a 16 MiB frame, which any peer that
/// completed the handshake could make this process buffer.
const MAX_FRAME_BYTES: usize = 32 * 1024;

/// Bound the transport before a byte of payload is read.
fn bounded_upgrade(ws: WebSocketUpgrade) -> WebSocketUpgrade {
    ws.max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
}

pub(crate) async fn hmr_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    // Cross-site pages can open WebSockets to localhost and, unlike fetch,
    // read the messages. Reject handshakes without same-origin evidence so
    // project structure never leaks to other sites open in the browser.
    if hmr_origin_is_cross_site(&headers, &state.config, peer.ip()) {
        return with_security_headers(
            (StatusCode::FORBIDDEN, "Cross-origin HMR connection blocked").into_response(),
        );
    }
    bounded_upgrade(ws).on_upgrade(move |mut socket| async move {
        let mut reload_rx = state.reload_tx.subscribe();

        while let Ok(payload) = reload_rx.recv().await {
            if socket.send(Message::Text(payload.into())).await.is_err() {
                break;
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every socket in this module must be bounded before it is upgraded.
    ///
    /// The transport limit is invisible from outside the connection, so nothing
    /// a future socket handler does can fail loudly if it forgets it — it just
    /// inherits tungstenite's 64 MiB default again. The handler here and the
    /// one the transport test mounts are checked mechanically instead,
    /// after whitespace is removed so rustfmt may break the call across lines.
    #[test]
    fn every_socket_in_this_module_bounds_the_transport_before_upgrading() {
        let source = include_str!("hmr_endpoint.rs")
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect::<String>();
        // Assembled rather than written out, so this line is not itself one of
        // the occurrences the gate then demands be bounded.
        let call = format!(".{}(", "on_upgrade");
        let upgrades = source.match_indices(call.as_str()).collect::<Vec<_>>();
        assert!(
            upgrades.len() >= 2,
            "the gate found no upgrades to check, so it is checking nothing"
        );
        for (index, _) in upgrades {
            assert!(
                source[..index].ends_with("bounded_upgrade(ws)"),
                "a WebSocket upgrade in this module skips bounded_upgrade and \
                 inherits tungstenite's 64 MiB default message size"
            );
        }
    }

    /// A frame over the limit is refused by the transport.
    ///
    /// tungstenite would otherwise buffer up to 64 MiB per socket per message
    /// before any handler could look at its length.
    ///
    /// The small frame comes first so a failure here cannot be the harness
    /// silently delivering nothing.
    #[tokio::test]
    async fn a_frame_over_the_limit_never_reaches_the_handler() {
        use axum::Router;
        use axum::routing::get;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::{TcpListener, TcpStream};
        use tokio::sync::mpsc;

        /// `Some(len)` for each delivered text frame, `None` once the socket
        /// loop ends. A closed channel cannot stand in for the second: the
        /// router owns the sender for as long as the server task lives.
        type Delivered = mpsc::UnboundedSender<Option<usize>>;

        async fn echo_length(ws: WebSocketUpgrade, State(delivered): State<Delivered>) -> Response {
            bounded_upgrade(ws).on_upgrade(move |mut socket| async move {
                while let Some(Ok(Message::Text(text))) = socket.recv().await {
                    if delivered.send(Some(text.len())).is_err() {
                        return;
                    }
                }
                let _ = delivered.send(None);
            })
        }

        /// One masked client text frame. Clients must mask; servers must not.
        fn client_text_frame(payload: &[u8]) -> Vec<u8> {
            let mut frame = vec![0x81];
            match payload.len() {
                length if length < 126 => frame.push(0x80 | length as u8),
                length if length <= usize::from(u16::MAX) => {
                    frame.push(0x80 | 126);
                    frame.extend_from_slice(&(length as u16).to_be_bytes());
                }
                length => {
                    frame.push(0x80 | 127);
                    frame.extend_from_slice(&(length as u64).to_be_bytes());
                }
            }
            let mask = [0x21_u8, 0x5a, 0x0f, 0xc3];
            frame.extend_from_slice(&mask);
            frame.extend(
                payload
                    .iter()
                    .zip((0..4).cycle())
                    .map(|(byte, index): (&u8, usize)| byte ^ mask[index]),
            );
            frame
        }

        let (delivered_tx, mut delivered) = mpsc::unbounded_channel();
        let app = Router::new()
            .route("/", get(echo_length))
            .with_state(delivered_tx);
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut client = TcpStream::connect(address).await.expect("connect");
        client
            .write_all(
                b"GET / HTTP/1.1\r\n\
                  Host: localhost\r\n\
                  Connection: Upgrade\r\n\
                  Upgrade: websocket\r\n\
                  Sec-WebSocket-Version: 13\r\n\
                  Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
            )
            .await
            .expect("handshake");
        let mut handshake = Vec::new();
        let mut byte = [0_u8; 1];
        while !handshake.ends_with(b"\r\n\r\n") {
            assert_eq!(client.read(&mut byte).await.expect("read"), 1, "handshake");
            handshake.push(byte[0]);
        }
        assert!(
            String::from_utf8_lossy(&handshake).starts_with("HTTP/1.1 101"),
            "the upgrade must succeed before the frame limit means anything"
        );

        let deadline = std::time::Duration::from_secs(10);
        client
            .write_all(&client_text_frame(b"ok"))
            .await
            .expect("small frame");
        assert_eq!(
            tokio::time::timeout(deadline, delivered.recv())
                .await
                .expect("a frame inside the limit is delivered"),
            Some(Some(2))
        );

        let oversize = vec![b'x'; MAX_FRAME_BYTES + 1];
        client
            .write_all(&client_text_frame(&oversize))
            .await
            .expect("oversize frame");
        assert_eq!(
            tokio::time::timeout(deadline, delivered.recv())
                .await
                .expect("the socket must end rather than hang"),
            Some(None),
            "the oversize frame reached the handler, so the transport buffered it"
        );

        server.abort();
    }
}

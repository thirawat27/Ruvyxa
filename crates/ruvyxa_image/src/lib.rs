//! Decoding, resizing, and WebP encoding for every Ruvyxa host.
//!
//! `ruvyxa build` and `ruvyxa dev` link this crate; the Node, Bun, and Deno
//! servers run the same code compiled to WebAssembly by `ruvyxa_image_wasm`.

pub mod codec;
pub mod decode;

use codec::{Pixels, WebpSettings, encode_webp, scaled_height};
use decode::{DecodeError, decode_within_pixel_budget};

/// Largest source, in pixels, a request may make a server decode.
pub const MAX_SOURCE_PIXELS: u64 = 50_000_000;

/// Why a requested width could not be produced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransformError {
    /// The source declares more than [`MAX_SOURCE_PIXELS`].
    TooLarge,
    /// The bytes are not an image this build decodes.
    Decode,
    /// The resize or the encode failed.
    Encode,
}

/// Answer one image request: decode, scale down to `width`, encode as WebP.
///
/// A source narrower than `width` keeps its own size, because enlarging it
/// costs bytes and adds no detail.
pub fn resize_to_webp(source: &[u8], width: u32, quality: u8) -> Result<Vec<u8>, TransformError> {
    // The budget is answered from the header, before any pixels exist: the
    // compressed size says nothing about the decoded one. The decoder checks it
    // again under its own limit, because a header is only a claim.
    let decoded =
        decode_within_pixel_budget(source, MAX_SOURCE_PIXELS).map_err(|error| match error {
            DecodeError::TooLarge { .. } => TransformError::TooLarge,
            _ => TransformError::Decode,
        })?;
    // Borrows the decoded buffer, so a request for the source's own width
    // reaches the encoder without a pixel copy.
    let pixels = Pixels::from_decoded(&decoded);
    let target = width.min(decoded.width).max(1);
    let settings = WebpSettings {
        quality,
        lossless: false,
        // On the request path latency is what a visitor feels; the build has a
        // cache to repay a slower, smaller encode and this does not.
        effort: 2,
    };
    if target == decoded.width {
        encode_webp(&pixels, settings)
    } else {
        pixels
            .resize(target, scaled_height(decoded.width, decoded.height, target))
            .and_then(|resized| encode_webp(&resized, settings))
    }
    .map_err(|_| TransformError::Encode)
}

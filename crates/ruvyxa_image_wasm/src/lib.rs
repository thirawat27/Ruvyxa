//! `ruvyxa_image` as a WebAssembly module, for the Node, Bun, and Deno servers.
//!
//! The module imports nothing, so a host only has to instantiate it. Built by
//! `scripts/build-image-wasm.mjs` into `packages/ruvyxa/runtime/image-codec.wasm`.
//! Every other target compiles this crate to nothing.
#![cfg(target_arch = "wasm32")]

mod libc;

use std::cell::RefCell;

use ruvyxa_image::{TransformError, resize_to_webp};

thread_local! {
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Reserve `len` bytes for the host to write a source image into.
#[unsafe(no_mangle)]
pub extern "C" fn image_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

/// Transform the image at `source`, taking ownership of that buffer.
///
/// Returns 0 when [`image_result`] holds a WebP, 1 when the source has too many
/// pixels, 2 when it cannot be decoded, and 3 when encoding failed.
///
/// # Safety
///
/// `source` must come from [`image_alloc`] called with the same `len`, and must
/// not be used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn image_transform(
    source: *mut u8,
    len: usize,
    width: u32,
    quality: u32,
) -> u32 {
    // SAFETY: the caller hands back exactly what `image_alloc` returned.
    let source = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(source, len)) };
    let quality = u8::try_from(quality).unwrap_or(u8::MAX);
    match resize_to_webp(&source, width, quality) {
        Ok(encoded) => {
            RESULT.with_borrow_mut(|result| *result = encoded);
            0
        }
        Err(TransformError::TooLarge) => 1,
        Err(TransformError::Decode) => 2,
        Err(TransformError::Encode) => 3,
    }
}

/// Where the last successful transform's bytes start.
#[unsafe(no_mangle)]
pub extern "C" fn image_result() -> *const u8 {
    RESULT.with_borrow(|result| result.as_ptr())
}

/// How many bytes the last successful transform produced.
#[unsafe(no_mangle)]
pub extern "C" fn image_result_len() -> usize {
    RESULT.with_borrow(Vec::len)
}

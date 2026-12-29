The C headers libwebp includes, reduced to what it uses. `wasm32-unknown-unknown` ships no C library;
`../src/libc.rs` defines the functions declared here that Rust's runtime does not already provide.
`scripts/build-image-wasm.mjs` puts this directory on clang's include path.

//! The C library functions libwebp calls, which `wasm32-unknown-unknown` lacks.
//!
//! Declared for the C compiler by the headers in `../libc`. The memory and math
//! functions come from Rust's own runtime.

use std::alloc::{Layout, alloc, alloc_zeroed, dealloc};
use std::ptr::null_mut;

/// Bytes kept ahead of each block to remember its size, which `free` is not
/// told. Also the alignment, so what follows stays aligned for any type.
const HEADER: usize = 16;

fn block(size: usize) -> Option<Layout> {
    Layout::from_size_align(size.checked_add(HEADER)?, HEADER).ok()
}

/// # Safety
///
/// `block` must be null or a fresh allocation of at least `HEADER` bytes.
unsafe fn with_header(block: *mut u8, size: usize) -> *mut u8 {
    if block.is_null() {
        return block;
    }
    // SAFETY: the allocation starts with an aligned header, by the contract.
    unsafe {
        block.cast::<usize>().write(size);
        block.add(HEADER)
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn malloc(size: usize) -> *mut u8 {
    let Some(layout) = block(size) else {
        return null_mut();
    };
    // SAFETY: the layout is never empty, because it includes the header.
    unsafe { with_header(alloc(layout), size) }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn calloc(count: usize, size: usize) -> *mut u8 {
    let Some((size, layout)) = count
        .checked_mul(size)
        .and_then(|size| Some((size, block(size)?)))
    else {
        return null_mut();
    };
    // SAFETY: as in `malloc`.
    unsafe { with_header(alloc_zeroed(layout), size) }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn free(pointer: *mut u8) {
    if pointer.is_null() {
        return;
    }
    // SAFETY: every pointer C frees came from `malloc` or `calloc` above, so a
    // header holding its size precedes it.
    unsafe {
        let start = pointer.sub(HEADER);
        let size = start.cast::<usize>().read();
        dealloc(
            start,
            Layout::from_size_align_unchecked(size + HEADER, HEADER),
        );
    }
}

type Compare = unsafe extern "C" fn(*const u8, *const u8) -> i32;

#[unsafe(no_mangle)]
unsafe extern "C" fn qsort(base: *mut u8, count: usize, size: usize, compare: Compare) {
    if count < 2 || size == 0 {
        return;
    }
    // SAFETY: C passes `count` initialized elements of `size` bytes, and a
    // comparison function that reads two of them.
    unsafe {
        let elements = std::slice::from_raw_parts_mut(base, count * size);
        let copy = elements.to_vec();
        let mut order: Vec<&[u8]> = copy.chunks_exact(size).collect();
        order.sort_by(|left, right| compare(left.as_ptr(), right.as_ptr()).cmp(&0));
        for (slot, element) in elements.chunks_exact_mut(size).zip(order) {
            slot.copy_from_slice(element);
        }
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn bsearch(
    key: *const u8,
    base: *const u8,
    count: usize,
    size: usize,
    compare: Compare,
) -> *const u8 {
    let (mut low, mut high) = (0, count);
    while low < high {
        let middle = low + (high - low) / 2;
        // SAFETY: `middle` is below `count`, the number of elements at `base`.
        let element = unsafe { base.add(middle * size) };
        // SAFETY: both pointers name what the comparison function expects.
        match unsafe { compare(key, element) } {
            0 => return element,
            order if order < 0 => high = middle,
            _ => low = middle + 1,
        }
    }
    std::ptr::null()
}

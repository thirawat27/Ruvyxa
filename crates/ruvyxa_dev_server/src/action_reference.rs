//! The id a page calls its server action by.

pub fn action_reference_id(route_id: &str, source: &str) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in route_id
        .as_bytes()
        .iter()
        .copied()
        .chain(std::iter::once(0))
        .chain(source.as_bytes().iter().copied())
    {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("a_{hash:016x}")
}

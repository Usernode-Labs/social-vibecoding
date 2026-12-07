//! The Wasm module around an app's bytecode, written by the runner.
//!
//! The engine's `compile-src` gives the app's QuickJS bytecode and nothing
//! else. A module that runs it imports the engine under the engine's own
//! namespace (`javy-default-plugin-v4`, or `usernode-intl-plugin-v1` for the
//! engine with `Intl`) and hands the bytecode to its `invoke`. This writes
//! that module exactly as `javy build -C dynamic=y -C source=omitted` (Javy
//! 9.1.0) does, without the `producers` section Javy adds:
//!
//! - types `[]->[]`, `[i32 x4]->[i32]`, `[i32 x5]->[]`;
//! - imports from the namespace: `cabi_realloc` (type 1), `invoke` (type 2),
//!   `memory` (a memory, minimum 0);
//! - one function of type 0, exported as `_start`, with one `i32` local:
//!   it allocates room for the bytecode in the engine's memory, copies the
//!   bytecode there from a passive data segment and invokes it;
//! - a data count section of 1, and the passive data segment.
//!
//! Every number is written as the shortest LEB128, as Javy's encoder writes
//! it. A change here changes the modules a runner makes: bump
//! `bundle::MAKE_VERSION`.

/// An unsigned LEB128.
fn uleb(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

/// A signed LEB128 (an `i32.const`'s operand).
fn sleb(out: &mut Vec<u8>, mut v: i64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        let done = (v == 0 && b & 0x40 == 0) || (v == -1 && b & 0x40 != 0);
        if done {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

fn name(out: &mut Vec<u8>, s: &str) {
    uleb(out, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

fn section(out: &mut Vec<u8>, id: u8, payload: &[u8]) {
    out.push(id);
    uleb(out, payload.len() as u64);
    out.extend_from_slice(payload);
}

const I32: u8 = 0x7f;
const I32_CONST: u8 = 0x41;
const CALL: u8 = 0x10;

/// The module that runs `bytecode` on the engine whose import namespace is
/// `namespace`. None when the bytecode is too long for one `i32`.
pub fn wrap(namespace: &str, bytecode: &[u8]) -> Option<Vec<u8>> {
    let len = i32::try_from(bytecode.len()).ok()? as i64;
    let mut out = b"\0asm\x01\0\0\0".to_vec();

    // Types.
    let mut p = vec![3];
    p.extend_from_slice(&[0x60, 0, 0]);
    p.extend_from_slice(&[0x60, 4, I32, I32, I32, I32, 1, I32]);
    p.extend_from_slice(&[0x60, 5, I32, I32, I32, I32, I32, 0]);
    section(&mut out, 1, &p);

    // Imports.
    let mut p = vec![3];
    name(&mut p, namespace);
    name(&mut p, "cabi_realloc");
    p.extend_from_slice(&[0x00, 1]);
    name(&mut p, namespace);
    name(&mut p, "invoke");
    p.extend_from_slice(&[0x00, 2]);
    name(&mut p, namespace);
    name(&mut p, "memory");
    p.extend_from_slice(&[0x02, 0x00, 0]);
    section(&mut out, 2, &p);

    // One function, of type 0.
    section(&mut out, 3, &[1, 0]);

    // `_start`: function 2 (after the two imported ones).
    let mut p = vec![1];
    name(&mut p, "_start");
    p.extend_from_slice(&[0x00, 2]);
    section(&mut out, 7, &p);

    // Data count.
    section(&mut out, 12, &[1]);

    // Code.
    let mut body = vec![1, 1, I32];
    let konst = |b: &mut Vec<u8>, v: i64| {
        b.push(I32_CONST);
        sleb(b, v);
    };
    // cabi_realloc(0, 0, 1, len) -> ptr, kept in local 0
    konst(&mut body, 0);
    konst(&mut body, 0);
    konst(&mut body, 1);
    konst(&mut body, len);
    body.extend_from_slice(&[CALL, 0, 0x22, 0]);
    // memory.init 0 0 (ptr, 0, len)
    konst(&mut body, 0);
    konst(&mut body, len);
    body.extend_from_slice(&[0xfc, 0x08, 0, 0]);
    // invoke(ptr, len, 0, 0, 0)
    body.extend_from_slice(&[0x20, 0]);
    konst(&mut body, len);
    konst(&mut body, 0);
    konst(&mut body, 0);
    konst(&mut body, 0);
    body.extend_from_slice(&[CALL, 1, 0x0b]);
    let mut p = vec![1];
    uleb(&mut p, body.len() as u64);
    p.extend_from_slice(&body);
    section(&mut out, 10, &p);

    // Data: one passive segment.
    let mut p = vec![1, 0x01];
    uleb(&mut p, bytecode.len() as u64);
    p.extend_from_slice(bytecode);
    section(&mut out, 11, &p);
    Some(out)
}

/// The data segment of a module `wrap` wrote (or Javy did): its bytecode.
#[cfg(test)]
pub fn bytecode_of(wasm: &[u8]) -> Option<Vec<u8>> {
    let mut i = 8;
    while i < wasm.len() {
        let id = wasm[i];
        i += 1;
        let (size, n) = read_uleb(&wasm[i..])?;
        i += n;
        if id == 11 {
            let s = &wasm[i..i + size as usize];
            // count 1, passive, length, bytes
            let (len, n) = read_uleb(&s[2..])?;
            return Some(s[2 + n..2 + n + len as usize].to_vec());
        }
        i += size as usize;
    }
    None
}

#[cfg(test)]
fn read_uleb(b: &[u8]) -> Option<(u64, usize)> {
    let (mut v, mut shift) = (0u64, 0);
    for (i, x) in b.iter().enumerate() {
        v |= ((x & 0x7f) as u64) << shift;
        if x & 0x80 == 0 {
            return Some((v, i + 1));
        }
        shift += 7;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    /// `console.log("hi");` as `javy build -C dynamic=y -C source=omitted`
    /// (Javy 9.1.0) built it against each engine on 7 Dec 2026, without its
    /// `producers` section.
    const JAVY_BASE: &str = "0061736d0100000001140360000060047f7f7f7f017f60057f7f7f7f7f00026803166a6176792d64656661756c742d706c7567696e2d76340c636162695f7265616c6c6f630001166a6176792d64656661756c742d706c7567696e2d763406696e766f6b650002166a6176792d64656661756c742d706c7567696e2d7634066d656d6f727902000003020100070a01065f737461727400020c01010a29012701017f41004100410141de0010002200410041de00fc080000200041de0041004100410010010b0b6101015e1a13efd64104011866756e6374696f6e2e6d6a73010e636f6e736f6c6501066c6f67010468690de40300000000000c200a01a80100000003000000190008f0022938f300000041f400000004f50000002401000e062fe403010102480e00";
    const JAVY_INTL: &str = "0061736d0100000001140360000060047f7f7f7f017f60057f7f7f7f7f00026b0317757365726e6f64652d696e746c2d706c7567696e2d76310c636162695f7265616c6c6f63000117757365726e6f64652d696e746c2d706c7567696e2d763106696e766f6b65000217757365726e6f64652d696e746c2d706c7567696e2d7631066d656d6f727902000003020100070a01065f737461727400020c01010a29012701017f41004100410141de0010002200410041de00fc080000200041de0041004100410010010b0b6101015e1a13efd64104011866756e6374696f6e2e6d6a73010e636f6e736f6c6501066c6f67010468690de40300000000000c200a01a80100000003000000190008f0022938f300000041f400000004f50000002401000e062fe403010102480e00";

    #[test]
    fn the_wrapper_is_javys_byte_for_byte() {
        for (ns, javy) in [("javy-default-plugin-v4", JAVY_BASE), ("usernode-intl-plugin-v1", JAVY_INTL)] {
            let javy = hex(javy);
            let bytecode = bytecode_of(&javy).unwrap();
            assert_eq!(bytecode.len(), 94);
            assert_eq!(wrap(ns, &bytecode).unwrap(), javy, "{ns}");
        }
    }

    #[test]
    fn long_bytecode_takes_longer_numbers() {
        // 154,700 bytes: `i32.const` takes three bytes (cc b8 09), as Javy writes it.
        let b = vec![7u8; 154_700];
        let w = wrap("javy-default-plugin-v4", &b).unwrap();
        let at = w.windows(4).position(|x| x == [0x41, 0xcc, 0xb8, 0x09]).unwrap();
        assert!(at > 0);
        assert_eq!(bytecode_of(&w).unwrap(), b);
        for v in [0i64, 63, 64, 94, 127, 128, 8191, 8192, 154_700, i32::MAX as i64] {
            let mut out = vec![];
            sleb(&mut out, v);
            // Decoded back.
            let (mut x, mut shift) = (0i64, 0);
            for byte in &out {
                x |= ((byte & 0x7f) as i64) << shift;
                shift += 7;
            }
            if out.last().unwrap() & 0x40 != 0 {
                x |= -1i64 << shift;
            }
            assert_eq!(x, v);
        }
    }
}

//! `__rows(rows, names, kinds)`: node-pg's row objects, built in compiled code.
//!
//! The data service sends a result's rows as arrays of JSON values; the guest
//! turned each into an object in JavaScript, one property at a time, which
//! the interpreter made the largest per-row cost (about 7.3 µs a row against
//! Node's 1.6 on the test VM, 2 Dec 2026; 2.0 µs built here). Here each
//! column's name becomes an atom once per result and every row is one
//! object with its properties defined in column order, so the objects are
//! the ones the guest's loop made: same keys, same order, a later column of
//! the same name replacing an earlier one's value in place.
//!
//! `kinds[i]` says what to do with column i's values:
//! - [`AS_IS`]: the JSON value as it is;
//! - [`DATE`]: a number becomes a `Date` of those epoch milliseconds (the
//!   data service sends timestamps so), anything else stays as it is;
//! - [`LATER`]: left as it is, for the guest to convert afterwards (custom
//!   parsers, dates, bytes, floats sent as text, arrays).
//!
//! The guest keeps its own loop for what this does not cover (array rows, a
//! column named `__proto__`, a plugin without `__rows`).

use javy_plugin_api::javy::quickjs::{self, Array, Ctx, Exception, Value, qjs};

pub const AS_IS: i32 = 0;
pub const DATE: i32 = 1;
pub const LATER: i32 = 2;

/// The columns' names as atoms, freed when dropped.
struct Atoms {
    ctx: *mut qjs::JSContext,
    list: Vec<qjs::JSAtom>,
}

impl Drop for Atoms {
    fn drop(&mut self) {
        for &a in &self.list {
            // SAFETY: each atom was made by JS_ValueToAtom in this context, which is still alive.
            unsafe { qjs::JS_FreeAtom(self.ctx, a) };
        }
    }
}

pub fn native_rows<'js>(
    ctx: Ctx<'js>,
    rows: Array<'js>,
    names: Array<'js>,
    kinds: Array<'js>,
) -> quickjs::Result<Array<'js>> {
    let n = names.len();
    if kinds.len() != n {
        return Err(Exception::throw_type(&ctx, "__rows: names and kinds differ in length"));
    }
    let c = ctx.as_raw().as_ptr();
    let mut kind = Vec::with_capacity(n);
    let mut atoms = Atoms { ctx: c, list: Vec::with_capacity(n) };
    for i in 0..n {
        let k: i32 = kinds.get(i)?;
        if !(AS_IS..=LATER).contains(&k) {
            return Err(Exception::throw_type(&ctx, "__rows: unknown kind"));
        }
        kind.push(k);
        let name: Value = names.get(i)?;
        if !name.is_string() {
            return Err(Exception::throw_type(&ctx, "__rows: a column name is not a string"));
        }
        // SAFETY: `name` is a live value of this context; the atom is freed by `atoms`.
        let a = unsafe { qjs::JS_ValueToAtom(c, name.as_raw()) };
        if a == 0 {
            return Err(quickjs::Error::Exception);
        }
        atoms.list.push(a);
    }

    let out = Array::new(ctx.clone())?;
    for r in 0..rows.len() {
        let row: Value = rows.get(r)?;
        if !row.is_array() {
            return Err(Exception::throw_type(&ctx, "__rows: a row is not an array"));
        }
        // SAFETY (this block): every value below belongs to this context. Each
        // JS_Define* call takes the reference of the value it is given, also
        // when it fails, so a value is either defined or already freed; `obj`
        // is freed here only when it was not handed to `out`.
        unsafe {
            let obj = qjs::JS_NewObject(c);
            if qjs::JS_IsException(obj) {
                return Err(quickjs::Error::Exception);
            }
            for i in 0..n {
                let mut v = qjs::JS_GetPropertyUint32(c, row.as_raw(), i as u32);
                if !qjs::JS_IsException(v) && kind[i] == DATE {
                    v = to_date(&ctx, v);
                }
                if qjs::JS_IsException(v) {
                    qjs::JS_FreeValue(c, obj);
                    return Err(quickjs::Error::Exception);
                }
                if qjs::JS_DefinePropertyValue(c, obj, atoms.list[i], v, qjs::JS_PROP_C_W_E as i32) < 0 {
                    qjs::JS_FreeValue(c, obj);
                    return Err(quickjs::Error::Exception);
                }
            }
            if qjs::JS_DefinePropertyValueUint32(c, out.as_raw(), r as u32, obj, qjs::JS_PROP_C_W_E as i32) < 0 {
                return Err(quickjs::Error::Exception);
            }
        }
    }
    Ok(out)
}

/// A number becomes a `Date` of those epoch milliseconds; anything else is
/// handed back as it is. Takes `v`'s reference and returns one (or an
/// exception).
///
/// # Safety
/// `v` must be a live value of `ctx` whose reference the caller hands over.
unsafe fn to_date(ctx: &Ctx<'_>, v: qjs::JSValue) -> qjs::JSValue {
    // SAFETY: the caller hands over `v`'s reference; `val` owns it from here.
    let val = unsafe { Value::from_raw(ctx.clone(), v) };
    match val.as_number() {
        // `val` is dropped at the end of this arm, freeing the number.
        // SAFETY: the context is alive; JS_NewDate returns a new reference or an exception.
        Some(ms) => unsafe { qjs::JS_NewDate(ctx.as_raw().as_ptr(), ms) },
        None => {
            // The reference goes back to the caller: `val` must not free it.
            let raw = val.as_raw();
            std::mem::forget(val);
            raw
        }
    }
}

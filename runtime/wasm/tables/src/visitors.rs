//! What a visitor gets instead of people. A table every member reads is
//! open to whoever can open the app (src/framework2/sharing.js,
//! `openToVisitors`): a guest or a signed-in person outside the project gets
//! its rows when their pass says the app is shared with them (`visitor`), but
//! not whose they are: `owner_id` and every `user` column hold a stand-in.
//! The database opens it only to a read this service marks too (data.rs
//! `visitor`, dsvc/src/fw.rs).
//!
//! A stand-in is a positive whole number within JSON's exact range, always
//! the same one for a person in one app, and another in every other app. So
//! an app that groups its rows by who added them still counts right. It is
//! the person's id under a keyed permutation: no two people share one, it
//! leads back to nobody without the key, and a filter by one still works,
//! because this service can turn it back. The key comes from the runners'
//! token, which every replica holds; a new token gives new stand-ins, and
//! nothing keeps the old ones.
//!
//! The permutation is a Feistel network over 52 bits, HMAC-SHA256 its round
//! function, ten rounds (as many as the standard format-preserving FF1).
//!
//! A visitor cannot sort or compare by a person: the order of real ids says
//! who came to Homeroom first, and a range finds an id by halving.

use crate::decl::ColType;
use crate::query::{Call, Filter, FilterValue, Op};
use crate::reply::ApiError;
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use std::cell::RefCell;
use std::collections::HashMap;
use wasm_common::pass::Role;

const HALF: u32 = 26;
const MASK: u64 = (1 << HALF) - 1;
/// Ids and stand-ins are from 1 to this.
const MAX: i64 = (1 << (2 * HALF)) - 1;
const ROUNDS: u8 = 10;

/// Whether somebody with this role is outside the project.
pub fn is_visitor(role: Role) -> bool {
    matches!(role, Role::Guest | Role::SignedIn)
}

/// Makes each app's stand-ins.
pub struct Maker(hmac::Key);

impl Maker {
    /// `secret` is the runners' token. Without one (a test) the stand-ins
    /// last as long as this process.
    pub fn new(secret: Option<&str>) -> Self {
        let mut random = [0u8; 32];
        let secret = match secret {
            Some(s) => s.as_bytes(),
            None => {
                SystemRandom::new().fill(&mut random).expect("the system's random numbers");
                &random[..]
            }
        };
        Maker(hmac::Key::new(hmac::HMAC_SHA256, secret))
    }

    pub fn for_app(&self, app: u64) -> StandIns {
        let key = hmac::sign(&self.0, format!("homeroom visitors 1 app {app}").as_bytes());
        StandIns { key: hmac::Key::new(hmac::HMAC_SHA256, key.as_ref()), made: RefCell::new(HashMap::new()) }
    }
}

/// One app's stand-ins, for one request.
pub struct StandIns {
    key: hmac::Key,
    made: RefCell<HashMap<i64, i64>>,
}

impl StandIns {
    fn round(&self, n: u8, half: u64) -> u64 {
        let tag = hmac::sign(&self.key, &[&[n][..], &(half as u32).to_be_bytes()].concat());
        let b = tag.as_ref();
        u64::from(u32::from_be_bytes([b[0], b[1], b[2], b[3]])) & MASK
    }

    fn forward(&self, x: u64) -> u64 {
        let (mut l, mut r) = (x >> HALF, x & MASK);
        for n in 0..ROUNDS {
            (l, r) = (r, l ^ self.round(n, r));
        }
        (l << HALF) | r
    }

    fn back(&self, x: u64) -> u64 {
        let (mut l, mut r) = (x >> HALF, x & MASK);
        for n in (0..ROUNDS).rev() {
            (l, r) = (r ^ self.round(n, l), l);
        }
        (l << HALF) | r
    }

    /// The stand-in for a person's id; None for a number that is nobody's id.
    pub fn of(&self, id: i64) -> Option<i64> {
        if !(1..=MAX).contains(&id) {
            return None;
        }
        Some(*self.made.borrow_mut().entry(id).or_insert_with(|| {
            // 0 is no id: what lands on it goes round once more.
            let once = self.forward(id as u64);
            (if once == 0 { self.forward(0) } else { once }) as i64
        }))
    }

    /// Whose stand-in this is; None for a number that cannot be one.
    fn person(&self, stand_in: i64) -> Option<i64> {
        if !(1..=MAX).contains(&stand_in) {
            return None;
        }
        let once = self.back(stand_in as u64);
        Some((if once == 0 { self.back(0) } else { once }) as i64)
    }

    /// A filter's value for a person: a stand-in as the id it stands for.
    /// Any other number is somebody's stand-in too, or nobody's, so a real
    /// id finds that person's rows no more than a guess would.
    fn meant(&self, v: &str) -> String {
        v.parse().ok().and_then(|n| self.person(n)).unwrap_or(0).to_string()
    }

    /// The visitor's call, with its stand-ins turned back.
    pub fn read(&self, call: &mut Call) -> Result<(), ApiError> {
        match call {
            Call::List { q } => {
                if let Some(k) = q.order.keys.iter().find(|k| k.ty == ColType::User) {
                    return Err(kept(&k.col, "sorted on"));
                }
                self.filters(&mut q.filters)
            }
            Call::Count { filters, .. } => self.filters(filters),
            _ => Ok(()),
        }
    }

    fn filters(&self, filters: &mut [Filter]) -> Result<(), ApiError> {
        for f in filters.iter_mut().filter(|f| f.ty == ColType::User) {
            match (f.op, &mut f.value) {
                (Op::Lt | Op::Lte | Op::Gt | Op::Gte, _) => return Err(kept(&f.col, "compared")),
                (_, FilterValue::One(v)) => *v = self.meant(v),
                (_, FilterValue::Many(vs)) => vs.iter_mut().for_each(|v| *v = self.meant(v)),
                (_, FilterValue::IsNull(_)) => {}
            }
        }
        Ok(())
    }
}

fn kept(col: &str, done: &str) -> ApiError {
    ApiError::bad_request(format!("{col} cannot be {done} by somebody outside the project: who people are is kept from them"), Some(col))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decl::tests::sample;
    use crate::query::{self, Target};
    use hyper::Method;
    use std::collections::HashSet;

    fn app(n: u64) -> StandIns {
        Maker::new(Some("a secret")).for_app(n)
    }

    #[test]
    fn a_stand_in_is_one_persons_and_turns_back() {
        let s = app(7);
        let mut seen = HashSet::new();
        for id in (1..5_000).chain([MAX - 1, MAX]) {
            let x = s.of(id).unwrap();
            assert!((1..=MAX).contains(&x) && MAX < crate::values::MAX_SAFE, "{id} → {x}");
            assert!(seen.insert(x), "{id} shares its stand-in");
            assert_eq!(s.person(x), Some(id));
        }
        assert!((1..5_000).filter(|id| s.of(*id) == Some(*id)).count() < 2, "nothing of the id is left");
        for nobody in [0, -1, MAX + 1, i64::MIN, i64::MAX] {
            assert_eq!((s.of(nobody), s.person(nobody)), (None, None));
        }
    }

    #[test]
    fn it_is_the_same_everywhere_for_one_app_and_another_in_the_next() {
        assert_eq!(app(7).of(42), Maker::new(Some("a secret")).for_app(7).of(42));
        assert_ne!(app(7).of(42), app(8).of(42));
        assert_ne!(app(7).of(42), Maker::new(Some("another")).for_app(7).of(42));
        assert_ne!(Maker::new(None).for_app(7).of(42), Maker::new(None).for_app(7).of(42));
    }

    fn call(s: &StandIns, q: &str) -> Result<Call, String> {
        let t = &sample().tables["items"];
        let mut c = query::parse(&Method::GET, t, &Target::Table, q, b"").unwrap();
        s.read(&mut c).map(|_| c).map_err(|e| format!("{} {}", e.status, e.message))
    }

    #[test]
    fn a_filter_by_a_stand_in_means_the_person() {
        let s = app(7);
        let x = s.of(42).unwrap();
        let values = |q: String| match call(&s, &q).unwrap() {
            Call::List { q } => q.filters.into_iter().map(|f| f.value).collect::<Vec<_>>(),
            other => panic!("{other:?}"),
        };
        assert_eq!(values(format!("where=who.eq.{x}&where=owner_id.ne.{x}")), vec![FilterValue::One("42".into()); 2]);
        assert_eq!(values(format!("where=who.in.[{x}]&where=who.null.true")), vec![FilterValue::Many(vec!["42".into()]), FilterValue::IsNull(true)]);
        assert_ne!(values("where=who.eq.42".into()), vec![FilterValue::One("42".into())], "a real id is not one");
        assert_eq!(values("where=who.eq.-42".into()), vec![FilterValue::One("0".into())]);
        assert_eq!(values("where=size.eq.2".into()), vec![FilterValue::One("2".into())], "other columns are as they were");
    }

    #[test]
    fn people_are_neither_sorted_on_nor_compared() {
        let s = app(7);
        for q in ["order=owner_id", "order=-title,who", "where=who.gt.5", "where=owner_id.lte.5"] {
            let e = call(&s, q).unwrap_err();
            assert!(e.starts_with("400 ") && e.ends_with("who people are is kept from them"), "{q}: {e}");
        }
        assert!(call(&s, "order=-due,title&where=rank.gt.5").is_ok());
    }
}

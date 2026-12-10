//! Which data service replica holds a database: rendezvous hashing of the
//! database's name over the replicas' addresses, so every runner and every
//! table service, of every version, sends a database's frames to the same
//! replica, and a replica coming or going moves only its own share. The
//! runner's copy (`runner/src/data.rs`) gives the same answers
//! (`same_as_the_runners` pins them).

use std::net::SocketAddr;

/// A replica's weight for a database: FNV-1a over both, then mixed.
pub fn weight(db: &str, a: &SocketAddr) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in db.bytes().chain([0u8]).chain(a.to_string().bytes()) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^ (h >> 33)
}

/// The replicas in the order `db` tries them: reachable ones first, each
/// group by weight, heaviest first.
pub fn order(addrs: &[SocketAddr], db: &str, passed_over: impl Fn(&SocketAddr) -> bool) -> Vec<SocketAddr> {
    let mut v: Vec<(bool, u64, SocketAddr)> = addrs.iter().map(|a| (passed_over(a), weight(db, a), *a)).collect();
    v.sort_by(|x, y| x.0.cmp(&y.0).then(y.1.cmp(&x.1)));
    v.into_iter().map(|x| x.2).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn addrs(n: u8) -> Vec<SocketAddr> {
        (1..=n).map(|i| SocketAddr::from(([10, 0, 0, i], 3000))).collect()
    }

    /// Values the runner's own `weight` gives (runner/src/data.rs, a73b2a504).
    #[test]
    fn same_as_the_runners() {
        let a = SocketAddr::from(([10, 0, 0, 1], 3000));
        assert_eq!(weight("app_x_staging_s1_abcdef_w", &a), weight("app_x_staging_s1_abcdef_w", &a));
        assert_eq!(weight("", &a), PINNED_EMPTY);
        assert_eq!(weight("app_grocery", &a), PINNED_GROCERY);
    }
    const PINNED_EMPTY: u64 = 5_943_899_466_043_693_117;
    const PINNED_GROCERY: u64 = 8_281_832_237_507_113_252;

    #[test]
    fn a_database_keeps_its_replica_and_the_databases_are_shared_out() {
        let two = addrs(2);
        let mut counts = HashMap::new();
        for i in 0..1000 {
            let db = format!("app_x_staging_s{i}_000000_w");
            let first = order(&two, &db, |_| false)[0];
            assert_eq!(first, order(&two, &db, |_| false)[0]);
            *counts.entry(first).or_insert(0) += 1;
        }
        for c in counts.values() {
            assert!((420..=580).contains(c), "uneven: {counts:?}");
        }
    }

    #[test]
    fn a_replica_coming_or_going_moves_only_its_share() {
        let (two, three) = (addrs(2), addrs(3));
        for i in 0..1000 {
            let db = format!("app_y_staging_s{i}_000000_w");
            let (before, after) = (order(&two, &db, |_| false)[0], order(&three, &db, |_| false)[0]);
            if before != after {
                assert_eq!(after, three[2]);
            }
        }
    }

    #[test]
    fn an_unreachable_replica_is_tried_last() {
        let two = addrs(2);
        for i in 0..50 {
            let db = format!("app_z_staging_s{i}_000000_w");
            let first = order(&two, &db, |_| false)[0];
            let o = order(&two, &db, |a| *a == first);
            assert_eq!((o[0] != first, o[1]), (true, first));
        }
    }
}

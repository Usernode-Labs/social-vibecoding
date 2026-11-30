//! The runner on no more CPUs at once than its quota.
//!
//! A runner's container has a CPU quota (its limit, `cpu.max`), and a Kata
//! microVM gives it one vCPU more than that. With the quota spread over more
//! CPUs than it covers, an app whose long requests ran in its slow lane on
//! the spare vCPU used the quota up, and the kernel then throttled every
//! process in the container, a quiet app's included: priorities do not count
//! against a quota (measured on the cluster, 30 Nov 2026: a quiet app's p99
//! went from 19 to 407 ms beside four loops). On as many CPUs as the quota
//! covers, the quota is never the limit and the kernel's priorities decide
//! who waits: the same test left the quiet app's p99 at 16 ms. The runner
//! also stopped paying for its processes waking each other across vCPUs
//! (about 0.8 ms of the VM's CPU per list read, measured the same day).
//!
//! The runner sets this for itself before it starts any thread or process,
//! so every app process inherits it. `WASM_CPUS` overrides: a number of
//! CPUs, or 0 for no limit.

/// How many CPUs a `cpu.max` line ("quota period", or "max period") covers:
/// the quota rounded up, or None when there is no quota.
pub fn from_cpu_max(line: &str) -> Option<usize> {
    let mut it = line.split_whitespace();
    let quota = it.next()?;
    let period: u64 = it.next()?.parse().ok()?;
    if quota == "max" || period == 0 {
        return None;
    }
    let quota: u64 = quota.parse().ok()?;
    Some(quota.div_ceil(period).max(1) as usize)
}

/// The CPUs the runner keeps to: `wanted` of those it may run on, lowest first.
pub fn choose(allowed: &[usize], wanted: usize) -> Vec<usize> {
    allowed.iter().copied().take(wanted.max(1)).collect()
}

/// Keeps this process (and what it starts) to its quota's CPUs; what it did, for the log.
pub fn limit(setting: Option<usize>) -> Option<Vec<usize>> {
    #[cfg(target_os = "linux")]
    {
        let wanted = match setting {
            Some(0) => return None,
            Some(n) => n,
            None => {
                let line = std::fs::read_to_string("/sys/fs/cgroup/cpu.max").ok()?;
                from_cpu_max(&line)?
            }
        };
        unsafe {
            let mut set: libc::cpu_set_t = std::mem::zeroed();
            if libc::sched_getaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &mut set) != 0 {
                return None;
            }
            let allowed: Vec<usize> = (0..libc::CPU_SETSIZE as usize).filter(|&c| libc::CPU_ISSET(c, &set)).collect();
            if allowed.len() <= wanted {
                return None;
            }
            let keep = choose(&allowed, wanted);
            let mut new: libc::cpu_set_t = std::mem::zeroed();
            for &c in &keep {
                libc::CPU_SET(c, &mut new);
            }
            if libc::sched_setaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &new) != 0 {
                return None;
            }
            Some(keep)
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = setting;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotas_in_cpus() {
        assert_eq!(from_cpu_max("100000 100000\n"), Some(1));
        assert_eq!(from_cpu_max("150000 100000"), Some(2));
        assert_eq!(from_cpu_max("50000 100000"), Some(1));
        assert_eq!(from_cpu_max("max 100000"), None);
        assert_eq!(from_cpu_max(""), None);
        assert_eq!(choose(&[0, 1, 2], 1), vec![0]);
        assert_eq!(choose(&[2, 5], 4), vec![2, 5]);
    }
}

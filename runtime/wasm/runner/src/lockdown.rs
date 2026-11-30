//! An app's process locked down (Linux), so that a way out of Wasm (a
//! Wasmtime bug) lands in a process that can reach nothing but its own app:
//!
//! - it ends when the runner does (its socket closes), and under memory
//!   pressure the kernel kills it, never the runner (oom_score_adj 1000);
//! - no other process may read its memory, and it may read no other's: every
//!   runner process is not dumpable, and its system calls leave out ptrace,
//!   process_vm_readv/writev and opening anything;
//! - its system calls are a short allowlist (seccomp, every thread): memory,
//!   time, futexes, signals for Wasm's traps, and reading and writing the
//!   descriptors it already has (its socket to the runner, stderr). No
//!   files, no sockets, no new processes or threads, no signals to others.
//!   Anything else kills it at once.
//!
//! It never holds a pass, a key or a database address: the runner keeps
//! those and answers its host calls (worker.rs). On other systems (a
//! developer's Mac) the process runs without the lockdown, and says so.

use anyhow::Result;

/// The runner itself: not dumpable, so an app's process cannot read it.
pub fn front() {
    #[cfg(target_os = "linux")]
    unsafe {
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
    }
}

/// An app's process, before it loads anything: tied to the runner, first to
/// go under memory pressure, not dumpable.
pub fn early(parent: u32) -> Result<()> {
    // It ends when its socket to the runner closes (worker.rs), which a
    // runner that dies closes too. Not PR_SET_PDEATHSIG: that fires when the
    // runner's *thread* that started it ends, and the runtime retires threads.
    #[cfg(target_os = "linux")]
    unsafe {
        if libc::getppid() as u32 != parent {
            std::process::exit(0);
        }
        if libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) != 0 {
            anyhow::bail!("PR_SET_DUMPABLE: {}", std::io::Error::last_os_error());
        }
        // Raising one's own score needs no privilege.
        let _ = std::fs::write("/proc/self/oom_score_adj", "1000");
    }
    #[cfg(not(target_os = "linux"))]
    let _ = parent;
    Ok(())
}

/// The allowlist, for every thread of the process. With `trap`, a refused
/// call names itself on stderr before the process exits (to find a missing
/// one while developing); otherwise the kernel kills the process.
pub fn seal(trap: bool) -> Result<()> {
    #[cfg(target_os = "linux")]
    linux::seal(trap)?;
    #[cfg(not(target_os = "linux"))]
    let _ = trap;
    Ok(())
}

/// Whether `seal` locks anything down on this system.
pub const ENFORCED: bool = cfg!(target_os = "linux");

/// CPU time the calling thread has used, in nanoseconds.
pub fn thread_cpu_ns() -> u64 {
    let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe {
        libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut t);
    }
    t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64
}

/// The calling thread runs only when nothing else wants the core (nice 19).
pub fn lower_this_thread() {
    #[cfg(target_os = "linux")]
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, libc::syscall(libc::SYS_gettid) as libc::id_t, 19);
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use anyhow::{bail, Result};
    use libc::{c_long, sock_filter, sock_fprog};

    // Classic BPF, as the kernel's seccomp reads it.
    const LD_W_ABS: u16 = 0x20; // BPF_LD | BPF_W | BPF_ABS
    const JEQ_K: u16 = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
    const JGE_K: u16 = 0x35; // BPF_JMP | BPF_JGE | BPF_K
    const RET_K: u16 = 0x06; // BPF_RET | BPF_K
    // struct seccomp_data: nr (u32), arch (u32), ...
    const OFF_NR: u32 = 0;
    const OFF_ARCH: u32 = 4;

    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xC000_003E; // AUDIT_ARCH_X86_64
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xC000_00B7; // AUDIT_ARCH_AARCH64

    /// What an app's process may still do once sealed.
    pub fn allowed() -> Vec<c_long> {
        use libc::*;
        let mut v = vec![
            // Its socket to the runner, stderr, and the epoll the runtime set up.
            SYS_read,
            SYS_write,
            SYS_readv,
            SYS_writev,
            SYS_recvfrom,
            SYS_sendto,
            SYS_recvmsg,
            SYS_sendmsg,
            SYS_close,
            SYS_epoll_pwait,
            SYS_epoll_ctl,
            // Memory, Wasm's included (instances, code made executable, guard pages).
            SYS_mmap,
            SYS_munmap,
            SYS_mprotect,
            SYS_madvise,
            SYS_mremap,
            SYS_brk,
            // A module's memory image (an anonymous file, never a path).
            SYS_memfd_create,
            SYS_ftruncate,
            SYS_fcntl,
            SYS_fstat,
            SYS_lseek,
            SYS_membarrier,
            // Threads already made: waiting, yielding, sleeping, time.
            SYS_futex,
            SYS_sched_yield,
            SYS_nanosleep,
            SYS_clock_nanosleep,
            SYS_clock_gettime,
            SYS_clock_getres,
            SYS_gettimeofday,
            SYS_restart_syscall,
            SYS_getrandom,
            SYS_getpid,
            SYS_gettid,
            // Signals: Wasm traps arrive as SIGSEGV/SIGILL and return from their handler.
            SYS_rt_sigaction,
            SYS_rt_sigprocmask,
            SYS_rt_sigreturn,
            SYS_sigaltstack,
            SYS_exit,
            SYS_exit_group,
        ];
        #[cfg(target_arch = "x86_64")]
        v.extend([SYS_epoll_wait, SYS_newfstatat, SYS_poll]);
        #[cfg(target_arch = "aarch64")]
        v.extend([SYS_newfstatat, SYS_ppoll]);
        v
    }

    fn stmt(code: u16, k: u32) -> sock_filter {
        sock_filter { code, jt: 0, jf: 0, k }
    }
    fn jump(code: u16, k: u32, jt: u8, jf: u8) -> sock_filter {
        sock_filter { code, jt, jf, k }
    }

    /// The filter: another architecture is refused, then each allowed number.
    pub fn program(deny: u32) -> Vec<sock_filter> {
        let mut p = vec![stmt(LD_W_ABS, OFF_ARCH), jump(JEQ_K, ARCH, 1, 0), stmt(RET_K, deny), stmt(LD_W_ABS, OFF_NR)];
        // x32 calls on x86_64 carry this bit: never theirs.
        #[cfg(target_arch = "x86_64")]
        p.extend([jump(JGE_K, 0x4000_0000, 0, 1), stmt(RET_K, deny)]);
        #[cfg(not(target_arch = "x86_64"))]
        let _ = JGE_K;
        for nr in allowed() {
            p.push(jump(JEQ_K, nr as u32, 0, 1));
            p.push(stmt(RET_K, libc::SECCOMP_RET_ALLOW));
        }
        p.push(stmt(RET_K, deny));
        p
    }

    extern "C" fn on_sigsys(_sig: libc::c_int, info: *mut libc::siginfo_t, _ctx: *mut libc::c_void) {
        // siginfo's _sigsys: the call's address (8 bytes at 16), then its number.
        // Only async-signal-safe work here: no allocation.
        let nr = unsafe { *((info as *const u8).add(24) as *const i32) };
        let mut digits = [0u8; 12];
        let mut i = digits.len();
        let mut n = nr.unsigned_abs();
        loop {
            i -= 1;
            digits[i] = b'0' + (n % 10) as u8;
            n /= 10;
            if n == 0 {
                break;
            }
        }
        let pre = b"wasm worker: refused system call ";
        unsafe {
            libc::write(2, pre.as_ptr().cast(), pre.len());
            libc::write(2, digits[i..].as_ptr().cast(), digits.len() - i);
            libc::write(2, b"\n".as_ptr().cast(), 1);
            libc::_exit(159);
        }
    }

    pub fn seal(trap: bool) -> Result<()> {
        let deny = if trap {
            unsafe {
                let mut sa: libc::sigaction = std::mem::zeroed();
                sa.sa_sigaction = on_sigsys as *const () as usize;
                sa.sa_flags = libc::SA_SIGINFO;
                libc::sigaction(libc::SIGSYS, &sa, std::ptr::null_mut());
            }
            libc::SECCOMP_RET_TRAP
        } else {
            libc::SECCOMP_RET_KILL_PROCESS
        };
        let mut prog = program(deny);
        let fprog = sock_fprog { len: prog.len() as u16, filter: prog.as_mut_ptr() };
        unsafe {
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                bail!("PR_SET_NO_NEW_PRIVS: {}", std::io::Error::last_os_error());
            }
            let r = libc::syscall(libc::SYS_seccomp, libc::SECCOMP_SET_MODE_FILTER, libc::SECCOMP_FILTER_FLAG_TSYNC, &fprog as *const sock_fprog);
            if r != 0 {
                bail!("seccomp: {} (thread {r})", std::io::Error::last_os_error());
            }
        }
        Ok(())
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;
    use std::process::Command;

    const ROLE: &str = "WASM_LOCKDOWN_TEST";

    /// Runs `test` again in a process of its own with `ROLE=what`; its exit status.
    fn in_child(test: &str, what: &str) -> std::process::ExitStatus {
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--test-threads=1", "--nocapture"])
            .env(ROLE, what)
            .output()
            .unwrap()
            .status
    }

    /// What a child does once sealed; it never returns.
    fn child(what: &str) -> ! {
        if what == "threads" {
            // A thread fully started before the seal (as worker.rs waits for)
            // keeps working after it: waiting, sleeping, being woken.
            let (ready, up) = std::sync::mpsc::channel::<()>();
            let (work, jobs) = std::sync::mpsc::channel::<u64>();
            let t = std::thread::Builder::new().name("named".into()).spawn(move || {
                let _ = ready.send(());
                let mut sum = 0;
                while let Ok(n) = jobs.recv() {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                    sum += n;
                }
                sum
            }).unwrap();
            up.recv().unwrap();
            seal(false).unwrap();
            for n in 1..=10 {
                work.send(n).unwrap();
            }
            drop(work);
            let ok = t.join().unwrap() == 55;
            unsafe { libc::_exit(if ok { 0 } else { 4 }) }
        }
        seal(false).unwrap();
        match what {
            "fine" => {
                // Memory, time, randomness and stderr stay.
                let v = vec![1u8; 4 << 20];
                let _ = std::time::SystemTime::now();
                let mut b = [0u8; 16];
                unsafe { libc::getrandom(b.as_mut_ptr() as *mut libc::c_void, 16, 0) };
                eprintln!("sealed, still working ({})", v.len() + b.len());
                unsafe { libc::_exit(0) }
            }
            "open" => {
                let _ = std::fs::File::open("/etc/hostname");
            }
            "socket" => unsafe {
                libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0);
            },
            "ptrace" => unsafe {
                libc::ptrace(libc::PTRACE_ATTACH, libc::getppid(), 0, 0);
            },
            "vm-read" => unsafe {
                let mut buf = [0u8; 8];
                let local = libc::iovec { iov_base: buf.as_mut_ptr() as *mut libc::c_void, iov_len: 8 };
                let remote = libc::iovec { iov_base: 0x1000 as *mut libc::c_void, iov_len: 8 };
                libc::process_vm_readv(libc::getppid(), &local, 1, &remote, 1, 0);
            },
            "spawn" => {
                let _ = std::thread::spawn(|| ());
            }
            _ => {}
        }
        unsafe { libc::_exit(3) }
    }

    #[test]
    fn sealed_processes() {
        if let Ok(what) = std::env::var(ROLE) {
            child(&what);
        }
        let me = "lockdown::tests::sealed_processes";
        assert_eq!(in_child(me, "fine").code(), Some(0), "allowed calls keep working");
        assert_eq!(in_child(me, "threads").code(), Some(0), "threads started before the seal keep working");
        for what in ["open", "socket", "ptrace", "vm-read", "spawn"] {
            assert_eq!(in_child(me, what).signal(), Some(libc::SIGSYS), "{what} kills the process");
        }
    }

    #[test]
    fn the_program_ends_by_refusing() {
        let p = linux::program(libc::SECCOMP_RET_KILL_PROCESS);
        assert_eq!(p.last().unwrap().k, libc::SECCOMP_RET_KILL_PROCESS);
        assert!(p.len() < 256, "every jump stays short");
        let allowed = linux::allowed();
        for forbidden in [libc::SYS_openat, libc::SYS_socket, libc::SYS_connect, libc::SYS_execve, libc::SYS_ptrace, libc::SYS_process_vm_readv, libc::SYS_clone, libc::SYS_clone3, libc::SYS_kill, libc::SYS_tgkill] {
            assert!(!allowed.contains(&forbidden), "{forbidden}");
        }
    }
}

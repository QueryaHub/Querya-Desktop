//! #2380: the Windows group-kill primitive — a Job Object with
//! `KILL_ON_JOB_CLOSE`.
//!
//! The unix half of the same promise lives in host.rs: the child spawns
//! in its own process group (setsid), so the sweep kill(-pgid) reaches
//! its grandchildren. Windows has no process groups — a JOB is the
//! group: `TerminateJobObject` kills every member, and closing the LAST
//! handle (`KILL_ON_JOB_CLOSE`) kills the rest. Neither an extension
//! crash nor an app quit orphans a grandchild.
//!
//! The spawn order is the structural half of the guarantee: a child is
//! created `CREATE_SUSPENDED`, assigned to the job, THEN resumed — a
//! suspended process cannot spawn a grandchild before the assignment, so
//! no member can escape the group.

use std::io;
use std::mem::size_of;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicLimitInformation,
    JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_BASIC_LIMIT_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, OpenThread, ResumeThread, PROCESS_QUERY_LIMITED_INFORMATION,
    THREAD_SUSPEND_RESUME,
};

/// One session's killable group: the child AND everything it spawns
/// (job membership is inherited by descendants at creation).
pub struct ChildJob(HANDLE);

// HANDLE is a raw pointer — neither Send nor Sync on its own. The job is
// shared (Arc) between the registry and the watchdog, and terminated from
// either; Win32 calls on one handle are thread-safe, and CloseHandle runs
// exactly once (the last Arc's Drop).
unsafe impl Send for ChildJob {}
unsafe impl Sync for ChildJob {}

impl ChildJob {
    /// A fresh job whose last-handle-close kills the group.
    pub fn create() -> io::Result<Self> {
        let job = unsafe { CreateJobObjectW(None, None) }
            .map_err(|e| io::Error::other(format!("CreateJobObjectW: {e}")))?;
        let limits = JOBOBJECT_BASIC_LIMIT_INFORMATION {
            LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            ..Default::default()
        };
        let basic = unsafe {
            SetInformationJobObject(
                job,
                JobObjectBasicLimitInformation,
                &limits as *const JOBOBJECT_BASIC_LIMIT_INFORMATION as *const _,
                size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32,
            )
        };
        if basic.is_ok() {
            return Ok(Self(job));
        }
        // The Server 2025 runner answers 0x80070057 (E_INVALIDARG) to the
        // basic-limit class although struct, size and flags match the SDK
        // verbatim; the extended class embeds the basic struct as its
        // first member — the same limit, the documented superset shape.
        // The error carries BOTH attempts until the root is pinned (the
        // ladder in the unit test below prints every suspect).
        let extended = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation: limits,
            ..Default::default()
        };
        match unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &extended as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } {
            Ok(()) => Ok(Self(job)),
            Err(e2) => {
                // A job that never got its KILL_ON_JOB_CLOSE limit must
                // still not leak its handle (security review).
                let _ = unsafe { CloseHandle(job) };
                Err(io::Error::other(format!(
                    "SetInformationJobObject: basic {}; extended {e2}",
                    basic.unwrap_err()
                )))
            }
        }
    }

    /// The group sweep: every member dies. The exit code reads as killed
    /// (non-zero — a unix SIGKILL reads as a crash too); nobody reaps the
    /// grandchildren's statuses, the code is a formality.
    pub fn terminate(&self) {
        let _ = unsafe { TerminateJobObject(self.0, 1) };
    }

    /// Join `process` to the job — BEFORE it can spawn, or a grandchild
    /// escapes the group (see [`resume_after_assign`]).
    pub fn assign(&self, process: HANDLE) -> io::Result<()> {
        unsafe { AssignProcessToJobObject(self.0, process) }?;
        Ok(())
    }
}

impl Drop for ChildJob {
    fn drop(&mut self) {
        // The last handle: KILL_ON_JOB_CLOSE takes the whole group down —
        // the app-quit half of the no-orphan guarantee.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

/// The Windows half of `spawn_extension`'s group story (#2380): assign the
/// freshly spawned `CREATE_SUSPENDED` child to its job, THEN resume it.
pub fn resume_after_assign(child: &tokio::process::Child, job: &ChildJob) -> io::Result<()> {
    let raw = child
        .raw_handle()
        .ok_or_else(|| io::Error::other("child handle vanished before job assignment"))?;
    job.assign(HANDLE(raw))?;
    let pid = child
        .id()
        .ok_or_else(|| io::Error::other("child vanished before resume"))?;
    resume_suspended(pid)
}

/// Resume a `CREATE_SUSPENDED` process: find its (single, primary) thread
/// in a thread snapshot and `ResumeThread` it. A suspended process has run
/// nothing yet — this is the first moment it can spawn anything, and the
/// job assignment already happened, so every descendant joins the group.
fn resume_suspended(pid: u32) -> io::Result<()> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) }?;
    let mut entry = THREADENTRY32 {
        dwSize: size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    let mut thread_id = None;
    unsafe {
        let mut ok = Thread32First(snapshot, &mut entry).is_ok();
        while ok {
            if entry.th32OwnerProcessID == pid {
                thread_id = Some(entry.th32ThreadID);
                break;
            }
            ok = Thread32Next(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
    }
    let thread_id =
        thread_id.ok_or_else(|| io::Error::other(format!("no thread for pid {pid}")))?;
    let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, false, thread_id) }?;
    let previous = unsafe { ResumeThread(thread) };
    let _ = unsafe { CloseHandle(thread) };
    if previous == u32::MAX {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Is `pid` still a live process? `OpenProcess` + `GetExitCodeProcess` —
/// a terminating process answers `STILL_ACTIVE`, a gone one fails to open.
/// Test-only surface for the kill-group assertions (#2380).
pub fn pid_alive(pid: u32) -> bool {
    let handle = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(handle) => handle,
        Err(_) => return false,
    };
    let mut code = 0u32;
    let alive = unsafe { GetExitCodeProcess(handle, &mut code) }.is_ok()
        && code == windows::Win32::Foundation::STILL_ACTIVE.0 as u32;
    let _ = unsafe { CloseHandle(handle) };
    alive
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::{SetLastError, WIN32_ERROR};
    use windows::Win32::System::JobObjects::{QueryInformationJobObject, JOBOBJECT_BASIC_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};

    #[test]
    fn a_created_job_is_terminable_and_closeable() {
        // The mechanism smoke: create → assign a live child → terminate →
        // the child is gone. The full group story (suspended spawn,
        // grandchild inheritance, KILL_ON_JOB_CLOSE) is proved by
        // tests/extension_host_rpc.rs, which has the echo sidecar.
        //
        // The E_INVALIDARG ladder: the canonical basic-limit call is
        // byte-for-byte the SDK shape, so this prints every suspect —
        // stale vs fresh error (SetLastError(0) first), the extended
        // class, a Query canary on the same handle, a second handle, and
        // the handle itself. Drop the ladder once the root is pinned.
        let job_raw = unsafe { CreateJobObjectW(None, None) }.expect("create");
        eprintln!("ladder: job handle = {job_raw:?}");
        let basic = JOBOBJECT_BASIC_LIMIT_INFORMATION {
            LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            ..Default::default()
        };
        unsafe { SetLastError(WIN32_ERROR(0)) };
        let r_basic = unsafe {
            SetInformationJobObject(
                job_raw,
                JobObjectBasicLimitInformation,
                &basic as *const JOBOBJECT_BASIC_LIMIT_INFORMATION as *const _,
                size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32,
            )
        };
        eprintln!("ladder: basic (after SetLastError 0) → {r_basic:?}");
        let extended = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation: basic,
            ..Default::default()
        };
        let r_ext = unsafe {
            SetInformationJobObject(
                job_raw,
                JobObjectExtendedLimitInformation,
                &extended as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        eprintln!("ladder: extended → {r_ext:?}");
        let mut out = JOBOBJECT_BASIC_LIMIT_INFORMATION::default();
        let mut returned = 0u32;
        let q = unsafe {
            QueryInformationJobObject(
                Some(job_raw),
                JobObjectBasicLimitInformation,
                &mut out as *mut JOBOBJECT_BASIC_LIMIT_INFORMATION as *mut _,
                size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32,
                Some(&mut returned),
            )
        };
        eprintln!(
            "ladder: query basic → {q:?} (returned {returned}, flags {:?})",
            out.LimitFlags
        );
        let job2 = unsafe { CreateJobObjectW(None, None) }.expect("create2");
        let r2 = unsafe {
            SetInformationJobObject(
                job2,
                JobObjectBasicLimitInformation,
                &basic as *const JOBOBJECT_BASIC_LIMIT_INFORMATION as *const _,
                size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32,
            )
        };
        eprintln!("ladder: second-handle basic → {r2:?}");

        let job = ChildJob::create().expect("job");
        let child = std::process::Command::new("ping")
            .args(["-n", "300", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("spawn ping");
        job.assign(HANDLE(std::os::windows::io::AsRawHandle::as_raw_handle(
            &child,
        )))
        .expect("assign");
        // std's Child::id() is a plain u32 (unlike tokio's Option<u32>).
        assert!(pid_alive(child.id()));
        job.terminate();
        let status = child.wait_with_output().expect("wait");
        assert!(!status.status.success(), "terminated ping: {status:?}");
    }
}

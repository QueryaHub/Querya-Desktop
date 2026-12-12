//! Shared Tokio runtime for sync driver entry points (sqlx Postgres/MySQL).

use std::sync::OnceLock;
use tokio::runtime::Runtime;

/// The runtime's thread name — `block_on_handed_off` recognises its own
/// workers AND blocking-pool threads by it (tokio names both after the
/// runtime; the probe pinned that `block_in_place` serves both).
const RUNTIME_THREAD_PREFIX: &str = "querya-sqlx";

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

fn runtime() -> &'static Runtime {
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name(RUNTIME_THREAD_PREFIX)
            .worker_threads(2)
            .build()
            .expect("querya tokio runtime")
    })
}

/// Drive `fut` on the querya runtime, blocking the calling thread.
///
/// Only safe from a thread with NO entered runtime context (the GTK/main
/// thread, a fresh `std::thread`, the test harness): `Runtime::block_on`
/// enters the runtime, and `enter_runtime` panics for *any* already-entered
/// context — not just same-runtime nesting (#2267). Async commands on
/// tauri's workers want [`block_on_handed_off`].
pub fn block_on<F: std::future::Future>(fut: F) -> F::Output {
    runtime().block_on(fut)
}

/// The hand-off channel's payload: the future's output, or the rendered
/// text of its panic — the caller re-panics with it (#2267 review). The
/// rendering happens on the blocking thread, where the original panic
/// location already hit the hook; `panic_any` on the raw `Box<dyn Any>`
/// would double-box the payload and lose the concrete type.
type Handoff<T> = Result<T, String>;

/// Like [`block_on`], but safe from any entered runtime context.
///
/// Three paths (#2267 and its review):
/// - **This runtime's own threads** (workers and blocking-pool threads,
///   recognised by the runtime's thread name): `block_in_place` moves this
///   thread's queued tasks to its peers and `Handle::block_on` drives the
///   future right here — no parked worker, no channel. The review's probe:
///   two parked workers froze the whole runtime once (inner spawns and the
///   timer driver queued behind them); eight concurrent in-place calls with
///   inner spawns complete.
/// - **A foreign entered context** (a tauri async worker driving a
///   command): `Runtime::block_on` panics in `enter_runtime` there
///   ("Cannot start a runtime from within a runtime", #2267) and the
///   panicked task never settles the invoke promise — the grid hung on
///   `Loading…` forever. The future is handed to a blocking-pool thread —
///   a fresh thread with no entered context — and the result travels back
///   over the channel; a panic inside the future re-panics here with its
///   rendered text (the original location already hit the hook on the
///   blocking thread) instead of surfacing as "dropped".
/// - **A fresh thread** (GTK/main-thread commands, ssh-tunnel workaround
///   threads): exactly [`block_on`].
///
/// The hand-off costs `Send + 'static` on the future: pools are Arc
/// clones, and the driver paths own their queries already.
pub fn block_on_handed_off<F>(fut: F) -> F::Output
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    if std::thread::current()
        .name()
        .is_some_and(|n| n.starts_with(RUNTIME_THREAD_PREFIX))
    {
        return tokio::task::block_in_place(|| runtime().handle().block_on(fut));
    }
    if tokio::runtime::Handle::try_current().is_ok() {
        let handle = runtime().handle().clone();
        // A panic inside the future travels back as the payload, so the
        // caller re-panics with it instead of a "dropped runtime" guess
        // (#2267 review).
        let (tx, rx) = std::sync::mpsc::channel::<Handoff<F::Output>>();
        // The receiver borrow of `spawn_blocking` and the closure's capture
        // of the handle are the same value — the closure gets its own clone.
        let inner = handle.clone();
        handle.spawn_blocking(move || {
            let out =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| inner.block_on(fut)));
            let _ = tx.send(out.map_err(|payload| {
                if let Some(s) = payload.downcast_ref::<&str>() {
                    (*s).to_string()
                } else if let Some(s) = payload.downcast_ref::<String>() {
                    s.clone()
                } else {
                    format!("{payload:?}")
                }
            }));
        });
        match rx.recv() {
            Ok(Ok(out)) => out,
            Ok(Err(message)) => panic!("{message}"),
            // The blocking task never ran — the runtime shut down mid-call.
            Err(_) => panic!("querya runtime dropped a handed-off task"),
        }
    } else {
        block_on(fut)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #2267: `Runtime::block_on` panics in `enter_runtime` whenever ANY
    /// runtime context is already entered on the thread — a tauri async
    /// worker driving a command is exactly that, and the panic left the
    /// invoke promise unsettled (the grid hung on `Loading…`). The
    /// handed-off variant must survive an entered context: the future runs
    /// on a blocking-pool thread and the result travels back over the
    /// channel.
    #[test]
    fn handed_off_block_on_survives_an_entered_context() {
        let outer = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .build()
            .expect("outer runtime");
        let _entered = outer.enter();
        // Simulates a tauri async worker: entered context. The plain
        // block_on panics here; the handed-off variant must not. The
        // sleep proves the future is driven off-thread — on the
        // querya runtime's timers, not the caller's.
        let out = block_on_handed_off(async {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            41 + 1
        });
        assert_eq!(out, 42);
    }

    /// From a fresh thread (the GTK/main-thread commands, the ssh-tunnel
    /// workaround threads) the hand-off degrades to exactly `block_on`.
    #[test]
    fn handed_off_block_on_is_plain_block_on_from_a_fresh_thread() {
        let out = std::thread::spawn(|| block_on_handed_off(async { 6 * 7 }))
            .join()
            .expect("thread");
        assert_eq!(out, 42);
    }

    /// #2267 review: the hand-off used to park the calling worker on the
    /// result channel — two concurrent same-runtime calls froze the whole
    /// runtime (inner spawns and the timer driver queued behind the parked
    /// workers). From this runtime's own threads the future is now driven
    /// in place (block_in_place + the current handle): eight concurrent
    /// calls — MAX_MCP_SESSIONS worth, each with an inner spawn that needs
    /// a worker of its own — must all complete.
    #[test]
    fn handed_off_from_own_threads_does_not_park_the_workers() {
        let rt = runtime();
        let sums = rt.block_on(async {
            let tasks: Vec<_> = (0..8u32)
                .map(|n| {
                    tokio::spawn(async move {
                        block_on_handed_off(async move {
                            tokio::spawn(async move { n * 3 }).await.unwrap()
                        })
                    })
                })
                .collect();
            let mut sums = Vec::new();
            for t in tasks {
                sums.push(t.await.unwrap());
            }
            sums
        });
        assert_eq!(sums, vec![0, 3, 6, 9, 12, 15, 18, 21]);
    }

    /// Blocking-pool threads share the runtime's thread name — the in-place
    /// path must serve them too (the nested hand-off case; `block_in_place`
    /// was probed on a blocking-pool thread before the fix landed).
    #[test]
    fn handed_off_from_a_blocking_thread_drives_in_place() {
        let rt = runtime();
        let out = rt
            .block_on(async {
                tokio::task::spawn_blocking(|| block_on_handed_off(async { 6 * 7 }))
                    .await
            })
            .expect("blocking task");
        assert_eq!(out, 42);
    }

    /// #2267 review: a panic inside the handed-off future must surface with
    /// its payload — the channel disconnect alone blamed a "dropped runtime".
    /// From a foreign entered context, i.e. the hand-off path.
    #[test]
    fn handed_off_surfaces_the_future_panic_payload() {
        let outer = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .build()
            .expect("outer runtime");
        let _entered = outer.enter();
        let result = std::panic::catch_unwind(|| {
            block_on_handed_off(async {
                panic!("payload");
            })
        });
        let err = result.expect_err("the re-panic propagates");
        let msg = if let Some(s) = err.downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = err.downcast_ref::<String>() {
            s.clone()
        } else {
            String::new()
        };
        assert!(msg.contains("payload"), "payload lost: {msg:?}");
    }
}
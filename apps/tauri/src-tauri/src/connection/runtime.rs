//! Shared Tokio runtime for sync driver entry points (sqlx Postgres/MySQL).

use std::sync::OnceLock;
use tokio::runtime::Runtime;

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

fn runtime() -> &'static Runtime {
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("querya-sqlx")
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

/// Like [`block_on`], but safe from a thread that already has an entered
/// runtime context — a tauri async worker driving a command, or a task on
/// this runtime's own workers. `Runtime::block_on` panics there in
/// `enter_runtime` ("Cannot start a runtime from within a runtime", #2267),
/// and the panicked task never settles the invoke promise: the grid hung
/// on `Loading…` forever.
///
/// From an entered context the future is handed to the querya runtime on a
/// blocking-pool thread — a fresh thread with no entered context — and the
/// calling thread blocks on the result channel, so the work runs where the
/// pools live while the promise still settles. From a fresh thread this is
/// exactly [`block_on`]. The hand-off costs `Send + 'static` on the future:
/// pools are Arc clones, and the driver paths own their queries already.
pub fn block_on_handed_off<F>(fut: F) -> F::Output
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    if tokio::runtime::Handle::try_current().is_ok() {
        let handle = runtime().handle().clone();
        let (tx, rx) = std::sync::mpsc::channel();
        // The receiver borrow of `spawn_blocking` and the closure's capture
        // of the handle are the same value — the closure gets its own clone.
        let inner = handle.clone();
        handle.spawn_blocking(move || {
            let out = inner.block_on(fut);
            let _ = tx.send(out);
        });
        rx.recv().expect("querya runtime dropped a handed-off task")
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
}
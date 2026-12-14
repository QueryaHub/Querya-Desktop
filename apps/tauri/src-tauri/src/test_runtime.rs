//! Shared test fixtures (#2396 review round 1).
//!
//! The rule lives here so the next live wire test does not re-derive
//! it the hard way (a 600 s timeout in CI).

/// A multi-thread runtime for live driver-session tests.
///
/// Why not `#[tokio::test]`: the extension host's RPC stdout reader is a
/// `tokio::spawn` task of whichever runtime is current when the session
/// starts (`RpcSession::new`), and the sync driver calls
/// (`connection::runtime::block_on_handed_off`) hand off and BLOCK the
/// driving thread on their result channel. On a current-thread runtime
/// the parked test thread starves the reader — the child answers into a
/// pipe nobody reads and the first RPC burns the manifest's full 600 s
/// timeout (#2396, CI round 1). The multi-thread workers keep pumping
/// the reader while the driving thread waits.
///
/// `enable_all` matters for the same reason from the other side:
/// reqwest's connect timer panics under a timers-disabled context
/// (#2396, CI round 2).
#[cfg(test)]
pub(crate) fn live_driver_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .thread_name("querya-live-test")
        .build()
        .expect("live test runtime")
}

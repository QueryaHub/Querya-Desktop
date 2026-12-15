//! Extension host: spawn child processes and speak Flutter-compatible NDJSON JSON-RPC.

pub mod driver_session;
pub mod host;
pub mod installer;
/// #2380: the Windows Job Object group kill — the unix half lives in
/// host.rs (setsid + kill(-pgid)).
#[cfg(windows)]
pub mod job;
pub mod manifest;
pub mod marketplace;
pub mod paths;
pub mod registry;
pub mod rpc;
pub mod sandbox;

pub use driver_session::{DriverSession, DriverSessionManager, DriverStatus};
pub use host::{
    ConsentState, ExtHostError, ExtensionHost, ExtensionSessionInfo, ExtensionStopOutcome,
    SandboxConsent,
};
pub use paths::hello_panel_executable;
pub use registry::{InstalledExtension, RegistryScan, RegistrySkip, Source};

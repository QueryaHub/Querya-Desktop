//! Extension host: spawn child processes and speak Flutter-compatible NDJSON JSON-RPC.

pub mod driver_session;
pub mod host;
pub mod installer;
pub mod manifest;
pub mod marketplace;
pub mod paths;
pub mod registry;
pub mod rpc;
pub mod sandbox;

pub use driver_session::{DriverSession, DriverSessionManager, DriverStatus};
pub use host::{ExtHostError, ExtensionHost, ExtensionSessionInfo, ExtensionStopOutcome};
pub use paths::hello_panel_executable;
pub use registry::{InstalledExtension, RegistryScan, RegistrySkip, Source};

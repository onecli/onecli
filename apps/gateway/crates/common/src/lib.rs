//! Foundation utilities shared across the gateway workspace: pure helpers,
//! the version string, the legacy project→workspace wire compatibility,
//! and the method-override spellings.

pub mod always_allow_tool;
pub mod compat;
pub mod exec_run;
pub mod git;
pub mod json;
pub mod method_override;
pub mod proxy_target;
pub mod service_ref;
pub mod tls_switch;
pub mod util;
pub mod version;

//! The tool an "Always allow" click would turn to allow.
//!
//! A vault's permission for a connected app (`source = "permission"`) lists
//! the catalog tools it asks approval for. When such a rule holds a request,
//! the tool the request hit is the one an "Always allow" click turns to
//! allow. The gateway resolves it at hold time (it is the one place that
//! knows which rule matched and how) and carries it on the pending row, so
//! every surface that draws the card can decide, from the row alone, whether
//! Always allow is offered: only when a tool is named. A request held by a
//! permission's "all other writes" row, by a custom rule, by the Default
//! Rule, or by a secret names none, and its card offers Allow once only.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlwaysAllowTool {
    /// The service the permission row targets (the account that won
    /// injection for the request).
    pub service_id: String,
    /// The catalog tool id (`update_record`, `delete_draft`, ...) the request hit.
    pub tool_id: String,
}

//! The catalog tool of a connection grant that held a request for approval.
//!
//! A grant ("Grant: Alex · Attio: needs approval") is a `source = "grant"`
//! rule whose connection target lists the catalog tools it asks for. When such
//! a rule holds a request, the tool the request hit is what the dashboard's
//! Manage permissions dialog shows as "Needs approval", and what an
//! "Always allow" click flips to "Allowed". The gateway resolves it at hold
//! time (it is the one place that knows which rule matched and how) and
//! carries it on the pending row, so every surface that draws the card can
//! decide, from the row alone, whether Always allow is offered: only when a
//! grant tool is named. A request held by a grant's "all other writes" row,
//! by a custom rule, by the Default Rule, or by a secret names none, and its
//! card offers Allow once only.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantTool {
    /// The `app_connections.id` the grant row targets (the account that won
    /// injection for the request).
    pub connection_id: String,
    /// The catalog tool id (`update_record`, `delete_draft`, ...) the request hit.
    pub tool_id: String,
}

//! Policy engine: the priority-ordered, first-match policy engine, one
//! implementation for every edition. It is the authoritative decision
//! engine; there is no separate OSS workspace-only core (the two-level
//! evaluator reduces exactly to the workspace arm when no org rules or
//! principals exist).
//!
//! NOT to be confused with `connect::PolicyEngine` (the connection resolver).
//! Two divergences from the TypeScript side are deliberate and part of its
//! contract: per-identity priority, and the gateway's exact-signature agent
//! match.
//!
//! Network-verbatim: it projects the raw `policy_rules` (custom, blocklist, AND
//! app-permission alike) into network-target rules and first-matches them; the
//! #626 catalog + app-target grouping are decision-neutral and skipped (§7.7).
//! Kept in agreement with the TypeScript translator by the shared
//! golden corpus (`corpus_test.rs`).
//!
//! Self-contained: callers (the proxy, the database proxy and the private
//! crate) use its public functions and never its internals.

mod acting_reads;
mod assemble;
mod catalog;
mod enforce;
mod evaluate;
mod graphql;
mod inject_select;
mod lfs;
mod loaders;
mod secret_reads;

// The direct-user principal lookup, re-exported for an `Identity` hook that
// extends it and pins its own direct arm against this one. Hidden because
// it is support for hook implementations, not public API.
#[doc(hidden)]
pub use loaders::find_direct_user_principals;
mod types;

#[cfg(test)]
mod corpus_test;

#[cfg(test)]
mod enforce_pg_test;
#[cfg(test)]
mod tie_order_pg_test;

pub use acting_reads::read_that_acts;
pub use enforce::{
    carried_services_permission, evaluate, load_connect_v2, needs_body_buffer, preview,
    preview_with_body, would_allow, CarriedPermission, PreviewDecision,
};
pub use inject_select::derive_inject_selection;
pub use lfs::{classify_lfs_batch_body, LfsOpKind};
pub use secret_reads::secret_read;

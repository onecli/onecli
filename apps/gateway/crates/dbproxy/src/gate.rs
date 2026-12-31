//! One unit of database work, judged the way an HTTP request is.
//!
//! The same steps as the forward path, in the same order: the workspace's
//! reachable apps, then the first-match policy engine over the published
//! rules, then a human approval when a rule asks for one. Each refusal and
//! each approval step leaves its request-log row, and an allowed unit leaves
//! one once its result is known ([`Admitted::finish`]). The engine adapter
//! only turns the [`Verdict`] into its own wire protocol.

use std::sync::Arc;
use std::time::Instant;

use approval::hold::{self, HoldOutcome, Rejection};
use approval::{ApprovalStore, OnDropped, PendingApproval, APPROVAL_TIMEOUT_SECS};
use cache::CacheStore;
use common::service_ref::ServiceRef;
use policy::{MatchedRule, PolicyDecision};
use proxy::connect::ConnectResponse;
use telemetry::core::{RequestDecision, RequestMeta};
use tracing::{info, warn};

use crate::login::Login;
use crate::statement::{Classified, StatementClass};
use crate::Engine;

/// The longest statement text an approval card carries; the rest is cut.
const APPROVAL_STATEMENT_LEN: usize = 2000;

/// One unit as the gate judges it.
pub struct Unit<'a> {
    pub classified: Classified,
    /// The unit's statements with every literal replaced by a placeholder:
    /// what the request log records and an approver reads. Never a value the
    /// agent sent, so a password in an `INSERT` never reaches either.
    pub normalized: &'a str,
}

/// What the gate decided.
pub enum Verdict {
    /// Run it. Call [`Admitted::finish`] once the server has answered, so the
    /// unit's row records the outcome.
    Run(Box<Admitted>),
    /// Do not run it; tell the agent why.
    Refuse(Refusal),
}

/// Why a unit was refused, in terms an adapter can put on its wire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub kind: RefusalKind,
    /// The whole explanation for the agent: what was refused, why, and what
    /// to do about it.
    pub message: String,
}

/// The broad reason, for an adapter that maps refusals to error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefusalKind {
    /// The policy (a rule, the default, availability, or the classifier).
    Denied,
    /// A rate-limit rule is exhausted.
    RateLimited,
    /// A reviewer declined, nobody decided in time, or it was withdrawn.
    NotApproved,
    /// The approval machinery is unavailable or the gateway is restarting;
    /// the unit may be retried.
    Unavailable,
    /// The engine's parser rejected the text; the message is its error.
    Invalid,
}

/// What a held statement is told when it was approved and OneCLI could not
/// ask whether it may still run.
const RELEASE_UNAVAILABLE: &str =
    "This statement was approved, but OneCLI could not check that it may still run; nothing was run. Retry shortly.";

/// What a held statement is told when its agent session is over.
const SESSION_OVER: &str =
    "This agent session has ended or run out; nothing was run. Ask your person to start a new session.";

/// What a held statement is told when it was approved and what it was held
/// with no longer holds. The HTTP door's `approval_no_longer_valid`.
const NO_LONGER_VALID: &str =
    "This statement was approved, but while it waited the agent session lost the service it uses, a person reconnected that service, or the vault's permissions changed to refuse it. Nothing was run. Do not send it again on your own: tell your person. After a reconnect, open a new database connection first: this one still has the sign-in from before.";

/// What a held statement is told when its agent session is paused.
const SESSION_PAUSED: &str = proxy::session_paused_text!("Nothing was run.");

/// A unit the gate let through, carrying what its request-log row needs.
pub struct Admitted {
    meta: Option<RequestMeta>,
    matched_rule: Option<MatchedRule>,
    approval: Option<ApprovedHold>,
    start: Instant,
}

struct ApprovedHold {
    log_id: String,
    approval_id: String,
    triggered_at: String,
    approved_by: Option<String>,
}

impl Admitted {
    /// Record the unit's row: `succeeded` is whether the server ran it
    /// without an error. Housekeeping units are never recorded.
    pub fn finish(self, succeeded: bool) {
        let Some(mut meta) = self.meta else {
            return;
        };
        meta.status = if succeeded { 200 } else { 500 };
        meta.latency_ms = elapsed_ms(self.start);
        meta.matched_rule = self.matched_rule;
        let mut existing_log_id = None;
        if let Some(held) = self.approval {
            meta.decision = Some(RequestDecision::ApprovalApproved {
                approval_id: held.approval_id,
                triggered_at: held.triggered_at,
                resolved_at: proxy::hooks::iso_now(),
                approved_by: held.approved_by,
            });
            existing_log_id = Some(held.log_id);
        }
        meta.existing_log_id = existing_log_id;
        telemetry::on_request(meta.into_event());
    }
}

/// Everything the gate needs about the session.
pub struct Gate<'a> {
    pub engine: &'a Engine,
    pub login: &'a Login,
    /// The session's current resolution: the login's, replaced by each
    /// refresh as the connect cache turns over.
    pub resolved: ConnectResponse,
    pub cache: &'a dyn CacheStore,
    pub approvals: &'a Arc<dyn ApprovalStore>,
    pub pool: &'a sqlx::PgPool,
    /// Asked again when a held statement is approved.
    pub policy_engine: &'a proxy::connect::PolicyEngine,
}

impl Gate<'_> {
    /// Judge one unit. Waits for a human when a rule requires approval.
    pub async fn judge(&self, unit: &Unit<'_>) -> Verdict {
        let start = Instant::now();
        let class = match &unit.classified {
            Classified::Housekeeping => {
                return Verdict::Run(Box::new(Admitted {
                    meta: None,
                    matched_rule: None,
                    approval: None,
                    start,
                }));
            }
            Classified::Unparseable(message) => {
                // Not a policy decision: the server would have rejected the
                // text the same way, so nothing is recorded.
                return refuse(RefusalKind::Invalid, message.clone());
            }
            Classified::Forbidden(reason) => {
                self.record(
                    RequestDecision::Blocked {
                        rule_name: format!("{} safety: {reason}", self.engine.display_name),
                    },
                    None,
                    unit,
                    StatementClass::Write,
                    start,
                );
                return refuse(
                    RefusalKind::Denied,
                    format!(
                        "OneCLI blocked this statement: {reason}. Nothing was run on the database."
                    ),
                );
            }
            Classified::Judged(class) => *class,
        };
        let (method, path) = class.policy_request();
        let host = self.login.policy_host.as_str();
        let ctx = &self.login.proxy_ctx;

        // A restricted workspace reaches only the apps it was granted, on
        // every lane.
        if let Some(provider) =
            context::hooks::app_access().refused_provider(host, path, &self.resolved.reachable_apps)
        {
            self.record(
                RequestDecision::Blocked {
                    rule_name: format!("App unavailable: {provider}"),
                },
                None,
                unit,
                class,
                start,
            );
            return refuse(
                RefusalKind::Denied,
                format!(
                    "{} is not available to this vault. Tell your person: an organization admin can make it available in the OneCLI dashboard.",
                    self.engine.display_name
                ),
            );
        }

        let (decision, matched_rule) = policy_engine::evaluate(
            ctx,
            host,
            method,
            path,
            policy::ConditionBody::None,
            // The connection's credential is what this session logs in with:
            // credentialed traffic, so a Default Rule's deny applies to it.
            true,
            false,
            Some(&self.login.connection_id),
            &[],
            self.cache,
            &self.resolved.policy_rules_v2,
        )
        .await;

        let what = class.label();
        match decision {
            PolicyDecision::Allow => Verdict::Run(self.admitted(unit, matched_rule, None, start)),
            PolicyDecision::BlockedByDefaultPolicy => {
                self.record(
                    RequestDecision::BlockedByDefaultPolicy,
                    matched_rule,
                    unit,
                    class,
                    start,
                );
                refuse(
                    RefusalKind::Denied,
                    format!(
                        "OneCLI blocked this {what} statement: the vault's permissions do not allow it on this service. \
                         Ask your person to allow {what} for it in the OneCLI dashboard.{}",
                        rules_hint(ctx)
                    ),
                )
            }
            PolicyDecision::Blocked { rule_name } => {
                self.record(
                    RequestDecision::Blocked {
                        rule_name: rule_name.clone(),
                    },
                    matched_rule,
                    unit,
                    class,
                    start,
                );
                refuse(
                    RefusalKind::Denied,
                    format!(
                        "OneCLI blocked this {what} statement (rule \"{rule_name}\"). Nothing was run on the database.{}",
                        rules_hint(ctx)
                    ),
                )
            }
            PolicyDecision::RateLimited {
                rule_name,
                limit,
                window,
                retry_after_secs,
            } => {
                self.record(
                    RequestDecision::RateLimited {
                        rule_name: rule_name.clone(),
                    },
                    matched_rule,
                    unit,
                    class,
                    start,
                );
                refuse(
                    RefusalKind::RateLimited,
                    format!(
                        "OneCLI rate limit reached (rule \"{rule_name}\": {limit} per {window}); retry in {retry_after_secs}s."
                    ),
                )
            }
            PolicyDecision::ManualApproval { rule_id } => {
                info!(rule_id = %rule_id, class = what, "database statement held for approval");
                self.hold_for_approval(unit, class, matched_rule, start)
                    .await
            }
        }
    }

    async fn hold_for_approval(
        &self,
        unit: &Unit<'_>,
        class: StatementClass,
        matched_rule: Option<MatchedRule>,
        start: Instant,
    ) -> Verdict {
        let ctx = &self.login.proxy_ctx;
        let (Some(workspace_id), Some(org_id), Some(session_id)) = (
            ctx.workspace_id.as_deref(),
            ctx.organization_id.as_deref(),
            ctx.session_id.as_deref(),
        ) else {
            return refuse(RefusalKind::Unavailable, approval_unavailable());
        };
        let (method, path) = class.policy_request();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let approval_id = uuid::Uuid::new_v4().to_string();
        let card = self.approval_summary(unit, class);
        let approval = PendingApproval {
            id: approval_id.clone(),
            organization_id: org_id.to_string(),
            workspace_id: workspace_id.to_string(),
            session_id: session_id.to_string(),
            session_name: ctx.session_name.clone().unwrap_or_default(),
            method: method.to_string(),
            scheme: self.engine.scheme.to_string(),
            host: self.login.policy_host.clone(),
            path: path.to_string(),
            headers: Default::default(),
            body_preview: Some(card.render_text()),
            summary: Some(card),
            raw_body: None,
            app: Some(self.engine.provider.to_string()),
            batch: None,
            rule_id: matched_rule
                .as_ref()
                .and_then(MatchedRule::workspace_logical_id),
            always_allow_tool: matched_rule
                .as_ref()
                .and_then(|m| m.always_allow_tool.clone()),
            // A statement waits on its open connection: there is no call
            // here the gateway could send again by itself.
            kept: None,
            command: None,
            created_at: now,
            expires_at: now + APPROVAL_TIMEOUT_SECS,
        };

        let triggered_at = proxy::hooks::iso_now();
        let log_id = uuid::Uuid::new_v4().to_string();
        // Why the session stopped, when that is what ends the hold.
        let stopped = std::sync::OnceLock::new();
        // The client went away while its statement waited: its pending row
        // closes as cancelled, queued behind the row's own insert.
        let cancelled: OnDropped = Box::new({
            let meta = self.meta(unit, class, 202, 0);
            let (approval_id, triggered_at) = (approval_id.clone(), triggered_at.clone());
            let log_id = log_id.clone();
            move || {
                if let Some(mut meta) = meta {
                    meta.latency_ms = elapsed_ms(start);
                    meta.decision = Some(RequestDecision::ApprovalCancelled {
                        approval_id,
                        triggered_at,
                        resolved_at: proxy::hooks::iso_now(),
                    });
                    meta.existing_log_id = Some(log_id);
                    telemetry::on_request(meta.into_event());
                }
            }
        });
        let held = hold::hold(
            self.approvals,
            &approval,
            Some(cancelled),
            async {
                let why = proxy::connect::session_stopped(
                    self.pool,
                    &approval.organization_id,
                    &approval.session_id,
                )
                .await;
                let _ = stopped.set(why);
            },
            || {
                if let Some(mut meta) = self.meta(unit, class, 202, 0) {
                    meta.decision = Some(RequestDecision::ApprovalPending {
                        approval_id: approval_id.clone(),
                        triggered_at: triggered_at.clone(),
                        generic_card: false,
                    });
                    meta.matched_rule = matched_rule.clone();
                    let mut event = meta.into_event();
                    event.log_id = Some(log_id.clone());
                    telemetry::on_request(event);
                }
            },
        )
        .await;

        let denied = |status: u16, reason: &str, approved_by: Option<String>| {
            if let Some(mut meta) = self.meta(unit, class, status, elapsed_ms(start)) {
                meta.decision = Some(RequestDecision::ApprovalDenied {
                    approval_id: approval_id.clone(),
                    reason: reason.to_string(),
                    triggered_at: triggered_at.clone(),
                    resolved_at: proxy::hooks::iso_now(),
                    approved_by,
                });
                meta.existing_log_id = Some(log_id.clone());
                meta.matched_rule = matched_rule.clone();
                telemetry::on_request(meta.into_event());
            }
        };

        match held {
            HoldOutcome::Approved { approved_by, .. } => {
                // The approval says this statement may run. Whether the
                // session may still run it is asked again, now, with the
                // question the HTTP door asks: the session live, the
                // service still on its list, the rules not refusing it.
                let release = proxy::connect::release_check(
                    self.policy_engine,
                    &proxy::connect::HeldRequest {
                        proxy_ctx: ctx,
                        policy_host: &self.login.policy_host,
                        method,
                        path,
                        // As at the first judgement, which reads no body.
                        body: policy::ConditionBody::None,
                        // As at the first judgement: the connection's
                        // credential is what the session logs in with.
                        has_injections: true,
                        is_llm_host: false,
                        winning_connection_id: Some(&self.login.connection_id),
                        injected_secret_ids: &[],
                        // The database connection is open as the sign-in it
                        // was made with.
                        approved_with: &[ServiceRef::app_connection(&self.login.connection_id)
                            .at(self.login.account_version)],
                        // No limit narrows a database login.
                        limited: proxy::connect::HeldLimit::default(),
                    },
                )
                .await;
                if let Some(held_back) = not_released(&release) {
                    warn!(approval_id = %approval_id, "{}", held_back.log);
                    denied(held_back.status, held_back.reason, approved_by);
                    return refuse(held_back.kind, held_back.message.to_string());
                }
                info!(approval_id = %approval_id, "database statement approved");
                Verdict::Run(self.admitted(
                    unit,
                    matched_rule.clone(),
                    Some(ApprovedHold {
                        log_id,
                        approval_id,
                        triggered_at,
                        approved_by,
                    }),
                    start,
                ))
            }
            HoldOutcome::Rejected {
                rejection,
                decided_by,
            } => {
                denied(403, rejection.telemetry_reason(), decided_by);
                refuse(RefusalKind::NotApproved, rejection_message(rejection))
            }
            HoldOutcome::Withdrawn => match stopped.get() {
                Some(proxy::connect::Stopped::Paused) => {
                    denied(401, "session_paused", None);
                    refuse(RefusalKind::NotApproved, SESSION_PAUSED.to_string())
                }
                Some(proxy::connect::Stopped::Over) | None => {
                    denied(401, "session_over", None);
                    refuse(RefusalKind::NotApproved, SESSION_OVER.to_string())
                }
            },
            HoldOutcome::StoreUnavailable => {
                refuse(RefusalKind::Unavailable, approval_unavailable())
            }
            HoldOutcome::WaitFailed(error) => {
                warn!(approval_id = %approval_id, %error, "approval wait failed; statement not run");
                denied(502, "approval_store_unavailable", None);
                refuse(RefusalKind::Unavailable, approval_unavailable())
            }
            HoldOutcome::ShuttingDown => {
                denied(503, "gateway_restarting", None);
                refuse(
                    RefusalKind::Unavailable,
                    "The OneCLI gateway is restarting; nothing was run. Reconnect and send the statement again."
                        .to_string(),
                )
            }
        }
    }

    /// The card an approver reads: what kind of change, on which connection,
    /// and the statement itself with its literals hidden.
    fn approval_summary(&self, unit: &Unit<'_>, class: StatementClass) -> summary::ApprovalSummary {
        let action = match class {
            StatementClass::Read => "Read data",
            StatementClass::Write => "Change data",
            StatementClass::Schema => "Change the schema",
        };
        let mut card =
            summary::ApprovalSummary::new(format!("{action} in {}", self.engine.display_name));
        let connection = self
            .login
            .connection_label
            .clone()
            .unwrap_or_else(|| self.login.connection_id.clone());
        card.push("Connection", connection);
        card.push(
            "Database",
            format!(
                "{} on {}",
                self.login.target.database, self.login.target.host
            ),
        );
        card.push_clamped("Statement", unit.normalized, APPROVAL_STATEMENT_LEN);
        card
    }

    fn admitted(
        &self,
        unit: &Unit<'_>,
        matched_rule: Option<MatchedRule>,
        approval: Option<ApprovedHold>,
        start: Instant,
    ) -> Box<Admitted> {
        let class = match unit.classified {
            Classified::Judged(class) => class,
            Classified::Housekeeping | Classified::Forbidden(_) | Classified::Unparseable(_) => {
                StatementClass::Write
            }
        };
        Box::new(Admitted {
            meta: self.meta(unit, class, 200, 0),
            matched_rule,
            approval,
            start,
        })
    }

    /// The unit's request-log row before its decision is set: the shared
    /// builder every lane uses, attributed to this connection, with the
    /// normalized statement and the injection the login stands for.
    fn meta(
        &self,
        unit: &Unit<'_>,
        class: StatementClass,
        status: u16,
        latency_ms: u32,
    ) -> Option<RequestMeta> {
        let (method, path) = class.policy_request();
        let mut meta = proxy::hooks::request_meta(
            &self.login.proxy_ctx,
            &self.login.policy_host,
            method,
            path,
            status,
            latency_ms,
        )?;
        meta.provider = self.engine.provider.to_string();
        meta.injected = true;
        meta.injection_count = 1;
        // The login is the connection's credential: name it.
        meta.service_refs = vec![telemetry::core::ServiceRef::app_connection(
            &self.login.connection_id,
        )];
        meta.connection_label = self.login.connection_label.clone();
        meta.statement = Some(unit.normalized.to_string());
        Some(meta)
    }

    fn record(
        &self,
        decision: RequestDecision,
        matched_rule: Option<MatchedRule>,
        unit: &Unit<'_>,
        class: StatementClass,
        start: Instant,
    ) {
        if let Some(mut meta) = self.meta(unit, class, 403, elapsed_ms(start)) {
            meta.decision = Some(decision);
            meta.matched_rule = matched_rule;
            telemetry::on_request(meta.into_event());
        }
    }
}

/// An approved statement that is not run after all: its activity row's
/// status and reason, what the client is told, and the log line.
struct NotReleased {
    status: u16,
    reason: &'static str,
    kind: RefusalKind,
    message: &'static str,
    log: &'static str,
}

/// What the release check's answer means for an approved statement:
/// `None` runs it, anything else runs nothing.
fn not_released(release: &proxy::connect::Release) -> Option<NotReleased> {
    use proxy::connect::Release;
    match release {
        Release::Go => None,
        Release::SessionPaused => Some(NotReleased {
            status: 401,
            reason: "session_paused",
            kind: RefusalKind::NotApproved,
            message: SESSION_PAUSED,
            log: "approved while its session is paused; statement not run",
        }),
        Release::SessionOver => Some(NotReleased {
            status: 401,
            reason: "session_over",
            kind: RefusalKind::NotApproved,
            message: SESSION_OVER,
            log: "approved after its session was over; statement not run",
        }),
        Release::NoLongerAllowed => Some(NotReleased {
            status: 403,
            reason: "no_longer_allowed",
            kind: RefusalKind::NotApproved,
            message: NO_LONGER_VALID,
            log: "approved after its service or permission was taken away; statement not run",
        }),
        // The question could not be asked. Nothing runs, and the agent is
        // told that, not that its session ended: it may retry.
        Release::Unavailable => Some(NotReleased {
            status: 502,
            reason: "release_check_unavailable",
            kind: RefusalKind::Unavailable,
            message: RELEASE_UNAVAILABLE,
            log: "approved, but the session could not be checked; statement not run",
        }),
    }
}

fn refuse(kind: RefusalKind, message: String) -> Verdict {
    Verdict::Refuse(Refusal { kind, message })
}

fn elapsed_ms(start: Instant) -> u32 {
    u32::try_from(start.elapsed().as_millis()).unwrap_or(u32::MAX)
}

/// Where the vault's permissions are managed, appended to a policy refusal.
fn rules_hint(ctx: &context::ProxyContext) -> String {
    let url = context::vault_link(context::dashboard_url(), ctx.workspace_id.as_deref(), "");
    format!(" Vault: {url}")
}

fn approval_unavailable() -> String {
    "This statement needs approval, but OneCLI could not hold it for review right now; nothing was run. Retry shortly."
        .to_string()
}

fn rejection_message(rejection: Rejection) -> String {
    match rejection {
        Rejection::Declined => {
            "The reviewer declined this statement; it was not run. Do not retry it without asking your person."
        }
        Rejection::Expired => {
            "Nobody approved this statement in time; it was not run. Ask your person before retrying."
        }
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejections_say_nothing_ran_and_what_to_do() {
        for rejection in [Rejection::Declined, Rejection::Expired] {
            let message = rejection_message(rejection);
            assert!(message.contains("not run"), "{rejection:?}: {message}");
        }
    }

    /// Approved, but OneCLI could not ask whether the statement may
    /// still run: nothing runs, the client may retry, and it is told so in
    /// these words.
    #[test]
    fn an_approval_that_could_not_be_checked_runs_nothing_and_may_be_retried() {
        use proxy::connect::Release;
        let held_back = not_released(&Release::Unavailable).expect("the statement must not run");
        assert_eq!(held_back.kind, RefusalKind::Unavailable);
        assert_eq!(
            held_back.message,
            "This statement was approved, but OneCLI could not check that it may still run; nothing was run. Retry shortly."
        );
        assert_eq!(
            (held_back.status, held_back.reason),
            (502, "release_check_unavailable")
        );

        // A paused session is told so in the words of every door, with what
        // this door did about it.
        assert_eq!(
            not_released(&Release::SessionPaused).map(|held_back| held_back.message),
            Some(
                "This agent session is paused: what started it cannot use its vault now. Nothing was run. It works again when it can. Tell your person."
            )
        );

        // Only a check that could not be asked may be retried. The others
        // are answers, and Go alone runs the statement.
        assert!(not_released(&Release::Go).is_none());
        for answered in [
            Release::SessionPaused,
            Release::SessionOver,
            Release::NoLongerAllowed,
        ] {
            let held_back = not_released(&answered).expect("the statement must not run");
            assert_eq!(held_back.kind, RefusalKind::NotApproved);
            assert!(
                held_back.message.to_lowercase().contains("nothing was run"),
                "{}",
                held_back.message
            );
        }
    }
}

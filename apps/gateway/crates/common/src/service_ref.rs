//! What a request log row names an injected service by: its id and its kind,
//! never its value. Shared by `inject` (each rule carries the ref of the service
//! it came from) and `telemetry` (each event lists the refs it applied), so
//! the event can be built from refs alone and never needs the rule.

use serde::{Deserialize, Serialize};

/// The kind of service a rule's value came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceKind {
    /// A stored secret (any type).
    Secret,
    /// An app connection's credential.
    AppConnection,
}

/// Identity of an injected service. Ids only: safe in a log row and a cache.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServiceRef {
    pub id: String,
    pub kind: ServiceKind,
}

impl ServiceRef {
    #[must_use]
    pub fn secret(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: ServiceKind::Secret,
        }
    }

    #[must_use]
    pub fn app_connection(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: ServiceKind::AppConnection,
        }
    }
}

/// Add `service` to `services` unless it is already there, keeping first-seen order.
pub fn push_unique(services: &mut Vec<ServiceRef>, service: &ServiceRef) {
    if !services.contains(service) {
        services.push(service.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wire_shape_is_snake_case() {
        let json = serde_json::to_string(&ServiceRef::app_connection("c1")).unwrap();
        assert_eq!(json, r#"{"id":"c1","kind":"app_connection"}"#);
        let back: ServiceRef = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ServiceRef::app_connection("c1"));
    }

    #[test]
    fn push_unique_keeps_order_and_drops_repeats() {
        let mut services = Vec::new();
        for service in [
            ServiceRef::secret("b"),
            ServiceRef::secret("a"),
            ServiceRef::secret("b"),
            ServiceRef::app_connection("a"),
        ] {
            push_unique(&mut services, &service);
        }
        assert_eq!(
            services,
            vec![
                ServiceRef::secret("b"),
                ServiceRef::secret("a"),
                ServiceRef::app_connection("a"),
            ]
        );
    }
}

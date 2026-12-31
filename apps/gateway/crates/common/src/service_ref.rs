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

/// Identity of an injected service. Never its value: safe in a log row and a
/// cache.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServiceRef {
    pub id: String,
    pub kind: ServiceKind,
    /// Which of the service's credentials this is. A person who replaces the
    /// credential moves the number and keeps the id: the same service may
    /// then stand for another account. The reference on an injection rule
    /// always carries it. One that only names a service has 0.
    pub version: i32,
}

impl ServiceRef {
    #[must_use]
    pub fn secret(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: ServiceKind::Secret,
            version: 0,
        }
    }

    #[must_use]
    pub fn app_connection(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: ServiceKind::AppConnection,
            version: 0,
        }
    }

    /// This reference, at `version` of the service's credential.
    #[must_use]
    pub fn at(self, version: i32) -> Self {
        Self { version, ..self }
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
        let service = ServiceRef::app_connection("c1").at(3);
        let json = serde_json::to_string(&service).unwrap();
        assert_eq!(json, r#"{"id":"c1","kind":"app_connection","version":3}"#);
        let back: ServiceRef = serde_json::from_str(&json).unwrap();
        assert_eq!(back, service);
        // Without the version it says nothing of the credential: no 0 is assumed.
        let old = r#"{"id":"c1","kind":"app_connection"}"#;
        assert!(serde_json::from_str::<ServiceRef>(old).is_err());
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

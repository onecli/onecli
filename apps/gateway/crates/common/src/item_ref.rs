//! What a request log row names an injected item by: its id and its kind,
//! never its value. Shared by `inject` (each rule carries the ref of the item
//! it came from) and `telemetry` (each event lists the refs it applied), so
//! the event can be built from refs alone and never needs the rule.

use serde::{Deserialize, Serialize};

/// The kind of item a rule's value came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    /// A stored secret (any type).
    Secret,
    /// An app connection's credential.
    AppConnection,
}

/// Identity of an injected item. Ids only: safe in a log row and a cache.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ItemRef {
    pub id: String,
    pub kind: ItemKind,
}

impl ItemRef {
    #[must_use]
    pub fn secret(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: ItemKind::Secret,
        }
    }

    #[must_use]
    pub fn app_connection(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: ItemKind::AppConnection,
        }
    }
}

/// Add `item` to `items` unless it is already there, keeping first-seen order.
pub fn push_unique(items: &mut Vec<ItemRef>, item: &ItemRef) {
    if !items.contains(item) {
        items.push(item.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wire_shape_is_snake_case() {
        let json = serde_json::to_string(&ItemRef::app_connection("c1")).unwrap();
        assert_eq!(json, r#"{"id":"c1","kind":"app_connection"}"#);
        let back: ItemRef = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ItemRef::app_connection("c1"));
    }

    #[test]
    fn push_unique_keeps_order_and_drops_repeats() {
        let mut items = Vec::new();
        for item in [
            ItemRef::secret("b"),
            ItemRef::secret("a"),
            ItemRef::secret("b"),
            ItemRef::app_connection("a"),
        ] {
            push_unique(&mut items, &item);
        }
        assert_eq!(
            items,
            vec![
                ItemRef::secret("b"),
                ItemRef::secret("a"),
                ItemRef::app_connection("a"),
            ]
        );
    }
}

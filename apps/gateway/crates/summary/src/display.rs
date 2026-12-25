//! Canonical display rows for manual-approval summaries, shared by
//! `GET /v2/approvals` (through `pending_approval_row`) and outbound approval
//! webhooks.
//!
//! A change to records (`bulk`) is rendered record by record with every field
//! each record sets, matching the gateway's own record cap
//! ([`crate::bulk::MAX_BULK_ROWS`]). Any row past its character cap says
//! plainly how many characters were omitted.

use serde::{Deserialize, Serialize};

use crate::bulk::{BulkChange, BulkKind, BulkRow, MAX_BULK_ROWS};
use crate::ApprovalSummary;

/// The most plain detail rows shown for one request.
const DETAILS_MAX: usize = 50;
/// The longest a row's label reads before it is cut.
const DETAIL_LABEL_MAX: usize = 120;
/// The longest a plain detail row's text reads before it is cut.
const DETAIL_TEXT_MAX: usize = 3_000;
/// The longest one record of a change to records reads before it is cut.
const RECORD_TEXT_MAX: usize = 50_000;

/// One label/text row shown to an approver for a pending request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayDetail {
    pub label: String,
    pub text: String,
}

impl ApprovalSummary {
    /// Render this summary's approver-facing display rows.
    ///
    /// A change to records (`bulk`) is expanded record by record with every
    /// field each record sets (capped at [`MAX_BULK_ROWS`], plus trailing
    /// `Not shown` / `Also sets` rows when applicable). Every other summary
    /// emits its plain `details` rows (capped at `50`).
    #[must_use]
    pub fn display_details(&self) -> Vec<DisplayDetail> {
        if let Some(bulk) = &self.bulk {
            return bulk_record_rows(bulk)
                .into_iter()
                .map(|(label, value)| DisplayDetail {
                    label: cut_chars(&label, DETAIL_LABEL_MAX),
                    text: cut_chars(&value, RECORD_TEXT_MAX),
                })
                .collect();
        }

        self.details
            .iter()
            .take(DETAILS_MAX)
            .map(|d| DisplayDetail {
                label: cut_chars(&d.label, DETAIL_LABEL_MAX),
                text: cut_chars(&d.value, DETAIL_TEXT_MAX),
            })
            .collect()
    }
}

fn format_with_commas(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (idx, ch) in digits.chars().enumerate() {
        let remaining = digits.len() - idx;
        if idx > 0 && remaining % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn cut_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let kept: String = text.chars().take(max_chars).collect();
    format!(
        "{kept}… ({} more characters not shown)",
        format_with_commas(count - max_chars)
    )
}

fn bulk_field_text(bulk: &BulkChange, row: &BulkRow, field_idx: usize) -> Option<String> {
    let old = if bulk.old_values_read {
        row.old
            .get(field_idx)
            .and_then(|v| v.as_deref())
            .filter(|s| !s.trim().is_empty())
    } else {
        None
    };
    if matches!(bulk.kind, BulkKind::Delete) {
        return old.map(str::to_string);
    }
    let next = row.new.get(field_idx).and_then(|v| v.as_deref())?;
    if matches!(bulk.kind, BulkKind::Create) {
        return Some(if next.trim().is_empty() {
            "(empty)".to_string()
        } else {
            next.to_string()
        });
    }
    let after = if next.trim().is_empty() {
        "(cleared)"
    } else {
        next
    };
    Some(match old {
        None => after.to_string(),
        Some(prev) if prev == next => format!("{next} (unchanged)"),
        Some(prev) => format!("{prev} → {after}"),
    })
}

fn bulk_record_pairs(bulk: &BulkChange, row: &BulkRow) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    if !matches!(bulk.kind, BulkKind::Create) && !row.id.is_empty() {
        pairs.push(("Record ID".to_string(), row.id.clone()));
    }
    for (ctx_idx, column) in bulk.context.iter().enumerate() {
        if let Some(value) = row
            .context
            .get(ctx_idx)
            .and_then(|v| v.as_deref())
            .filter(|s| !s.is_empty())
        {
            pairs.push((column.label.clone(), value.to_string()));
        }
    }
    for (field_idx, field) in bulk.fields.iter().enumerate() {
        if let Some(text) = bulk_field_text(bulk, row, field_idx) {
            pairs.push((field.label.clone(), text));
        }
    }
    pairs
}

fn bulk_record_rows(bulk: &BulkChange) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let [only] = bulk.rows.as_slice() {
        if !matches!(bulk.kind, BulkKind::Create) {
            if let Some(name) = only
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push((bulk.object_label.clone(), name.to_string()));
            }
        }
        out.extend(bulk_record_pairs(bulk, only));
    } else {
        let cap = MAX_BULK_ROWS;
        for (idx, row) in bulk.rows.iter().take(cap).enumerate() {
            let label = row
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("{} {}", bulk.object_label, idx + 1));
            let text = bulk_record_pairs(bulk, row)
                .into_iter()
                .map(|(k, v)| format!("{k}: {v}"))
                .collect::<Vec<_>>()
                .join("\n");
            out.push((label, text));
        }
        if bulk.rows.len() > cap {
            out.push((
                "Not shown".to_string(),
                format!("{} more records", bulk.rows.len() - cap),
            ));
        }
    }
    if !bulk.hidden_fields.is_empty() {
        out.push(("Also sets".to_string(), bulk.hidden_fields.join(", ")));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bulk::BulkField;

    fn field(label: &str) -> BulkField {
        BulkField {
            api: label.to_string(),
            label: label.to_string(),
        }
    }

    fn row(
        id: &str,
        name: Option<&str>,
        new: Vec<Option<&str>>,
        old: Vec<Option<&str>>,
    ) -> BulkRow {
        BulkRow {
            id: id.to_string(),
            name: name.map(str::to_string),
            url: None,
            new: new.into_iter().map(|v| v.map(str::to_string)).collect(),
            old: old.into_iter().map(|v| v.map(str::to_string)).collect(),
            ops: Vec::new(),
            op: None,
            context: Vec::new(),
        }
    }

    fn bulk_summary(bulk: BulkChange) -> ApprovalSummary {
        let mut s = ApprovalSummary::new("Change records");
        s.bulk = Some(bulk);
        s
    }

    #[test]
    fn list_of_new_records_reads_as_a_row_per_record() {
        let summary = bulk_summary(BulkChange {
            kind: BulkKind::Create,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![field("First name"), field("Last name"), field("Email")],
            rows: vec![
                row(
                    "1",
                    Some("Ada Lovelace"),
                    vec![Some("Ada"), Some("Lovelace"), Some("ada@x.test")],
                    Vec::new(),
                ),
                row(
                    "2",
                    None,
                    vec![Some("Alan"), Some("Turing"), None],
                    Vec::new(),
                ),
            ],
            old_values_read: false,
            hidden_fields: Vec::new(),
            context: Vec::new(),
        });

        assert_eq!(
            summary.display_details(),
            vec![
                DisplayDetail {
                    label: "Ada Lovelace".into(),
                    text: "First name: Ada\nLast name: Lovelace\nEmail: ada@x.test".into(),
                },
                DisplayDetail {
                    label: "Contact 2".into(),
                    text: "First name: Alan\nLast name: Turing".into(),
                },
            ]
        );
    }

    #[test]
    fn update_shows_old_and_new_values_context_and_hidden_fields() {
        let mut first = row(
            "003A",
            Some("Ada Lovelace"),
            vec![Some("Canada"), Some("")],
            vec![Some("France"), Some("555")],
        );
        first.context = vec![Some("Acme".into())];
        let second = row(
            "003B",
            None,
            vec![Some("Canada"), Some("556")],
            vec![Some("Canada"), None],
        );

        let summary = bulk_summary(BulkChange {
            kind: BulkKind::Update,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![field("Mailing country"), field("Phone")],
            rows: vec![first, second],
            old_values_read: true,
            hidden_fields: vec!["Fax".into(), "Department".into()],
            context: vec![field("Account")],
        });

        assert_eq!(
            summary.display_details(),
            vec![
                DisplayDetail {
                    label: "Ada Lovelace".into(),
                    text: "Record ID: 003A\nAccount: Acme\nMailing country: France → Canada\nPhone: 555 → (cleared)".into(),
                },
                DisplayDetail {
                    label: "Contact 2".into(),
                    text: "Record ID: 003B\nMailing country: Canada (unchanged)\nPhone: 556".into(),
                },
                DisplayDetail {
                    label: "Also sets".into(),
                    text: "Fax, Department".into(),
                },
            ]
        );
    }

    #[test]
    fn update_without_old_values_read_ignores_old_cells() {
        let summary = bulk_summary(BulkChange {
            kind: BulkKind::Update,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![field("Phone")],
            rows: vec![
                row("003A", None, vec![Some("555")], vec![Some("1")]),
                row("003B", None, vec![Some("")], Vec::new()),
            ],
            old_values_read: false,
            hidden_fields: Vec::new(),
            context: Vec::new(),
        });

        assert_eq!(
            summary.display_details(),
            vec![
                DisplayDetail {
                    label: "Contact 1".into(),
                    text: "Record ID: 003A\nPhone: 555".into(),
                },
                DisplayDetail {
                    label: "Contact 2".into(),
                    text: "Record ID: 003B\nPhone: (cleared)".into(),
                },
            ]
        );
    }

    #[test]
    fn delete_names_each_record_and_what_it_holds_now() {
        let summary = bulk_summary(BulkChange {
            kind: BulkKind::Delete,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![field("Email")],
            rows: vec![
                row(
                    "003A",
                    Some("Ada Lovelace"),
                    Vec::new(),
                    vec![Some("ada@x.test")],
                ),
                row("003B", None, Vec::new(), vec![None]),
            ],
            old_values_read: true,
            hidden_fields: Vec::new(),
            context: Vec::new(),
        });

        assert_eq!(
            summary.display_details(),
            vec![
                DisplayDetail {
                    label: "Ada Lovelace".into(),
                    text: "Record ID: 003A\nEmail: ada@x.test".into(),
                },
                DisplayDetail {
                    label: "Contact 2".into(),
                    text: "Record ID: 003B".into(),
                },
            ]
        );
    }

    #[test]
    fn single_record_update_and_create_expand_fields_as_rows() {
        let mut r = row(
            "006A",
            Some("Big deal"),
            vec![Some("900"), Some("Closed")],
            vec![Some("100"), Some("Closed")],
        );
        r.context = vec![Some("Acme".into())];
        let update = bulk_summary(BulkChange {
            kind: BulkKind::Update,
            object: "Opportunity".into(),
            object_label: "Opportunity".into(),
            fields: vec![field("Amount"), field("Stage")],
            rows: vec![r],
            old_values_read: true,
            hidden_fields: vec!["Description".into(), "Owner".into()],
            context: vec![field("Account")],
        });
        assert_eq!(
            update.display_details(),
            vec![
                DisplayDetail {
                    label: "Opportunity".into(),
                    text: "Big deal".into(),
                },
                DisplayDetail {
                    label: "Record ID".into(),
                    text: "006A".into(),
                },
                DisplayDetail {
                    label: "Account".into(),
                    text: "Acme".into(),
                },
                DisplayDetail {
                    label: "Amount".into(),
                    text: "100 → 900".into(),
                },
                DisplayDetail {
                    label: "Stage".into(),
                    text: "Closed (unchanged)".into(),
                },
                DisplayDetail {
                    label: "Also sets".into(),
                    text: "Description, Owner".into(),
                },
            ]
        );

        let create = bulk_summary(BulkChange {
            kind: BulkKind::Create,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![field("Last name"), field("Title")],
            rows: vec![row(
                "1",
                Some("Hopper"),
                vec![Some("Hopper"), Some("   ")],
                Vec::new(),
            )],
            old_values_read: false,
            hidden_fields: Vec::new(),
            context: Vec::new(),
        });
        assert_eq!(
            create.display_details(),
            vec![
                DisplayDetail {
                    label: "Last name".into(),
                    text: "Hopper".into(),
                },
                DisplayDetail {
                    label: "Title".into(),
                    text: "(empty)".into(),
                },
            ]
        );
    }

    #[test]
    fn bulk_caps_rows_at_max_and_preserves_long_records_up_to_record_limit() {
        let rows: Vec<_> = (1..=203)
            .map(|i| row(&i.to_string(), None, vec![Some("x")], Vec::new()))
            .collect();
        let capped = bulk_summary(BulkChange {
            kind: BulkKind::Create,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![field("Title")],
            rows,
            old_values_read: false,
            hidden_fields: vec!["Fax".into(), "Department".into()],
            context: Vec::new(),
        });
        let details = capped.display_details();
        assert_eq!(details.len(), MAX_BULK_ROWS + 2);
        assert_eq!(
            details[details.len() - 2],
            DisplayDetail {
                label: "Not shown".into(),
                text: "3 more records".into(),
            }
        );
        assert_eq!(
            details[details.len() - 1],
            DisplayDetail {
                label: "Also sets".into(),
                text: "Fax, Department".into(),
            }
        );

        // 40 fields of 100 characters each: past the 3,000 plain-row limit, kept intact under RECORD_TEXT_MAX.
        let val = "x".repeat(100);
        let many_fields: Vec<_> = (0..40).map(|i| field(&format!("Field {i}"))).collect();
        let many_rows = vec![
            BulkRow {
                id: "1".into(),
                name: None,
                url: None,
                new: vec![Some(val.clone()); 40],
                old: Vec::new(),
                ops: Vec::new(),
                op: None,
                context: Vec::new(),
            },
            BulkRow {
                id: "2".into(),
                name: None,
                url: None,
                new: vec![Some(val); 40],
                old: Vec::new(),
                ops: Vec::new(),
                op: None,
                context: Vec::new(),
            },
        ];
        let wide = bulk_summary(BulkChange {
            kind: BulkKind::Create,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: many_fields,
            rows: many_rows,
            old_values_read: false,
            hidden_fields: Vec::new(),
            context: Vec::new(),
        });
        let first = &wide.display_details()[0];
        assert!(first.text.contains("Field 39: "));
        assert!(!first.text.contains("not shown"));
    }

    #[test]
    fn long_plain_detail_states_omitted_character_count() {
        let mut s = ApprovalSummary::new("Send");
        s.details.push(crate::ApprovalDetail {
            label: "Body".into(),
            value: "y".repeat(4_500),
            url: None,
        });
        let details = s.display_details();
        assert_eq!(details.len(), 1);
        assert!(details[0].text.starts_with(&"y".repeat(3_000)));
        assert!(details[0]
            .text
            .ends_with("… (1,500 more characters not shown)"));
    }
}

use dioxus::prelude::*;
use tsunoru::cloud::{Candidate, CreateRequest, CreationRecord, ui::CreatedView};

fn saved() -> CreationRecord {
    CreationRecord {
        accepted: true,
        request: CreateRequest {
            id: "a".repeat(64),
            organizer_capability: "b".repeat(64),
            name: "読書会".into(),
            organizer_note: None,
            time_zone: "Asia/Tokyo".into(),
            candidates: vec![Candidate {
                id: "01".into(),
                local_date: "2027-02-12".into(),
                local_time: "18:30".into(),
            }],
        },
    }
}

#[test]
fn creator_can_find_deletion_without_a_destructive_action_next_to_copy() {
    let html = dioxus_ssr::render_element(rsx! { CreatedView { event: saved().request.event() } });
    assert!(
        html.contains("削除") && html.contains("みんなの回答を確認"),
        "{html}"
    );
    assert!(!html.contains("削除を実行"));
    assert!(!html.contains(&saved().request.organizer_capability));
}

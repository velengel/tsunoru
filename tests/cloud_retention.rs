use dioxus::prelude::*;
use serde_json::{Value, json};
use tsunoru::cloud::{Event as CloudEvent, ui::EventDetails};

fn details(deadline: Option<Value>) -> String {
    let mut payload = json!({
        "id":"trip", "name":"旅行", "time_zone":"Asia/Kathmandu",
        "candidates":[
            {"id":"later","local_date":"2027-03-01","local_time":"00:01"},
            {"id":"earlier","local_date":"2027-02-28","local_time":"19:00"}
        ],
        "future_field":true
    });
    if let Some(value) = deadline {
        payload["deletion_eligible_at"] = value;
    }
    let event: CloudEvent = serde_json::from_value(payload).unwrap();
    assert!(event.valid());
    dioxus_ssr::render_element(rsx! { EventDetails { event, show_candidates:false } })
}

#[test]
fn before_answering_compare_candidates_with_the_server_time_not_the_device_clock() {
    let html = details(Some(json!("2027-03-31T00:01:00+05:45")));
    for text in [
        "自動削除の対象",
        "2027年3月31日 00:01:00",
        "Asia/Kathmandu",
        "UTC+05:45",
        "1日1回",
    ] {
        assert!(html.contains(text), "missing {text}: {html}");
    }
    assert!(!html.contains("候補日時まで残るとは限りません"));
    // Older Workers may still return a creation-based cutoff during rollout.
    let legacy = details(Some(json!("2027-03-01T00:00:59+05:45")));
    assert!(legacy.contains("候補日時まで残るとは限りません"));
}

#[test]
fn past_eligibility_does_not_claim_the_event_is_gone() {
    let html = details(Some(json!("2024-01-01T01:00:00+05:45")));
    assert!(html.contains("2024年1月1日 01:00:00"));
    assert!(html.contains("対象日時を過ぎても") && !html.contains("削除済み"));
}

#[test]
fn unknown_times_do_not_break_the_event_or_promise_indefinite_storage() {
    for value in [
        None,
        Some(Value::Null),
        Some(json!("2027-02-29T12:00:00Z")),
        Some(json!(0)),
    ] {
        let html = details(value);
        assert!(html.contains("旅行") && html.contains("自動削除の対象日時は不明"));
        assert!(html.contains("1日1回"));
    }
}

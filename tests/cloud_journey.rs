use dioxus::prelude::*;

#[test]
fn creation_explains_the_past_only_case_before_submit() {
    let html = render(|| {
        rsx! {
            tsunoru::cloud::ui::CreateForm { busy:false, initial:None, on_submit: |_| {} }
        }
    });
    assert!(html.contains("最後の候補日時から30日"));
    assert!(html.contains("作成直後") && html.contains("次の日次処理"));
}

#[test]
fn pending_creation_does_not_describe_an_unconfirmed_server_deadline() {
    let html = dioxus_ssr::render_element(rsx! {
        tsunoru::cloud::ui::EventDetails { event:event(), persisted:false }
    });
    assert!(html.contains("餃子会") && !html.contains("自動削除"));
}

#[test]
fn entry_explains_invitations_and_link_access_without_a_shared_secret() {
    let html = render(|| rsx! { tsunoru::cloud::ui::AccessEntry {} });
    for phrase in [
        "招待",
        "Google",
        "架空",
        "リンクを知る人",
        "主催者だけ",
        "登録不要",
    ] {
        assert!(html.contains(phrase), "{html}");
    }
    assert!(!html.contains("試用コード") && !html.contains("password"));
}

#[test]
fn responder_can_choose_each_date_without_exposing_organizer_actions() {
    let html = render(
        || rsx! { tsunoru::cloud::ui::AnswerForm { event: event(), initial: None, busy:false, on_submit: |_|{} } },
    );
    assert!(
        html.contains("架空") && html.contains("リンクを知る人") && html.contains("主催者だけ")
    );
    assert_eq!(html.matches("type=\"radio\"").count(), 6);
    assert!(
        html.contains("name=\"availability-first\"")
            && html.contains("name=\"availability-second\"")
    );
    assert!(html.contains("2026年9月15日 19:00") && html.contains("2026年9月16日 19:00"));
    assert!(html.contains("あなたの名前") && html.contains("回答を送る"));
    assert!(!html.contains("summary") && !html.contains("organizer_capability"));
}

fn render(component: fn() -> Element) -> String {
    let mut dom = VirtualDom::new(component);
    dom.rebuild_in_place();
    dioxus_ssr::render(&dom)
}

#[test]
fn shared_link_contains_only_the_event_id_and_manual_copy_fallback() {
    let html =
        dioxus_ssr::render_element(rsx! { tsunoru::cloud::ui::CreatedView { event:event() } });
    assert!(html.contains("value=\"/events/test-event\""));
    assert!(
        html.contains("架空") && html.contains("リンクを知る人") && html.contains("主催者だけ")
    );
    assert!(html.contains("readonly=true") && html.contains("URLをコピー"));
    assert!(!html.contains("capability") && !html.contains("/history"));
}

#[test]
fn accepted_answer_does_not_promise_editing_or_other_peoples_answers() {
    let html = dioxus_ssr::render_element(rsx! { tsunoru::cloud::ui::AnswerAccepted {} });
    assert!(html.contains("回答を送りました") && html.contains("主催者が回答を確認できます"));
    assert!(!html.contains("みんなの回答") && !html.contains("コメント") && !html.contains("編集"));
}

#[test]
fn rejected_creation_form_retains_fields_for_correction() {
    let html = render(|| {
        rsx! {
            tsunoru::cloud::ui::CreateForm {
                busy:false,
                initial:Some(tsunoru::domain::NewEventInput {
                    name:"元のイベント".into(), organizer_note:Some("元のメモ".into()), time_zone:"Invalid/Zone".into(),
                    candidates:vec![tsunoru::domain::CandidateInput{local_date:"2026-09-15".into(),local_time:"19:00".into()}],
                }),
                on_submit: |_| {},
            }
        }
    });
    assert!(
        html.contains("元のイベント") && html.contains("元のメモ") && html.contains("Invalid/Zone")
    );
    assert!(html.contains("2026年9月15日 19:00") && html.contains("候補を削除"));
}

fn event() -> tsunoru::cloud::Event {
    use tsunoru::cloud::{Candidate, Event};
    Event {
        id: "test-event".into(),
        name: "餃子会".into(),
        time_zone: "Asia/Tokyo".into(),
        organizer_note: None,
        deletion_eligible_at: None,
        candidates: vec![
            Candidate {
                id: "first".into(),
                local_date: "2026-09-15".into(),
                local_time: "19:00".into(),
            },
            Candidate {
                id: "second".into(),
                local_date: "2026-09-16".into(),
                local_time: "19:00".into(),
            },
        ],
    }
}

#[derive(Default)]
struct MemoryStore {
    values: std::cell::RefCell<std::collections::BTreeMap<String, String>>,
    fail: std::cell::Cell<bool>,
}
impl tsunoru::cloud::Store for MemoryStore {
    fn read(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.values.borrow().get(key).cloned())
    }
    fn write(&self, key: &str, value: &str) -> Result<(), String> {
        if self.fail.get() {
            Err("unavailable".into())
        } else {
            self.values.borrow_mut().insert(key.into(), value.into());
            Ok(())
        }
    }
    fn remove(&self, key: &str) -> Result<(), String> {
        self.values.borrow_mut().remove(key);
        Ok(())
    }
}

#[test]
fn lost_creation_response_reloads_the_identical_id_authority_and_payload() {
    use tsunoru::cloud::*;
    let store = MemoryStore::default();
    let record = CreationRecord {
        request: CreateRequest {
            id: "a".repeat(64),
            name: "餃子会".into(),
            organizer_capability: "b".repeat(64),
            time_zone: "Asia/Tokyo".into(),
            organizer_note: Some("夕食".into()),
            candidates: event().candidates,
        },
        accepted: false,
    };
    save_creation(&store, "scope-a", &record).unwrap();
    let loaded = load_creation(&store, "scope-a").unwrap().unwrap();
    assert!(loaded == record);
    assert!(load_creation(&store, "scope-b").unwrap().is_none());
    assert!(
        load_organizer(&store, "scope-b", &record.request.id)
            .unwrap()
            .is_none()
    );
    assert!(
        load_organizer(&store, "scope-a", &record.request.id)
            .unwrap()
            .as_deref()
            == Some(&record.request.organizer_capability)
    );
    // A later event must not remove the earlier organizer's retained authority.
    let mut later = record.clone();
    later.request.id = "c".repeat(64);
    later.request.organizer_capability = "d".repeat(64);
    save_creation(&store, "scope-a", &later).unwrap();
    assert!(
        load_organizer(&store, "scope-a", &record.request.id)
            .unwrap()
            .as_deref()
            == Some(&record.request.organizer_capability)
    );
}

#[test]
fn storage_failure_does_not_replace_the_durable_pending_operation() {
    use tsunoru::cloud::*;
    let store = MemoryStore::default();
    let record = ResponseRecord {
        revoked: false,
        event_id: "test-event".into(),
        capability: "a".repeat(64),
        answer: Answer {
            respondent_name: "同名".into(),
            availabilities: vec![Selection {
                candidate_id: "first".into(),
                availability: tsunoru::domain::Availability::Maybe,
            }],
        },
        accepted: false,
    };
    save_response(&store, &record).unwrap();
    store.fail.set(true);
    let mut changed = record.clone();
    changed.answer.respondent_name = "別の内容".into();
    assert!(save_response(&store, &changed).is_err());
    assert!(load_response(&store, "test-event").unwrap() == Some(record));
}

#[test]
fn response_reload_preserves_the_accepted_marker_and_rejects_corrupt_storage() {
    use tsunoru::cloud::*;
    let store = MemoryStore::default();
    let record = ResponseRecord {
        revoked: false,
        event_id: "test-event".into(),
        capability: "a".repeat(64),
        answer: Answer {
            respondent_name: "私".into(),
            availabilities: vec![Selection {
                candidate_id: "first".into(),
                availability: tsunoru::domain::Availability::Available,
            }],
        },
        accepted: true,
    };
    save_response(&store, &record).unwrap();
    assert!(load_response(&store, "test-event").unwrap() == Some(record));
    store
        .values
        .borrow_mut()
        .insert("tsunoru.cloud.creation.v1".into(), "{broken".into());
    assert!(load_creation(&store, "scope-a").unwrap().is_none());
    store
        .values
        .borrow_mut()
        .insert(creation_key("scope-a"), "{broken".into());
    assert!(load_creation(&store, "scope-a").is_err());
}

#[test]
fn answers_and_result_columns_match_candidate_ids_instead_of_response_order() {
    use tsunoru::{cloud::*, domain::Availability::*};
    let event = event();
    let choices =
        std::collections::BTreeMap::from([("second".into(), Maybe), ("first".into(), Available)]);
    let answer = Answer::prepare(&event, " 同名 ", &choices).unwrap();
    assert_eq!(answer.respondent_name, "同名");
    let responses = vec![ResponseView {
        response_id: "r".into(),
        respondent_name: "同名".into(),
        availabilities: vec![
            Selection {
                candidate_id: "second".into(),
                availability: Maybe,
            },
            Selection {
                candidate_id: "first".into(),
                availability: Available,
            },
        ],
    }];
    let matrix = response_matrix(&event, &responses).unwrap();
    assert_eq!(matrix.responses[0].availabilities, vec![Available, Maybe]);
    let missing = std::collections::BTreeMap::from([("first".into(), Available)]);
    assert!(Answer::prepare(&event, "私", &missing).is_err());
    let mut extra = choices;
    extra.insert("foreign".into(), Unavailable);
    assert!(Answer::prepare(&event, "私", &extra).is_err());
}

#[test]
fn read_only_details_include_the_dates_without_an_editable_form() {
    let html =
        dioxus_ssr::render_element(rsx! { tsunoru::cloud::ui::EventDetails { event:event() } });
    assert!(html.contains("2026年9月15日 19:00") && html.contains("2026年9月16日 19:00"));
    assert!(!html.contains("回答を送る"));
}

#[test]
fn revoked_edit_explains_the_original_and_who_to_contact() {
    let error = tsunoru::cloud::api::ApiError {
        status: 403,
        code: "response_revoked".into(),
    };
    let message = error.message();
    assert!(message.contains("元の回答") && message.contains("主催者") && message.contains("再送"));
}

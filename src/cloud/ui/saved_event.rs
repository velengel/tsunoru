use super::{CreatedView, LoadFailure, api};
use crate::cloud::{CreationRecord, Event, Store, load_creation};
use dioxus::prelude::*;

pub(super) fn check_current(
    store: &impl Store,
    scope: &str,
    expected: Option<&CreationRecord>,
) -> Result<(), String> {
    if load_creation(store, scope)?.as_ref() != expected {
        return Err(
            "別の画面で作成記録が変わったため、上書きしませんでした。ページを読み直してください。"
                .to_owned(),
        );
    }
    Ok(())
}

// A persisted acknowledgement is not proof the link is still live.
#[component]
pub(super) fn SavedEvent(event_id: String) -> Element {
    let mut loaded = use_resource(move || {
        let id = event_id.clone();
        async move { api::event(&id).await }
    });
    rsx! { SavedResult { result: loaded(), on_retry: move |_| loaded.restart() } }
}

#[component]
fn SavedResult(
    result: Option<Result<Event, api::ApiError>>,
    on_retry: EventHandler<()>,
) -> Element {
    match result {
        None => rsx! { p { role:"status", "共有リンクを確認しています…" } },
        Some(Ok(event)) => rsx! { CreatedView { event } },
        Some(Err(error)) if error.status == 404 && error.code == "event_not_found" => rsx! {
            section { class: "message-card cloud-card",
                h1 { "保存していた予定は見つかりません" }
                p { "削除された可能性があります。この端末の記録から予定を作り直すことはありません。" }
            }
        },
        Some(Err(_)) => rsx! {
            LoadFailure { message: "共有リンクを確認できませんでした。作成記録は端末に残っています。", on_retry }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::{Candidate, CreateRequest, creation_key};

    struct OtherTab(String);
    impl Store for OtherTab {
        fn read(&self, key: &str) -> Result<Option<String>, String> {
            assert_eq!(key, creation_key("owner"));
            Ok(Some(self.0.clone()))
        }
        fn write(&self, _: &str, _: &str) -> Result<(), String> {
            unreachable!()
        }
        fn remove(&self, _: &str) -> Result<(), String> {
            unreachable!()
        }
    }

    #[test]
    fn stale_tab_cannot_clear_or_acknowledge_another_creation() {
        let current = CreationRecord {
            accepted: false,
            request: CreateRequest {
                id: "a".repeat(64),
                organizer_capability: "b".repeat(64),
                name: "予定".into(),
                organizer_note: None,
                time_zone: "Asia/Tokyo".into(),
                candidates: vec![Candidate {
                    id: "01".into(),
                    local_date: "2027-02-03".into(),
                    local_time: "12:00".into(),
                }],
            },
        };
        let store = OtherTab(serde_json::to_string(&current).unwrap());
        check_current(&store, "owner", Some(&current)).unwrap();
        assert!(check_current(&store, "owner", None).is_err());
        let mut stale = current;
        stale.request.id = "c".repeat(64);
        assert!(check_current(&store, "owner", Some(&stale)).is_err());
    }

    #[test]
    fn reloading_a_missing_or_unconfirmed_event_never_displays_the_old_link() {
        for (result, expected) in [
            (None, "確認しています"),
            (
                Some(Err(api::ApiError {
                    status: 404,
                    code: "event_not_found".into(),
                })),
                "見つかりません",
            ),
            (
                Some(Err(api::ApiError {
                    status: 0,
                    code: "network_error".into(),
                })),
                "もう一度読み込む",
            ),
        ] {
            let mut dom = VirtualDom::new_with_props(
                |result| rsx! { SavedResult { result, on_retry: |_| {} } },
                result,
            );
            dom.rebuild_in_place();
            let html = dioxus_ssr::render(&dom);
            assert!(html.contains(expected), "{html}");
            assert!(!html.contains("share-url") && !html.contains("イベントを作りました"));
        }
    }
}

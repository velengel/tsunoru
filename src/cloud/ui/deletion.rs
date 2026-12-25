use super::{LocalStore, api, browser, load_organizer};
use crate::cloud::Store;
use dioxus::prelude::*;

const DEVICE_NOTICE: &str =
    "端末に保存された作成内容・回答・鍵や、すでに開いた画面の内容は消えません。";

pub(super) fn cancel<T: 'static>(
    mut confirming: Signal<bool>,
    mut restore_focus: Signal<bool>,
    mut summary: Resource<T>,
) {
    // restart alone keeps the old value until the request finishes.
    summary.clear();
    summary.restart();
    restore_focus.set(true);
    confirming.set(false);
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Confirm,
    Acknowledged,
    Sending,
    Deleted,
    Denied,
    Missing,
    Unknown,
}

impl Stage {
    fn begin(&mut self, store: &impl Store, scope: &str, id: &str, expected: &str) -> bool {
        if *self != Self::Acknowledged {
            return false;
        }
        if !matches!(load_organizer(store, scope, id), Ok(Some(current)) if current == expected) {
            *self = Self::Denied;
            return false;
        }
        *self = Self::Sending;
        true
    }

    fn outcome(result: Result<(), api::ApiError>) -> Self {
        match result {
            Ok(()) => Self::Deleted,
            Err(error) if error.needs_access() || error.status == 403 => Self::Denied,
            Err(error) if error.status == 404 && error.code == "event_not_found" => Self::Missing,
            Err(_) => Self::Unknown,
        }
    }
}

#[component]
pub(super) fn DeleteFlow(
    name: String,
    event_id: String,
    scope: String,
    authority: String,
    on_cancel: EventHandler<()>,
) -> Element {
    let mut stage = use_signal(|| Stage::Confirm);
    rsx! {
        DeleteView {
            name, stage: stage(),
            on_check: move |checked| {
                if matches!(stage(), Stage::Confirm | Stage::Acknowledged) {
                    stage.set(if checked { Stage::Acknowledged } else { Stage::Confirm });
                }
            },
            on_cancel: move |_| {
                if matches!(stage(), Stage::Confirm | Stage::Acknowledged) {
                    on_cancel.call(());
                }
            },
            on_confirm: move |_| {
                if !stage.write().begin(&LocalStore, &scope, &event_id, &authority) {
                    return;
                }
                let id = event_id.clone();
                let key = authority.clone();
                spawn(async move {
                    let result = api::delete_event(&id, &key).await;
                    stage.set(Stage::outcome(result));
                });
            },
        }
    }
}

#[component]
fn DeleteView(
    name: String,
    stage: Stage,
    on_check: EventHandler<bool>,
    on_cancel: EventHandler<()>,
    on_confirm: EventHandler<()>,
) -> Element {
    if matches!(stage, Stage::Confirm | Stage::Acknowledged) {
        return rsx! {
            section {
                class: "cloud-card delete-confirm",
                aria_labelledby: "delete-heading",
                onkeydown: move |event| {
                    if event.key() == Key::Escape {
                        event.prevent_default();
                        on_cancel.call(());
                    }
                },
                h1 { id: "delete-heading", "この予定を削除しますか？" }
                h2 { id: "delete-name", dir: "auto", "{name}" }
                div { id: "delete-impact",
                    p { "予定、候補日時、主催者メモと、削除するまでに届いた全回答をサーバーから削除します。" }
                    p { "共有リンクは無効になり、閲覧も回答もできなくなります。" }
                    strong { "この操作は取り消せません。" }
                }
                p { class: "field-help", "{DEVICE_NOTICE}" }
                div { class: "delete-actions",
                    button {
                        id: "delete-cancel", class: "secondary-button", r#type: "button",
                        aria_describedby: "delete-name delete-impact",
                        onmounted: move |_| browser::focus("delete-cancel"),
                        onclick: move |_| on_cancel.call(()),
                        "キャンセル"
                    }
                    label { class: "delete-check",
                        input {
                            r#type: "checkbox", checked: stage == Stage::Acknowledged,
                            onchange: move |event| on_check.call(event.checked()),
                        }
                        "予定名と削除される内容を確認しました"
                    }
                    button {
                        class: "primary-button delete-execute", r#type: "button",
                        aria_describedby: "delete-name delete-impact",
                        disabled: stage != Stage::Acknowledged,
                        onclick: move |_| on_confirm.call(()),
                        "予定と全回答を削除する"
                    }
                }
            }
        };
    }
    let (title, description) = match stage {
        Stage::Sending => ("削除しています…", "結果が表示されるまでお待ちください。"),
        Stage::Deleted => (
            "予定を削除しました",
            "全回答を削除し、共有リンクを無効にしました。",
        ),
        Stage::Denied => (
            "削除の権限を確認できません",
            "作成したブラウザーとGoogleアカウントでログインし直してください。",
        ),
        Stage::Missing => ("予定が見つかりません", "すでに削除された可能性があります。"),
        Stage::Unknown => (
            "削除できたか確認できません",
            "通信が途切れても削除が完了している場合があります。接続を確認し、予定を読み直してください。",
        ),
        Stage::Confirm | Stage::Acknowledged => unreachable!(),
    };
    rsx! {
        section { key: "{title}", class: "cloud-card delete-confirm",
            h1 { id: "delete-result", tabindex: "-1", onmounted: move |_| browser::focus("delete-result"), "{title}" }
            div { role: "status",
                p { "{description}" }
                if stage != Stage::Denied {
                    p { dir: "auto", "{name}" }
                }
            }
            if stage != Stage::Sending {
                p { class: "field-help", "{DEVICE_NOTICE}" }
                if matches!(stage, Stage::Unknown | Stage::Denied) {
                    a { class: "text-link", href: "", "予定を読み直す" }
                } else {
                    a { class: "primary-button link-button", href: "/", "作成画面に戻る" }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_rechecks_before_redisplaying_the_link_and_answers() {
        use std::{cell::Cell, rc::Rc};
        type Observation = Rc<Cell<Option<[bool; 4]>>>;
        let observed = Rc::new(Cell::new(None));
        let mut dom = VirtualDom::new_with_props(
            |observed: Observation| {
                let confirming = use_signal(|| true);
                let restore_focus = use_signal(|| false);
                let mut summary = use_resource(|| async { "fresh" });
                use_hook(move || {
                    summary.set(Some("old link and answers"));
                    let previous = summary.task();
                    cancel(confirming, restore_focus, summary);
                    observed.set(Some([
                        confirming(),
                        restore_focus(),
                        summary().is_none(),
                        summary.task() != previous,
                    ]));
                });
                rsx! {}
            },
            observed.clone(),
        );
        dom.rebuild_in_place();
        let [confirming, restore, empty, restarted] = observed.get().expect("cancel observed");
        assert!(!confirming && restore);
        assert!(
            empty && restarted,
            "stale summary cleared: {empty}, request restarted: {restarted}"
        );
    }

    struct ReadOnlyKey(Option<String>);
    impl Store for ReadOnlyKey {
        fn read(&self, key: &str) -> Result<Option<String>, String> {
            assert_eq!(key, "tsunoru.cloud.organizer.v2.owner.event");
            Ok(self.0.clone())
        }
        fn write(&self, _: &str, _: &str) -> Result<(), String> {
            panic!("deletion must not rewrite local records")
        }
        fn remove(&self, _: &str) -> Result<(), String> {
            panic!("deletion must not remove local records")
        }
    }

    fn render(stage: Stage) -> String {
        let mut dom = VirtualDom::new_with_props(
            |stage| rsx! { DeleteView { name: "読書会", stage, on_check: |_| {}, on_cancel: |_| {}, on_confirm: |_| {} } },
            stage,
        );
        dom.rebuild_in_place();
        dioxus_ssr::render(&dom)
    }

    #[test]
    fn confirmation_names_the_target_and_scope_before_native_cancel_and_confirm() {
        let view = render(Stage::Confirm);
        for text in [
            "読書会",
            "全回答",
            "共有リンクは無効",
            "取り消せません",
            "鍵",
            "消えません",
        ] {
            assert!(view.contains(text), "{view}");
        }
        assert_eq!(view.matches("<button").count(), 2);
        assert_eq!(view.matches("type=\"button\"").count(), 2);
        assert!(view.contains("type=\"checkbox\"") && view.contains("disabled"));
        assert!(!render(Stage::Acknowledged).contains("disabled"));
        assert!(view.find("キャンセル").unwrap() < view.find("予定と全回答を削除する").unwrap());
        assert!(!view.contains("share-url"));
    }

    #[test]
    fn confirmation_requires_the_same_saved_key_and_only_sends_once() {
        let key = "a".repeat(64);
        for value in [None, Some("b".repeat(64)), Some("invalid".into())] {
            let mut stage = Stage::Acknowledged;
            assert!(!stage.begin(&ReadOnlyKey(value), "owner", "event", &key));
            assert!(stage == Stage::Denied);
        }
        let mut stage = Stage::Confirm;
        let store = ReadOnlyKey(Some(key.clone()));
        assert!(!stage.begin(&store, "owner", "event", &key));
        stage = Stage::Acknowledged;
        assert!(stage.begin(&store, "owner", "event", &key));
        assert!(!stage.begin(&store, "owner", "event", &key));
        assert!(!render(stage).contains("<button"));
    }

    #[test]
    fn only_confirmed_success_claims_deletion_and_no_result_offers_a_second_delete() {
        for (status, code, expected) in [
            (0, "network_error", "削除できたか確認できません"),
            (0, "invalid_response", "削除できたか確認できません"),
            (401, "unauthorized", "権限"),
            (403, "forbidden", "権限"),
            (404, "event_not_found", "見つかりません"),
            (500, "internal_error", "読み直す"),
        ] {
            let view = render(Stage::outcome(Err(api::ApiError {
                status,
                code: code.into(),
            })));
            assert!(view.contains(expected), "{view}");
            assert!(!view.contains("削除しました") && !view.contains("<button"));
        }
        let done = render(Stage::outcome(Ok(())));
        assert!(done.contains("削除しました") && done.contains("作成画面に戻る"));
        assert!(!done.contains("share-url") && !done.contains("<button"));
    }
}

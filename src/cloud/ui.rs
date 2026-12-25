//! The limited browser journey: enter, create, answer, and view organizer results.
mod deletion;
mod saved_event;

use super::{
    Answer, Candidate, CreateRequest, CreationRecord, Event, ResponseRecord, Store, api,
    creation_key, load_creation, load_organizer, load_response, response_matrix, save_creation,
    save_response,
};
use crate::{
    browser::{self, LocalStore},
    domain::{
        Availability, CandidateInput, EventCreationDraft, EventCreationErrors, NewEventInput,
    },
    shared_ui::{
        CandidateDateTimePicker, DEFAULT_CANDIDATE_TIME, OrganizerResponseMatrixView,
        format_local_start,
    },
};
use dioxus::prelude::*;
use std::collections::BTreeMap;

const CLOUD_CSS: Asset = asset!("/assets/cloud.css");
const GOOGLE_SIGNIN_JS: Asset = asset!("/assets/google-signin.js");
const EVENT_RETURN_JS: Asset = asset!("/assets/event-return.js");

#[derive(Clone, PartialEq)]
enum Access {
    Checking,
    Required,
    Ready(String),
    Failed,
    SigningOut,
    LogoutFailed,
}

#[derive(Clone, PartialEq, Routable)]
enum CloudRoute {
    #[route("/")]
    Create {},
    #[route("/events/:id/summary")]
    Organizer { id: String },
    #[route("/events/:id")]
    Shared { id: String },
    #[route("/:..segments")]
    Missing { segments: Vec<String> },
}

#[component]
pub fn CloudApp() -> Element {
    rsx! {
        document::Meta { name: "robots", content: "noindex, nofollow" }
        document::Link { rel: "icon", href: crate::FAVICON }
        document::Link { rel: "stylesheet", href: crate::MAIN_CSS }
        document::Link { rel: "stylesheet", href: CLOUD_CSS }
        document::Script { src: Some(EVENT_RETURN_JS.to_string()), defer: Some(true) }
        main { class: "app-shell cloud-shell", Router::<CloudRoute> {} }
    }
}

#[component]
fn Protected(id: Option<String>) -> Element {
    let mut access = use_context_provider(|| Signal::new(Access::Checking));
    let logout = move |_: MouseEvent| {
        access.set(Access::SigningOut);
        spawn(async move {
            match api::organizer_logout().await {
                Ok(()) => {
                    let _ = LocalStore.write(
                        "tsunoru.cloud.session-change",
                        &browser::random_key().unwrap_or_default(),
                    );
                    access.set(Access::Required);
                }
                Err(_) => access.set(Access::LogoutFailed),
            }
        });
    };
    rsx! {
        document::Script { src: Some(GOOGLE_SIGNIN_JS.to_string()), defer: Some(true) }
        div { id: "organizer-page",
            match access() {
                Access::Checking => rsx! {
                    p { role: "status", "ログインを確認しています…" }
                    // Only the current check can mount components that read saved organizer data.
                    input { id:"organizer-check", r#type:"hidden", oninput:move |event| {
                        let result = event.value();
                        access.set(match result.as_str() {
                            "required" => Access::Required,
                            scope if super::valid_key(scope) => Access::Ready(result),
                            _ => Access::Failed,
                        });
                    } }
                    a { class:"text-link", href:"", "もう一度読み込む" }
                },
                Access::Required => rsx! { AccessEntry {} },
                Access::Failed => rsx! {
                    section { class: "message-card", h1 { "主催者のログインを確認できませんでした" }
                        p { "接続を確認してください。繰り返す場合は運営者に設定の確認を依頼してください。" }
                        a { class: "text-link", href: "", "もう一度読み込む" }
                    }
                },
                Access::SigningOut => rsx! { p { role:"status", "ログアウトしています…" } },
                Access::LogoutFailed => rsx! {
                    p { role:"alert", "ログアウトを確認できません。端末を離れる前にもう一度お試しください。" }
                    button { class:"secondary-button", onclick: logout, "ログアウトを再試行" }
                },
                Access::Ready(scope) => rsx! {
                    button { id:"session-retry", hidden:true, class:"secondary-button", "接続できません。ログインを再確認する" }
                    div { id:"organizer-private", hidden:true, "data-scope":scope.clone(),
                        CloudHeader { on_logout: logout }
                        if let Some(id) = id {
                            OrganizerPage { key:"{id}", id, scope:scope.clone() }
                        } else {
                            CreationPage { scope:scope.clone() }
                        }
                    }
                },
            }
        }
    }
}

#[component]
pub fn AccessEntry() -> Element {
    let nonce = use_signal(|| browser::random_key().unwrap_or_default());
    rsx! {
        section { class: "cloud-access creation-form", aria_labelledby: "access-heading",
            a { class: "wordmark", href: "/", "TSUNORU" }
            h1 { id: "access-heading", tabindex: "-1", onmounted: move |_| browser::focus("access-heading"), "主催者ログイン" }
            p { "イベントを作成・管理できるのは招待された方だけです。作成したブラウザーで同じGoogleアカウントに再ログインしてください。" }
            div { id: "google-signin-button", class: "google-signin-button", role: "group", aria_label: "Googleでログイン", "data-nonce": nonce() }
            p { id: "signin-status", role: "status", "Googleログインを準備しています…" }
            a { class:"text-link", href:"", "ログインをやり直す" }
            p { "回答は登録不要です。主催者から届いたリンクを開いてください。" }
            SharingNotice {}
        }
    }
}

#[component]
fn SharingNotice() -> Element {
    rsx! {
        p { class:"field-help sharing-notice",
            strong { "架空の予定と仮名でお試しください。" }
            "リンクを知る人は誰でも、イベント名・候補日時・主催者メモを読み、ログインせずに回答できます。名前と都合の一覧を見られるのは、このイベントの主催者だけです。"
        }
    }
}

fn deletion_notice(event: &Event) -> Element {
    let eligible = event
        .deletion_eligible_at
        .as_deref()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok());
    let Some(eligible) = eligible else {
        return rsx! {
            p { class:"field-help sharing-notice",
                strong { "自動削除の対象日時は不明です。" }
                "1日1回の自動削除があります。日時が不明でも、無期限に保存されるとは限りません。"
            }
        };
    };
    let local = eligible.naive_local();
    let display = local.format("%Y年%-m月%-d日 %H:%M:%S");
    let offset = eligible.offset();
    // Creation rejects ambiguous wall times. Candidates and the supplied
    // deadline are in the same event zone, even across a DST transition.
    let later_candidate = event.candidates.iter().any(|candidate| {
        let start = format!("{} {}", candidate.local_date, candidate.local_time);
        chrono::NaiveDateTime::parse_from_str(&start, "%Y-%m-%d %H:%M")
            .is_ok_and(|start| start > local)
    });
    rsx! {
        p { class:"field-help sharing-notice",
            strong { "自動削除の対象：{display}（{event.time_zone}、UTC{offset}）から" }
            "イベントと回答は1日1回の処理で削除されます。対象日時を過ぎても、処理が済むまでは表示されることがあります。"
            if later_candidate {
                strong { "対象日時より後の候補があります。候補日時まで残るとは限りません。" }
            }
        }
    }
}

#[component]
fn CloudHeader(on_logout: Option<EventHandler<MouseEvent>>) -> Element {
    let mut help_open = use_signal(|| false);
    use_effect(move || {
        if help_open() {
            browser::focus("help-close");
        }
    });
    rsx! {
        header { class: "cloud-header",
            a { class: "wordmark", href: "/", "TSUNORU" }
            button { id: "help-button", class: "help-button", r#type: "button", aria_label: "使い方を開く", onclick: move |_| help_open.set(true), "?" }
            if let Some(logout) = on_logout {
                button { class: "text-link", r#type: "button", onclick: move |event| logout.call(event), "ログアウト" }
            }
        }
        if help_open() {
            div { class: "help-backdrop", role: "presentation", onclick: move |_| { help_open.set(false); browser::focus("help-button"); },
                section { class: "help-dialog", role: "dialog", aria_modal: "true", aria_labelledby: "help-heading", onkeydown: move |event| { if event.key().to_string() == "Escape" { help_open.set(false); browser::focus("help-button"); } }, onclick: move |event| event.stop_propagation(),
                    div { id: "help-focus-start", class: "help-focus-guard", tabindex: "0", aria_label: "使い方の先頭", onfocus: move |_| browser::focus("help-close") }
                    button { id: "help-close", class: "help-close", r#type: "button", aria_label: "使い方を閉じる", onclick: move |_| { help_open.set(false); browser::focus("help-button"); }, "閉じる" }
                    h2 { id: "help-heading", "TSUNORUの使い方" }
                    ol {
                        li { strong { "作成" } "：候補日時を入力してイベントを作ります。" }
                        li { strong { "共有" } "：表示されたURLを参加者へ送ります。" }
                        li { strong { "回答" } "：参加者はログインせず、○・△・×を選んで送信します。" }
                        li { strong { "集計" } "：主催者は「みんなの回答」で候補を比較できます。" }
                    }
                    p { class: "field-help", "Escキーまたは閉じるボタンでこの説明を閉じられます。" }
                    div { id: "help-focus-end", class: "help-focus-guard", tabindex: "0", aria_label: "使い方の末尾", onfocus: move |_| browser::focus("help-close") }
                }
            }
        }
    }
}

fn handle_error(error: api::ApiError, mut access: Signal<Access>, mut message: Signal<String>) {
    if error.needs_access() {
        access.set(Access::Required);
    } else {
        message.set(error.message().to_owned());
    }
}

#[component]
fn Create() -> Element {
    rsx! { Protected {} }
}

#[component]
fn CreationPage(scope: String) -> Element {
    let scope = use_signal(|| scope);
    let access = use_context::<Signal<Access>>();
    let mut record = use_signal(|| None::<CreationRecord>);
    let mut initial = use_signal(|| None::<NewEventInput>);
    let mut loaded = use_signal(|| false);
    let mut storage_failed = use_signal(|| false);
    let mut message = use_signal(String::new);
    let mut busy = use_signal(|| false);
    let mut conflict = use_signal(|| false);
    use_effect(move || {
        match load_creation(&LocalStore, &scope()) {
            Ok(saved) => record.set(saved),
            Err(error) => {
                message.set(error);
                storage_failed.set(true);
            }
        }
        loaded.set(true);
    });
    let mut submit = move |next: CreationRecord| {
        if busy() {
            return;
        }
        // A reloaded pending operation must still be writable before re-sending.
        if let Err(error) = saved_event::check_current(&LocalStore, &scope(), record().as_ref())
            .and_then(|_| save_creation(&LocalStore, &scope(), &next))
        {
            message.set(error);
            return;
        }
        record.set(Some(next.clone()));
        busy.set(true);
        message.set(String::new());
        spawn(async move {
            match api::create(&next.request, &scope()).await {
                Ok(()) => {
                    if let Err(error) =
                        saved_event::check_current(&LocalStore, &scope(), Some(&next))
                    {
                        message.set(error);
                        busy.set(false);
                        return;
                    }
                    let mut accepted = next;
                    accepted.accepted = true;
                    // A failed acknowledgement write leaves the durable request
                    // retryable; the server has already confirmed this creation.
                    let _ = save_creation(&LocalStore, &scope(), &accepted);
                    record.set(Some(accepted));
                }
                Err(error) if error.status == 400 && error.code == "invalid_request" => {
                    // This API error guarantees validation stopped before any
                    // database write. Only this response permits editing anew.
                    match saved_event::check_current(&LocalStore, &scope(), Some(&next))
                        .and_then(|_| LocalStore.remove(&creation_key(&scope())))
                    {
                        Ok(()) => {
                            initial.set(Some(next.request.input()));
                            record.set(None);
                            message.set("日時やタイムゾーンを確認してください。夏時間の切り替えで存在しない時刻や、二通りになる時刻は保存できません。".to_owned());
                        }
                        Err(error) => message.set(error),
                    }
                }
                Err(error) if error.status == 409 && error.code == "event_conflict" => {
                    conflict.set(true);
                    message.set(
                        "同じリンクで作成できません。削除済みか、保存内容が一致していません。"
                            .to_owned(),
                    );
                }
                Err(error) => handle_error(error, access, message),
            }
            busy.set(false);
        });
    };
    if !loaded() {
        return rsx! { p { role: "status", "保存した内容を確認しています…" } };
    }
    if let Some(saved) = record() {
        if saved.accepted || conflict() {
            let event_id = saved.request.id.clone();
            return rsx! {
                if saved.accepted {
                    saved_event::SavedEvent { key: "{event_id}", event_id }
                } else {
                    section { class:"message-card cloud-card",
                        h1 { "送信途中のイベント" }
                        h2 { "{saved.request.name}" }
                        p { "別のイベントを作ると、この端末の送信途中の作成記録は消えます。予定ごとの鍵は残ります。" }
                    }
                }
                StatusMessage { message: message() }
                button { class: "secondary-button cloud-new-event", onclick: move |_| {
                    match saved_event::check_current(&LocalStore, &scope(), Some(&saved))
                        .and_then(|_| LocalStore.remove(&creation_key(&scope()))) {
                        Ok(()) => { record.set(None); initial.set(None); conflict.set(false); message.set(String::new()); },
                        Err(error) => message.set(error),
                    }
                }, "別のイベントを作る" }
            };
        }
        let event = saved.request.event();
        return rsx! {
            section { class: "creation-form cloud-card",
                h1 { "送信途中のイベント" }
                EventDetails { event, persisted:false }
                p { "保存した内容で送信を確かめます。同じ内容を再送しても、イベントは増えません。" }
                StatusMessage { message: message() }
                button { class: "primary-button", disabled: busy(), onclick: move |_| submit(saved.clone()),
                    if busy() { "保存しています…" } else { "保存した内容で再送する" }
                }
            }
        };
    }
    rsx! {
        section { class: "creation-layout cloud-create",
            header { class: "page-heading", p { class: "eyebrow", "友人と仲間の日程調整" }
                h1 { "日程をつのる" } p { class: "lead", "候補の日を選んで、みんなに都合を聞きましょう。" }
            }
            div {
                StatusMessage { message: message() }
                if !storage_failed() {
                    CreateForm { busy: busy(), initial:initial(), on_submit: move |input: NewEventInput| {
                        match browser::random_key().and_then(|id| browser::random_key().map(|cap| CreateRequest::new(input,id,cap))) {
                            Ok(request) => submit(CreationRecord { request, accepted:false }),
                            Err(error) => message.set(error),
                        }
                    } }
                }
            }
        }
    }
}

#[component]
pub fn CreateForm(
    busy: bool,
    initial: Option<NewEventInput>,
    on_submit: EventHandler<NewEventInput>,
) -> Element {
    let mut name = use_signal(|| {
        initial
            .as_ref()
            .map(|input| input.name.clone())
            .unwrap_or_default()
    });
    let mut note = use_signal(|| {
        initial
            .as_ref()
            .and_then(|input| input.organizer_note.clone())
            .unwrap_or_default()
    });
    let date = use_signal(String::new);
    let time = use_signal(|| DEFAULT_CANDIDATE_TIME.to_owned());
    let candidates = use_signal(|| {
        initial
            .as_ref()
            .map(|input| input.candidates.clone())
            .unwrap_or_default()
    });
    let mut zone = use_signal(|| {
        initial
            .as_ref()
            .map(|input| input.time_zone.clone())
            .unwrap_or_default()
    });
    let mut errors = use_signal(EventCreationErrors::default);
    use_effect(move || {
        if initial.is_none()
            && let Some(value) = browser::time_zone()
        {
            zone.set(value);
        }
    });
    let current_errors = errors();
    rsx! {
        form { class: "creation-form", novalidate: true, onsubmit: move |event| {
            event.prevent_default(); if busy { return; }
            let input = EventCreationDraft { name:name(), organizer_note:note(),time_zone:zone(),candidates:candidates(),
                pending_candidate:CandidateInput { local_date:date(),local_time:time() } }.prepare();
            match input {
                Ok(input) => { errors.set(EventCreationErrors::default()); on_submit.call(input); },
                Err(error) => {
                    let target = if error.name.is_some() { "event-name" }
                        else if error.organizer_note.is_some() { "organizer-note" }
                        else if error.candidates.is_some() { "candidate-time" }
                        else { "event-time-zone" };
                    errors.set(error); browser::focus(target);
                }
            }
        },
            SharingNotice {}
            div { class: "field-group", label { r#for: "event-name", "イベント名" }
                input { id:"event-name", r#type:"text", value:"{name}", required:true, maxlength:100, disabled:busy,
                    aria_invalid: current_errors.name.is_some(), aria_describedby:"event-name-error", oninput:move |event| name.set(event.value()) }
                if let Some(error) = &current_errors.name { p { id:"event-name-error", class:"field-error", role:"alert", "{error}" } }
            }
            div { class: "field-group", label { r#for:"organizer-note", "主催者メモ（任意・リンク先に表示）" }
                textarea { id:"organizer-note", value:"{note}", maxlength:500, rows:3, disabled:busy, aria_describedby:"organizer-note-error", oninput:move |event| note.set(event.value()) }
                if let Some(error) = &current_errors.organizer_note { p { id:"organizer-note-error", class:"field-error", role:"alert", "{error}" } }
            }
            CandidateDateTimePicker { candidates, candidate_date:date, candidate_time:time, errors, id_prefix:"candidate" }
            div { class:"field-group", label { r#for:"event-time-zone", "候補日時のタイムゾーン" }
                input { id:"event-time-zone", value:"{zone}", r#type:"text", maxlength:64, disabled:busy,
                    oninput: move |event| zone.set(event.value()), placeholder:"Asia/Tokyo", aria_describedby:"zone-help zone-error" }
                p { id:"zone-help", class:"field-help", "候補は全員にこのタイムゾーンの時刻で表示します。日本なら Asia/Tokyo です。" }
                if let Some(error) = &current_errors.time_zone { p { id:"zone-error", class:"field-error", role:"alert", "{error}" } }
            }
            p { class:"field-help sharing-notice",
                "イベントと回答は最後の候補日時から30日（720時間）後に自動削除の対象になります。"
                strong { "すべての候補が30日以上前なら、作成直後でも次の日次処理で削除されます。" }
            }
            button { class:"primary-button", r#type:"submit", disabled:busy, if busy { "保存しています…" } else { "イベントを作る" } }
        }
    }
}

#[component]
pub fn CreatedView(event: Event) -> Element {
    let path = format!("/events/{}", event.id);
    let summary = format!("{path}/summary");
    rsx! {
        section { class:"success-card cloud-card", aria_labelledby:"created-heading", "data-live-event":event.id.clone(),
            h1 { id:"created-heading", tabindex:"-1", onmounted:move |_| browser::focus("created-heading"), "イベントを作りました" }
            h2 { "{event.name}" }
            SharingNotice {}
            p { "回答用のURLを、都合を聞きたい人へ渡してください。" }
            ShareLink { path:path.clone() }
            nav { class:"success-actions", aria_label:"作成したイベントを開く",
                a { class:"primary-button link-button", href:"{path}", "回答用ページを開く" }
                a { class:"secondary-button link-button", href:"{summary}", "みんなの回答を確認" }
            }
            p { class:"field-help", "予定の削除は「みんなの回答を確認」から行えます。" }
            p { class:"field-help", "回答の確認には、このブラウザーと作成時のGoogleアカウントが必要です。ログアウトしてもこの端末に作成内容と鍵が残ります。" }
        }
    }
}

#[component]
fn ShareLink(path: String) -> Element {
    let url = browser::absolute_url(&path);
    let mut message = use_signal(String::new);
    rsx! {
        div { class:"share-field", label { r#for:"share-url", "回答用の共有URL" }
            div { class:"share-controls",
                input { id:"share-url", r#type:"url", value:"{url}", readonly:true }
                button { class:"secondary-button", r#type:"button", onclick:move |_| {
                    let value=url.clone(); async move {
                        message.set(if browser::copy(&value).await { "URLをコピーしました。" } else { "URLを選択してコピーしてください。" }.to_owned());
                    }
                }, "URLをコピー" }
            }
            p { class:"copy-status", aria_live:"polite", "{message}" }
        }
    }
}

#[component]
fn Shared(id: String) -> Element {
    rsx! { div { key:"{id}", CloudHeader {} ResponsePage { id } } }
}

#[component]
fn ResponsePage(id: String) -> Element {
    let query = id.clone();
    let mut loaded = use_resource(move || {
        let id = query.clone();
        async move { api::event(&id).await }
    });
    match loaded() {
        Some(Ok(event)) => rsx! { ResponseEditor { key:"{event.id}", event } },
        Some(Err(error)) => {
            rsx! { LoadFailure { message:error.message().to_owned(), on_retry:move |_| loaded.restart() } }
        }
        None => rsx! { p { role:"status", "イベントを読み込んでいます…" } },
    }
}

#[component]
fn ResponseEditor(event: Event) -> Element {
    let mut saved = use_signal(|| None::<ResponseRecord>);
    let mut loaded = use_signal(|| false);
    let mut storage_failed = use_signal(|| false);
    let mut message = use_signal(String::new);
    let mut busy = use_signal(|| false);
    let mut editing = use_signal(|| false);
    let id = event.id.clone();
    use_effect(move || {
        match load_response(&LocalStore, &id) {
            Ok(record) => saved.set(record),
            Err(error) => {
                message.set(error);
                storage_failed.set(true);
            }
        }
        loaded.set(true);
    });
    let mut submit = move |record: ResponseRecord| {
        if busy() {
            return;
        }
        if let Err(error) = save_response(&LocalStore, &record) {
            message.set(error);
            return;
        }
        saved.set(Some(record.clone()));
        busy.set(true);
        message.set(String::new());
        spawn(async move {
            match api::respond(&record).await {
                Ok(()) => {
                    let mut record = record;
                    record.accepted = true;
                    let _ = save_response(&LocalStore, &record);
                    saved.set(Some(record));
                    editing.set(false);
                }
                Err(error) if error.revoked() => {
                    let mut record = record;
                    record.revoked = true;
                    let _ = save_response(&LocalStore, &record);
                    saved.set(Some(record));
                }
                Err(error) => message.set(error.message().to_owned()),
            }
            busy.set(false);
        });
    };
    let current = saved();
    let live_id = event.id.clone();
    rsx! {
        article { class:"public-event cloud-card", "data-live-event":live_id, "data-sending":busy().to_string(),
            EventDetails { event:event.clone(), show_candidates:storage_failed() || current.as_ref().is_some_and(|r| r.accepted && !editing()) }
            if !loaded() { p { role:"status", "保存した回答を確認しています…" } }
            else if let Some(record)=current {
                if record.revoked {
                    p { role:"alert", class:"form-error", "{super::EDIT_REVOKED}" }
                    p { "変更案（未送信）" }
                    SavedAnswer { event:event.clone(), answer:record.answer.clone() }
                } else if record.accepted && !editing() {
                    AnswerAccepted {}
                    button { class:"secondary-button", disabled:busy(), onclick:move |_| editing.set(true), "回答を編集する" }
                } else if record.accepted && editing() {
                    AnswerForm { event:event.clone(), initial:Some(record.answer.clone()), busy:busy(), on_submit:move |answer: Answer| {
                        submit(ResponseRecord { event_id:event.id.clone(), capability:record.capability.clone(), answer, revoked:false, accepted:false });
                    } }
                }
                else {
                    p { "送信途中の回答があります。保存した内容で再送できます。" }
                    SavedAnswer { event:event.clone(), answer:record.answer.clone() }
                    button { class:"primary-button", disabled:busy(), onclick:move |_| submit(record.clone()),
                        if busy() { "送信しています…" } else { "保存した回答を再送する" }
                    }
                }
            } else if storage_failed() {
                SharingNotice {}
                p { "回答と編集用の鍵を安全に保存できないため、送信できません。このブラウザーの保存設定を確認してください。" }
            } else {
                AnswerForm { event:event.clone(), initial:None, busy:busy(), on_submit:move |answer: Answer| {
                    match browser::random_key() {
                        Ok(capability) => submit(ResponseRecord { event_id:event.id.clone(),capability,answer,revoked:false,accepted:false }),
                        Err(error) => message.set(error),
                    }
                } }
            }
            StatusMessage { message:message() }
        }
    }
}

#[component]
pub fn EventDetails(
    event: Event,
    #[props(default = true)] show_candidates: bool,
    #[props(default = true)] persisted: bool,
) -> Element {
    rsx! {
        h1 { "{event.name}" }
        if let Some(note)=&event.organizer_note { blockquote { class:"organizer-note", "{note}" } }
        p { class:"field-help", "{event.time_zone} の時刻で表示しています。" }
        if persisted { {deletion_notice(&event)} }
        if show_candidates {
            ul { class:"cloud-saved-answer",
                for candidate in &event.candidates {
                    li { "{format_local_start(&candidate.local_date,&candidate.local_time)}" }
                }
            }
        }
    }
}

#[component]
pub fn AnswerForm(
    event: Event,
    initial: Option<Answer>,
    busy: bool,
    on_submit: EventHandler<Answer>,
) -> Element {
    let initial_name = initial
        .as_ref()
        .map(|answer| answer.respondent_name.clone())
        .unwrap_or_default();
    let initial_choices: BTreeMap<String, Availability> = initial
        .as_ref()
        .map(|answer| {
            answer
                .availabilities
                .iter()
                .map(|choice| (choice.candidate_id.clone(), choice.availability))
                .collect()
        })
        .unwrap_or_default();
    let mut name = use_signal(|| initial_name);
    let mut choices = use_signal(|| initial_choices);
    let mut message = use_signal(String::new);
    let mut unavailable = use_signal(|| false);
    let submit_event = event.clone();
    rsx! {
        form { class:"availability-form", novalidate:true, onsubmit:move |event| {
            event.prevent_default(); if busy || unavailable() { return; }
            match Answer::prepare(&submit_event,&name(),&choices()) {
                Ok(answer) => { message.set(String::new()); on_submit.call(answer); },
                Err(error) => {
                    let target = if name().trim().is_empty() || name().chars().count() > 100 || name().chars().any(char::is_control) {
                        "respondent-name".to_owned()
                    } else {
                        submit_event.candidates.iter().find(|candidate| !choices().contains_key(&candidate.id))
                            .map(|candidate| format!("availability-{}-available",candidate.id))
                            .unwrap_or_else(|| "respondent-name".to_owned())
                    };
                    message.set(error); browser::focus(&target);
                },
            }
        },
            SharingNotice {}
            p { class:"field-help", "このブラウザーに回答と編集用の鍵を保存します。共有端末は避けてください。" }
            div { class:"field-group", label { r#for:"respondent-name", "あなたの名前" }
                input { id:"respondent-name", value:"{name}", r#type:"text", maxlength:100, required:true, disabled:busy,
                    oninput:move |event| name.set(event.value()) }
            }
            p { id:"availability-help", class:"field-help", "すべての候補に、○・△・×で回答してください。" }
            for candidate in &event.candidates {
                { let id=candidate.id.clone(); rsx! {
                    AnswerChoice { key:"{id}", candidate:candidate.clone(), selected:choices().get(&id).copied(), disabled:busy,
                        on_select:move |availability| { choices.write().insert(id.clone(),availability); } }
                } }
            }
            StatusMessage { message:message() }
            if !name().is_empty() || !choices.read().is_empty() || unavailable() {
                input { r#type:"hidden", "data-keep-input":"", oninput:move |_| unavailable.set(true) }
            }
            if unavailable() {
                p { role:"alert", class:"form-error", "予定が見つからないため、回答は送れません。入力内容はこの画面に残っています。" }
            }
            button { class:"primary-button", r#type:"submit", disabled:busy || unavailable(), if busy { "送信しています…" } else { "回答を送る" } }
        }
    }
}

#[component]
pub fn AnswerChoice(
    candidate: Candidate,
    selected: Option<Availability>,
    disabled: bool,
    on_select: EventHandler<Availability>,
) -> Element {
    let label = format_local_start(&candidate.local_date, &candidate.local_time);
    rsx! {
        fieldset { class:"availability-candidate", disabled,
            legend { time { datetime:"{candidate.local_date}T{candidate.local_time}", "{label}" } }
            div { class:"availability-options",
                for value in [Availability::Available,Availability::Maybe,Availability::Unavailable] {
                    { let input_id=format!("availability-{}-{}",candidate.id,value.storage_value()); rsx! {
                        input { id:input_id.clone(), class:"availability-radio", r#type:"radio", name:"availability-{candidate.id}",
                            value:value.storage_value(), checked:selected==Some(value), required:true,
                            aria_label:value.accessible_label(), onchange:move |_| on_select.call(value) }
                        label { class:"availability-option-label", r#for:input_id,
                            span { class:"availability-symbol", aria_hidden:"true", "{value.symbol()}" }
                            span { "{value.short_label()}" }
                        }
                    } }
                }
            }
        }
    }
}

#[component]
fn SavedAnswer(event: Event, answer: Answer) -> Element {
    rsx! {
        p { "回答者：{answer.respondent_name}" }
        ul { class:"cloud-saved-answer",
            for candidate in event.candidates {
                { let selection=answer.availabilities.iter().find(|choice|choice.candidate_id==candidate.id);
                  let value=selection.map(|choice|choice.availability.accessible_label()).unwrap_or("未回答");
                  rsx! { li { "{format_local_start(&candidate.local_date,&candidate.local_time)}：{value}" } }
                }
            }
        }
    }
}

#[component]
pub fn AnswerAccepted() -> Element {
    rsx! {
        section { class:"response-success", role:"status", aria_labelledby:"answer-accepted",
            h2 { id:"answer-accepted", tabindex:"-1", onmounted:move |_| browser::focus("answer-accepted"), "回答を送りました" }
            p { "主催者が回答を確認できます。このブラウザーでは送信済みの回答を保持しています。" }
        }
    }
}

#[component]
fn Organizer(id: String) -> Element {
    rsx! { Protected { id } }
}

#[component]
fn OrganizerPage(id: String, scope: String) -> Element {
    let mut access = use_context::<Signal<Access>>();
    let mut authority = use_signal(|| None::<String>);
    let mut message = use_signal(String::new);
    let mut confirming = use_signal(|| false);
    let mut restore_focus = use_signal(|| false);
    let authority_id = id.clone();
    let authority_scope = scope.clone();
    use_effect(
        move || match load_organizer(&LocalStore, &authority_scope, &authority_id) {
            Ok(value) => authority.set(value),
            Err(error) => message.set(error),
        },
    );
    let query = id.clone();
    let mut result = use_resource(move || {
        let id = query.clone();
        let cap = authority();
        async move {
            let Some(cap) = cap else {
                return Ok(None);
            };
            let event = api::event(&id).await?;
            let responses = api::responses(&id, &cap).await?;
            let matrix = response_matrix(&event, &responses).map_err(|_| api::ApiError {
                status: 0,
                code: "invalid_response".to_owned(),
            })?;
            Ok::<_, api::ApiError>(Some((event, matrix)))
        }
    });
    // The effect runs on every result change and keeps hooks unconditional.
    use_effect(move || {
        if result().is_some_and(|value| value.is_err_and(|error| error.needs_access())) {
            access.set(Access::Required);
        }
    });
    if authority().is_none() {
        return rsx! {
            section { class:"message-card cloud-card", h1 { "主催者の回答確認" }
                p { "作成したブラウザーとGoogleアカウントが必要です。別のアカウントなら、ログアウトして再ログインしてください。" }
                StatusMessage { message:message() }
                a { class:"text-link", href:format!("/events/{id}"), "回答用ページを開く" }
            }
        };
    }
    if confirming()
        && let Some(Ok(Some((event, _)))) = result()
        && let Some(key) = authority()
    {
        return rsx! {
            deletion::DeleteFlow {
                name: event.name, event_id: id, scope, authority: key,
                on_cancel: move |_| deletion::cancel(confirming, restore_focus, result),
            }
        };
    }
    rsx! {
        section { class:"cloud-results",
            h1 { "みんなの回答" }
            match result() {
                Some(Ok(Some((event,matrix)))) => rsx! {
                    h2 { "{event.name}" }
                    {deletion_notice(&event)}
                    p { "{matrix.responses.len()}人が回答しました。" }
                    OrganizerResponseMatrixView { matrix, show_suggestions: true }
                    SharingNotice {}
                    ShareLink { path:format!("/events/{}",event.id) }
                },
                Some(Err(error)) => rsx! {
                    p { id:"summary-error", role:"alert", class:"form-error", tabindex:"-1",
                        onmounted: move |_| {
                            if restore_focus() {
                                restore_focus.set(false);
                                browser::focus("summary-error");
                            }
                        },
                        "{error.message()}"
                    }
                },
                _ => rsx! { p { role:"status", "回答を読み込んでいます…" } },
            }
            button { class:"secondary-button", r#type:"button", disabled:result.state()==UseResourceState::Pending,
                onclick:move |_| result.restart(), "回答を更新" }
            if matches!(result(), Some(Ok(Some(_)))) && result.state() != UseResourceState::Pending {
                div { class: "delete-entry", "data-live-event":id,
                    button {
                        id: "delete-event", class: "secondary-button", r#type: "button",
                        onmounted: move |_| {
                            if restore_focus() {
                                restore_focus.set(false);
                                browser::focus("delete-event");
                            }
                        },
                        onclick: move |_| confirming.set(true),
                        "この予定を削除…"
                    }
                }
            }
        }
    }
}

#[component]
fn Missing(segments: Vec<String>) -> Element {
    let _ = segments;
    rsx! { section { class:"message-card", h1 { "ページが見つかりません" } a { href:"/", "新しい日程をつのる" } } }
}

#[component]
fn LoadFailure(message: String, on_retry: EventHandler<()>) -> Element {
    rsx! { section { class:"message-card", h1 { "イベントを開けませんでした" } p { role:"alert", "{message}" }
    button { class:"secondary-button", r#type:"button", onclick:move |_|on_retry.call(()), "もう一度読み込む" } } }
}

#[component]
fn StatusMessage(message: String) -> Element {
    rsx! { if !message.is_empty() { p { class:"form-error", role:"alert", "{message}" } } }
}

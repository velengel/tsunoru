# ADR 0084 招待した主催者

## context

[ADR 0060](0060-organizer-google-auth-anonymous-respondents.md) の本人確認だけでは、Google アカウントを持つ全員が作成できる。[Google の検証手順](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) はアカウントの識別にメールではなく sub を指定する。

## decision

Worker は主催者操作のたびに、検証済みの Google sub に対応する本人がサーバー側の招待リストにいることを必須とする。

## rejected options

- メールや表示名の一致ではアカウントを一意に識別できない。
- 設定欠落時に試用コードへ戻すと、招待外でも作成できる。

## consequences

招待と取消に運用作業が要る。旧 Bearer、試用 Cookie とその発行経路は廃止し、旧実 URL smoke は使えない。設定不備なら主催者機能を停止する。

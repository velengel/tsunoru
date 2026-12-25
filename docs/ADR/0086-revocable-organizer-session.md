# ADR 0086 主催者の退場

## context

Cookie の削除だけではコピーした値が有効期限まで使える。発行と検証の版も食い違っていた。Google への再ログイン後も、別人に端末の作成記録を復元してはならない。

## decision

主催者セッションを D1 に登録し、退場したセッションの再利用を拒否する。

## rejected options

- 署名の版だけを揃えても、本人の退場後に個別失効できない。
- 生の sub をブラウザーの保存キーにすると識別情報を余分に残す。

## consequences

照合に D1 読み取りが増える。ID トークンの [nonce](https://developers.google.com/identity/gsi/web/reference/js-reference#nonce) ごとに一度だけ発行し、退場後も期限まで再使用を防ぐ。端末の作成記録を分ける識別子には認可の効力を持たせない。

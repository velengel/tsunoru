# Cloudflare 招待制の試用版

招待した主催者だけが Google で本人確認して架空の予定を作る。リンクの転送先でもイベント名、候補日時、主催者メモを閲覧し、登録せずに回答できる。実名や実際の予定は入力しない。回答一覧は同じアカウントと作成したブラウザーの両方が必要。開催日確定、一般公開、端末間の復旧は対象外。

## ローカル確認（実アカウント・外部環境は不要）

`cloud/rust-worker` で実行する。Deno と Dioxus のコマンド名が同じ環境では、先に `~/.cargo/bin/dx --version` が Dioxus 0.7.10 であることを確認する。

```sh
npm ci --ignore-scripts
npm run check
cargo test --locked
cargo check --locked --target wasm32-unknown-unknown
cargo clippy --locked --target wasm32-unknown-unknown -- -D warnings
cargo fmt --check
PATH="$HOME/.cargo/bin:$PATH" npm run build:app
```

`npm run check` は一時的な Miniflare と D1 で実 Worker を呼ぶ。合成した Google ID トークンに署名し、公開鍵取得だけをローカルで置き換える。実際の認証経路を変えるテスト用の設定はない。ブラウザー試験は別途、生成物 `build/index.js`、`build/index_bg.wasm` と `build/public/` を同じ検証用 origin に置く。`test/identity.mjs` の settings と outboundService を Miniflare に渡し、Google ボタンだけを検証用に置換する。ボタンが受け取る nonce と署名対象の nonce を一致させる。資産一覧は `build/asset-sha256.txt`。

## 運用手順（別途承認された環境だけ）

The canonical app origin `https://staging.tsunoru.velengel.com` is recorded in `staging-origin.json`. Keep `https://tsunoru-staging.kounakadora528.workers.dev` as a migration-only fallback. Use only the canonical origin for new links and Google sign-in.

1. 更新前に対象の Worker・DB・バックアップ・復元時点・既存の表と列を照合する。アクセスを停止してから、既存の旧 staging DB には `migrate-invited.sql` を一度だけ適用する。空の専用 DB に限り代わりに `schema.sql` を使う。両方を適用しない。旧行の件数不変、owner_hash がすべて NULL、セッション表が空であることを確認する。部分適用や別スキーマなら開放せず、原因を調べる。旧行の所有者を推定して埋めない。
2. [Google の Web クライアント](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid) に正規 origin を登録し、同じ値を APP_ORIGIN に、公開クライアント ID を GOOGLE_CLIENT_ID に設定する。クライアントシークレットは使わない。旧 Worker のまま Google 設定を有効化すると旧行が読めるので、更新完了まで外部アクセスを遮断する。
3. 招待する本人を別経路で確認し、信頼できる本人確認済みの管理記録から [Google の検証済み sub](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) を取得する。メール、氏名、自己申告値を代用しない。照合できなければ招待を保留する。ID トークンや Cookie の送付は求めない。
4. [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) に INVITED_GOOGLE_SUBS（空でない文字列の JSON 配列、形式例 `["synthetic-alice","synthetic-bob"]`）と ORGANIZER_SESSION_SECRET（独立した乱数32バイトを16進64文字にした値）を登録する。値は Git・引数・ログ・画面・アセットに残さない。旧 STAGING_API_TOKEN は不要。設定不足時は主催者操作が503になる。コード入力や Bearer で代替できない。
5. 同じビルドの Worker と CSR を組にして更新する。下記の確認が通るまで試用を再開しない。失敗時はアクセスを止め、互換性のある招待制の版に戻す。旧コード版へ戻して公開しない。
6. 取消は該当 sub をリストから外す。全員を止める場合は主催者設定を無効にする。既存セッションも次の操作から拒否する。再招待前に対象セッションを失効し、漏えい時や対象不明時には署名用の秘密値を更新して全員を再ログインさせる。公開済みのリンクは招待取消では消えない。必要なら取消前に作成者が削除する。
7. D1 を復元した場合は、次の再開条件をすべて満たすまで試用を再開しない。

### D1 復元後の再開条件

**復元後に秘密値を更新しても、過去の Google ID トークンは期限まで有効な場合がある。** 復元した時点より後に使用した nonce（一度使った本人確認の目印）の記録が消えると、以前のトークンを新しいセッションと交換できてしまう。

1. 正規ドメイン・旧ドメインなど全経路で外部アクセスを止め、処理中のログインがなくなったことを確認する。最後に本人確認を受理し得た時刻の上限を UTC で記録する。これを T とする。バックアップの取得時刻や復元先の時刻は起点にしない。最後の受理時刻が不明なら、全経路の停止と処理完了を確認した時刻を T にする。
2. 復元した DB のスキーマを確認し、必要なら移行する。全セッションを失効（`UPDATE organizer_sessions SET revoked=1`）し、ORGANIZER_SESSION_SECRET を更新する。旧 Cookie を拒否しても、まだ認証を再開しない。
3. 復元時点以降の削除・回答鍵失効・招待取消を別保管の運用記録から再適用する。対象・処理時刻・操作の種類を保護して記録し、鍵や回答本文は残さない。削除は回答選択→回答→候補→イベントの順に同じ対象を一括処理する。対象が不明なら再開しない。
4. **T から少なくとも12時間（43,200秒）、全経路で本人確認の受け付けを停止する。** [検証処理](src/organizer_auth.rs) は受理時の残存期間が12時間を超えるトークンと、期限に達したトークンを拒む。そのため、T が 00:00 UTC なら 12:00 UTC が最も早い再開時刻になる。復元前にもっと長い期間を許した版があれば、その最長値で待つ。時計の誤差を安全側に加算し、時刻や上限を確認できなければ停止を続ける。途中で受け付けを再開した場合は停止と失効をやり直し、T を取り直す。
5. 再開可能時刻に達してから隔離した確認環境で、過去の本人確認が期限切れで拒否されること、旧 Cookie の401、削除済みリンクの404、失効済み編集の403、旧行の非公開を確認する。過去の実トークンは保存・再送せず、期限境界は `cargo test --locked restore_wait`、署名と復元の挙動は `npm run check` の合成データで検証する。確認時刻と結果を記録したうえで、現行手順を満たしたら再開する。

イベントと回答は、作成から30日を超えた後、[1日1回の日次処理](wrangler.toml)で削除する。予定の候補が先の日付でも、削除は延期しない。日次処理では期限切れのセッションも消す。

`GET /api/events/{id}` の `deletion_eligible_at` は、[削除条件](src/cleanup.rs)を初めて満たす秒をイベントの時差付きで示す。たとえば、東京で1月1日 10:00:00 に作成すると、1月31日 10:00:01 から対象になる。処理が済むまでは対象日時を過ぎても閲覧や回答ができる。対象日時は回答の締め切りではない。

回答画面と主催者の回答確認画面は、作成時刻が 0、不正、未来、または時間帯が不明で日時を計算できない場合（`null`）や、旧版の応答に項目がない場合に「不明」と表示する。削除対象からの除外を意味しない。表示のためのデータ移行は不要。

## 現行の確認手順

旧 `npm run verify:staging-smoke` は通信前にエラー終了する。実環境での確認は配備・実アカウント利用が許可された場合だけ行う。架空のイベントを一つだけ作り、応答が不明なときは同じブラウザーの保存内容で再確認する。

- 主催者 A が作成。別の未ログインのブラウザーでリンクから閲覧、仮名で回答、編集する。作成ブラウザーの A だけが訂正後の一覧を読めることを確認する。
- 別タブで退場し、一覧に戻っても以前の回答が見えないことを確かめる。招待者 B で開いても一覧は出ない。A で再ログインし、作成したブラウザーで一覧を再確認する。未招待者は作成できない。320px とキーボード操作を別々に確認する。
- 試験後は A の同一セッションと固有鍵で下記 DELETE を使い、共有 URL の404を確認してログアウトする。失敗した場合は対象と処理状況を記録し、削除を確認するまで完了扱いにしない。

## 認証と保存

`POST /api/organizer/session` はブラウザーのランダムな nonce と ID トークンを受け取り、Google 公開鍵による RS256 署名、発行者、宛先、有効期限、nonce、招待を確認する。12時間のホスト限定 HttpOnly / Secure / SameSite=Lax Cookie を発行する。GET は現在のログインと端末保存先を分ける storage_scope を返し、DELETE はサーバー側でも失効させる。書き込みには完全一致する Origin が必須。API 応答は no-store。保護された操作は [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) 内でもセッションと所有者を確認する。

ブラウザーは送信前に内容と固有鍵を保存する。ログアウトしても端末上の記録は消えない。アカウント別の保存先は画面上の取り違えを防ぐが、端末利用者によるストレージの直接閲覧を防ぐものではない。匿名回答は同じブラウザーで再編集するため、共有端末を使わない。

## Event API

作成にはログインと GET session の storage_scope を指定した `x-creation-scope` が必要。一覧・削除・回答鍵失効には本人のセッションとイベント固有鍵が必要。閲覧と回答は匿名で、編集は有効な回答鍵でのみ行う。

JSON bodies are limited to 64 KiB while streaming. IDs use 1–64 ASCII letters, digits, `_`, or `-`; names use 1–100 trimmed characters. Events accept 1–20 candidates and an optional 500-character organizer note. The Worker validates calendar dates, clock times, IANA zones and unique local datetimes. DST gaps and folds are rejected because a candidate must identify one instant.

| Method/path | Additional credential | Request and result |
| --- | --- | --- |
| `POST /api/events` | `organizer_capability` in JSON | `{id,name,time_zone,organizer_note,candidates:[{id,local_date,local_time}],organizer_capability}`; first create 201 `{id,name}`, identical authorized retry 200, changed/wrong-owner retry 409 |
| `GET /api/events/:id` | none | `{id,name,time_zone,organizer_note,candidates:[{id,local_date,local_time}]}`; no capabilities or private answers |
| `POST /api/events/:id/responses` | `x-response-capability` | `{respondent_name,availabilities:[{candidate_id,availability}]}`; 201 `{event_id,response_id}`, same capability retry/update 200; revoked capability 403 |
| `GET /api/events/:id/responses` | `x-organizer-capability` | `{responses:[{response_id,respondent_name,availabilities:[{candidate_id,availability}]}]}`; wrong capability 403 |
| `DELETE /api/events/:id/responses/:response_id/capability` | `x-organizer-capability` | Organizer-only response capability revocation; success 200 `{revoked:true}`, wrong capability 403, unknown response 404 |
| `DELETE /api/events/:id` | `x-organizer-capability` | Deletes the event, candidates, responses and answers atomically; success 200 `{deleted:true}`, wrong capability 403 |

Every candidate must be answered exactly once with `available`, `maybe`, or `unavailable`. Display names may repeat; they never identify ownership. D1 keeps capability and normalized payload hashes. Authorization, complete candidate sets and writes are checked within one batch. Competing retries cannot mix answers; a statement failure rolls the whole batch back.

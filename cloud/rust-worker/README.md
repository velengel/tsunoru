# Cloudflare 招待制の試用版

実際の予定を扱う場合は[実利用先の準備と停止](friends-release.md)を参照。以下は架空データ専用。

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

### 予定と回答の保存期限

イベントの時間帯で最後の候補日時を決め、そこから30日（720時間）後にイベントと回答が自動削除の対象になる。東京で最後の候補が1月1日 10:00 なら、1月31日 10:00:00 から対象になる。作成日時や回答の更新日時は起点にしない。夏時間をまたぐと、現地では候補と異なる時刻になることがある。

`GET /api/events/{id}` の `deletion_eligible_at` は [削除判定](src/cleanup.rs) と同じ日時を時差付きで示す。実際に削除するのは [毎日 03:00 UTC](wrangler.toml) に予定した処理で、対象日時と一致するとは限らない。処理前なら対象日時を過ぎても閲覧・回答できる。**候補がすべて30日以上前なら、作成直後でも次の処理で消える。** 早めに消す場合は本人確認とイベント固有鍵を使って主催者が削除する。

### 日次処理の失敗を確認するとき

[実行履歴](https://developers.cloudflare.com/workers/configuration/cron-triggers/#view-past-events) は Cloudflare の Workers & Pages → 対象の Worker → Settings → Trigger Events → View events で確認する。毎日 03:00 UTC の実行が記録され、結果が成功しているかを見る。記録がない場合も成功扱いにしない。新設・改名直後には反映に時間がかかる。

Worker が D1 の失敗を受け取ると、[日次処理の戻り値](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) を固定名 `tsunoru_scheduled_cleanup_failed` のエラーで拒否する。実行結果はローカルの Miniflare で `exception` になる。生の例外や対象の ID は通知に載せない。実行時間超過などはこの固定名を伴わない場合があるので、[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) を利用中なら cron の `$workers.outcome` が `ok` 以外の記録も調べる。外部への通知は追加していない。

失敗時は D1 の稼働状況・利用上限・適用済みの表を確認する。すでに成功したページを巻き戻さず、原因を取り除いてから次の実行結果と対象件数を照合する。成功しても、欠損などで保留した予定は残る。失敗と保留を区別し、調査用に回答や鍵をログへ出さない。

### 既存の試用データを切り替えるとき

1. 招待制のスキーマに期限列の追加や一括更新は不要。切り替え前に旧版の作成日起点の日次処理と新版を重ねない。旧版に戻す場合も、開催前の予定を作成日で消さないよう、日次処理の再開前に判定を確認する。
2. 承認済みの隔離環境で、切り替え対象の複製に対して新しい取得処理で対象日時を確認する。初回で消える予定、残る予定、判定不能な予定とその関連行の件数を照合する。過去だけの候補も含め、消えてはいけないものがあれば切り替えを保留する。実環境を検証用の削除先にしない。
3. 所有者のない旧行は非公開のまま自動削除しない。作成記録が不正（0、未来など）、候補の欠損、作成内容との不一致、時間帯や日時の解釈不能などの場合も保留する。公開可能な予定では対象日時を `null` とし、旧版で項目がない場合と同様に「不明」と表示する。作成日での代用や所有者の推定をせず、保留分は保護した元記録と照合して別途扱う。
4. 日次処理は32件ずつ読み取り、判定時と内容が変わっていない予定だけを回答選択・回答・候補・予定の順に一括削除する。処理の成否だけでなく、処理後の件数、残った対象と保留理由を確認する。ページ単位で確定するため、途中失敗なら確定済み分を戻さず原因を解消して再実行する。セッションと回数制限の整理は別に行う。
5. [#44](https://github.com/velengel/tsunoru/pull/44) の `deleted_event_links` があれば、削除と同じ一括処理でリンクのハッシュを記録し、復元後も明示削除と同じく記録を戻す。記録表と作成時の照合の両方を導入する前に消えたリンクは、古い作成要求の再送で復活し得る。再作成防止が必要な環境は、両方を導入して再送が409になることを隔離環境で確かめてから日次処理を再開する。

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

## 明示削除後の共有 URL（上記の移行・復元手順に追加）

主催者本人のセッションと予定固有の鍵で `DELETE /api/events/:id` が成功すると、その ID は再利用できない。以前のタブから同じ作成要求を送っても、別の主催者が同じ ID を指定しても 409 `event_conflict` になる。共有 URL と再度の DELETE は 404。未削除の予定では同じ作成要求の再送は 200 のまま。通信が途切れたときは再作成で削除を確認しない。404 だけでは削除の成立と ID の誤りを区別できない。

### 移行手順

1. 全経路でアクセスを止め、処理中の要求の完了を待つ。対象 DB、復元可能なバックアップ、移行前の表定義と件数を照合する。空の新規 DB は [schema.sql](schema.sql) だけを使う。
2. 既存 DB は下表の順に移行する。既存の表を削除・再作成しない。部分適用や想定外の定義は停止して調べる。

   | 移行前 | 適用する SQL |
   | --- | --- |
   | 招待制より前の旧 staging | [migrate-invited.sql](migrate-invited.sql) を一度だけ適用し、上記の旧行確認後に次の行へ進む |
   | 招待制対応済み、記録表なし | [migrate-deleted-links.sql](migrate-deleted-links.sql) を一度だけ適用 |
   | 記録表も導入済み | 適用不要。既存の記録を保全する |

3. 既存の予定・候補・回答・回答選択・セッションの件数が変わらず、記録表が初期スキーマと同じ定義であることを確認する。新設時の記録表は空。導入前の削除は自動で遡れない。信頼できる削除記録があれば下記の復元手順で照合し、不明な ID を推測で登録しない。既存の予定と記録が衝突した場合は削除せず、公開を止めたまま対象を調べる。
4. 記録表に対応した Worker に全経路を切り替える。表がない場合は作成・削除が失敗する。旧版は記録を照合しないため、混在配信や旧版だけへの切り戻しはしない。切り戻しが必要なら公開を止め、記録を保ったまま対応版で修正する。
5. 隔離環境で下記の再送確認を済ませる。導入前に記録が失われた ID はこの保護の対象外。新しい DB であっても既存の共有 URL を引き継ぐ場合は復元条件を適用する。

### 記録の保全と復元

`deleted_event_links` には `id_hash` だけを保存する。計算は UTF-8 の `deleted-event-link:v1`、改行 1 文字（LF）、大文字小文字を変えないイベント ID の順に連結し、SHA-256 の結果を小文字の16進数で表す。生の ID、本文、氏名、日時、鍵、利用者識別子は記録に含めない。既知の URL とは照合できるため、保全先もアクセスを制限する。同じ URL を配信できる限り記録は消さず、容量を監視する。ブラウザーの保存内容は変更しない。

この版の明示削除については、上記「D1 復元後の再開条件」手順3の別保管にはハッシュの集合だけを使う。イベント単位の操作時刻や生の ID は不要。別保管は自動ではない。

別途、[実利用台帳（#43）](https://github.com/velengel/tsunoru/pull/43) を採用する場合も、削除対象の識別には上記と同じ `id_hash` を使う。台帳やその控えに生のイベント ID や共有 URL を残さない。台帳も復元先とは別のアクセスを制限した場所に保全する。復元時は確定した明示削除のハッシュを下記の退避分と照合し、漏れや食い違いを解消するまで再開しない。

1. 全経路を止め、処理中の要求が完了した後、**復元で上書きする前に**最新のハッシュ全件を別の保護先に退避し、集合の一致を照合する。復元前の DB が読めず、別保管でも最新分を保証できない場合は再開しない。
2. 復元先を移行し、退避した集合と復元先の集合の和を重複なく戻す。予定が存在しない ID の記録も必要。保護された環境内で復元した各イベント ID から同じ方法でハッシュを計算し、記録と一致した予定に限り、上記手順3の順で関連行ごと一括で再削除する。生の ID をファイルやログに書き出さない。
3. 記録の集合が欠けていないこと、復元した予定と記録の重複がゼロであること、対象外の予定・回答に変更がないことを照合する。照合不能なら停止を続ける。ほかの再開条件（セッション失効、本人確認の停止時間、回答鍵失効など）も省略しない。
4. 隔離した合成データで `npm run check` を実行する。[削除後の再送試験](test/deleted-links.mjs) では、削除後の GET 404 に加え、再送 409、別 ID の作成 201、未削除の再送 200、記録失敗時の取り消しを確認する。実際の復元先の照合はこの試験で代替できない。

# 0047 明示削除した予定のリンクを再利用させない

## context

主催者が作成結果を受け取れず、別のタブから予定を削除した。最初のタブには作成要求が残る。これを再送すると、以前リンクを受け取った人が同じ URL から予定を読めてしまう。

## definition of done

- [x] 本人のセッションと固有鍵による DELETE が成功したら、再送・別人の作成・同時の回答があっても元の URL は 404 のままで、回答も残らない。
- [x] 無権限の削除と記録の書き込み失敗は予定を変えない。他の予定と通常の作成再送を保つ。
- [x] 明示削除の記録は ID のハッシュだけとし、既存 DB の移行と復元後の再開条件を示す。

## to do

- [x] 使い捨ての D1 と Worker で、削除後の再送が新規作成になることを確認する。
- [x] 作成と削除の SQL、初期スキーマ、追加移行を変更し、再送・競合・失敗・移行を検証する。
- [x] 操作手順を更新し、ローカルの必須検査と自己レビューを終える。

## concern

この変更は既存 API に限る。受付終了や削除画面は決めない。ブラウザーの作成記録や鍵は消さないため、古いタブの表示はサーバーの状態と異なり得る。導入前に消えた予定は、DB だけでは特定できない。

## ローカル検証

- 修正前：Worker の `node verify-local.mjs` で DELETE 200、GET 404 の後、再送は期待した 409 に対して 201 だった。
- 修正後：[削除試験](../../cloud/rust-worker/test/deleted-links.mjs) は再送 409、並行削除・編集後の関連行ゼロ、移行前後の既存回答保持、記録エラー時の一括取り消し、空の DB への記録再適用を確認した。[運用手順](../../cloud/rust-worker/README.md) の実環境への適用は行っていない。
- ルート：`cargo test --all-targets`（130件）、同 `--features server`（238件）、`cargo clippy --all-targets --all-features -- -D warnings`、`cargo fmt --check`、Dioxus の `dx build --web` は PASS。
- Worker：`cargo test --locked`、`cargo check --locked --target wasm32-unknown-unknown`、同じ対象の `cargo clippy --locked --target wasm32-unknown-unknown -- -D warnings`、`cargo fmt --check`、`npm run check`、`PATH="$HOME/.cargo/bin:$PATH" npm run build:app`、生成後の `npm test` は PASS。
- 自己レビュー：[過去の移行・復元判断](../review-judge-logs.md) と照合し、本人と鍵を条件にした削除、直後の記録、作成時の照合を確認した。独立検証の結果は [PR #44](https://github.com/velengel/tsunoru/pull/44) に記載する。

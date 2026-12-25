# ADR 0096c: 日次処理の失敗を実行環境に返す

## context

削除記録を保存できなければ、同じ一括処理の削除は取り消される。しかし [worker-macros 0.8.5 の scheduled ラッパー](https://github.com/cloudflare/workers-rs/blob/cc174db40ba9f648623805e98053a4eba3bb50c0/worker-macros/src/event.rs#L161-L165) は処理の戻り値を捨て、正常終了を返す。運用者が期限を過ぎた予定の残存に気づけない。

## decision

日次処理だけは Wasm の公開関数から処理の完了を表す Promise を返し、失敗時は固定のエラー `tsunoru_scheduled_cleanup_failed` で拒否する。

## rejected options

ログだけでは実行結果が成功のまま残る。D1 の例外をそのまま返すと、SQL や入力値が記録され得る。処理は一つなので、[実行環境が待つ戻り値](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/#methods)とは別に待機処理を登録する必要はない。

## consequences

固定名だけでは失敗した予定や原因を特定できない。処理済みの件数と保留分を別に確認する。SDK 更新時は公開された関数の引数と [Promise への変換](https://wasm-bindgen.github.io/wasm-bindgen/reference/js-promises-and-rust-futures.html#spawn_local-and-future_to_promise) を配信用生成物で再検査する。

# ADR 0091 削除と再作成の競合

## context

先に削除してから別途記録すると、間に再送が入る。[D1 の batch()](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) は失敗時に一括で取り消すが、更新対象がゼロ件でも SQL エラーにはならない。

## decision

明示削除の記録と照合を、それぞれ本人確認を含む削除・作成の D1 バッチ内で行う。

## rejected options

- 作成前の別の問い合わせでは、確認後に削除が成立する余地がある。
- 要求を受けた時点で記録すると、権限のない人が ID を使用不能にできる。

## consequences

対象イベントを実際に削除した直後の文で [changes()](https://www.sqlite.org/lang_corefunc.html#changes) を参照するため、文の順序に依存する。記録表がなければ作成と削除は失敗する。

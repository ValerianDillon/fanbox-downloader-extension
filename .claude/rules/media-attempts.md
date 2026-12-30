---
paths:
  - 'src/content/downloader.ts'
  - 'packages/download-helper/download-helper.ts'
  - 'packages/download-helper/download-helper.test.ts'
---

# ZIP フェーズのメディア取得 (Issue #51)

**429 は同一 ZIP 実行・同一 host の cooldown で制御する。** `fetchWithRetry` は `Retry-After` を共有期限へ反映し、各対象の初回取得と再試行の直前に期限を待つ。
読めない `Retry-After` は 1 秒へ倒し、429 以外の失敗は対象単位で 1 秒待つ。
並列 worker が429を観測した時点ですでに発行済みの要求は止めないが、その後の新規発行と全再試行は共有期限まで止める。
収集フェーズのバックオフとはスコープを分ける。取得先ホストが異なり、ZIP 中断時に捨てるべき状態だからである。

メディアは ZIP の書き込み順を維持したまま既定 3、設定可能範囲 1〜4 で先行取得する。
ZIP writer と保存先を準備する前に通信を始めないため、共有層が最初の `fetchFile` を呼んだ時点でプールを起動する。
並列数は、取得を始めてから共有層へ引き渡すまでのジョブ数の上限であり、メディア取得間隔の設定ではない。
次の取得は結果の引き渡しで始まるので、共有層が添付ごとに入れる 100 ms の待ちは、小さい添付が続くときの要求の頻度を抑える。
取得の開始時刻を別の方法で制御しないまま、この待ちを省いてはならない (省くのは、後に取得が無い最後の対象だけである)。
引き渡した結果は手放す。どちらも Blob を溜めないためで、理由は `createConcurrentFetchFile` の JSDoc にある。
取得した Blob は共有層が要求する順番で返すため、通信の完了順が前後しても ZIP 内の順序と進捗ログの意味は変えない。
中断時は開始前の job を `null` として解決し、開始済みの取得は Port 切断で service worker 側の fetch まで abort する。

試行ごとの記録は、利用者が診断ログをオンにしたときだけ残す (`diagnostics.md`)。

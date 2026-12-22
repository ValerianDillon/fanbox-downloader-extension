---
paths:
  - 'src/diagnostics-record.ts'
  - 'src/content/diagnostics.ts'
  - 'src/content/zip-trace.ts'
  - 'src/service-worker/diagnostics-store.ts'
  - 'src/service-worker/storage-queue.ts'
---

# 診断ログ (Issue #78)

利用者がオンにしたときだけ、エラーと所要時間を `chrome.storage.local` に残し、JSON に書き出せるようにする。
保存先はこの端末だけで、外部へは送信しない。

## 記録に入れてよい値

**数、真偽値、`DIAG_WORDS` に並べた区分、拡張が作った ID だけを入れる。**
クリエイターの ID、投稿のタイトル、URL、ファイル名、本文、例外のメッセージは入れない。
新しい項目で文字列が要るときは、`DIAG_WORDS` に区分を足す。
一覧に無い文字列は、記録の入口で `other` に変わる。

メディアのホスト名は、投稿の応答に書かれた URL から来る外部の文字列なので、3 つの区分にする。
スタックトレースは、拡張のファイル名と行と列だけを残す。
行と列は、同じビルドの出力と突き合わせないと読めないので、出力のハッシュ (`scripts/lib/build-id.ts`) を単位に添える。

## 世代

オンの間だけ `fbdlDiagSession` に UUID を置き、これを世代と呼ぶ。
オンにするときと、オンのまま消すときに新しい値へ変える。
content script は実行を始めたときの世代に実行を結び付け、service worker は書く直前に今の世代と比べる。
オフか消去の応答が返った後に、それより前の記録が書かれないようにするためである。

消去では、先に世代を替え、それから単位を消す。
逆にすると、途中で service worker が止まったときに、ほかのタブにたまっている消す前の記録が後から書かれる。

送信の応答は待たず、送り直さない。
送り直すと、同じ記録が 2 重に残るか、消した後に戻る。

## 保存履歴を優先する

履歴と同じキュー (`StorageQueue`) を使い、履歴の操作が待つ間は診断ログの操作を始めない。
キューを分けないのは、履歴の「読む → 破棄を決める → 書く」の途中に診断ログの書き込みが入ると、空いていた容量が埋まって履歴を書けなくなるためである。

履歴を書いた後の全体が容量に近づくなら、書く前に診断ログを世代のキーごと消す。
記録はオフになる。
容量は `estimateEntryBytes` で見積もる。Chrome の JSON は `JSON.stringify` より長くなるので、少なめに見積もらないことを `e2e/diagnostics.spec.ts` で `getBytesInUse` と比べる。
`set` が失敗してから消してやり直す形は採らない。
content script は履歴の応答を 35 秒で待つのをやめるので、失敗と再試行の時間をその中に足さないためである。

## 時間の読み方

- API の `waitMs` は、レート制御の待機のうち待ち終えたものである。要求の順番待ちと、service worker の中の待ちは入らない
- メディアの `waitMs` は、429 の cooldown と再試行の前の待機、`headMs` は要求から応答ヘッダーまで、`bodyMs` は本文を受け取り終えるまでの時間である。どちらも、つなぎ直した接続の分を足した合計である。`bodyMs` には、ネットワークの受信と service worker の中継 (`relayMs`) の両方が入る
- ZIP の `fetchWaitMs` は、書き込む側が取得の結果を待った時間である。先に取得を終えたものは 0 に近い
- ZIP の全体の時間 (`zip` の `ms`) から `fetchWaitMs`、`writeMs`、`close` の `ms` を引いた残りには、共有層が添付ごとに入れる 100 ms の待ち、CRC の計算、ZIP の末尾の組み立てが入る

記録の取り出し方は `.agents/skills/extension-live-test/SKILL.md` にある。

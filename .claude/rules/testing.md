---
paths:
  - 'e2e/**/*.ts'
  - 'test/**/*.ts'
  - 'packages/**/*.test.ts'
  - 'scripts/build.ts'
  - 'src/content/test-hooks.ts'
  - 'src/service-worker/test-hooks.ts'
---

# テスト

- **テストビルド専用コードは通常ビルドに残さない。** content script は ISOLATED world で動き、Playwright (MAIN world) から状態を直接読めない。そのためテストビルドのみ `data-fbdl-*` 属性や `globalThis.__fbdlTestState` で状態を publish する
  - `--define` + dead code elimination で消え、post-build 検証が通常ビルドの成果物を fail-closed で確認する
- e2e (`bun run test:smoke`) は、収集から ZIP の生成までの完走と、単体テストでは確認できないブラウザ上の挙動 (パネルの操作、ページの移動、診断ログ、分割転送など) を確認する
- 分割転送 (Issue #22) は `e2e/large-media.spec.ts` が 48 MiB / 64 MiB 超のファイルを SHA-256 で照合する。50 MiB 級の fixture はリポジトリに置かずテスト実行時に生成する
- 実ファイル保存と mtime 検証は smoke test の対象外 (`showSaveFilePicker` はネイティブダイアログを要求し自動化できない)。`publishedDatetime` の mtime 反映は `test/downloader.test.ts` でカバー
- **失敗経路だけを assert するテストは、実装が常に失敗を返しても通る。** 値を返す関数には成功経路の値を必ず 1 件は assert する
- fast-check の性質の試験を足したり生成器を変えたりしたら、そのファイルを `FBDL_PBT_RUNS=50000 bun run test test/history-record.property.test.ts --timeout 900000` のように一度走らせる
  - 既定の試行回数で通っても、多い試行回数でだけ反例が出ることがある
  - `--timeout` が無いと、bun の既定の 1 件 5 秒の上限を超えた試験が timed out として落ちる
- 失敗した試験の trace は、CI で公開の artifact になる。ブラウザの起動の引数と環境変数、画面、通信がそのまま入るので、秘密や実際のアカウントの情報を試験に渡さない

## WSL2 headless の癖

- 拡張を読み込むには Playwright に `channel: 'chromium'` が要る (新しい headless 実装でのみ拡張読み込みに対応)
- WSLg の `DISPLAY` / `WAYLAND_DISPLAY` を引き継いだまま起動すると、最初の `requestAnimationFrame` の配送が 60〜100 秒止まり Playwright の stable 判定が固まる。`e2e/harness.ts` の `browserEnv()` は、起動に要る変数だけを渡してこの 2 つを除く

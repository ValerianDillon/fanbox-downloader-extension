import { defineConfig } from '@playwright/test';

/**
 * Issue #10: 拡張の smoke test 用設定。
 *
 * - testDir: e2e/ 配下の *.spec.ts のみを対象にする (bun test の対象からは外れる)
 * - fullyParallel / workers: 各テストは専用のプロファイルとモックだけを使い、互いに独立しているので並列に動かす。
 *   4 は GitHub の ubuntu-latest (4 vCPU) に合わせた値である
 * - trace: 時間切れのエラーには止まった手順が出ないことがあるので、失敗した試験の操作の記録を test-results/ に残す
 * - `bun run test:smoke` は `bun run build:test` (dist-test/ 生成) を先に実行してから
 *   このコンフィグで playwright test を起動する
 */
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  workers: 4,
  timeout: 60_000,
  reporter: 'list',
  use: { trace: 'retain-on-failure' },
});

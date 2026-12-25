import { expect, test } from '@playwright/test';
import { closeSession, launchAndStartCollecting } from './harness';

test('artifact の確認用に、時間切れで失敗する', async () => {
  test.setTimeout(8_000);
  const session = await launchAndStartCollecting({}, 'trace-check');
  try {
    await expect(session.overlay.locator('#never-appears')).toBeVisible({ timeout: 60_000 });
  } finally {
    await closeSession(session);
  }
});

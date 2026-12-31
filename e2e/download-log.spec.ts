import type { Route } from '@playwright/test';
import { expect, test } from '@playwright/test';
import {
  FILE_BODIES,
  LIST_PAGE_RESPONSE,
  LIST_PAGE_URL,
  PAGINATE_RESPONSE,
  PAGINATE_URL,
  PLANS_RESPONSE,
  PLANS_URL,
  POST_B_COVER_URL,
  POST_B_FILE_URL,
  POST_INFO_RESPONSE_A,
  POST_INFO_RESPONSE_B,
  POST_INFO_URL_A,
  POST_INFO_URL_B,
  TAGS_RESPONSE,
  TAGS_URL,
} from './fixtures';
import { closeSession, confirmReview, launchAndStartCollecting } from './harness';

/** ダウンロード中のログの追記と、選択・コピー・末尾への追従は実ブラウザでしか確かめられない */

const JSON_RESPONSES: Record<string, unknown> = {
  [PLANS_URL]: PLANS_RESPONSE,
  [TAGS_URL]: TAGS_RESPONSE,
  [PAGINATE_URL]: PAGINATE_RESPONSE,
  [LIST_PAGE_URL]: LIST_PAGE_RESPONSE,
  [POST_INFO_URL_A]: POST_INFO_RESPONSE_A,
  [POST_INFO_URL_B]: POST_INFO_RESPONSE_B,
};

test('ダウンロード中のログは行を足していき、全選択とコピーはログだけが対象になる', async () => {
  const [firstUrl] = Object.keys(FILE_BODIES);
  // 応答を止めておき、ダウンロード中の画面を保ったまま調べる
  const held = new Map([firstUrl, POST_B_FILE_URL].map((url) => [url, Promise.withResolvers<void>()]));
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'download-log', {
    routeOverride: async (_route: Route, url) => {
      await held.get(url)?.promise;
      return false;
    },
  });
  const { context, overlay, page } = session;

  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await confirmReview(session);
    await overlay.locator('.log-details > summary').click();

    const log = overlay.locator('#dl-log');
    const lines = log.locator('> div');
    await expect(lines.first()).toHaveText('ZIP 作成開始: @testcreator / 投稿 2 件 / ファイル 2 件');
    await lines.first().evaluate((el) => el.setAttribute('data-first', '1'));
    // この fixture の行数ではあふれないので、欄を低くして末尾への追従を見る
    await log.evaluate((el: HTMLElement) => {
      el.style.height = '30px';
    });

    held.get(firstUrl)?.resolve();
    await expect(lines.last()).toHaveText('ファイル 1/1: 002.pdf');
    await expect(overlay.locator('#dl-post')).toHaveText(/^投稿 2\/2: /);
    await expect(overlay.locator('#dl-current')).toHaveText('ファイル 1/1: 002.pdf');
    // 先に出した行を作り直さない
    await expect(lines.first()).toHaveAttribute('data-first', '1');
    expect(await log.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);

    // 欄がはみ出すと、パネルが横にも動く
    expect(await overlay.locator('.overlay-panel').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

    const expected = await lines.allTextContents();
    await log.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied.trimEnd().split('\n')).toEqual(expected);
  } finally {
    for (const { resolve } of held.values()) resolve();
    await closeSession(session);
  }
});

test('最後のカバーを待つ間は添付をすべて保存しても完了と表示しない', async () => {
  const cover = Promise.withResolvers<void>();
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'pending-cover', {
    routeOverride: async (_route, url) => {
      if (url === POST_B_COVER_URL) await cover.promise;
      return false;
    },
  });
  const { overlay } = session;
  try {
    await expect(overlay.locator('#review-confirm')).toBeEnabled({ timeout: 30_000 });
    await overlay.locator('#review-extension-list label').filter({ hasText: 'pdf' }).locator('input').uncheck();
    await confirmReview(session);
    await expect(overlay.locator('#dl-current')).toHaveText('取得: 001.png');
    await expect(overlay.locator('#dl-percent')).toHaveText('60%');
    await expect(overlay.locator('#dl-remain')).toHaveText(/^残りおよそ (?!00:00)\d+:\d{2}(:\d{2})?$/);
  } finally {
    cover.resolve();
    await closeSession(session);
  }
});

test('カバーの取得失敗は次の添付を待つ間も完了後も投稿名と一緒に読める', async () => {
  const file = Promise.withResolvers<void>();
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'failed-cover', {
    routeOverride: async (route, url) => {
      if (url === POST_B_COVER_URL) {
        await route.fulfill({ status: 404, body: '' });
        return true;
      }
      if (url === POST_B_FILE_URL) await file.promise;
      return false;
    },
  });
  const { overlay } = session;
  try {
    await confirmReview(session);
    await expect(overlay.locator('#dl-current')).toHaveText('ファイル 1/1: 002.pdf');
    const failures = overlay.locator('#dl-failures');
    await expect(failures).toBeInViewport();
    await expect(failures).toContainText('取得失敗: 1 件');
    await expect(failures).toContainText('バナナ [1002]/001.png');
    file.resolve();
    await expect(overlay.locator('.result')).toContainText('取得できなかったファイル: 1 件');
    await expect(failures).toContainText('バナナ [1002]/001.png');
  } finally {
    file.resolve();
    await closeSession(session);
  }
});

test('添付を選ばないダウンロードでも、終えた投稿の数で割合が進む', async () => {
  const cover = Promise.withResolvers<void>();
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'progress-without-files', {
    routeOverride: async (_route: Route, url) => {
      if (url === POST_B_COVER_URL) await cover.promise;
      return false;
    },
  });
  const { overlay } = session;

  try {
    await expect(overlay.locator('#review-confirm')).toBeEnabled({ timeout: 30_000 });
    for (const box of await overlay.locator('#review-extension-list input').all()) await box.uncheck();
    await confirmReview(session);
    await expect(overlay.locator('#dl-post')).toHaveText(/^投稿 2\/2: /);
    await expect(overlay.locator('#dl-percent')).toHaveText('50%');
  } finally {
    cover.resolve();
    await closeSession(session);
  }
});

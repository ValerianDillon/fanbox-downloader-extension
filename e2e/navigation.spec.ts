import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import {
  CREATOR_ID,
  LIST_PAGE_RESPONSE,
  LIST_PAGE_URL,
  PAGINATE_RESPONSE,
  PAGINATE_URL,
  PLANS_RESPONSE,
  PLANS_URL,
  POST_A_STUB,
  POST_B_STUB,
  POST_INFO_RESPONSE_A,
  POST_INFO_RESPONSE_B,
  POST_INFO_URL_A,
  POST_INFO_URL_B,
  TAGS_RESPONSE,
  TAGS_URL,
} from './fixtures';
import { closeSession, launchAndStartCollecting, readTestState } from './harness';

/** ページを読み直さない移動。ページの history の呼び出しは MAIN world で起きるので、実ブラウザでしか再現できない */

const JSON_RESPONSES: Record<string, unknown> = {
  [PLANS_URL]: PLANS_RESPONSE,
  [TAGS_URL]: TAGS_RESPONSE,
  [PAGINATE_URL]: PAGINATE_RESPONSE,
  [LIST_PAGE_URL]: LIST_PAGE_RESPONSE,
  [POST_INFO_URL_A]: POST_INFO_RESPONSE_A,
  [POST_INFO_URL_B]: POST_INFO_RESPONSE_B,
};

function move(page: Page, method: 'pushState' | 'replaceState', path: string): Promise<void> {
  return page.evaluate(([m, p]) => history[m as 'pushState' | 'replaceState'](null, '', p), [method, path]);
}

test('ページを読み直さずに投稿へ移ると、その投稿だけを収集する', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'navigation');
  const { page, overlay, unexpectedRequests } = session;
  const fab = page.locator('#fanbox-downloader-ext-fab button');
  const target = overlay.locator('.panel-target');
  const limit = overlay.getByText('収集する件数の上限');

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review', addedPostCount: '2' });
    await overlay.getByRole('button', { name: '閉じる' }).click();

    // パネルを閉じたまま移る
    await move(page, 'pushState', `/posts/${POST_A_STUB.id}`);
    await fab.click();
    await expect(target).toHaveText(`投稿 #${POST_A_STUB.id} を読み込んで、保存する内容を選びます`);
    await expect(limit).toHaveCount(0);

    // 設定画面を開いたまま移ると、表示する対象と設定の項目も変わる
    await move(page, 'replaceState', `/posts/${POST_B_STUB.id}`);
    await expect(target).toHaveText(`投稿 #${POST_B_STUB.id} を読み込んで、保存する内容を選びます`);
    await page.evaluate(() => history.back());
    await expect(target).toHaveText('@testcreator の投稿を集めて、保存するものを選びます');
    await expect(limit).toHaveCount(1);

    // 同じ対象のままの URL の変化では、入力した値を消さない
    const limitInput = overlay.locator('.setting-row input[type="number"]').first();
    await limitInput.fill('1');
    await move(page, 'replaceState', '/?sort=newest#top');
    await expect(limitInput).toHaveValue('1');

    await page.evaluate(() => history.forward());
    await expect(target).toHaveText(`投稿 #${POST_B_STUB.id} を読み込んで、保存する内容を選びます`);
    await overlay.getByRole('button', { name: '投稿を収集' }).click();
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review', addedPostCount: '1' });
    await expect(overlay.locator('.review-post-list')).toContainText(`#${POST_B_STUB.id}`);
    await expect(overlay.locator('.review-post-list')).not.toContainText(`#${POST_A_STUB.id}`);
    expect(unexpectedRequests).toEqual([]);
  } finally {
    await closeSession(session);
  }
});

test('収集を始めた後に移動しても、始めたときの対象を集めて、結果を残す', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'navigation-running', {
    routeOverride: async (route, url) => {
      if (!url.startsWith('https://www.fanbox.cc/')) return false;
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' });
      return true;
    },
  });
  const { page, overlay, unexpectedRequests } = session;
  const fab = page.locator('#fanbox-downloader-ext-fab button');
  const list = overlay.locator('.review-post-list');

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });
    await overlay.getByRole('button', { name: '閉じる' }).click();
    await page.goto(`https://www.fanbox.cc/@${CREATOR_ID}/posts/${POST_A_STUB.id}`);
    await fab.click();

    // 収集のボタンを押した直後、履歴を読み終える前に、別の投稿へ、続けて対象の無いページへ移る
    await page.evaluate((path) => {
      const root = document.getElementById('fanbox-downloader-ext-overlay')?.shadowRoot;
      const button = [...(root?.querySelectorAll('button') ?? [])].find((b) => b.textContent === '投稿を収集');
      if (!button) throw new Error('収集のボタンが無い');
      button.click();
      history.pushState(null, '', path);
      history.pushState(null, '', '/');
    }, `/@${CREATOR_ID}/posts/${POST_B_STUB.id}`);
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review', addedPostCount: '1' });
    await expect(list).toContainText(`#${POST_A_STUB.id}`);

    await expect(fab).toHaveCount(0);

    // 選択画面を開いている間に移っても残る
    await move(page, 'pushState', `/@${CREATOR_ID}`);
    await expect(fab).toHaveCount(1);
    await move(page, 'pushState', '/');
    await expect(fab).toHaveCount(0);
    await expect(list).toContainText(`#${POST_A_STUB.id}`);
    await overlay.getByRole('button', { name: '投稿情報の書き出し' }).click();
    // 開いた先のボタンは Tab の順で前にあるので、フォーカスを移す
    const save = overlay.getByRole('button', { name: 'ファイルに保存' });
    await expect(save).toBeFocused();
    await expect(save).toHaveAccessibleDescription(/公開しないでください/);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      overlay.getByRole('button', { name: 'ファイルに保存' }).click(),
    ]);
    const exported = await readFile(await download.path(), 'utf8');
    await overlay.getByRole('button', { name: '閉じる' }).click();

    // 収集を始める前の設定画面は閉じる
    await move(page, 'pushState', `/@${CREATOR_ID}`);
    await fab.click();
    await expect(overlay.locator('.panel-target')).toHaveText(`@${CREATOR_ID} の投稿を集めて、保存するものを選びます`);
    await move(page, 'pushState', '/');
    await expect(overlay.locator('h2')).toHaveCount(0);

    // 投稿情報ファイルの読み込みの途中で設定画面が閉じたら、選択画面へ進まない
    const importFile = (leave: boolean) =>
      page.evaluate(
        ([json, to]) => {
          const root = document.getElementById('fanbox-downloader-ext-overlay')?.shadowRoot;
          const input = root?.querySelector<HTMLInputElement>('input[type="file"]');
          if (!input) throw new Error('ファイルの入力欄が無い');
          const files = new DataTransfer();
          files.items.add(new File([json], 'posts.json', { type: 'application/json' }));
          input.files = files.files;
          input.dispatchEvent(new Event('change'));
          if (to) history.pushState(null, '', to);
        },
        [exported, leave ? '/' : ''],
      );
    await move(page, 'pushState', `/@${CREATOR_ID}`);
    await fab.click();
    await importFile(true);
    await page.waitForTimeout(500);
    expect(await page.evaluate(readTestState)).toMatchObject({ overlayState: 'settings' });
    await move(page, 'pushState', `/@${CREATOR_ID}`);
    await fab.click();
    await importFile(false);
    await expect(list).toContainText(`#${POST_A_STUB.id}`);
    expect(unexpectedRequests).toEqual([]);
  } finally {
    await closeSession(session);
  }
});

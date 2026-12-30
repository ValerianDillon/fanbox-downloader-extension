import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { estimateChromeBytes } from '../src/history-record';
import {
  CREATOR_ID,
  CREATOR_PAGE_URL,
  FILE_BODIES,
  LIST_PAGE_RESPONSE,
  LIST_PAGE_URL,
  PAGINATE_RESPONSE,
  PAGINATE_URL,
  PLANS_RESPONSE,
  PLANS_URL,
  POST_A_FULL,
  POST_INFO_RESPONSE_A,
  POST_INFO_RESPONSE_B,
  POST_INFO_URL_A,
  POST_INFO_URL_B,
  TAGS_RESPONSE,
  TAGS_URL,
} from './fixtures';
import { closeSession, confirmReview, launchAndStartCollecting, openAdvancedSettings, readTestState } from './harness';

/** Issue #78: 設定画面でのオン、記録、書き出し、消去、オフを、service worker と storage を通して確かめる */

const JSON_RESPONSES: Record<string, unknown> = {
  [PLANS_URL]: PLANS_RESPONSE,
  [TAGS_URL]: TAGS_RESPONSE,
  [PAGINATE_URL]: PAGINATE_RESPONSE,
  [LIST_PAGE_URL]: LIST_PAGE_RESPONSE,
  [POST_INFO_URL_A]: POST_INFO_RESPONSE_A,
  [POST_INFO_URL_B]: POST_INFO_RESPONSE_B,
};

type Event = { type: string; run: number; [key: string]: unknown };
type Exported = {
  format: number;
  units: {
    build: string;
    version: string;
    runs: Record<string, { kind: string; from: number | null }>;
    events: Event[];
    active: Record<string, unknown>[];
  }[];
};

async function openPanel(page: Page): Promise<void> {
  await page.goto(CREATOR_PAGE_URL);
  await page.locator('#fanbox-downloader-ext-fab button').click();
  await openAdvancedSettings(page.locator('#fanbox-downloader-ext-overlay'));
}

test('診断ログをオンにすると収集と ZIP の記録が残り、書き出して消せる (Issue #78)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'diagnostics');
  const { page, overlay, serviceWorker } = session;
  const storedKeys = () =>
    serviceWorker.evaluate(async () =>
      Object.keys(await chrome.storage.local.get(null)).filter((key) => key.startsWith('fbdlDiag')),
    );
  const checkbox = overlay.locator('#diagnostics-enabled');
  const exportButton = overlay.locator('#diagnostics-export');
  const clearButton = overlay.locator('#diagnostics-clear');
  try {
    page.on('dialog', (dialog) => void dialog.accept());
    // オンにしていない間は、収集しても何も残らない
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });
    expect(await storedKeys()).toEqual([]);

    await openPanel(page);
    await expect(checkbox).toBeEnabled();
    await expect(checkbox).not.toBeChecked();
    await expect(exportButton).toBeDisabled();
    await checkbox.click();
    await expect(checkbox).toBeChecked();
    await expect(checkbox).toBeEnabled();
    expect(await storedKeys()).toEqual(['fbdlDiagSession']);

    await overlay.getByRole('button', { name: '投稿を収集' }).click();
    await confirmReview(session);
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', zipDone: '1' });

    // 閉じて開き直しても、記録と設定が残っている
    await openPanel(page);
    await expect(checkbox).toBeChecked();
    await expect(exportButton).toBeEnabled();
    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
    expect(download.suggestedFilename()).toMatch(/^fanbox-diagnostics-\d{8}-\d{6}\.json$/);
    const text = await readFile(await download.path(), 'utf-8');
    const exported = JSON.parse(text) as Exported;

    const runs = Object.assign({}, ...exported.units.map((unit) => unit.runs));
    expect(runs).toMatchObject({ 1: { kind: 'collect', from: null }, 2: { kind: 'zip', from: 1 } });
    expect(exported.units[0].build).toMatch(/^[0-9a-f]{12}$/);
    const events = exported.units.flatMap((unit) => unit.events);
    const of = (type: string) => events.filter((event) => event.type === type);
    expect(of('api').map((event) => event.api)).toEqual([
      'plan.listCreator',
      'tag.getFeatured',
      'post.paginateCreator',
      'post.listCreator',
      'post.info',
      'post.info',
    ]);
    expect(of('history').map((event) => [event.op, event.result])).toEqual([
      ['read', 'ok'],
      ['apply', 'ok'],
      ['apply', 'ok'],
    ]);
    expect(exported.units.find((unit) => unit.events.some((event) => event.api === 'post.info'))?.active).toMatchObject(
      [{ stage: 'history' }],
    );
    // 収集の終わりに送るので、履歴の応答を待つ間に閉じても API の記録は残る
    const collected = exported.units.find((unit) => unit.events.some((event) => event.api === 'post.info'));
    expect(collected?.events.some((event) => event.op === 'apply')).toBe(false);
    expect(of('stage').map((event) => event.stage)).toEqual(['picker', 'create', 'close']);
    expect(of('end').map((event) => event.result)).toEqual(['ok', 'ok']);
    const media = of('media');
    expect(media).toHaveLength(Object.keys(FILE_BODIES).length);
    for (const event of media) {
      expect(event).toMatchObject({ status: 200, reason: 'complete', attempt: 0, resumes: 0 });
      expect(['downloads.fanbox.cc', 'pximg.net']).toContain(event.host);
      expect(event.relayMs).toEqual(expect.any(Number));
    }
    expect(of('zip')[0].writeBytes).toBeGreaterThan(0);

    // 容量の見積もりは、Chrome が数えた値を下回らない
    const { stored, inUse } = await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ probe: { title: '<b>\u2028あ</b>\n', at: 1797939498934 } });
      const stored = await chrome.storage.local.get(null);
      const inUse = await chrome.storage.local.getBytesInUse(null);
      await chrome.storage.local.remove('probe');
      return { stored, inUse };
    });
    const estimated = Object.entries(stored).reduce((sum, [key, value]) => sum + estimateChromeBytes(key, value), 0);
    expect(estimated).toBeGreaterThanOrEqual(inUse);
    expect(estimated).toBeLessThan(inUse * 1.01);

    // 名前や URL を含まない
    for (const secret of [CREATOR_ID, POST_A_FULL.id, POST_A_FULL.title, 'http', '.zip', '.png', '.jpg']) {
      expect(text, `${secret} が含まれている`).not.toContain(secret);
    }

    // 消せなかったら、理由を表示したままにする
    await serviceWorker.evaluate(() => {
      const area = chrome.storage.local;
      const remove = area.remove;
      area.remove = (async () => {
        area.remove = remove;
        await new Promise((resolve) => setTimeout(resolve, 300));
        throw new Error('remove failed');
      }) as typeof area.remove;
    });
    await clearButton.click();
    await expect(overlay.locator('#diagnostics .review-error')).toContainText('remove failed');
    await page.waitForTimeout(300);
    await expect(overlay.locator('#diagnostics .review-error')).toBeVisible();
    await clearButton.click();
    await expect(exportButton).toBeDisabled();
    await expect(checkbox).toBeChecked();
    expect(await storedKeys()).toEqual(['fbdlDiagSession']);

    // 状態を読めなかったときは、オンともオフとも表示しない
    await page.goto(CREATOR_PAGE_URL);
    await serviceWorker.evaluate(() => {
      const area = chrome.storage.local;
      const get = area.get;
      area.get = (async () => {
        area.get = get;
        throw new Error('get failed');
      }) as typeof area.get;
    });
    await page.locator('#fanbox-downloader-ext-fab button').click();
    // 閉じた欄の中に失敗を隠さない
    await expect(overlay.locator('#diagnostics .review-error')).toBeVisible();
    await expect(overlay.locator('#diagnostics .review-error')).toContainText('get failed');
    await expect(checkbox).toBeChecked({ indeterminate: true });
    await expect(checkbox).toBeDisabled();
    await openPanel(page);
    await expect(checkbox).toBeChecked();

    // 世代のキーを消し終えるまでは、オフと表示しない
    await serviceWorker.evaluate(() => {
      const area = chrome.storage.local;
      const remove = area.remove.bind(area);
      area.remove = (async (keys: string | string[]) => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await remove(keys);
      }) as typeof area.remove;
    });
    await checkbox.click();
    await expect(checkbox).toBeDisabled();
    expect(await checkbox.isChecked()).toBe(true);
    await expect(checkbox).not.toBeChecked();
    expect(await storedKeys()).toEqual([]);
    await expect(checkbox).toBeEnabled();
  } finally {
    await closeSession(session);
  }
});

test('ほかのタブでオフにすると、開いている設定画面の表示も変わり、続いている収集の記録も止まる (Issue #78)', async () => {
  const { promise, resolve: resume } = Promise.withResolvers<void>();
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'diagnostics-tabs', {
    routeOverride: async (_, url) => {
      if (url === POST_INFO_URL_B) await promise;
      return false;
    },
  });
  const { context, page, overlay, serviceWorker } = session;
  try {
    page.on('dialog', (dialog) => void dialog.accept());
    await openPanel(page);
    const checkbox = overlay.locator('#diagnostics-enabled');
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    const other = await context.newPage();
    await openPanel(other);
    const otherOverlay = other.locator('#fanbox-downloader-ext-overlay');
    await expect(otherOverlay.locator('#diagnostics-enabled')).toBeChecked();
    // 最初の送信後にオフにするまで、2 件目の投稿情報を返さず収集中に保つ。
    await otherOverlay.locator('.setting-row input[type="number"]').nth(1).fill('50');
    await expect(overlay.locator('#diagnostics-export')).toBeDisabled();
    await otherOverlay.getByRole('button', { name: '投稿を収集' }).click();
    const third = await context.newPage();
    await openPanel(third);
    const thirdOverlay = third.locator('#fanbox-downloader-ext-overlay');

    // ほかのタブで記録が増えると、開いたままの設定画面でも書き出せるようになる
    await expect(overlay.locator('#diagnostics-export')).toBeEnabled({ timeout: 15_000 });
    await checkbox.click();
    await expect(checkbox).not.toBeChecked();
    expect(await other.evaluate(readTestState)).toMatchObject({ overlayState: 'collecting' });
    const storedLogs = () =>
      serviceWorker.evaluate(async () =>
        Object.keys(await chrome.storage.local.get(null)).filter((key) => key.startsWith('fbdlDiag')),
      );
    const logsWhenOff = await storedLogs();
    expect(logsWhenOff).not.toContain('fbdlDiagSession');
    resume();
    await expect
      .poll(() => other.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });
    expect(await storedLogs()).toEqual(logsWhenOff);
    // 開いたままの設定画面の表示も変わる
    await expect(thirdOverlay.locator('#diagnostics-enabled')).not.toBeChecked();
  } finally {
    resume();
    await closeSession(session);
  }
});

test('4 タブが書き続けて容量が足りなくなっても、診断ログを消して保存履歴を書く (Issue #78)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'diagnostics-quota');
  const { context, serviceWorker } = session;
  try {
    const manifestUrl = new URL('manifest.json', serviceWorker.url()).href;
    const tabs = await Promise.all(Array.from({ length: 5 }, () => context.newPage()));
    await Promise.all(tabs.map((tab) => tab.goto(manifestUrl)));
    const [writer, ...loggers] = tabs;
    await writer.evaluate(() => chrome.runtime.sendMessage({ type: 'diagSetEnabled', on: true }));
    const diagSession = await serviceWorker.evaluate(
      async () => (await chrome.storage.local.get('fbdlDiagSession')).fbdlDiagSession as string,
    );
    // 1 単位は 60 KB ほど。3 MiB の上限に着くまで 4 タブから書き、履歴を書く間も続ける
    for (const tab of loggers) {
      await tab.evaluate((session) => {
        const events = Array.from({ length: 1000 }, (_, i) => ({ at: Date.now(), run: 1, type: 'api', n: i }));
        const unit = {
          format: 1,
          session,
          tab: crypto.randomUUID(),
          version: '',
          build: '',
          runs: {},
          active: [],
          events,
        };
        let seq = 0;
        setInterval(() => {
          void chrome.runtime.sendMessage({ type: 'diagAppend', unit: { ...unit, seq: seq++, at: Date.now() } });
        }, 100);
      }, diagSession);
    }
    const inUse = () => serviceWorker.evaluate(() => chrome.storage.local.getBytesInUse(null));
    await expect.poll(inUse, { timeout: 30_000 }).toBeGreaterThan(2_900_000);
    const readMs = await writer.evaluate(async () => {
      const catalog = Array.from({ length: 1500 }, (_, i) => ({
        postId: String(i),
        observedAt: 1,
        updatedDatetime: null,
        title: 'あ'.repeat(100),
        publishedDatetime: null,
        complete: true,
        assets: [],
      }));
      await chrome.runtime.sendMessage({ type: 'historyApply', update: { creatorId: 'reader', at: 1, catalog } });
      const times: number[] = [];
      for (let i = 0; i < 10; i++) {
        const startedAt = performance.now();
        const response = await chrome.runtime.sendMessage({ type: 'historyRead', creatorId: 'reader' });
        if (response.history?.catalog.length !== 1500) throw new Error('履歴を読めない');
        times.push(performance.now() - startedAt);
        await new Promise((resolve) => setTimeout(resolve, 130));
      }
      return times.sort((a, b) => a - b);
    });
    test.info().annotations.push({ type: '履歴の読み出し (ms)', description: readMs.map(Math.round).join(', ') });
    expect(readMs[9]).toBeLessThan(10_000);

    // Chrome は `<` を 6 文字で数える。診断ログと合わせると 10 MiB を超え、履歴だけなら収まる大きさにする
    const result = await writer.evaluate(async () => {
      const catalog = Array.from({ length: 1300 }, (_, i) => ({
        postId: String(i),
        observedAt: 1,
        updatedDatetime: null,
        title: '<'.repeat(1000),
        publishedDatetime: null,
        complete: true,
        assets: [],
      }));
      const startedAt = performance.now();
      const response = await chrome.runtime.sendMessage({
        type: 'historyApply',
        update: { creatorId: 'large', at: 1, catalog },
      });
      return { response, ms: performance.now() - startedAt };
    });
    expect(result.response).toEqual({ ok: true });
    // content script が待つのをやめるのは 35 秒後
    expect(result.ms).toBeLessThan(10_000);
    const keys = await serviceWorker.evaluate(async () => Object.keys(await chrome.storage.local.get(null)));
    expect(keys).toContain('fbdlHistory:large');
    expect(keys.filter((key) => key.startsWith('fbdlDiag'))).toEqual([]);
  } finally {
    await closeSession(session);
  }
});

test('収集が失敗したら、書き出した記録から失敗した段階と位置が分かる (Issue #78)', async () => {
  const responses = { ...JSON_RESPONSES };
  const session = await launchAndStartCollecting(responses, 'diagnostics-failure');
  const { page, overlay } = session;
  try {
    page.on('dialog', (dialog) => void dialog.accept());
    await openPanel(page);
    await overlay.locator('#diagnostics-enabled').click();
    await expect(overlay.locator('#diagnostics-enabled')).toBeChecked();
    responses[LIST_PAGE_URL] = { body: { secret: 'secret' } };
    await overlay.getByRole('button', { name: '投稿を収集' }).click();
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete' });

    await openPanel(page);
    await expect(overlay.locator('#diagnostics-export')).toBeEnabled();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      overlay.locator('#diagnostics-export').click(),
    ]);
    const text = await readFile(await download.path(), 'utf-8');
    const events = (JSON.parse(text) as Exported).units.flatMap((unit) => unit.events);
    const error = events.find((event) => event.type === 'error');
    expect(error).toMatchObject({ run: 1, stage: 'collecting' });
    expect(error?.frames).toContainEqual(['content.js', expect.any(Number), expect.any(Number)]);
    expect(events.find((event) => event.type === 'end')).toMatchObject({ run: 1, result: 'failed' });
    expect(text).not.toContain('secret');
  } finally {
    await closeSession(session);
  }
});

test('収集の途中でタブを閉じても、書き終えた記録が残る (Issue #78)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'diagnostics-close');
  const { context, page, overlay, serviceWorker } = session;
  try {
    page.on('dialog', (dialog) => void dialog.accept());
    await openPanel(page);
    await overlay.locator('#diagnostics-enabled').click();
    await expect(overlay.locator('#diagnostics-enabled')).toBeChecked();
    // 最初の送信 (5 秒後) より収集が長くかかる間隔にする
    await overlay.locator('.setting-row input[type="number"]').nth(1).fill('2000');
    await overlay.getByRole('button', { name: '投稿を収集' }).click();
    const units = () =>
      serviceWorker.evaluate(async () => {
        const stored = await chrome.storage.local.get(null);
        const keys = Object.keys(stored).filter((key) => key.startsWith('fbdlDiag:'));
        return keys.map((key) => stored[key] as { events: { type: string; api?: string }[]; active: unknown[] });
      });
    await expect.poll(async () => (await units()).length, { timeout: 15_000 }).toBe(1);
    const other = await context.newPage();
    await page.close();
    await other.waitForTimeout(500);

    const [unit] = await units();
    expect(unit.events.map((event) => event.api ?? event.type).slice(0, 3)).toEqual([
      'start',
      'history',
      'plan.listCreator',
    ]);
    expect(unit.events.some((event) => event.type === 'end')).toBe(false);
    expect(unit.active).toMatchObject([{ stage: 'collecting' }]);
  } finally {
    await closeSession(session);
  }
});

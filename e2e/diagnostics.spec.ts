import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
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
import { closeSession, confirmReview, launchAndStartCollecting, readTestState } from './harness';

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
  }[];
};

async function openPanel(page: Page): Promise<void> {
  await page.goto(CREATOR_PAGE_URL);
  await page.locator('#fanbox-downloader-ext-fab button').click();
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
    expect(of('stage').map((event) => event.stage)).toEqual(['picker', 'create', 'close']);
    expect(of('end').map((event) => event.result)).toEqual(['ok', 'ok']);
    const media = of('media');
    expect(media).toHaveLength(Object.keys(FILE_BODIES).length);
    for (const event of media) {
      expect(event).toMatchObject({ status: 200, reason: 'complete', attempt: 0, resumes: 0 });
      expect(event.host).not.toBe('other');
      expect(event.relayMs).not.toBeNull();
    }
    expect(of('zip')[0].writeBytes).toBeGreaterThan(0);

    // 名前や URL を含まない
    for (const secret of [CREATOR_ID, POST_A_FULL.id, POST_A_FULL.title, 'http', '.zip', '.png', '.jpg']) {
      expect(text, `${secret} が含まれている`).not.toContain(secret);
    }

    await clearButton.click();
    await expect(exportButton).toBeDisabled();
    await expect(checkbox).toBeChecked();
    expect(await storedKeys()).toEqual(['fbdlDiagSession']);

    await checkbox.click();
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toBeEnabled();
    expect(await storedKeys()).toEqual([]);
  } finally {
    await closeSession(session);
  }
});

test('ほかのタブでオフにすると、開いている設定画面の表示も変わり、続いている収集の記録も止まる (Issue #78)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'diagnostics-tabs');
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
    // 2 投稿の収集に数秒かかる間隔にして、途中でオフにする
    await otherOverlay.locator('.setting-row input[type="number"]').nth(1).fill('1000');
    await otherOverlay.getByRole('button', { name: '投稿を収集' }).click();

    await checkbox.click();
    await expect(checkbox).not.toBeChecked();
    await expect
      .poll(() => other.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });
    const keys = await serviceWorker.evaluate(async () => Object.keys(await chrome.storage.local.get(null)));
    expect(keys.filter((key) => key.startsWith('fbdlDiag'))).toEqual([]);
    await openPanel(other);
    await expect(otherOverlay.locator('#diagnostics-enabled')).not.toBeChecked();
  } finally {
    await closeSession(session);
  }
});

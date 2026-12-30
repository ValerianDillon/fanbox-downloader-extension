import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  CREATOR_PAGE_URL,
  LIST_PAGE_RESPONSE,
  LIST_PAGE_URL,
  PAGINATE_RESPONSE,
  PAGINATE_URL,
  PLANS_RESPONSE,
  PLANS_URL,
  POST_INFO_RESPONSE_A,
  POST_INFO_RESPONSE_B,
  POST_INFO_URL_A,
  POST_INFO_URL_B,
  TAGS_RESPONSE,
  TAGS_URL,
} from './fixtures';
import { closeSession, launchAndStartCollecting, openAdvancedSettings, readTestState } from './harness';

/** Issue #77: パネルの移動とサイズ変更。pointer capture と配置は実ブラウザでしか確かめられない */

const JSON_RESPONSES: Record<string, unknown> = {
  [PLANS_URL]: PLANS_RESPONSE,
  [TAGS_URL]: TAGS_RESPONSE,
  [PAGINATE_URL]: PAGINATE_RESPONSE,
  [LIST_PAGE_URL]: LIST_PAGE_RESPONSE,
  [POST_INFO_URL_A]: POST_INFO_RESPONSE_A,
  [POST_INFO_URL_B]: POST_INFO_RESPONSE_B,
};

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('要素の位置を取得できない');
  return box;
}

function expectBox(actual: Box, expected: Partial<Box>): void {
  for (const [key, value] of Object.entries(expected)) {
    expect(Math.abs(actual[key as keyof Box] - value), `${key}: ${JSON.stringify(actual)}`).toBeLessThanOrEqual(1);
  }
}

async function drag(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
  await page.mouse.move(...to);
  await page.mouse.up();
}

async function openPanel(page: Page): Promise<void> {
  await page.goto(CREATOR_PAGE_URL);
  await page.locator('#fanbox-downloader-ext-fab button').click();
}

test('パネルを動かして大きさを変えられ、次に開いたときも同じ位置と大きさになる (Issue #77)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'panel-frame');
  const { page, overlay, serviceWorker, unexpectedRequests } = session;
  const frame = overlay.locator('.overlay-frame');
  const heading = overlay.locator('h2');
  const list = overlay.locator('.review-post-list');

  try {
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });

    // 触っていなければ中央に出る
    const initial = await boxOf(frame);
    expectBox(initial, { x: (1200 - initial.width) / 2, y: (900 - initial.height) / 2 });
    expectBox(await boxOf(heading), { x: initial.x, y: initial.y, width: initial.width });

    // 見出しをつかんで動かす。表示領域の端で止まる
    await drag(page, [initial.x + 40, initial.y + 30], [initial.x + 20, initial.y + 10]);
    expectBox(await boxOf(frame), { x: initial.x - 20, y: initial.y - 20, width: initial.width });
    await drag(page, [initial.x + 20, initial.y + 10], [-300, -300]);
    expectBox(await boxOf(frame), { x: 0, y: 0, width: initial.width, height: initial.height });

    // 右下の角で広げると、余った高さは投稿の一覧に渡る
    const listBefore = await boxOf(list);
    await drag(page, [initial.width - 1, initial.height - 1], [initial.width + 99, 849]);
    const reviewBox = { x: 0, y: 0, width: initial.width + 100, height: 850 };
    expectBox(await boxOf(frame), reviewBox);
    const listAfter = await boxOf(list);
    expect(listAfter.height).toBeGreaterThan(listBefore.height + 50);
    await page.setViewportSize({ width: 1200, height: 1200 });
    await drag(page, [600, 849], [600, 1149]);
    expect((await boxOf(list)).height).toBeGreaterThan(330);
    await drag(page, [600, 1149], [600, 849]);
    await page.setViewportSize({ width: 1200, height: 900 });

    // 投稿が多いときも、低くしたパネルで一覧をつぶさない
    await list.evaluate((el) => {
      const row = el.firstElementChild;
      for (let i = 0; row && i < 30; i++) el.appendChild(row.cloneNode(true));
    });
    await drag(page, [600, 849], [600, 749]);
    expect((await boxOf(list)).height).toBeGreaterThanOrEqual(279);
    // 一覧が長くても、確定ボタンはスクロールせずに押せる
    const [panel, confirm] = [await boxOf(frame), await boxOf(overlay.locator('#review-confirm'))];
    expect(confirm.y + confirm.height).toBeLessThanOrEqual(panel.y + panel.height);
    await page.setViewportSize({ width: 1200, height: 1200 });
    await drag(page, [600, 749], [600, 1149]);
    expect((await boxOf(list)).height).toBeGreaterThan(500);
    await drag(page, [600, 1149], [600, 849]);
    await page.setViewportSize({ width: 1200, height: 900 });

    // 窓を狭めると収まる大きさで表示し、広げると元に戻る
    await page.setViewportSize({ width: 500, height: 400 });
    await expect.poll(async () => (await boxOf(frame)).height).toBe(400);
    expectBox(await boxOf(frame), { x: 0, y: 0, width: 500, height: 400 });
    // 中身をスクロールしても、動かすための見出しは残る
    await overlay.locator('.panel-body').evaluate((el) => el.scrollTo(0, el.scrollHeight));
    expectBox(await boxOf(heading), { y: 0 });
    // 中身の欄が下限の高さに届くと、パネル全体がスクロールする。そのときも見出しは残る
    await page.setViewportSize({ width: 320, height: 240 });
    await expect.poll(async () => (await boxOf(frame)).height).toBe(240);
    const scrolled = await overlay.locator('.overlay-panel').evaluate((el) => {
      el.scrollTo(0, el.scrollHeight);
      return el.scrollTop;
    });
    expect(scrolled).toBeGreaterThan(0);
    expectBox(await boxOf(heading), { y: 0 });
    // 狭くしても、絞り込みの欄などが横にはみ出さない
    const overflow = await overlay.locator('.panel-body').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBe(0);
    // 開いた説明の保存ボタンへフォーカスを移したとき、ボタン全体が見える
    await overlay.getByRole('button', { name: '投稿情報の書き出し' }).click();
    const save = overlay.getByRole('button', { name: 'ファイルに保存' });
    await expect(save).toBeFocused();
    await expect(save).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).height).toBe(850);
    expectBox(await boxOf(frame), reviewBox);

    // 開き直した設定画面は、位置だけを引き継ぎ、大きさは別に覚える
    page.on('dialog', (dialog) => void dialog.accept());
    await openPanel(page);
    await expect(heading).toHaveText('FANBOX Downloader');
    await expect.poll(async () => (await boxOf(frame)).x).toBe(0);
    const settings = await boxOf(frame);
    expectBox(settings, { x: 0, y: 0, width: 468 });

    // 背景の上で離しても閉じない
    await drag(page, [40, 30], [340, 130]);
    expectBox(await boxOf(frame), { x: 300, y: 100, width: 468, height: settings.height });
    await drag(page, [301, 300], [201, 300]);
    const resized = { x: 200, y: 100, width: 568 };
    expectBox(await boxOf(frame), resized);
    await expect(heading).toBeVisible();

    // パネルの中で押して背景の上で離しても閉じない
    await drag(page, [230, 400], [50, 400]);
    await expect(heading).toBeVisible();

    await openPanel(page);
    await expect.poll(async () => (await boxOf(frame)).x).toBe(200);
    expectBox(await boxOf(frame), resized);

    // 見出しのダブルクリックで最初の位置と大きさに戻る
    await page.mouse.dblclick(240, 130);
    const reset = await boxOf(frame);
    expectBox(reset, { x: (1200 - 468) / 2, y: (900 - reset.height) / 2, width: 468 });
    const saved = () =>
      serviceWorker.evaluate(async () => (await chrome.storage.local.get('fbdlPanelLayout')).fbdlPanelLayout);
    await expect.poll(saved).toMatchObject({ position: null, sizes: { other: { width: null, height: null } } });

    // 投稿を選ぶ画面の大きさは残っている。画面が切り替わるとドラッグは終わる
    await page.locator('#fanbox-downloader-ext-overlay').getByRole('button', { name: '投稿を収集' }).focus();
    await page.mouse.move(reset.x + 40, reset.y + 30);
    await page.mouse.down();
    await page.mouse.move(reset.x + 30, reset.y + 20);
    await page.keyboard.press('Enter');
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });
    const switched = await boxOf(frame);
    expectBox(switched, { width: reviewBox.width, height: 850 });
    await page.mouse.move(reset.x + 200, reset.y + 200);
    expectBox(await boxOf(frame), switched);
    await page.mouse.up();

    // 切り替わるまでに動かした位置を覚えている
    await expect.poll(saved).toMatchObject({ position: { left: reset.x - 10, top: reset.y - 10 } });

    // 最小の幅でも、題名の幅が残り、投稿の一覧は横にあふれない
    await drag(page, [switched.x + switched.width - 1, 400], [switched.x + 100, 400]);
    expectBox(await boxOf(frame), { width: 320 });
    expect((await boxOf(page.locator('.review-post-title').first())).width).toBeGreaterThan(150);
    expect(await page.locator('.review-post-list').evaluate((list) => list.scrollWidth - list.clientWidth)).toBe(0);

    // 幅を変えると、見えていた位置を覚える。ほかの画面の大きさは変わらない
    await openPanel(page);
    await expect.poll(async () => (await boxOf(frame)).x).toBe(switched.x);
    expectBox(await boxOf(frame), { y: reset.y - 10, width: 468 });

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);
  } finally {
    await closeSession(session);
  }
});

test('設定画面の背景をクリックすると閉じる', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'panel-backdrop');
  const { context, page, overlay } = session;
  try {
    page.on('dialog', (dialog) => void dialog.accept());
    await openPanel(page);
    await expect(overlay.locator('h2')).toBeVisible();
    // 背景で押しても、パネルの中で離せば閉じない
    const box = await boxOf(overlay.locator('.overlay-frame'));
    await drag(page, [5, 5], [box.x + 100, box.y + box.height - 10]);
    await expect(overlay.locator('h2')).toBeVisible();
    // タッチでは、パネルの中で離しても pointerup が背景に届く
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const touch = (type: string, touchPoints: { x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints });
    const y = box.y + box.height / 2;
    await touch('touchStart', [{ x: box.x - 9, y }]);
    await touch('touchMove', [{ x: box.x + 3, y }]);
    await touch('touchEnd', []);
    await page.waitForTimeout(300);
    await expect(overlay.locator('h2')).toBeVisible();
    // FAB は開いているパネルの後ろにある
    const front = await page.evaluate(() => document.elementFromPoint(innerWidth - 52, innerHeight - 52)?.id);
    expect(front).toBe('fanbox-downloader-ext-overlay');
    // 低くしたパネルの中を Shift+Tab で戻っても、移った先は見出しに隠れない
    await openAdvancedSettings(overlay);
    // 強制カラーでは、スイッチのオンとオフを標準のチェックボックスで示す
    const toggle = overlay.locator('.switch').first();
    await expect(toggle).toHaveCSS('appearance', 'none');
    await page.emulateMedia({ forcedColors: 'active' });
    await expect(toggle).toHaveCSS('appearance', 'auto');
    await page.emulateMedia({ forcedColors: 'none' });
    const opened = await boxOf(overlay.locator('.overlay-frame'));
    await drag(page, [600, opened.y + opened.height - 1], [600, opened.y + 239]);
    expectBox(await boxOf(overlay.locator('.overlay-frame')), { height: 240 });
    for (const width of [1200, 250]) {
      await page.setViewportSize({ width, height: 280 });
      await overlay.getByRole('button', { name: '投稿を収集' }).focus();
      for (let i = 0; i < 5; i++) {
        await page.keyboard.press('Shift+Tab');
        const heading = await boxOf(overlay.locator('h2'));
        expect((await boxOf(overlay.locator(':focus'))).y).toBeGreaterThanOrEqual(heading.y + heading.height - 1);
      }
    }
    await page.mouse.click(5, 5);
    await expect(overlay.locator('.overlay-backdrop')).toHaveCount(0);
  } finally {
    await closeSession(session);
  }
});

test('表示領域に収めるための補正は覚えず、ほかのタブの変更も消さない (Issue #77)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'panel-fit');
  const { context, page, overlay, serviceWorker } = session;
  const frame = overlay.locator('.overlay-frame');
  try {
    page.on('dialog', (dialog) => void dialog.accept());
    await page.setViewportSize({ width: 1200, height: 900 });
    await openPanel(page);
    const initial = await boxOf(frame);
    // 右端を縦に動かしただけなら、中央に置いたままにする
    await drag(page, [initial.x + 467, initial.y + 100], [initial.x + 467, initial.y + 130]);
    await page.setViewportSize({ width: 1400, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).x).toBe(initial.x + 100);
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).x).toBe(initial.x);
    await drag(page, [initial.x + 40, initial.y + 30], [540, 130]);
    expectBox(await boxOf(frame), { x: 500, y: 100, width: 468 });

    // 狭い窓で右端だけを動かすと、縦の位置は覚え直さない。離したときにパネルは動かない
    await page.setViewportSize({ width: 600, height: 450 });
    await expect.poll(async () => (await boxOf(frame)).x).toBe(132);
    expect((await boxOf(frame)).y).toBeLessThan(90);
    await drag(page, [599, 200], [569, 230]);
    expectBox(await boxOf(frame), { x: 132, width: 438 });
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).y).toBe(100);
    expectBox(await boxOf(frame), { x: 132, width: 438 });

    // 右端を縦に動かしただけなら、狭い窓で縮めて表示している幅は覚え直さない
    await page.setViewportSize({ width: 400, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).width).toBe(400);
    await drag(page, [399, 300], [399, 330]);
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).width).toBe(438);
    expectBox(await boxOf(frame), { x: 132, y: 100 });

    // ドラッグ中に窓が狭くなったら、そこまでの値で終える。見出しは表示領域に残る
    await page.mouse.move(172, 130);
    await page.mouse.down();
    await page.mouse.move(172, 230);
    expectBox(await boxOf(frame), { x: 132, y: 200 });
    await page.setViewportSize({ width: 1200, height: 500 });
    await expect.poll(async () => (await boxOf(frame)).y).toBeLessThan(150);
    expect((await boxOf(frame)).y).toBeGreaterThanOrEqual(0);
    const savedTop = () =>
      serviceWorker.evaluate(async () => {
        const { fbdlPanelLayout } = await chrome.storage.local.get('fbdlPanelLayout');
        return (fbdlPanelLayout as { position: { top: number } }).position.top;
      });
    await expect.poll(savedTop).toBe(200);
    await page.mouse.up();

    // 上の縁と見出しを続けて押しても、ダブルクリックとして扱わない
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).y).toBe(200);
    for (const [y, clickCount] of [
      [201, 1],
      [206, 2],
    ]) {
      await page.mouse.move(172, y);
      await page.mouse.down({ clickCount });
      await page.mouse.up({ clickCount });
    }
    await page.waitForTimeout(100);
    expectBox(await boxOf(frame), { x: 132, y: 200, width: 438 });
    // クリックしてすぐ同じ場所からドラッグしたときも同じ
    await page.mouse.move(172, 230);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.move(192, 230);
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(100);
    expectBox(await boxOf(frame), { x: 152, y: 200, width: 438 });
    await drag(page, [192, 230], [172, 230]);

    // 見出しを押したまま動かさないうちに窓が縮んでも、表示領域に収める
    await page.mouse.move(172, 230);
    await page.mouse.down();
    await page.setViewportSize({ width: 500, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).x).toBe(62);
    await page.mouse.up();
    // この 1 回は、ダブルクリックの 1 回に数えない
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(100);
    expectBox(await boxOf(frame), { x: 62, y: 200, width: 438 });
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).y).toBe(200);

    // 窓が変わった後にポインターを動かしても、パネルは動かない
    await page.mouse.move(172, 230);
    await page.mouse.down();
    await page.mouse.move(272, 230);
    await page.setViewportSize({ width: 1200, height: 500 });
    await expect.poll(async () => (await boxOf(frame)).y).toBeLessThan(150);
    await page.mouse.move(282, 230);
    await page.mouse.up();
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).y).toBe(200);
    expectBox(await boxOf(frame), { x: 232, width: 438 });
    await drag(page, [272, 230], [172, 230]);
    await page.mouse.move(569, 400);
    await page.mouse.down();
    await page.mouse.move(589, 400);
    await page.setViewportSize({ width: 400, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).width).toBe(400);
    await page.mouse.move(589, 410);
    await page.mouse.up();
    await page.setViewportSize({ width: 1200, height: 900 });
    await expect.poll(async () => (await boxOf(frame)).width).toBe(458);
    expectBox(await boxOf(frame), { x: 132, y: 200 });
    await drag(page, [589, 400], [569, 400]);

    // 開いたままの別のタブで大きさを変えた後に、このタブで位置だけを変える
    const other = await context.newPage();
    other.on('dialog', (dialog) => void dialog.accept());
    await other.setViewportSize({ width: 1200, height: 900 });
    await openPanel(other);
    const otherFrame = other.locator('#fanbox-downloader-ext-overlay .overlay-frame');
    await expect.poll(async () => (await boxOf(otherFrame)).x).toBe(132);
    await drag(other, [569, 400], [669, 400]);
    expectBox(await boxOf(otherFrame), { x: 132, width: 538 });
    await page.bringToFront();
    await expect.poll(async () => (await boxOf(frame)).width).toBe(538);
    await drag(page, [172, 230], [340, 30]);
    expectBox(await boxOf(frame), { x: 300, y: 0, width: 538 });
    await expect.poll(async () => (await boxOf(otherFrame)).x).toBe(300);
    expectBox(await boxOf(otherFrame), { width: 538 });

    // 幅を狭めて高さが増えた後に幅を戻しても、離した瞬間に縦へ動かない
    await openAdvancedSettings(overlay);
    await drag(page, [340, 30], [340, 890]);
    const bottom = await boxOf(frame);
    await drag(page, [837, 700], [619, 700]);
    expect((await boxOf(frame)).y).toBeLessThan(bottom.y - 10);
    await page.mouse.move(619, 700);
    await page.mouse.down();
    await page.mouse.move(837, 700);
    expectBox(await boxOf(frame), { y: bottom.y });
    await page.mouse.up();
    expectBox(await boxOf(frame), { y: bottom.y });
    await drag(page, [340, bottom.y + 30], [340, 30]);
    expectBox(await boxOf(frame), { x: 300, y: 0, width: 538 });

    // 窓の上端に付いたパネルも、上の縁で高さを変えられる
    const atTop = await boxOf(frame);
    await drag(page, [500, 1], [500, 51]);
    expectBox(await boxOf(frame), { x: 300, y: 50, width: 538, height: atTop.height - 50 });
  } finally {
    await closeSession(session);
  }
});

import { rm } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  CREATOR_ID,
  CREATOR_PAGE_URL,
  EXPECTED_FETCHED_URLS,
  EXPECTED_ZIP_ENTRIES,
  LIST_PAGE_RESPONSE,
  LIST_PAGE_URL,
  PAGINATE_RESPONSE,
  PAGINATE_URL,
  PLANS_RESPONSE,
  PLANS_URL,
  POST_A_FULL,
  POST_A_STUB,
  POST_B_FILE_URL,
  POST_B_STUB,
  POST_INFO_RESPONSE_A,
  POST_INFO_RESPONSE_B,
  POST_INFO_URL_A,
  POST_INFO_URL_B,
  TAGS_RESPONSE,
  TAGS_URL,
} from './fixtures';
import { confirmReview, launchAndStartCollecting, readTestState } from './harness';
import { decodeBase64ToBytes, hasLocalFileHeaderSignature, parseZip } from './zip-util';

/**
 * Issue #10: 拡張の smoke test (WSL headless)。
 *
 * dist-test/ (scripts/build.ts --test でビルドした __FBDL_TEST__=true ビルド) を
 * Chromium の永続コンテキストに読み込み、FANBOX API を Playwright の routing でモックした上で
 * 「FAB クリック → 収集 → ZIP 生成」を実ブラウザで完走させる。
 * 共通のセットアップは e2e/harness.ts にある。
 *
 * 責務範囲外 (対象外):
 * - 実ファイル保存 (showSaveFilePicker はテストビルドで in-memory スタブに差し替え済み。
 *   ネイティブファイル選択ダイアログは自動化不可)
 * - ZIP エントリの mtime 検証 (test/downloader.test.ts でカバー済み)
 */

const JSON_RESPONSES: Record<string, unknown> = {
  [PLANS_URL]: PLANS_RESPONSE,
  [TAGS_URL]: TAGS_RESPONSE,
  [PAGINATE_URL]: PAGINATE_RESPONSE,
  [LIST_PAGE_URL]: LIST_PAGE_RESPONSE,
  [POST_INFO_URL_A]: POST_INFO_RESPONSE_A,
  [POST_INFO_URL_B]: POST_INFO_RESPONSE_B,
};

test('FANBOX creator ページ: 収集から ZIP 生成まで完走する', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'ok');
  const { context, page, userDataDir, unexpectedRequests } = session;

  try {
    // 収集後は review で止まる。全件選択のまま確定して ZIP 生成へ進める (Issue #55)
    await confirmReview(session);

    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', zipDone: '1' });

    const state = await page.evaluate(readTestState);

    expect(state.error, 'startCollecting でエラーが発生した').toBeNull();
    expect(state.aborted, 'ダウンロードが中断された').toBeNull();
    expect(state.unsupportedResponse, '未対応のレスポンス形式として中断された').toBeNull();
    expect(state.addedPostCount).toBe('2');
    expect(state.unavailablePostCount).toBe('0');
    expect(state.unsupportedPostCount).toBe('0');
    expect(state.apiFailedPostCount).toBe('0');
    expect(state.failedPageCount).toBe('0');
    expect(state.failedFileCount).toBe('0');

    expect(state.fetchedUrls).not.toBeNull();
    const fetchedUrls = JSON.parse(state.fetchedUrls ?? '[]') as string[];
    expect([...fetchedUrls].sort()).toEqual([...EXPECTED_FETCHED_URLS].sort());

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);

    expect(state.zipB64).not.toBeNull();
    const zipBytes = decodeBase64ToBytes(state.zipB64 ?? '');
    expect(hasLocalFileHeaderSignature(zipBytes)).toBe(true);

    const parsed = parseZip(zipBytes);
    const entryNames = [...parsed.entries.map((e) => e.name)].sort();
    expect(entryNames).toEqual(EXPECTED_ZIP_ENTRIES);

    // Issue #56: 収集と ZIP の結果が実際に履歴として書かれるところまでを見る。
    // 差分の組み立て (test/history-update.ts) と送信の判断 (test/overlay.test.ts) を
    // 個別に固定しても、overlay からの呼び出しを消した退行は検出できない。
    // service worker 側の storage を直接読むことで、収集 → overlay → service worker →
    // storage の配線全体を一度に確かめる
    const history = await session.serviceWorker.evaluate(async (creatorId: string) => {
      const key = `fbdlHistory:${creatorId}`;
      const stored = await chrome.storage.local.get(key);
      const record = stored[key] as
        | {
            schemaVersion?: number;
            catalog?: unknown[];
            saved?: { generations?: { assets?: { outcome?: string }[] }[] }[];
            scan?: { completedFullScan?: boolean };
          }
        | undefined;
      return {
        schemaVersion: record?.schemaVersion ?? null,
        catalogCount: record?.catalog?.length ?? 0,
        savedCount: record?.saved?.length ?? 0,
        writtenCount:
          record?.saved?.reduce(
            (total, post) =>
              total +
              (post.generations ?? [])
                .flatMap((generation) => generation.assets ?? [])
                .filter((asset) => asset.outcome === 'written').length,
            0,
          ) ?? 0,
        completedFullScan: record?.scan?.completedFullScan ?? null,
      };
    }, CREATOR_ID);

    expect(history).toEqual({
      schemaVersion: 2,
      catalogCount: 2,
      savedCount: 2,
      // 取得系のエントリ (カバー + 本文アセット) の数。投稿ディレクトリ直下の生成物
      // (index.html / post.json) とルートの固定ファイルは含めない
      writtenCount: EXPECTED_ZIP_ENTRIES.filter(
        (name) => name.split('/').length === 3 && !name.endsWith('/') && !/\/(index\.html|post\.json)$/.test(name),
      ).length,
      completedFullScan: true,
    });
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/**
 * 保存済みの投稿も 2 回目の収集で `post.info` を再取得し、編集を検出できることを確認する。
 *
 * 単体テストは履歴の組み立てと保存済み判定を別々に固定しているが、次の配線は押さえていない。
 *
 * - 収集の開始時に storage から履歴を読むこと
 * - 保存履歴があっても全投稿の詳細を再取得すること
 * - 同じ世代を保存済みと表示し、既定では投稿を選択しないこと
 * - 再観測しても既存の保存実績が失われないこと
 *
 * 同じブラウザコンテキストで 2 回収集し、2 回目の review と履歴を確認する。
 */
test('2 回目も投稿情報を取得し、前回保存済みの投稿を既定未選択で表示する', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'diff');
  const { context, page, overlay, userDataDir } = session;

  try {
    await confirmReview(session);
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', zipDone: '1' });

    const beforeSecond = await session.serviceWorker.evaluate(async (creatorId: string) => {
      const key = `fbdlHistory:${creatorId}`;
      const stored = await chrome.storage.local.get(key);
      return JSON.stringify(stored[key]);
    }, CREATOR_ID);

    // 完了画面を閉じ、同じページから 2 回目の収集を始める
    await overlay.getByRole('button', { name: '閉じる' }).click();
    await page.locator('#fanbox-downloader-ext-fab button').click();
    // 履歴の読み込みが済むまで「記録を削除」は現れない
    await expect(overlay.locator('#history-forget')).toBeVisible({ timeout: 10_000 });

    const requestedAfter: string[] = [];
    await context.route('https://api.fanbox.cc/post.info**', async (route) => {
      requestedAfter.push(route.request().url());
      await route.fallback();
    });
    await overlay.getByRole('button', { name: '投稿を収集' }).click();

    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review', addedPostCount: '2', selectedPostCount: '0' });

    expect(requestedAfter.sort()).toEqual([POST_INFO_URL_A, POST_INFO_URL_B].sort());
    await expect(overlay.locator('.review-post-list > li.is-saved')).toHaveCount(2);
    await expect(overlay.locator('.review-post-list > li input[type="checkbox"]:checked')).toHaveCount(0);
    await expect(overlay.locator('#review-confirm')).toBeDisabled();

    // 「前回保存済み」は、今の選択で保存する対象があるときだけ表示する
    await overlay.getByRole('button', { name: '全選択' }).click();
    const contents = overlay.locator('#review-body, #review-cover, .review-chip input');
    for (const box of await contents.all()) await box.uncheck();
    await expect(overlay.locator('.review-post-list > li.is-saved')).toHaveCount(0);
    await overlay.locator('#review-body').check();
    await expect(overlay.locator('.review-post-list > li.is-saved')).toHaveCount(2);

    // 再観測だけの回でも既存の保存実績は失われない
    const afterSecond = await session.serviceWorker.evaluate(async (creatorId: string) => {
      const key = `fbdlHistory:${creatorId}`;
      const stored = await chrome.storage.local.get(key);
      const record = stored[key] as { catalog?: unknown[]; saved?: unknown[] } | undefined;
      return { catalogCount: record?.catalog?.length ?? 0, savedCount: record?.saved?.length ?? 0 };
    }, CREATOR_ID);
    expect(afterSecond).toEqual({ catalogCount: 2, savedCount: 2 });
    expect(beforeSecond).not.toBeUndefined();
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test('取得できた投稿がすべて前回保存済みでも一覧ページの失敗を選択変更後まで表示する', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'review-warning');
  const { context, page, overlay, userDataDir } = session;
  try {
    await confirmReview(session);
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', zipDone: '1' });

    await overlay.getByRole('button', { name: '閉じる' }).click();
    await page.locator('#fanbox-downloader-ext-fab button').click();
    await expect(overlay.locator('#history-forget')).toBeVisible({ timeout: 10_000 });

    const secondPage = LIST_PAGE_URL.replace('cursor=1', 'cursor=2');
    await context.route(PAGINATE_URL, (route) =>
      route.fulfill({ json: { body: { pageUrls: [LIST_PAGE_URL, secondPage] } } }),
    );
    await context.route(LIST_PAGE_URL, (route) => route.fulfill({ status: 500 }));
    await context.route(secondPage, (route) => route.fulfill({ json: LIST_PAGE_RESPONSE }));
    await overlay.getByRole('button', { name: '投稿を収集' }).click();

    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review', addedPostCount: '2', selectedPostCount: '0' });
    const warning = overlay.locator('#review-warning');
    const line = '読み込めなかった投稿一覧: 1 ページ (含まれていた投稿の数は不明)';
    await expect(warning).toBeVisible();
    await expect(warning).toContainText(line);
    await overlay.getByRole('button', { name: '全選択' }).click();
    await expect(overlay.locator('#review-confirm')).toBeEnabled();
    await expect(warning).toBeVisible();
    await expect(warning).toContainText(line);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/**
 * Issue #14 の中心要件の回帰テスト: 登録できた投稿 (addByPostInfo が 'added' を返した投稿) が
 * 0 件のとき、ZIP を一切書き込まない (downloadAsZip / handle.createWritable を呼ばない) こと。
 *
 * buildCompleteMessage の文言テスト (test/overlay.test.ts) は「見出しがどう組み立つか」しか
 * 検証しておらず、「実際に downloadAsZip を呼んでいないか」は別の懸念である。0 件判定が
 * ZIP 生成後に移動する、あるいは削除されるような回帰が起きても、文言テストだけでは検出できない。
 *
 * ここでは 2 投稿とも一覧時点で isRestricted (支援プランの範囲外) の fixture を使い、
 * addByPostInfo を一度も呼ばずに addedPostCount === 0 で collect() が正常に返るケースを再現する。
 * downloadAsZip が呼ばれていれば test-hooks.ts の createTestSaveHandle().writable.close() が
 * data-fbdl-zip-done / data-fbdl-zip-b64 を publish するため、これらが null のまま
 * overlayState が 'complete' に到達することが「ZIP を書き込んでいない」ことの直接的な証拠になる。
 */
test('登録できた投稿が 0 件のとき ZIP を生成せず保存しない (Issue #14)', async () => {
  const allRestrictedResponses: Record<string, unknown> = {
    [PLANS_URL]: PLANS_RESPONSE,
    [TAGS_URL]: TAGS_RESPONSE,
    [PAGINATE_URL]: PAGINATE_RESPONSE,
    [LIST_PAGE_URL]: {
      body: {
        posts: [
          { ...POST_A_STUB, isRestricted: true },
          { ...POST_B_STUB, isRestricted: true },
        ],
      },
    },
    // isRestricted な投稿は post.info を叩かずスキップされる想定なので、
    // POST_INFO_URL_A/B はここに含めない。含めていないのに万一リクエストされれば
    // unexpectedRequests (fail-closed) で検出される。
  };

  const session = await launchAndStartCollecting(allRestrictedResponses, 'nosave');
  const { context, page, overlay, userDataDir, unexpectedRequests } = session;

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete' });

    const state = await page.evaluate(readTestState);

    expect(state.error, 'startCollecting でエラーが発生した').toBeNull();
    expect(state.aborted, 'ダウンロードが中断された').toBeNull();
    expect(state.unsupportedResponse, '未対応のレスポンス形式として中断された').toBeNull();
    expect(state.addedPostCount).toBe('0');
    expect(state.unavailablePostCount).toBe('2');

    // 中心要件: downloadAsZip が呼ばれていない (= ZIP を一切書き込んでいない)
    expect(state.zipDone, 'addedPostCount 0 なのに ZIP が書き込まれた (downloadAsZip が呼ばれた)').toBeNull();
    expect(state.zipB64, 'addedPostCount 0 なのに ZIP の中身が生成された').toBeNull();
    // ZIP フェーズ (downloadAsZip 内) に入っていれば publish されるはずの値も未設定のまま
    expect(state.failedFileCount, 'ZIP フェーズの集計が publish された (downloadAsZip に入ってしまった)').toBeNull();
    expect(state.fetchedUrls, 'ZIP フェーズのファイル取得が発生した').toBeNull();

    await expect(overlay.locator('.result-text strong')).toHaveText(
      '保存できる投稿がなかったため ZIP を保存しませんでした',
    );
    await expect(overlay.locator('.result-text li')).toHaveText([
      '支援プランの範囲外などで閲覧できない投稿: 2 件 (保存の対象外です)',
    ]);

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/**
 * Issue #55: review 画面での選択が ZIP の中身と ZIP フェーズの取得要求の両方に届くこと。
 *
 * 「選択できる UI がある」ことと「選択が実際に効く」ことは別の懸念である。UI の状態だけを
 * 見るテストでは、選択条件を projection へ渡し忘れても通ってしまう。ここでは投稿 A (リンゴ) と
 * カバーを外し、ZIP に投稿 B (バナナ) のディレクトリしか無いこと、および外した対象の URL を
 * 一度も要求していないことを確かめる。
 */
test('review で外した投稿とカバーは ZIP にも取得要求にも現れない (Issue #55)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'select');
  const { context, page, overlay, userDataDir, unexpectedRequests } = session;

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });

    await overlay.locator('#review-cover').uncheck();
    await overlay.locator('.review-post-list li', { hasText: 'リンゴ' }).locator('input[type="checkbox"]').uncheck();

    // 選択の集計が UI に反映されてから確定する (確定前の表示と ZIP の中身が一致することの確認)
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 10_000 })
      .toMatchObject({ selectedPostCount: '1', selectedFileCount: '1', selectedCoverCount: '0' });

    await confirmReview(session);

    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', zipDone: '1' });

    const state = await page.evaluate(readTestState);
    expect(state.error, 'startCollecting でエラーが発生した').toBeNull();
    expect(state.aborted, 'ダウンロードが中断された').toBeNull();
    expect(state.failedFileCount).toBe('0');

    // 外した対象は ZIP フェーズで一度も要求されない (カバー 2 件と投稿 A の画像が消える)
    const fetchedUrls = JSON.parse(state.fetchedUrls ?? '[]') as string[];
    expect(fetchedUrls).toEqual([POST_B_FILE_URL]);

    const zipBytes = decodeBase64ToBytes(state.zipB64 ?? '');
    const parsed = parseZip(zipBytes);
    expect([...parsed.entries.map((e) => e.name)].sort()).toEqual(
      [
        'testcreator/',
        'testcreator/index.html',
        'testcreator/download-manifest.json',
        'testcreator/バナナ [1002]/',
        'testcreator/バナナ [1002]/post.json',
        'testcreator/バナナ [1002]/index.html',
        'testcreator/バナナ [1002]/002.pdf',
      ].sort(),
    );

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/** Issue #79: 保存に失敗したときの後始末の結果が、完了画面まで届くこと。後始末そのものは単体テストが見る */
test('ZIP の書き込みに失敗したら空の保存先を消し、理由と一緒に伝える (Issue #79)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'fail-save');
  const { context, page, overlay, userDataDir } = session;

  try {
    await page.evaluate(() => document.documentElement.setAttribute('data-fbdl-fail-save', '1'));
    await confirmReview(session);
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', error: '1', zipDone: null });

    await expect(page.locator('html')).toHaveAttribute('data-fbdl-save-file-removed', '1');
    await expect(overlay.locator('.result-text strong')).toHaveText('エラーが発生しました: テスト用の書き込みの失敗');
    await expect(overlay.locator('.result-text li')).toHaveText([
      'ZIP は保存できていません。保存先に残った空のファイルは削除しました。',
    ]);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test('チェックを切り替えても、フォーカスと、開いたファイル構成と、件数の表示を保つ (Issue #114)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'keep-focus');
  const { context, page, overlay, userDataDir, unexpectedRequests } = session;

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });

    const row = (title: string) => overlay.locator('.review-post-list > li', { hasText: title });
    const pdf = overlay.locator('.review-chip', { hasText: '.pdf' });
    await row('リンゴ').locator('summary').click();
    await expect(row('リンゴ').locator('details')).toHaveAttribute('open');

    for (const box of [
      row('バナナ').locator('input[type="checkbox"]'),
      pdf.locator('input[type="checkbox"]'),
      overlay.locator('#review-body'),
      overlay.locator('#review-cover'),
    ]) {
      await box.focus();
      const before = await box.isChecked();
      await page.keyboard.press('Space');
      await expect(box).toBeChecked({ checked: !before });
      await expect(box).toBeFocused();
      await expect(row('リンゴ').locator('details')).toHaveAttribute('open');
      await page.keyboard.press('Space');
      await expect(box).toBeChecked({ checked: before });
    }

    // 操作していない行と項目も、選択に合わせて書き換わる
    const postBoxes = overlay.locator('.review-post-list > li input[type="checkbox"]');
    await overlay.getByRole('button', { name: '全解除' }).click();
    await expect(postBoxes.and(overlay.locator(':checked'))).toHaveCount(0);
    await expect(overlay.locator('#review-body-label')).toHaveText('投稿本文 (0)');
    await overlay.getByRole('button', { name: '全選択' }).click();
    await expect(postBoxes.and(overlay.locator(':checked'))).toHaveCount(2);
    await expect(overlay.locator('#review-body-label')).toHaveText('投稿本文 (2)');

    const contents = overlay.locator('#review-body, #review-cover, .review-chip input');
    for (const box of await contents.all()) await box.uncheck();
    await expect(postBoxes.and(overlay.locator(':disabled'))).toHaveCount(2);
    await expect(overlay.locator('.review-post-list > li.is-disabled')).toHaveCount(2);
    for (const box of await contents.all()) await box.check();
    await expect(postBoxes.and(overlay.locator(':checked'))).toHaveCount(2);
    await expect(overlay.locator('.review-post-list > li.is-disabled')).toHaveCount(0);

    // 絞り込みで一度外れた行も、外れている間の選択の変更を反映して、開いたまま戻る
    const search = overlay.locator('.review-search');
    await search.fill('バナナ');
    await expect(row('リンゴ')).toHaveCount(0);
    await overlay.getByRole('button', { name: '全解除' }).click();
    await search.fill('');
    await expect(row('リンゴ').locator('input[type="checkbox"]')).not.toBeChecked();
    await expect(row('リンゴ').locator('details')).toHaveAttribute('open');
    await expect(pdf).toContainText('(0)');
    await expect(pdf.locator('input[type="checkbox"]')).toBeDisabled();

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/**
 * Issue #76: 投稿の選択を絞り込みの結果だけに置き換える操作と、元の投稿を開くリンク。
 *
 * リンクはチェックボックスの `<label>` の中にあるので、クリックが選択を変えないことは実ブラウザでしか確かめられない。
 */
test('検索結果の選択は足し、「検索結果だけを選択」は置き換える。タイトルは選択を変えずに投稿を開く (Issue #76)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'only-matched');
  const { context, page, overlay, userDataDir, unexpectedRequests } = session;

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });

    const search = overlay.locator('.review-search');
    const selectMatched = overlay.locator('#review-select-matched');
    const selectOnlyMatched = overlay.locator('#review-select-only-matched');
    const row = (title: string) => overlay.locator('.review-post-list > li', { hasText: title });
    const checkbox = (title: string) => row(title).locator('input[type="checkbox"]');

    const hiddenSelected = overlay.locator('#review-hidden-selected');
    // 検索結果への操作は、絞り込んでいる間だけ出す
    const matchedActions = [selectMatched, overlay.locator('#review-clear-matched'), selectOnlyMatched];
    const expectMatchedActions = async (visible: boolean) => {
      for (const action of matchedActions) {
        await expect(action).toHaveCount(1);
        await expect(action).toBeVisible({ visible });
      }
    };
    await expectMatchedActions(false);
    await expect(hiddenSelected).toBeHidden();

    // 足す操作は、一致しない投稿の選択を残す
    await checkbox('バナナ').uncheck();
    await search.fill('バナナ');
    await expect(row('リンゴ')).toHaveCount(0);
    await expectMatchedActions(true);
    await selectMatched.click();
    // 絞り込みで隠れていても保存される投稿の件数を示す
    await expect(hiddenSelected).toBeVisible();
    await expect(hiddenSelected).toHaveText('表示していない投稿も 1 件選択中');
    await search.fill('');
    await expectMatchedActions(false);
    await expect(hiddenSelected).toBeHidden();
    await expect(checkbox('リンゴ')).toBeChecked();
    await expect(checkbox('バナナ')).toBeChecked();

    // 置き換える操作は、選んでいなかった一致する投稿を選び、一致しない投稿を選択から外す
    await checkbox('バナナ').uncheck();
    await search.fill('バナナ');
    await expect(row('リンゴ')).toHaveCount(0);
    await selectOnlyMatched.click();
    await expect(hiddenSelected).toBeHidden();
    await search.fill('');
    await expect(checkbox('リンゴ')).not.toBeChecked();
    await expect(checkbox('バナナ')).toBeChecked();

    for (const [title, postId, checked] of [
      ['リンゴ', '1001', false],
      ['バナナ', '1002', true],
    ] as const) {
      const url = `https://www.fanbox.cc/@${CREATOR_ID}/posts/${postId}`;
      await context.route(url, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
      const opened = context.waitForEvent('page');
      await row(title).locator('.review-post-title a').click();
      const postPage = await opened;
      await postPage.waitForURL(url);
      await postPage.close();
      await expect(checkbox(title)).toBeChecked({ checked });
    }
    await expect(page).toHaveURL(CREATOR_PAGE_URL);

    // タイトルの右の余白はリンクではなく、チェックを切り替える
    const titleBox = await row('リンゴ').locator('.review-post-title').boundingBox();
    if (!titleBox) throw new Error('タイトルの位置を取得できない');
    await row('リンゴ')
      .locator('.review-post-title')
      .click({ position: { x: titleBox.width - 2, y: titleBox.height / 2 } });
    await expect(checkbox('リンゴ')).toBeChecked();

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/**
 * Issue #55: 拡張子の選択が ZIP と ZIP フェーズの取得要求に届くこと。
 *
 * 投稿とカバーだけを外すテストでは、`Selection` 全体を渡し忘れて全件相当に戻る退行は
 * 検出できても、**拡張子の軸だけが効かない退行**は検出できない (拡張子のチェックが選択の
 * SoT を更新しない、`toSelection` が extensions を落とす、など)。ここでは投稿もカバーも
 * 残したまま `.pdf` だけを外し、その添付だけが消えることを確かめる。
 */
test('review で外した拡張子の添付だけが ZIP から消える (Issue #55)', async () => {
  const session = await launchAndStartCollecting(JSON_RESPONSES, 'ext');
  const { context, page, overlay, userDataDir, unexpectedRequests } = session;

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });

    await overlay.locator('.review-chip', { hasText: '.pdf' }).locator('input[type="checkbox"]').uncheck();

    // 投稿とカバーは全件のまま、添付だけが 2 件から 1 件に減る
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 10_000 })
      .toMatchObject({ selectedPostCount: '2', selectedFileCount: '1', selectedCoverCount: '2' });

    await confirmReview(session);

    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', zipDone: '1' });

    const state = await page.evaluate(readTestState);
    expect(state.error, 'startCollecting でエラーが発生した').toBeNull();
    expect(state.failedFileCount).toBe('0');

    const fetchedUrls = JSON.parse(state.fetchedUrls ?? '[]') as string[];
    expect([...fetchedUrls].sort()).toEqual([...EXPECTED_FETCHED_URLS].filter((url) => url !== POST_B_FILE_URL).sort());

    const parsed = parseZip(decodeBase64ToBytes(state.zipB64 ?? ''));
    expect([...parsed.entries.map((e) => e.name)].sort()).toEqual(
      EXPECTED_ZIP_ENTRIES.filter((name) => name !== 'testcreator/バナナ [1002]/002.pdf'),
    );

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/**
 * Issue #56: 同名の投稿が並んでも archive path が衝突しないこと。
 *
 * 従来の採番は同名グループの件数に依存しており、投稿タイトルが `a` / `a` / `a_1` のとき
 * `a_2` / `a_1` / `a_1` を割り当てて**同じディレクトリ名を 2 回作っていた**。
 * 同じパスに 2 投稿ぶんの中身が入ると、片方の `index.html` とメタデータが失われる。
 * postId 由来の採番ではこの入力でも 3 投稿が別々のディレクトリに入る。
 */
test('同名の投稿が並んでも archive path が衝突しない (Issue #56)', async () => {
  const collidingTitles = ['a', 'a', 'a_1'];
  const collidingIds = ['2001', '2002', '2003'];
  const collidingResponses: Record<string, unknown> = {
    [PLANS_URL]: PLANS_RESPONSE,
    [TAGS_URL]: TAGS_RESPONSE,
    [PAGINATE_URL]: PAGINATE_RESPONSE,
    [LIST_PAGE_URL]: {
      body: { posts: collidingIds.map((id, i) => ({ ...POST_A_STUB, id, title: collidingTitles[i] })) },
    },
    ...Object.fromEntries(
      collidingIds.map((id, i) => [
        `https://api.fanbox.cc/post.info?postId=${id}`,
        { body: { post: { ...POST_A_FULL, id, title: collidingTitles[i] } } },
      ]),
    ),
  };

  const session = await launchAndStartCollecting(collidingResponses, 'collide');
  const { context, page, userDataDir } = session;

  try {
    await confirmReview(session);

    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'complete', zipDone: '1' });

    const state = await page.evaluate(readTestState);
    expect(state.error, 'startCollecting でエラーが発生した').toBeNull();

    const parsed = parseZip(decodeBase64ToBytes(state.zipB64 ?? ''));
    const names = parsed.entries.map((e) => e.name);
    // 3 投稿が別々のディレクトリに入り、どれも index.html と post.json を失っていない
    for (const [index, id] of collidingIds.entries()) {
      const dir = `testcreator/${collidingTitles[index]} [${id}]`;
      expect(names, `${dir} が作られていない`).toContain(`${dir}/`);
      expect(names).toContain(`${dir}/index.html`);
      expect(names).toContain(`${dir}/post.json`);
    }
    expect(new Set(names).size, 'ZIP のエントリ名が重複している').toBe(names.length);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

/**
 * Issue #55: 対象の導出か検証に失敗したら、**保存先を確保する前に**確定できなくなること。
 *
 * `showSaveFilePicker` は解決した時点で対象ファイルの中身を空にする (新規なら 0 バイトで作成し、
 * 既存ファイルを選べばその内容を消す)。picker の後で ZIP 生成が入力の不備で落ちると、書くものが
 * 無いまま利用者のファイルだけが空になる。
 *
 * 検証は共有層の `preflight` を通す。`isDownloadJsonObj` だけでは型検証しか行わず、ZIP のエントリ名が
 * 上限を超えるような**型検証を通る入力**が picker の後で落ちる。
 * 拡張子は共有層の decoder が文字列としてしか検証しておらず、archive 名の長さ制限も掛からないので、
 * 長い拡張子を返す投稿でこの経路を通す。現実の FANBOX では起きない入力である。
 */
test('導出に失敗する収集結果は、保存先を確保する前に確定できなくなる (Issue #55)', async () => {
  const longExtension = 'a'.repeat(70_000);
  const longPost = {
    ...POST_A_FULL,
    id: '3001',
    type: 'file',
    body: {
      text: '',
      files: [
        { id: 'long-1', url: 'https://downloads.fanbox.cc/files/3001/x', name: '資料', extension: longExtension },
      ],
    },
  };
  const longResponses: Record<string, unknown> = {
    [PLANS_URL]: PLANS_RESPONSE,
    [TAGS_URL]: TAGS_RESPONSE,
    [PAGINATE_URL]: PAGINATE_RESPONSE,
    [LIST_PAGE_URL]: { body: { posts: [{ ...POST_A_STUB, id: '3001' }] } },
    'https://api.fanbox.cc/post.info?postId=3001': { body: { post: longPost } },
  };

  const session = await launchAndStartCollecting(longResponses, 'toolong');
  const { context, page, overlay, userDataDir, unexpectedRequests } = session;

  try {
    await expect
      .poll(() => page.evaluate(readTestState), { timeout: 30_000 })
      .toMatchObject({ overlayState: 'review' });

    // 導出は選択の変更から少し待って走るので、エラーが出るまで待つ
    await expect(overlay.locator('#review-error')).toContainText('長すぎます', { timeout: 10_000 });
    await expect(overlay.locator('#review-confirm')).toBeDisabled();

    const state = await page.evaluate(readTestState);
    expect(state.overlayState, 'review に留まっていない').toBe('review');
    // 保存先を確保していないことの証拠。テストビルドのハンドルは close() で zip-done を publish する
    expect(state.zipDone, '保存先を確保して ZIP を書いてしまった').toBeNull();
    expect(state.fetchedUrls, 'ZIP フェーズのファイル取得が発生した').toBeNull();

    expect(unexpectedRequests, `予期しないリクエストが発生した: ${unexpectedRequests.join(', ')}`).toEqual([]);
  } finally {
    await context.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

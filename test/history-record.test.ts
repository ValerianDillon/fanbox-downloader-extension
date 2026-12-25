import { describe, expect, test } from 'bun:test';
import {
  type CatalogPost,
  type CreatorHistory,
  type CreatorHistoryUpdate,
  creatorIdFromHistoryKey,
  decodeCreatorHistory,
  decodeCreatorHistoryUpdate,
  decodeHistoryMessage,
  estimateChromeBytes,
  estimateEntryBytes,
  HISTORY_SCHEMA_VERSION,
  type HistoryAsset,
  historyKeyFor,
  MAX_SAVED_GENERATIONS,
  mergeCreatorHistory,
  type SavedGenerationUpdate,
  type SavedResult,
  type ScanRecord,
  savedPostOf,
} from '../src/history-record';

/** 投稿ごとの記録から導いた、残る世代の保存実績 */
function viewOf(history: CreatorHistory) {
  return history.saved.map(savedPostOf);
}

function makeCatalogPost(postId: string, assets: readonly HistoryAsset[] = [], observedAt = 100): CatalogPost {
  return {
    postId,
    observedAt,
    updatedDatetime: `${postId}-updated`,
    title: `${postId} title`,
    publishedDatetime: `${postId}-published`,
    complete: true,
    assets,
  };
}

function makeHistoryAsset(assetId: string, size?: number): HistoryAsset {
  const asset: HistoryAsset = {
    kind: 'image',
    assetId,
    originalName: `${assetId}.png`,
    extension: 'png',
  };
  return size === undefined ? asset : { ...asset, size };
}

function makeSavedAsset(assetId: string, outcome: SavedResult['outcome'], savedAt = 200): SavedResult {
  return { kind: 'image', assetId, archiveName: `${assetId}.png`, outcome, zipName: 'archive.zip', savedAt };
}

function makeSavedPost(
  postId: string,
  assets: readonly SavedResult[] = [],
  overrides: Partial<SavedGenerationUpdate> = {},
): SavedGenerationUpdate {
  return {
    postId,
    archiveDirectory: `${postId}-directory`,
    revision: 'revision-1',
    archiveFormatVersion: 1,
    savedAt: 200,
    bodyWritten: true,
    assets,
    ...overrides,
  };
}

function makeScan(scannedAt = 300, failedPageCount = 0): ScanRecord {
  return {
    completedFullScan: true,
    failedPageCount,
    stoppedReason: null,
    limited: false,
    scannedAt,
  };
}

/** 途中で打ち切った走査 */
const STOPPED_SCAN: ScanRecord = {
  completedFullScan: false,
  failedPageCount: 1,
  stoppedReason: 'rate-limit-exhausted',
  limited: false,
  scannedAt: 300,
};

function makeUpdate(overrides: Partial<CreatorHistoryUpdate> = {}): CreatorHistoryUpdate {
  return { creatorId: 'creator-1', at: 100, ...overrides };
}

function makeRichHistory(): CreatorHistory {
  return mergeCreatorHistory(
    null,
    makeUpdate({
      at: 500,
      catalog: [makeCatalogPost('post-1', [makeHistoryAsset('asset-1', 32)])],
      saved: [makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written')])],
      scan: makeScan(),
    }),
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

describe('履歴のマージ', () => {
  test('空の履歴へカタログを適用すると投稿が入る (最初の差分を保存済み履歴として扱えるようにするため)。', () => {
    const post = makeCatalogPost('post-1');

    const result = mergeCreatorHistory(null, makeUpdate({ catalog: [post] }));

    expect(result.catalog).toEqual([post]);
  });

  test('同じ postId のカタログは元の位置で置換する (更新で投稿の並びが不必要に変わらないようにするため)。', () => {
    const oldPost = makeCatalogPost('post-1');
    const otherPost = makeCatalogPost('post-2');
    const newPost = makeCatalogPost('post-1', [makeHistoryAsset('asset-1')], 200);
    const current = mergeCreatorHistory(null, makeUpdate({ catalog: [oldPost, otherPost] }));

    const result = mergeCreatorHistory(current, makeUpdate({ catalog: [newPost] }));

    expect(result.catalog).toEqual([newPost, otherPost]);
  });

  test('未知の postId のカタログは末尾へ追加する (新しく見つかった投稿を既存履歴で失わないため)。', () => {
    const firstPost = makeCatalogPost('post-1');
    const newPost = makeCatalogPost('post-2');
    const current = mergeCreatorHistory(null, makeUpdate({ catalog: [firstPost] }));

    const result = mergeCreatorHistory(current, makeUpdate({ catalog: [newPost] }));

    expect(result.catalog).toEqual([firstPost, newPost]);
  });

  test('同じ差分を二度適用しても一度の結果と同じになる (応答を受け取れず再送しても履歴が揺れないようにするため)。', () => {
    const update = makeUpdate({
      catalog: [makeCatalogPost('post-1')],
      saved: [makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written')])],
      scan: makeScan(),
    });

    const once = mergeCreatorHistory(null, update);
    const twice = mergeCreatorHistory(once, update);

    expect(twice).toEqual(once);
  });

  test('lastUsedAt は既存値と update.at の大きい方を採る (古い差分の再送で LRU の順序を巻き戻さないため)。', () => {
    const current = mergeCreatorHistory(null, makeUpdate({ at: 500 }));

    const result = mergeCreatorHistory(current, makeUpdate({ at: 400 }));

    expect(result.lastUsedAt).toBe(500);
  });

  test('同じ版の保存実績は別アセットだけを含む再試行でも既存の書き込み結果を残す (部分再試行で成功済みの保存を未保存扱いにしないため)。', () => {
    const existing = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written')]);
    const retry = makeSavedPost('post-1', [makeSavedAsset('asset-2', 'failed')]);
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [existing] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [retry] }));

    expect(viewOf(result)[0].assets).toEqual([...existing.assets, ...retry.assets]);
  });

  test('同じ世代の本文保存実績は OR でマージする (添付だけの再試行で本文を未保存へ戻さないため)。', () => {
    const withBody = makeSavedPost('post-1', [], { bodyWritten: true });
    const withoutBody = makeSavedPost('post-1', [], { bodyWritten: false, savedAt: 300 });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [withBody] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [withoutBody] }));

    expect(viewOf(result)[0].bodyWritten).toBe(true);
  });

  test('revision が変わったら前の世代の書き込み結果は引き継がず、名前だけ name-only で残す (書けたかは世代ごとの状態だが archive 名は世代をまたいで保つため)。', () => {
    const existing = makeSavedPost('post-1', [makeSavedAsset('asset-old', 'written')], { revision: 'revision-old' });
    const updated = makeSavedPost('post-1', [makeSavedAsset('asset-new', 'written', 300)], {
      revision: 'revision-new',
      savedAt: 300,
    });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [existing] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [updated] }));

    expect(viewOf(result)[0].assets.map((asset) => [asset.assetId, asset.outcome])).toEqual([
      ['asset-new', 'written'],
      ['asset-old', 'name-only'],
    ]);
    expect(viewOf(result)[0].revision).toBe('revision-new');
  });

  test('archiveFormatVersion が変わった保存実績は投稿ごと置換する (旧形式の ZIP の実績を新形式へ持ち越さないため)。', () => {
    const existing = makeSavedPost('post-1', [makeSavedAsset('asset-old', 'written')], { archiveFormatVersion: 1 });
    const updated = makeSavedPost('post-1', [makeSavedAsset('asset-new', 'written', 300)], {
      archiveFormatVersion: 2,
      savedAt: 300,
    });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [existing] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [updated] }));

    expect(viewOf(result)).toEqual([updated]);
  });

  test('同じ identity の保存結果は新しい outcome で置換する (再試行の成否を最新の観測へ反映するため)。', () => {
    const failed = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'failed', 300)]);
    const written = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written', 300)]);
    const currentFailed = mergeCreatorHistory(null, makeUpdate({ saved: [failed] }));
    const currentWritten = mergeCreatorHistory(null, makeUpdate({ saved: [written] }));

    const newerWritten = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written', 400)]);
    const newerFailed = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'failed', 400)]);
    const failedToWritten = mergeCreatorHistory(currentFailed, makeUpdate({ saved: [newerWritten] }));
    const writtenToFailed = mergeCreatorHistory(currentWritten, makeUpdate({ saved: [newerFailed] }));

    expect(viewOf(failedToWritten)[0].assets).toEqual(newerWritten.assets);
    expect(viewOf(writtenToFailed)[0].assets).toEqual(newerFailed.assets);
  });

  test('cover と image は assetId 相当が同じでも別アセットとして扱う (種別の違うアセットを同一視して履歴から落とさないため)。', () => {
    const cover: SavedResult = {
      kind: 'cover',
      archiveName: 'cover.jpg',
      outcome: 'written',
      zipName: 'archive.zip',
      savedAt: 200,
    };
    const image = makeSavedAsset('same-id', 'written');
    const existing = makeSavedPost('post-1', [cover]);
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [existing] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [makeSavedPost('post-1', [image])] }));

    expect(viewOf(result)[0].assets).toEqual([cover, image]);
  });

  test('scan は指定時だけ置換し未指定なら既存値を残す (不完全な更新で走査完了の証跡を消さないため)。', () => {
    const oldScan = makeScan(300, 1);
    const newScan = makeScan(400, 0);
    const current = mergeCreatorHistory(null, makeUpdate({ scan: oldScan }));

    const retained = mergeCreatorHistory(current, makeUpdate());
    const replaced = mergeCreatorHistory(current, makeUpdate({ scan: newScan }));

    expect(retained.scan).toEqual(oldScan);
    expect(replaced.scan).toEqual(newScan);
  });

  test('scannedAt が古い scan は既存の scan を置き換えない (遅れて届いた古い差分で走査の完全性を巻き戻さないため)。', () => {
    const newScan = makeScan(400, 0);
    const staleScan = makeScan(300, 5);
    const current = mergeCreatorHistory(null, makeUpdate({ scan: newScan }));

    const result = mergeCreatorHistory(current, makeUpdate({ scan: staleScan }));

    expect(result.scan).toEqual(newScan);
  });

  test('savedAt が古いアセットの結果は新しい結果を置き換えない (遅れて届いた古い差分で保存実績を巻き戻さないため)。', () => {
    const newer = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written', 400)]);
    const stale = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'failed', 300)]);
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [newer] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [stale] }));

    expect(viewOf(result)[0].assets).toEqual(newer.assets);
  });

  test('savedAt が同じで結果が食い違うときは written でない方を残す (書けたと確認できない対象を保存済みにしないため)。', () => {
    const written = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written', 400)]);
    const failed = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'failed', 400)]);
    const fromWritten = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [written] })),
      makeUpdate({ saved: [failed] }),
    );
    const fromFailed = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [failed] })),
      makeUpdate({ saved: [written] }),
    );

    expect(viewOf(fromWritten)[0].assets[0].outcome).toBe('failed');
    expect(viewOf(fromFailed)[0].assets[0].outcome).toBe('failed');
  });

  test('archiveDirectory が変わっても名前だけは引き継ぐ (採番規則が同じなら過去に割り当てた名前は保つため)。', () => {
    const existing = makeSavedPost('post-1', [makeSavedAsset('asset-old', 'written')], { archiveDirectory: 'dir-a' });
    const updated = makeSavedPost('post-1', [makeSavedAsset('asset-new', 'written', 300)], {
      archiveDirectory: 'dir-b',
      savedAt: 300,
    });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [existing] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [updated] }));

    expect(viewOf(result)[0].archiveDirectory).toBe('dir-b');
    expect(viewOf(result)[0].assets.map((asset) => [asset.assetId, asset.outcome])).toEqual([
      ['asset-new', 'written'],
      ['asset-old', 'name-only'],
    ]);
  });

  test('保存実績をマージしても各アセットの zipName と savedAt はそのまま残る (書いていない ZIP で書いたと主張しないため)。', () => {
    const first: SavedResult = { ...makeSavedAsset('asset-1', 'written', 200), zipName: 'first.zip' };
    const second: SavedResult = { ...makeSavedAsset('asset-2', 'written', 300), zipName: 'second.zip' };
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [makeSavedPost('post-1', [first])] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [makeSavedPost('post-1', [second])] }));

    expect(viewOf(result)[0].assets).toEqual([first, second]);
  });

  test('observedAt が古いカタログは新しいカタログを置き換えない (古い部分的なカタログで post.info の省略条件を成立させないため)。', () => {
    const newer = makeCatalogPost('post-1', [makeHistoryAsset('asset-1'), makeHistoryAsset('asset-2')], 200);
    const older = makeCatalogPost('post-1', [makeHistoryAsset('asset-1')], 100);
    const current = mergeCreatorHistory(null, makeUpdate({ catalog: [newer] }));

    const result = mergeCreatorHistory(current, makeUpdate({ catalog: [older] }));

    expect(result.catalog).toEqual([newer]);
  });

  test('observedAt が同じで内容が食い違うカタログは complete を false にする (どちらが正しいか決められないなら post.info を取り直させるため)。', () => {
    const empty = makeCatalogPost('post-1', [], 100);
    const withAsset = makeCatalogPost('post-1', [makeHistoryAsset('asset-x')], 100);
    const forward = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ catalog: [empty] })),
      makeUpdate({ catalog: [withAsset] }),
    );

    const back = mergeCreatorHistory(forward, makeUpdate({ catalog: [empty] }));

    expect([forward.catalog[0].complete, back.catalog[0].complete]).toEqual([false, false]);
  });

  test('observedAt が同じでアセットの並びだけが違うカタログは complete を保つ (並びの違いを内容の食い違いと数えないため)。', () => {
    const assets = [makeHistoryAsset('asset-1'), makeHistoryAsset('asset-2')];
    const forward = makeCatalogPost('post-1', assets, 100);
    const reversed = makeCatalogPost('post-1', [...assets].reverse(), 100);
    const current = mergeCreatorHistory(null, makeUpdate({ catalog: [forward] }));

    const result = mergeCreatorHistory(current, makeUpdate({ catalog: [reversed] }));

    expect(result.catalog[0].complete).toBe(true);
  });

  test('衝突で complete を false にした後に同じ差分を再送しても true に戻らない (応答を受け取れず再送しただけで欠けたカタログを完全と扱わないため)。', () => {
    const withA = makeCatalogPost('post-1', [makeHistoryAsset('asset-a')], 100);
    const withB = makeCatalogPost('post-1', [makeHistoryAsset('asset-b')], 100);
    const conflicted = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ catalog: [withA] })),
      makeUpdate({ catalog: [withB] }),
    );

    const resent = mergeCreatorHistory(conflicted, makeUpdate({ catalog: [withB] }));

    expect([conflicted.catalog[0].complete, resent.catalog[0].complete]).toEqual([false, false]);
  });

  test('アセットを持たない投稿でも世代の新しい実績で置き換える (本文だけの投稿の差分判定が永久に成立しなくなるため)。', () => {
    const older = makeSavedPost('post-1', [], { revision: 'r1', savedAt: 100 });
    const newer = makeSavedPost('post-1', [], { revision: 'r2', savedAt: 200 });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [older] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [newer] }));

    expect(viewOf(result)).toEqual([newer]);
  });

  test('同じ世代をマージしたら投稿の savedAt は新しい方を採る (古い差分の再送で時刻が巻き戻らないようにするため)。', () => {
    const first = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written', 100)], { savedAt: 100 });
    const second = makeSavedPost('post-1', [makeSavedAsset('asset-2', 'written', 200)], { savedAt: 200 });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [first] }));

    const merged = mergeCreatorHistory(current, makeUpdate({ saved: [second] }));
    const resent = mergeCreatorHistory(merged, makeUpdate({ saved: [first] }));

    expect([viewOf(merged)[0].savedAt, viewOf(resent)[0].savedAt]).toEqual([200, 200]);
  });

  test('世代が違い savedAt が同値なら、到着順によらず同じ世代を残す (同じミリ秒に終わった別世代の保存で実績が到着順に入れ替わらないため)。', () => {
    const first = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written', 100)], {
      revision: 'r1',
      savedAt: 100,
    });
    const second = makeSavedPost('post-1', [makeSavedAsset('asset-2', 'written', 100)], {
      revision: 'r2',
      savedAt: 100,
    });

    const firstThenSecond = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [first] })),
      makeUpdate({ saved: [second] }),
    );
    const secondThenFirst = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [second] })),
      makeUpdate({ saved: [first] }),
    );
    const resent = mergeCreatorHistory(firstThenSecond, makeUpdate({ saved: [first] }));

    // 同時刻の別世代は revision の文字列の大きい方を残す。負けた世代のアセットは名前だけになる
    expect(viewOf(firstThenSecond)[0].revision).toBe('r2');
    expect(viewOf(firstThenSecond)[0].assets.map((asset) => [asset.assetId, asset.outcome])).toEqual([
      ['asset-1', 'name-only'],
      ['asset-2', 'written'],
    ]);
    expect(secondThenFirst.saved).toEqual(firstThenSecond.saved);
    expect(resent.saved).toEqual(firstThenSecond.saved);
  });

  test('大文字小文字だけが違う凍結名の組は例外にする (allocator が衝突と判定して次のダウンロードごと止まるのを防ぐため)。', () => {
    const post = makeSavedPost('post-1', [
      { ...makeSavedAsset('asset-1', 'written'), archiveName: 'same.png' },
      { ...makeSavedAsset('asset-2', 'written'), archiveName: 'SAME.PNG' },
    ]);

    expect(() => mergeCreatorHistory(null, makeUpdate({ saved: [post] }))).toThrow(
      /凍結名のアセットが投稿の中で衝突しています/,
    );
  });

  test('別々の差分がマージされて初めて衝突する凍結名も例外にする (更新のたびに組全体を確かめないと衝突を作れるため)。', () => {
    const first = makeSavedPost('post-1', [{ ...makeSavedAsset('asset-1', 'written'), archiveName: 'same.png' }]);
    const second = makeSavedPost('post-1', [{ ...makeSavedAsset('asset-2', 'written'), archiveName: 'SAME.PNG' }]);
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [first] }));

    expect(() => mergeCreatorHistory(current, makeUpdate({ saved: [second] }))).toThrow(
      /凍結名のアセットが投稿の中で衝突しています/,
    );
  });

  test('残る世代の名前と、他の世代から加える name-only の名前が衝突する組も例外にし、そう記録された履歴は読まない (allocator に渡るのは導いた名前の組だから)。', () => {
    const older = makeSavedPost('post-1', [{ ...makeSavedAsset('asset-1', 'written', 100), archiveName: 'SAME.PNG' }], {
      revision: 'r1',
      savedAt: 100,
    });
    const newer = makeSavedPost('post-1', [{ ...makeSavedAsset('asset-2', 'written', 200), archiveName: 'same.png' }], {
      revision: 'r2',
      savedAt: 200,
    });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [older] }));
    // マージを経ずに 2 つの世代を持たせた、保存されている値
    const { postId: _postId, ...newerGeneration } = newer;
    const stored = {
      ...current,
      saved: [{ ...current.saved[0], generations: [newerGeneration, ...current.saved[0].generations] }],
    };

    expect(() => mergeCreatorHistory(current, makeUpdate({ saved: [newer] }))).toThrow(
      /凍結名のアセットが投稿の中で衝突しています/,
    );
    expect(decodeCreatorHistory(JSON.parse(JSON.stringify(stored)), 'creator-1')).toBeNull();
    // 名前が衝突しなければ同じ形の記録を読める (拒否の理由が衝突だけであることを確かめる)
    const renamed = {
      ...stored,
      saved: [
        {
          ...stored.saved[0],
          generations: [
            { ...newerGeneration, assets: [{ ...newerGeneration.assets[0], archiveName: 'other.png' }] },
            ...current.saved[0].generations,
          ],
        },
      ],
    };
    expect(decodeCreatorHistory(JSON.parse(JSON.stringify(renamed)), 'creator-1')).not.toBeNull();
  });

  test('古い世代の中だけで衝突し、導いた名前の組に現れない凍結名は読める (allocator に渡らない名前で履歴ごと捨てないため)。', () => {
    const base = storedRichHistory(2);
    const generation = (revision: string, savedAt: number, names: [string, string]) => ({
      archiveDirectory: 'post-1-directory',
      revision,
      archiveFormatVersion: 1,
      savedAt,
      bodyWritten: true,
      assets: [
        { ...makeSavedAsset('x', 'written', savedAt), archiveName: names[0] },
        { ...makeSavedAsset('y', 'written', savedAt), archiveName: names[1] },
      ],
    });
    const stored = {
      ...base,
      saved: [
        {
          postId: 'post-1',
          generations: [generation('r2', 200, ['one.png', 'two.png']), generation('r1', 100, ['same.png', 'SAME.PNG'])],
          retainedNames: [],
        },
      ],
    };

    const decoded = decodeCreatorHistory(stored, 'creator-1');

    expect(decoded === null ? null : viewOf(decoded)[0].assets.map((asset) => asset.archiveName)).toEqual([
      'one.png',
      'two.png',
    ]);
  });

  test('同じ世代で保存時刻と結果が同じ記録は、archive 名を UTF-16 の符号単位の順で比べて小さい方を残す (実行環境のロケールで残る名前が変わらないため)。', () => {
    const upper = makeSavedPost('post-1', [
      { ...makeSavedAsset('asset-1', 'written'), archiveName: 'Z.png', zipName: 'a.zip' },
    ]);
    const lower = makeSavedPost('post-1', [
      { ...makeSavedAsset('asset-1', 'written'), archiveName: 'a.png', zipName: 'b.zip' },
    ]);

    const upperFirst = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [upper] })),
      makeUpdate({ saved: [lower] }),
    );
    const lowerFirst = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [lower] })),
      makeUpdate({ saved: [upper] }),
    );

    // 'Z' (U+005A) は 'a' (U+0061) より小さい。ロケールの照合順では 'a' が先になる
    expect([viewOf(upperFirst)[0].assets[0].archiveName, viewOf(lowerFirst)[0].assets[0].archiveName]).toEqual([
      'Z.png',
      'Z.png',
    ]);
  });

  test('大文字小文字だけが違う投稿ディレクトリの組も例外にする (展開時に一方が他方を上書きするため)。', () => {
    const first = makeSavedPost('post-1', [], { archiveDirectory: 'same' });
    const second = makeSavedPost('post-2', [], { archiveDirectory: 'SAME' });

    expect(() => mergeCreatorHistory(null, makeUpdate({ saved: [first, second] }))).toThrow(
      /凍結名の投稿ディレクトリが衝突しています/,
    );
  });

  test('世代の違う保存実績は新しい方だけを残す (遅れて届いた古い差分で新しい世代の実績を消さないため)。', () => {
    const older = makeSavedPost('post-1', [makeSavedAsset('asset-old', 'written', 100)], {
      revision: 'r1',
      savedAt: 100,
    });
    const newer = makeSavedPost('post-1', [makeSavedAsset('asset-new', 'written', 200)], {
      revision: 'r2',
      savedAt: 200,
    });
    const afterNewer = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [older] })),
      makeUpdate({ saved: [newer] }),
    );

    const resent = mergeCreatorHistory(afterNewer, makeUpdate({ saved: [older] }));

    // 新しい世代の結果が残り、古い世代のアセットは名前だけになる。再送でも変わらない
    expect(viewOf(afterNewer)[0].assets.map((asset) => [asset.assetId, asset.outcome])).toEqual([
      ['asset-new', 'written'],
      ['asset-old', 'name-only'],
    ]);
    expect(resent.saved).toEqual(afterNewer.saved);
  });

  test('revision が null 同士の保存実績はアセットをマージする (単一投稿モードの保存で過去の凍結名を消さないため)。', () => {
    const first = makeSavedPost('post-1', [makeSavedAsset('asset-old', 'written', 100)], { revision: null });
    const second = makeSavedPost('post-1', [makeSavedAsset('asset-new', 'written', 200)], { revision: null });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [first] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [second] }));

    // 導いた保存実績のアセットは identity の順に並ぶ
    expect(viewOf(result)[0].assets).toEqual([...second.assets, ...first.assets]);
  });

  test('revision が null の実績は revision の分かっている実績を置き換えない (世代の分からない保存で凍結名と実績を失わないため)。', () => {
    const known = makeSavedPost('post-1', [makeSavedAsset('asset-a', 'written', 100)], {
      revision: 'r1',
      savedAt: 100,
    });
    const unknown = makeSavedPost('post-1', [makeSavedAsset('asset-b', 'written', 200)], {
      revision: null,
      savedAt: 200,
    });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [known] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [unknown] }));

    expect(viewOf(result)[0].revision).toBe('r1');
    expect(viewOf(result)[0].assets.map((asset) => [asset.assetId, asset.outcome])).toEqual([
      ['asset-a', 'written'],
      ['asset-b', 'name-only'],
    ]);
  });

  test('revision の分かっている実績が revision が null の実績を置き換え、名前だけ引き継ぐ (世代を特定できる記録を採りつつ名前は保つため)。', () => {
    const unknown = makeSavedPost('post-1', [makeSavedAsset('asset-b', 'written', 200)], {
      revision: null,
      savedAt: 200,
    });
    const known = makeSavedPost('post-1', [makeSavedAsset('asset-a', 'written', 100)], {
      revision: 'r1',
      savedAt: 100,
    });
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [unknown] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [known] }));

    expect(viewOf(result)[0].revision).toBe('r1');
    expect(viewOf(result)[0].assets.map((asset) => [asset.assetId, asset.outcome])).toEqual([
      ['asset-a', 'written'],
      ['asset-b', 'name-only'],
    ]);
  });

  test('新しい世代が先に届いても、遅れて来た古い世代の名前を name-only で残す (到着順で名前が失われないため)。', () => {
    const older = makeSavedPost('post-1', [makeSavedAsset('asset-old', 'written', 100)], {
      revision: 'r1',
      savedAt: 100,
    });
    const newer = makeSavedPost('post-1', [makeSavedAsset('asset-new', 'written', 200)], {
      revision: 'r2',
      savedAt: 200,
    });

    const olderFirst = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [older] })),
      makeUpdate({ saved: [newer] }),
    );
    const newerFirst = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ saved: [newer] })),
      makeUpdate({ saved: [older] }),
    );

    expect(newerFirst.saved).toEqual(olderFirst.saved);
    expect(viewOf(newerFirst)[0].assets.map((asset) => [asset.assetId, asset.outcome])).toEqual([
      ['asset-new', 'written'],
      ['asset-old', 'name-only'],
    ]);
  });

  test('勝った世代の written は、後から来た別世代の名前で name-only に落とさない (省略条件が成立しなくなるため)。', () => {
    const known = makeSavedPost('post-1', [{ ...makeSavedAsset('asset-a', 'written', 100), archiveName: 'kept.png' }], {
      revision: 'r1',
      savedAt: 100,
    });
    const unknown = makeSavedPost(
      'post-1',
      [{ ...makeSavedAsset('asset-a', 'written', 200), archiveName: 'other.png' }],
      { revision: null, savedAt: 200 },
    );
    const current = mergeCreatorHistory(null, makeUpdate({ saved: [known] }));

    const result = mergeCreatorHistory(current, makeUpdate({ saved: [unknown] }));

    expect(viewOf(result)[0].assets).toEqual(known.assets);
  });

  test('3 世代の適用順を変えても同じ名前が残る (古い世代が先に届いた回だけ古い名前が残るのを防ぐため)。', () => {
    const g1 = makeSavedPost('post-1', [{ ...makeSavedAsset('asset-a', 'written', 100), archiveName: 'old.png' }], {
      revision: 'r1',
      savedAt: 100,
    });
    const g2 = makeSavedPost('post-1', [{ ...makeSavedAsset('asset-a', 'written', 200), archiveName: 'new.png' }], {
      revision: 'r2',
      savedAt: 200,
    });
    const g3 = makeSavedPost('post-1', [makeSavedAsset('asset-b', 'written', 300)], { revision: 'r3', savedAt: 300 });
    const applyAll = (order: SavedGenerationUpdate[]) =>
      order.reduce<CreatorHistory | null>(
        (history, post) => mergeCreatorHistory(history, makeUpdate({ saved: [post] })),
        null,
      );

    const forward = applyAll([g1, g2, g3]);
    const shuffled = applyAll([g3, g1, g2]);

    const nameOf = (history: CreatorHistory | null) =>
      history === null
        ? undefined
        : viewOf(history)[0]?.assets.find((asset) => asset.assetId === 'asset-a')?.archiveName;
    expect([nameOf(forward), nameOf(shuffled)]).toEqual(['new.png', 'new.png']);
  });

  test('scannedAt が同じで内容が食い違う scan は完走していない方を残す (欠落を削除と誤認させないため)。', () => {
    const completed = makeScan(400, 0);
    const stopped: ScanRecord = { ...completed, completedFullScan: false, stoppedReason: 'transport-exhausted' };
    const fromCompleted = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ scan: completed })),
      makeUpdate({ scan: stopped }),
    );
    const fromStopped = mergeCreatorHistory(
      mergeCreatorHistory(null, makeUpdate({ scan: stopped })),
      makeUpdate({ scan: completed }),
    );

    expect(fromCompleted.scan).toEqual(stopped);
    expect(fromStopped.scan).toEqual(stopped);
  });

  test('同じ postId が二度現れる差分は例外にする (適用回数で結果が変わる曖昧な入力を受け取らないため)。', () => {
    const update = makeUpdate({ catalog: [makeCatalogPost('post-1'), makeCatalogPost('post-1')] });

    expect(() => mergeCreatorHistory(null, update)).toThrow(/同じ postId のカタログが複数あります/);
    expect(() =>
      mergeCreatorHistory(null, makeUpdate({ saved: [makeSavedPost('post-1'), makeSavedPost('post-1')] })),
    ).toThrow(/同じ postId の保存実績が複数あります/);
  });

  test('同じアセットが二度現れる差分は例外にする (適用回数で残るアセットが変わる曖昧な入力を受け取らないため)。', () => {
    const post = makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written'), makeSavedAsset('asset-1', 'failed')]);

    expect(() => mergeCreatorHistory(null, makeUpdate({ saved: [post] }))).toThrow(/同じアセットが複数あります/);

    const observed = makeCatalogPost('post-1', [makeHistoryAsset('asset-1'), makeHistoryAsset('asset-1', 32)]);
    expect(() => mergeCreatorHistory(null, makeUpdate({ catalog: [observed] }))).toThrow(/同じアセットが複数あります/);
  });

  test('入力を深く凍結してもマージでき元の catalog と saved が変わらない (共有された履歴を破壊せず安全に再利用するため)。', () => {
    const current = deepFreeze(makeRichHistory());
    const catalogBefore = structuredClone(current.catalog);
    const savedBefore = structuredClone(current.saved);

    expect(() => mergeCreatorHistory(current, makeUpdate({ catalog: [makeCatalogPost('post-2')] }))).not.toThrow();

    expect(current.catalog).toEqual(catalogBefore);
    expect(current.saved).toEqual(savedBefore);
  });
});

describe('投稿ごとの世代の上限', () => {
  /** revision だけが違う世代の差分。アセットは指定したものを指定した結果で持つ */
  function generationUpdate(
    revision: string,
    savedAt: number,
    assets: readonly { assetId: string; outcome?: SavedResult['outcome'] }[] = [],
  ): CreatorHistoryUpdate {
    return makeUpdate({
      at: savedAt,
      saved: [
        makeSavedPost(
          'post-1',
          assets.map(({ assetId, outcome = 'written' }) => ({
            ...makeSavedAsset(assetId, outcome, savedAt),
            zipName: `zip-${savedAt}.zip`,
          })),
          { revision, savedAt },
        ),
      ],
    });
  }

  function applyInOrder(updates: readonly CreatorHistoryUpdate[]): CreatorHistory {
    const history = updates.reduce<CreatorHistory | null>(
      (current, update) => mergeCreatorHistory(current, update),
      null,
    );
    if (history === null) throw new Error('差分を 1 件も適用していません');
    return history;
  }

  /** 残る世代の x の結果。無ければ null */
  function xOf(history: CreatorHistory) {
    const x = viewOf(history)[0].assets.find((asset) => asset.assetId === 'x');
    return x === undefined ? null : [x.outcome, x.zipName];
  }

  /** x を持たない、より新しい 4 つの世代 */
  const newerGenerations = [200, 300, 400, 500].map((savedAt) => generationUpdate(`o${savedAt}`, savedAt));

  test('上限を超えたときは順位の高い 4 世代を残し、revision の分かっている世代より新しくても revision が null の世代を先に捨てる (残る世代と同じ順位で残す世代を選ぶため)。', () => {
    const known = [100, 200, 300, 400].map((savedAt) => generationUpdate(`r${savedAt}`, savedAt));
    const unknownRevision = makeUpdate({
      at: 500,
      saved: [makeSavedPost('post-1', [makeSavedAsset('x', 'written', 500)], { revision: null, savedAt: 500 })],
    });

    const results = [
      [...known, unknownRevision],
      [unknownRevision, ...known],
    ].map((order) => {
      const record = applyInOrder(order).saved[0];
      return [
        record.generations.map((generation) => generation.revision),
        record.retainedNames.map((name) => name.assetId),
      ];
    });

    expect(results).toEqual([
      [['r400', 'r300', 'r200', 'r100'], ['x']],
      [['r400', 'r300', 'r200', 'r100'], ['x']],
    ]);
  });

  test('上限を超えた世代は順位の低い方から記録を捨て、そのアセットの名前を元の結果とともに退避する (記録が世代の数だけ増え続けず、割り当てた名前は失わないため)。', () => {
    const oldest = generationUpdate('old', 100, [{ assetId: 'x' }]);

    const history = applyInOrder([oldest, ...newerGenerations]);

    expect(history.saved[0].generations.map((generation) => generation.revision)).toEqual([
      'o500',
      'o400',
      'o300',
      'o200',
    ]);
    expect(history.saved[0].generations).toHaveLength(MAX_SAVED_GENERATIONS);
    expect(history.saved[0].retainedNames).toEqual([
      {
        kind: 'image',
        assetId: 'x',
        archiveFormatVersion: 1,
        archiveName: 'x.png',
        zipName: 'zip-100.zip',
        savedAt: 100,
        outcome: 'written',
      },
    ]);
    // 退避した名前は保存済みとしては扱わない
    expect(xOf(history)).toEqual(['name-only', 'zip-100.zip']);
  });

  test('上限で捨てた世代に後から差分が届いても上位に戻らなければ、その結果は名前として退避するだけで、到着順によらない。', () => {
    const oldest = generationUpdate('old', 100, [{ assetId: 'x' }]);
    const olderStill = generationUpdate('old', 50, [{ assetId: 'y' }]);

    const lateArrival = applyInOrder([oldest, ...newerGenerations, olderStill]);
    const earlyArrival = applyInOrder([olderStill, oldest, ...newerGenerations]);

    expect(lateArrival.saved).toEqual(earlyArrival.saved);
  });

  test('上限で捨てた世代が後から届いた差分で最上位に戻ると、捨てる前の結果は名前としてしか残らず、到着順で結果が変わる (上限を置く代わりに受け入れる依存)。', () => {
    // 世代 old の差分は 3 つある。x を書いた時刻 100 の written、x を取り直して失敗した時刻 150 の failed、
    // x を含まない時刻 600 の差分である。時刻 600 の差分で old は最も新しい世代になる
    const written = generationUpdate('old', 100, [{ assetId: 'x' }]);
    const failed = generationUpdate('old', 150, [{ assetId: 'x', outcome: 'failed' }]);
    const latest = generationUpdate('old', 600);

    // 捨てる前に全ての差分が届けば、x の最も新しい結果である failed が残る
    const beforeCap = applyInOrder([written, failed, latest, ...newerGenerations]);
    // 捨てた後に最上位へ戻ると、捨てた差分の x は名前だけになる
    const afterCap = applyInOrder([written, failed, ...newerGenerations, latest]);
    // さらに、戻った後に古い written が遅れて届くと、それが新しい failed を隠す
    const lateOldWritten = applyInOrder([failed, ...newerGenerations, latest, written]);

    expect([xOf(beforeCap), xOf(afterCap), xOf(lateOldWritten)]).toEqual([
      ['failed', 'zip-150.zip'],
      ['name-only', 'zip-150.zip'],
      ['written', 'zip-100.zip'],
    ]);
    // どの到着順でも、残る世代は old で変わらない
    expect([beforeCap, afterCap, lateOldWritten].map((history) => viewOf(history)[0].revision)).toEqual([
      'old',
      'old',
      'old',
    ]);
  });

  test('上限で捨てた世代が上位に戻った後に同じ差分を再送しても、記録は変わらない (service worker が応答前に止まって再送されても履歴が揺れないため)。', () => {
    const written = generationUpdate('old', 100, [{ assetId: 'x' }]);
    const failed = generationUpdate('old', 150, [{ assetId: 'x', outcome: 'failed' }]);
    const latest = generationUpdate('old', 600);
    const sequences = [
      [written, failed, ...newerGenerations, latest],
      [failed, ...newerGenerations, latest, written],
    ];

    for (const sequence of sequences) {
      // 再送の前の値を凍結し、マージが渡した値を書き換えて同じ参照を返しても比較が通らないようにする
      const history = deepFreeze(applyInOrder(sequence));
      const last = sequence[sequence.length - 1];
      expect(mergeCreatorHistory(history, last)).toEqual(history);
    }
  });
});

type StoredValue = Record<string, unknown> & { saved: Record<string, unknown>[] };

/** 保存形式 1 と 2 の両方で同じ検査を通すための、保存されている形の履歴 */
function storedRichHistory(format: 1 | 2): StoredValue {
  const history = makeRichHistory();
  const stored = format === 2 ? history : { ...history, schemaVersion: 1, saved: viewOf(history) };
  return structuredClone(stored) as unknown as StoredValue;
}

/**
 * 投稿の世代の項目 (保存形式 1 では投稿そのもの、2 では世代の記録) を書き換えた値を作る。
 * @param index 書き換える投稿の位置
 */
function patchGeneration(
  value: StoredValue,
  patch: (generation: Record<string, unknown>) => Record<string, unknown>,
  index = 0,
): StoredValue {
  const saved = value.saved.map((post, i) => {
    if (i !== index) return post;
    if (value.schemaVersion !== 2) return patch(post);
    const [first, ...rest] = post.generations as Record<string, unknown>[];
    return { ...post, generations: [patch(first), ...rest] };
  });
  return { ...value, saved };
}

/** 空文字を受け付ける項目 */
const EMPTY_ALLOWED_KEYS = new Set(['title', 'publishedDatetime', 'originalName', 'extension']);

/** null を受け付ける項目。取得できなかった日時と、起きなかった打ち切りを表す */
const NULLABLE_KEYS = ['updatedDatetime', 'publishedDatetime', 'revision', 'stoppedReason'];

/** 項目の型を変えた値 */
function wrongTypes(key: string, value: unknown): unknown[] {
  if (typeof value === 'string') return EMPTY_ALLOWED_KEYS.has(key) ? [1, null] : [1, null, ''];
  if (typeof value === 'number') return [String(value), null, -1, 0.5];
  if (typeof value === 'boolean') return [String(value), null];
  if (value === null) return [1];
  return ['x', null];
}

/**
 * 値の中の項目を 1 つだけ壊した値を、すべての項目について作る。
 *
 * 項目の名前を並べずに値からたどる。省略できる項目は、渡した値に入っているものだけが対象になる。
 * @param optional 消しても読める項目
 * @param nullable null にしても読める項目
 */
function corruptOneField(
  value: unknown,
  { optional, nullable }: { optional: readonly string[]; nullable: readonly string[] },
): { what: string; value: unknown }[] {
  if (Array.isArray(value)) {
    const replaceAt = (index: number, item: unknown) => value.map((old, i) => (i === index ? item : old));
    return value.flatMap((item, index) => [
      { what: `[${index}] を null にする`, value: replaceAt(index, null) },
      ...corruptOneField(item, { optional, nullable }).map((inner) => ({
        what: `[${index}].${inner.what}`,
        value: replaceAt(index, inner.value),
      })),
    ]);
  }
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const { [key]: _removed, ...rest } = value as Record<string, unknown>;
    return [
      ...(optional.includes(key) ? [] : [{ what: `${key} を消す`, value: rest }]),
      ...wrongTypes(key, child)
        .filter((wrong) => wrong !== null || !nullable.includes(key))
        .map((wrong) => ({ what: `${key} を ${JSON.stringify(wrong)} にする`, value: { ...value, [key]: wrong } })),
      ...corruptOneField(child, { optional, nullable }).map((inner) => ({
        what: `${key}.${inner.what}`,
        value: { ...value, [key]: inner.value },
      })),
    ];
  });
}

function firstAsset(generation: Record<string, unknown>): Record<string, unknown> {
  return (generation.assets as Record<string, unknown>[])[0];
}

describe('履歴レコードの復号', () => {
  test('bodyWritten の無い保存形式 1 のレコードは本文を保存済みとして移行する (旧形式は常に本文を保存していたため)。', () => {
    const value = patchGeneration(storedRichHistory(1), ({ bodyWritten: _bodyWritten, ...rest }) => rest);

    const decoded = decodeCreatorHistory(value, 'creator-1');

    expect(decoded === null ? null : viewOf(decoded)[0].bodyWritten).toBe(true);
  });

  test('保存形式 2 の世代の記録に bodyWritten が無ければ履歴全体を拒否する (移行の既定値は旧形式にだけ当てはまるため)。', () => {
    const value = patchGeneration(storedRichHistory(2), ({ bodyWritten: _bodyWritten, ...rest }) => rest);

    expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
  });

  test('bodyWritten が boolean でなければ履歴全体を拒否する (壊れた値を本文の保存実績として扱わないため)。', () => {
    for (const format of [1, 2] as const) {
      const value = patchGeneration(storedRichHistory(format), (generation) => ({ ...generation, bodyWritten: 'yes' }));
      expect({ format, decoded: decodeCreatorHistory(value, 'creator-1') }).toEqual({ format, decoded: null });
    }
  });

  test('schemaVersion が現在の形式と保存形式 1 のどちらでもなければ null を返す (互換性のない履歴を保存済みと誤認しないため)。', () => {
    const history = makeRichHistory();

    for (const schemaVersion of [0, HISTORY_SCHEMA_VERSION + 1]) {
      expect({ schemaVersion, decoded: decodeCreatorHistory({ ...history, schemaVersion }, 'creator-1') }).toEqual({
        schemaVersion,
        decoded: null,
      });
      // 保存形式 1 の形をしていても、バージョン番号が 1 でなければ形式 1 として移さない
      const legacyShaped = { ...storedRichHistory(1), schemaVersion };
      expect({ schemaVersion, decoded: decodeCreatorHistory(legacyShaped, 'creator-1') }).toEqual({
        schemaVersion,
        decoded: null,
      });
    }
  });

  test('保存形式 1 の履歴は、結果を世代の記録に、name-only を退避した名前に移し、導いた保存実績は元の投稿と同じになる (更新の前に保存した履歴で差分判定と凍結名を変えないため)。', () => {
    const legacyPost = {
      postId: 'post-1',
      archiveDirectory: 'post-1-directory',
      revision: 'revision-2',
      archiveFormatVersion: 1,
      savedAt: 300,
      bodyWritten: false,
      assets: [
        { kind: 'image', assetId: 'b', archiveName: 'b.png', outcome: 'failed', zipName: 'new.zip', savedAt: 300 },
        { kind: 'image', assetId: 'a', archiveName: 'a.png', outcome: 'name-only', zipName: 'old.zip', savedAt: 100 },
        { kind: 'cover', archiveName: 'cover.jpg', outcome: 'written', zipName: 'new.zip', savedAt: 300 },
      ],
    } as const;
    const legacy = { ...storedRichHistory(1), saved: [legacyPost] };

    const decoded = decodeCreatorHistory(legacy, 'creator-1');

    expect(decoded?.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(decoded?.saved).toEqual([
      {
        postId: 'post-1',
        generations: [
          {
            archiveDirectory: 'post-1-directory',
            revision: 'revision-2',
            archiveFormatVersion: 1,
            savedAt: 300,
            bodyWritten: false,
            assets: [legacyPost.assets[2], legacyPost.assets[0]],
          },
        ],
        retainedNames: [{ ...legacyPost.assets[1], archiveFormatVersion: 1 }],
      },
    ]);
    expect(decoded === null ? null : viewOf(decoded)).toEqual([
      { ...legacyPost, assets: [legacyPost.assets[2], legacyPost.assets[1], legacyPost.assets[0]] },
    ]);
  });

  test('保存形式 2 の退避した名前は outcome を保ったまま復号する (同時刻の名前の候補を選ぶ順が outcome で決まるため)。', () => {
    const stored = storedRichHistory(2);
    const retained = (assetId: string, outcome: string) => ({
      kind: 'image',
      assetId,
      archiveFormatVersion: 1,
      archiveName: `${assetId}.png`,
      zipName: 'old.zip',
      savedAt: 50,
      outcome,
    });
    stored.saved[0] = {
      ...stored.saved[0],
      retainedNames: [
        retained('retained-failed', 'failed'),
        retained('retained-name-only', 'name-only'),
        retained('retained-written', 'written'),
      ],
    };

    const decoded = decodeCreatorHistory(stored, 'creator-1');

    expect(decoded?.saved[0].retainedNames.map((name) => [name.assetId, name.outcome])).toEqual([
      ['retained-failed', 'failed'],
      ['retained-name-only', 'name-only'],
      ['retained-written', 'written'],
    ]);
  });

  test('保存形式 2 の記録で、世代が空、世代の鍵の重複、退避した名前の (バージョン, identity) の重複、退避した名前の outcome の欠落があれば null を返す (どの記録が有効か決められない履歴を信じないため)。', () => {
    const base = storedRichHistory(2);
    const [record] = base.saved;
    const [generation] = record.generations as Record<string, unknown>[];
    const name = {
      kind: 'image',
      assetId: 'asset-9',
      archiveFormatVersion: 1,
      archiveName: 'asset-9.png',
      zipName: 'old.zip',
      savedAt: 100,
      outcome: 'written',
    };
    const { outcome: _outcome, ...nameWithoutOutcome } = name;
    const broken = {
      emptyGenerations: { ...record, generations: [] },
      duplicateGeneration: { ...record, generations: [generation, { ...generation, savedAt: 1 }] },
      duplicateRetainedName: { ...record, retainedNames: [name, { ...name, archiveName: 'other.png' }] },
      retainedNameWithoutOutcome: { ...record, retainedNames: [nameWithoutOutcome] },
      missingRetainedNames: { postId: record.postId, generations: record.generations },
    };

    // 壊していない記録は読める (どの拒否も、記録の他の部分の誤りによらないことを確かめる)
    expect(
      decodeCreatorHistory({ ...base, saved: [{ ...record, retainedNames: [name] }] }, 'creator-1'),
    ).not.toBeNull();
    for (const [kind, value] of Object.entries(broken)) {
      expect({ kind, decoded: decodeCreatorHistory({ ...base, saved: [value] }, 'creator-1') }).toEqual({
        kind,
        decoded: null,
      });
    }
  });

  test('保存形式 2 の記録は、世代の数が上限を超えていても読み、その投稿に次の保存実績が届いたときに上限まで減らす (上限を変えた別の版の拡張が書いた記録を丸ごと捨てないため)。', () => {
    const base = storedRichHistory(2);
    const [record] = base.saved;
    const [generation] = record.generations as Record<string, unknown>[];
    const generations = Array.from({ length: MAX_SAVED_GENERATIONS + 1 }, (_, index) => ({
      ...generation,
      revision: `revision-${index}`,
      savedAt: 100 + index,
    }));

    const decoded = decodeCreatorHistory({ ...base, saved: [{ ...record, generations }] }, 'creator-1');
    if (decoded === null) throw new Error('上限を超える記録を読めませんでした');
    const merged = mergeCreatorHistory(
      decoded,
      makeUpdate({ at: 1000, saved: [makeSavedPost('post-1', [], { revision: 'revision-new', savedAt: 1000 })] }),
    );

    expect(decoded.saved[0].generations).toHaveLength(MAX_SAVED_GENERATIONS + 1);
    expect(merged.saved[0].generations).toHaveLength(MAX_SAVED_GENERATIONS);
  });

  test('保存形式 2 の記録は、世代を順位の高い順、アセットと退避した名前を正規の順に並べ替えて読む (保存された並びの違いで、同じ記録を別の値として扱わないため)。', () => {
    const base = storedRichHistory(2);
    const asset = (assetId: string) => ({ ...makeSavedAsset(assetId, 'written', 100), zipName: 'old.zip' });
    const generation = (revision: string, savedAt: number) => ({
      archiveDirectory: 'post-1-directory',
      revision,
      archiveFormatVersion: 2,
      savedAt,
      bodyWritten: true,
      assets: [asset('b'), asset('a')],
    });
    const name = (archiveFormatVersion: number, assetId: string) => ({
      kind: 'image',
      assetId,
      archiveFormatVersion,
      archiveName: `${assetId}-v${archiveFormatVersion}.png`,
      zipName: 'older.zip',
      savedAt: 50,
      outcome: 'written',
    });
    const stored = {
      ...base,
      saved: [
        {
          postId: 'post-1',
          generations: [generation('r1', 100), generation('r2', 200)],
          retainedNames: [name(10, 'c'), name(2, 'd'), name(2, 'c')],
        },
      ],
    };

    const decoded = decodeCreatorHistory(stored, 'creator-1');

    expect(decoded?.saved[0].generations.map((item) => [item.revision, item.assets.map((a) => a.assetId)])).toEqual([
      ['r2', ['a', 'b']],
      ['r1', ['a', 'b']],
    ]);
    // バージョンは数値の順に並べる (文字列の順なら 10 が 2 より先になる)
    expect(decoded?.saved[0].retainedNames.map((item) => [item.archiveFormatVersion, item.assetId])).toEqual([
      [2, 'c'],
      [2, 'd'],
      [10, 'c'],
    ]);
  });

  test('保存形式 1 から移した記録に新しい世代の差分を適用すると、新しい世代が残り、移した結果と名前は name-only の名前として残る (移行の後も一度割り当てた名前を保つため)。', () => {
    const legacyPost = {
      postId: 'post-1',
      archiveDirectory: 'post-1-directory',
      revision: 'revision-1',
      archiveFormatVersion: 1,
      savedAt: 200,
      bodyWritten: true,
      assets: [
        { kind: 'image', assetId: 'a', archiveName: 'a.png', outcome: 'written', zipName: 'v1.zip', savedAt: 200 },
        { kind: 'image', assetId: 'b', archiveName: 'b.png', outcome: 'name-only', zipName: 'v0.zip', savedAt: 100 },
      ],
    };
    const migrated = decodeCreatorHistory({ ...storedRichHistory(1), saved: [legacyPost] }, 'creator-1');
    if (migrated === null) throw new Error('保存形式 1 の履歴を読めませんでした');

    const merged = mergeCreatorHistory(
      migrated,
      makeUpdate({
        at: 300,
        saved: [
          makeSavedPost('post-1', [makeSavedAsset('c', 'written', 300)], { revision: 'revision-2', savedAt: 300 }),
        ],
      }),
    );

    expect(viewOf(merged)[0].revision).toBe('revision-2');
    expect(
      viewOf(merged)[0].assets.map((asset) => [asset.assetId, asset.archiveName, asset.outcome, asset.zipName]),
    ).toEqual([
      ['a', 'a.png', 'name-only', 'v1.zip'],
      ['b', 'b.png', 'name-only', 'v0.zip'],
      ['c', 'c.png', 'written', 'archive.zip'],
    ]);
  });

  test('保存形式 1 から移した name-only の名前と、同じ時刻に別の世代が書いた名前があれば、書いた名前を残る世代に引き継ぐ (移した名前も他の記録と同じ順で選び、到着順で名前を変えないため)。', () => {
    const legacyPost = {
      postId: 'post-1',
      archiveDirectory: 'post-1-directory',
      revision: 'revision-1',
      archiveFormatVersion: 1,
      savedAt: 200,
      assets: [
        { kind: 'image', assetId: 'a', archiveName: 'a.png', outcome: 'written', zipName: 'v1.zip', savedAt: 200 },
        { kind: 'image', assetId: 'b', archiveName: 'b-1.png', outcome: 'name-only', zipName: 'v0.zip', savedAt: 100 },
      ],
    };
    const migrated = decodeCreatorHistory({ ...storedRichHistory(1), saved: [legacyPost] }, 'creator-1');
    if (migrated === null) throw new Error('保存形式 1 の履歴を読めませんでした');
    // 名前の順だけなら移した b-1.png が先になる。同時刻なら written を name-only より先に選ぶ
    const sameTimeWritten = makeUpdate({
      at: 100,
      saved: [
        makeSavedPost('post-1', [{ ...makeSavedAsset('b', 'written', 100), archiveName: 'b-2.png' }], {
          revision: 'revision-0',
          savedAt: 100,
        }),
      ],
    });
    const newer = makeUpdate({
      at: 300,
      saved: [makeSavedPost('post-1', [makeSavedAsset('c', 'written', 300)], { revision: 'revision-2', savedAt: 300 })],
    });

    const results = [
      [sameTimeWritten, newer],
      [newer, sameTimeWritten],
    ].map((order) => {
      const merged = order.reduce((history, update) => mergeCreatorHistory(history, update), migrated);
      const b = viewOf(merged)[0].assets.find((asset) => asset.assetId === 'b');
      return [viewOf(merged)[0].revision, b?.archiveName, b?.outcome];
    });

    expect(results).toEqual([
      ['revision-2', 'b-2.png', 'name-only'],
      ['revision-2', 'b-2.png', 'name-only'],
    ]);
  });

  test('catalog 内に復号できないアセットが一つでもあれば配列全体を null にする (欠けたカタログを完全な履歴として扱わないため)。', () => {
    const history = makeRichHistory();
    const value = {
      ...history,
      catalog: [{ ...history.catalog[0], assets: [...history.catalog[0].assets, null] }],
    };

    const result = decodeCreatorHistory(value, 'creator-1');

    expect(result).toBeNull();
  });

  test('cover の assetId と image の無いまたは空の assetId を拒否する (壊れた identity で別アセットを同一視しないため)。', () => {
    const history = makeRichHistory();
    const invalidAssets = [
      { kind: 'cover', assetId: 'cover-id', originalName: 'cover.jpg', extension: 'jpg' },
      { kind: 'image', originalName: 'image.png', extension: 'png' },
      { kind: 'image', assetId: '', originalName: 'image.png', extension: 'png' },
    ];

    for (const asset of invalidAssets) {
      const value = { ...history, catalog: [{ ...history.catalog[0], assets: [asset] }] };
      expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
    }
  });

  test('保存実績のアセットの outcome が未知の値なら null を返す (未知の結果を成功済み保存として扱わないため)。', () => {
    for (const format of [1, 2] as const) {
      const value = patchGeneration(storedRichHistory(format), (generation) => ({
        ...generation,
        assets: [{ ...firstAsset(generation), outcome: 'unknown' }],
      }));
      expect({ format, decoded: decodeCreatorHistory(value, 'creator-1') }).toEqual({ format, decoded: null });
    }
  });

  test('保存形式 2 の世代の記録に name-only のアセットがあれば null を返す (名前だけの記録は退避した名前にしか入らないため)。', () => {
    const value = patchGeneration(storedRichHistory(2), (generation) => ({
      ...generation,
      assets: [{ ...firstAsset(generation), outcome: 'name-only' }],
    }));

    expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
  });

  test('正常なレコードは JSON の往復後も同じ履歴へ復号できる (storage の直列化で履歴の意味を変えないため)。', () => {
    const history = makeRichHistory();

    const decoded = decodeCreatorHistory(JSON.parse(JSON.stringify(history)), 'creator-1');

    expect(decoded).toEqual(history);
  });

  test('lastUsedAt savedAt size failedPageCount の負数と非整数を拒否する (時刻や容量や件数の不正値で差分判定を壊さないため)。', () => {
    type MutableNumericHistory = {
      lastUsedAt: number;
      catalog: Array<{ assets: Array<{ size?: number }> }>;
      saved: Array<{ generations: Array<{ savedAt: number; assets: Array<{ savedAt: number }> }> }>;
      scan: { failedPageCount: number } | null;
    };
    const base = makeRichHistory();
    const patches: Array<(value: MutableNumericHistory, invalid: number) => void> = [
      (value, invalid) => {
        value.lastUsedAt = invalid;
      },
      (value, invalid) => {
        value.saved[0].generations[0].savedAt = invalid;
      },
      (value, invalid) => {
        value.saved[0].generations[0].assets[0].savedAt = invalid;
      },
      (value, invalid) => {
        value.catalog[0].assets[0].size = invalid;
      },
      (value, invalid) => {
        if (value.scan === null) throw new Error('fixture must contain scan');
        value.scan.failedPageCount = invalid;
      },
    ];

    for (const invalid of [-1, 1.5]) {
      for (const patch of patches) {
        const candidate = structuredClone(base) as unknown as MutableNumericHistory;
        patch(candidate, invalid);
        expect(decodeCreatorHistory(candidate, 'creator-1')).toBeNull();
      }
    }
  });

  test('scan が null のレコードを正常に受け入れる (走査実績がまだ無い履歴を保存できるようにするため)。', () => {
    const history = { ...makeRichHistory(), scan: null };

    const decoded = decodeCreatorHistory(history, 'creator-1');

    expect(decoded).toEqual(history);
  });
  test('キーから求めた creatorId とレコードの creatorId が違えば null を返す (別の creator の保存実績を今の creator のものとして扱わないため)。', () => {
    const history = { ...makeRichHistory(), creatorId: 'creator-2' };

    expect(decodeCreatorHistory(history, 'creator-1')).toBeNull();
  });

  test('同じ postId が二度入っているレコードは null を返す (適用回数で結果が変わる履歴を読み込まないため)。', () => {
    const history = makeRichHistory();

    expect(
      decodeCreatorHistory({ ...history, catalog: [history.catalog[0], history.catalog[0]] }, 'creator-1'),
    ).toBeNull();
    // ディレクトリ名まで同じだと、重複の検査が無くても、後の名前の衝突の検査が拒否する
    const [post] = history.saved;
    const renamed = { ...post, generations: [{ ...post.generations[0], archiveDirectory: 'post-1-renamed' }] };
    expect(decodeCreatorHistory({ ...history, saved: [renamed] }, 'creator-1')).not.toBeNull();
    expect(decodeCreatorHistory({ ...history, saved: [post, renamed] }, 'creator-1')).toBeNull();
  });

  test('同じアセットが二度入っているカタログのレコードは null を返す (どちらの内容が正しいか決められないため)。', () => {
    const history = makeRichHistory();
    const [post] = history.catalog;
    const value = { ...history, catalog: [{ ...post, assets: [post.assets[0], post.assets[0]] }] };

    expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
  });

  test('どの項目が 1 つ壊れていても履歴全体を null にする (部分的に信じて、保存していない対象を保存済みにしないため)。', () => {
    const [record] = storedRichHistory(2).saved;
    const retained = {
      ...makeSavedAsset('asset-2', 'written', 50),
      archiveFormatVersion: 1,
    };
    const generations = record.generations as Record<string, unknown>[];
    // 保存済みの判定に使われない古い世代も持たせ、その項目も壊す
    const older = { ...generations[0], revision: 'revision-0', savedAt: 50 };
    const current = {
      ...storedRichHistory(2),
      saved: [{ ...record, generations: [...generations, older], retainedNames: [retained] }],
    };
    const legacy = storedRichHistory(1);
    // 保存形式 1 の bodyWritten の欠落は、本文を保存済みとして移行する
    const cases = [
      { base: current, optional: ['size'] },
      // 完走した走査では、件数の型が違っても完走との矛盾で拒否される
      { base: { ...current, scan: STOPPED_SCAN }, optional: ['size'] },
      { base: legacy, optional: ['size', 'bodyWritten'] },
    ];

    for (const { base, optional } of cases) {
      expect(decodeCreatorHistory(base, 'creator-1')).not.toBeNull();
      const corrupted = corruptOneField(base, { optional, nullable: [...NULLABLE_KEYS, 'scan'] });
      // 対象が減ったまま通らないよう、末端の項目まで壊していることも確認する
      expect(corrupted.some(({ what }) => /^saved\..*assets\.\[0\]\.outcome を消す$/.test(what))).toBe(true);
      const readable = corrupted
        .filter(({ value }) => decodeCreatorHistory(value, 'creator-1') !== null)
        .map(({ what }) => what);
      expect(readable).toEqual([]);
    }
  });

  test('同じアセットが二度入っている保存実績のレコードは null を返す (どちらの結果が有効か決められない履歴を信じないため)。', () => {
    for (const format of [1, 2] as const) {
      const value = patchGeneration(storedRichHistory(format), (generation) => ({
        ...generation,
        // 名前まで同じだと、重複の検査が無くても、後の名前の衝突の検査が拒否する
        assets: [firstAsset(generation), { ...firstAsset(generation), archiveName: 'renamed.png', outcome: 'failed' }],
      }));
      expect({ format, decoded: decodeCreatorHistory(value, 'creator-1') }).toEqual({ format, decoded: null });
    }
  });

  test('保存実績のアセットに zipName と savedAt が無ければ null を返す (どの ZIP でいつ書けたか言えない実績を保存済みとして扱わないため)。', () => {
    for (const format of [1, 2] as const) {
      const value = patchGeneration(storedRichHistory(format), (generation) => {
        const { zipName: _zipName, savedAt: _savedAt, ...withoutProvenance } = firstAsset(generation);
        return { ...generation, assets: [withoutProvenance] };
      });
      expect({ format, decoded: decodeCreatorHistory(value, 'creator-1') }).toEqual({ format, decoded: null });
    }
  });

  test('completedFullScan と矛盾する走査実績は null を返す (完走していない走査を根拠に投稿の削除を判定させないため)。', () => {
    const history = makeRichHistory();
    const contradictions = [{ failedPageCount: 1 }, { stoppedReason: 'rate-limit-exhausted' }, { limited: true }];

    for (const contradiction of contradictions) {
      const value = { ...history, scan: { ...history.scan, ...contradiction } };
      expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
    }
  });

  test('未知の stoppedReason を持つ走査実績は null を返す (意味の分からない理由で完走判定を変えないため)。', () => {
    const history = makeRichHistory();
    const value = {
      ...history,
      scan: { ...history.scan, completedFullScan: false, stoppedReason: 'unknown-reason' },
    };

    expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
  });

  test('パスセグメントとして使えない archiveName や archiveDirectory は null を返す (破損した凍結名で次のダウンロードごと止めないため)。', () => {
    const badNames = ['a/b', '..', 'a\u0000b', 'x%y', 'x?y', '\uD800', 'x'.repeat(300)];

    for (const bad of badNames) {
      for (const format of [1, 2] as const) {
        const value = storedRichHistory(format);
        const withBadAsset = patchGeneration(value, (generation) => ({
          ...generation,
          assets: [{ ...firstAsset(generation), archiveName: bad }],
        }));
        const withBadDirectory = patchGeneration(value, (generation) => ({ ...generation, archiveDirectory: bad }));
        if (format === 2) {
          const retained = {
            kind: 'image',
            assetId: 'retained',
            archiveFormatVersion: 1,
            archiveName: bad,
            zipName: 'old.zip',
            savedAt: 1,
            outcome: 'written',
          };
          const withBadRetainedName = { ...value, saved: [{ ...value.saved[0], retainedNames: [retained] }] };
          expect({ bad, decoded: decodeCreatorHistory(withBadRetainedName, 'creator-1') }).toEqual({
            bad,
            decoded: null,
          });
        }
        expect({ format, bad, decoded: decodeCreatorHistory(withBadAsset, 'creator-1') }).toEqual({
          format,
          bad,
          decoded: null,
        });
        expect({ format, bad, decoded: decodeCreatorHistory(withBadDirectory, 'creator-1') }).toEqual({
          format,
          bad,
          decoded: null,
        });
      }
    }
  });

  test('空文字や空白だけの updatedDatetime と revision は null を返す (壊れた値を既知の世代として突き合わせないため)。', () => {
    const history = makeRichHistory();
    for (const bad of ['', '   ']) {
      expect(
        decodeCreatorHistory({ ...history, catalog: [{ ...history.catalog[0], updatedDatetime: bad }] }, 'creator-1'),
      ).toBeNull();
      for (const format of [1, 2] as const) {
        const value = patchGeneration(storedRichHistory(format), (generation) => ({ ...generation, revision: bad }));
        expect({ format, decoded: decodeCreatorHistory(value, 'creator-1') }).toEqual({ format, decoded: null });
      }
    }
  });

  test('凍結名が組として衝突するレコードは null を返す (allocator を止める履歴を読み込まないため)。', () => {
    for (const format of [1, 2] as const) {
      const base = storedRichHistory(format);
      const twoPosts = { ...base, saved: [base.saved[0], { ...base.saved[0], postId: 'post-2' }] };
      const value = patchGeneration(
        twoPosts,
        (generation) => ({ ...generation, archiveDirectory: String(generation.archiveDirectory).toUpperCase() }),
        1,
      );
      expect({ format, decoded: decodeCreatorHistory(value, 'creator-1') }).toEqual({ format, decoded: null });
    }
  });

  test('observedAt を欠いたカタログは null を返す (観測の新旧を決められない履歴で古い値を採らないため)。', () => {
    const history = makeRichHistory();
    const { observedAt: _observedAt, ...withoutObservedAt } = history.catalog[0];
    const value = { ...history, catalog: [withoutObservedAt] };

    expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
  });
});

describe('履歴キーの解釈', () => {
  test('履歴キーからは creatorId を取り出し、他のキーは null にする (無関係な storage のキーを creator と誤認しないため)。', () => {
    expect(creatorIdFromHistoryKey(historyKeyFor('creator-1'))).toBe('creator-1');
    expect(creatorIdFromHistoryKey('fbdlMediaAttempts')).toBeNull();
    expect(creatorIdFromHistoryKey(historyKeyFor(''))).toBeNull();
  });
});

describe('差分とメッセージの復号', () => {
  test('creatorId を欠いた historyRemove は復号できない (fbdlHistory:undefined を消しにいかないため)。', () => {
    expect(decodeHistoryMessage({ type: 'historyRemove' })).toBeNull();
    expect(decodeHistoryMessage({ type: 'historyRemove', creatorId: '' })).toBeNull();
  });

  test('オブジェクトでない値は、例外にせず null を返す。', () => {
    for (const value of [null, undefined, 'x', []]) {
      expect(decodeCreatorHistory(value, 'creator-1')).toBeNull();
      expect(decodeHistoryMessage(value)).toBeNull();
    }
  });

  test('未知の type のメッセージは復号できない (履歴と無関係なメッセージで storage を触らないため)。', () => {
    expect(decodeHistoryMessage({ type: 'fetchApi', url: 'https://example.com' })).toBeNull();
  });

  test.each(['historyRead', 'historyRemove'] as const)('%s は creatorId だけを受け取る。', (type) => {
    expect(decodeHistoryMessage({ type, creatorId: 'creator-1', extra: 1 })).toEqual({ type, creatorId: 'creator-1' });
    for (const creatorId of [undefined, '', 1]) expect(decodeHistoryMessage({ type, creatorId })).toBeNull();
  });

  test('カタログ、保存実績、走査実績は、無い差分も受け付ける (観測と保存を別の差分で送るため)。', () => {
    expect(decodeCreatorHistoryUpdate({ creatorId: 'creator-1', at: 100 })).toEqual({
      creatorId: 'creator-1',
      at: 100,
    });
  });

  test('どの項目が 1 つ壊れていても差分全体を受け付けない (書き込みは成功したのに次の読み出しで履歴ごと捨てないため)。', () => {
    const message = {
      type: 'historyApply',
      update: makeUpdate({
        catalog: [makeCatalogPost('post-1', [makeHistoryAsset('asset-1', 32)])],
        saved: [makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written')])],
        scan: STOPPED_SCAN,
      }),
    };

    expect(decodeHistoryMessage(message)).not.toBeNull();
    const corrupted = corruptOneField(message, {
      optional: ['size', 'catalog', 'saved', 'scan'],
      nullable: NULLABLE_KEYS,
    });
    expect(corrupted.map(({ what }) => what)).toContain('update.saved.[0].assets.[0].outcome を消す');
    const readable = corrupted.filter(({ value }) => decodeHistoryMessage(value) !== null).map(({ what }) => what);
    expect(readable).toEqual([]);
  });

  test('catalog の要素が壊れている差分は復号できない (壊れた値を書き込んで次の読み出しで履歴ごと捨てないため)。', () => {
    const update = { creatorId: 'creator-1', at: 100, catalog: [{ postId: 'post-1' }] };

    expect(decodeCreatorHistoryUpdate(update)).toBeNull();
    expect(decodeHistoryMessage({ type: 'historyApply', update })).toBeNull();
  });

  test('正常な差分は同じ内容へ復号でき historyApply として受け付ける (通常の書き込み経路を塞がないため)。', () => {
    const update = makeUpdate({
      catalog: [makeCatalogPost('post-1')],
      saved: [
        makeSavedPost('post-1', [makeSavedAsset('asset-1', 'written'), makeSavedAsset('asset-2', 'failed')]),
        // 本文を含めなかった保存は bodyWritten: false のまま届く
        makeSavedPost('post-2', [makeSavedAsset('asset-3', 'written')], { bodyWritten: false }),
      ],
      scan: makeScan(),
    });

    expect(decodeCreatorHistoryUpdate(JSON.parse(JSON.stringify(update)))).toEqual(update);
    expect(decodeHistoryMessage({ type: 'historyApply', update })).toEqual({ type: 'historyApply', update });
  });

  test('保存実績の差分に bodyWritten が無いか、name-only のアセットがあれば復号できない (書いていない本文や名前だけの記録を書けた結果として受け取らないため)。', () => {
    const { bodyWritten: _bodyWritten, ...withoutBody } = makeSavedPost('post-1', [
      makeSavedAsset('asset-1', 'written'),
    ]);
    const nameOnly = {
      ...makeSavedPost('post-1'),
      assets: [{ ...makeSavedAsset('asset-1', 'written'), outcome: 'name-only' }],
    };

    const partlyNameOnly = { ...nameOnly, assets: [makeSavedAsset('asset-2', 'written'), ...nameOnly.assets] };

    for (const [kind, post] of Object.entries({ withoutBody, nameOnly, partlyNameOnly })) {
      const update = { creatorId: 'creator-1', at: 100, saved: [post] };
      expect({ kind, decoded: decodeCreatorHistoryUpdate(update) }).toEqual({ kind, decoded: null });
    }
  });
});

describe('履歴容量の見積もり', () => {
  test('キーと JSON の UTF-8 バイト数を見積もる (容量上限の判定を文字数ではなく保存量に合わせるため)。', () => {
    const history = { ...makeRichHistory(), creatorId: 'creator-あ' };
    const key = historyKeyFor('creator-あ');
    const plain = { title: 'あ', count: 1 };
    expect(estimateEntryBytes(key, plain)).toBe(new TextEncoder().encode(key + JSON.stringify(plain)).length);
    expect(estimateEntryBytes(key, history)).toBeGreaterThan(key.length);
  });

  test('Chrome の JSON で長くなる文字と整数の分を足す (容量を少なく見積もると、書き込みが失敗するため)。', () => {
    expect(estimateChromeBytes('', '<')).toBe('"\\u003C"'.length);
    expect(estimateChromeBytes('', '\u2028')).toBe('"\\u2028"'.length);
    expect(estimateChromeBytes('', { a: 1797939498934, b: [-1797939498934, 1797939498935], c: 12 })).toBe(
      '{"a":1.797939498934e+12,"b":[-1.797939498934e+12,1.797939498935e+12],"c":12}'.length,
    );
  });

  test('復号できない値でも見積もれる (読めないレコードが占める容量を破棄の判断から落とさないため)。', () => {
    const key = historyKeyFor('creator-1');

    expect(estimateEntryBytes(key, null)).toBe(new TextEncoder().encode(`${key}null`).length);
    expect(estimateEntryBytes(key, { broken: true })).toBeGreaterThan(key.length);
  });
});

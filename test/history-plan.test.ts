import { describe, expect, test } from 'bun:test';
import { DownloadObject, DownloadUtils, type PostSummary } from 'download-helper/download-helper';
import { ARCHIVE_FORMAT_VERSION } from '../src/content/archive-path';
import {
  acquireHistoryForCollect,
  buildFrozenArchiveNames,
  canSkipPostInfo,
  createSavedPostCheck,
  historyForCollect,
  prepareHistoryPlan,
} from '../src/content/history-plan';
import type {
  CatalogPost,
  CreatorHistory,
  SavedGenerationUpdate,
  SavedPostRecord,
  SavedResult,
} from '../src/history-record';
import { HISTORY_SCHEMA_VERSION, mergeCreatorHistory } from '../src/history-record';

const utils = new DownloadUtils();
const REVISION = '2024-01-01T00:00:00+09:00';

function makeCatalog(overrides: Partial<CatalogPost> = {}): CatalogPost {
  return {
    postId: 'p1',
    observedAt: 100,
    updatedDatetime: REVISION,
    title: 'タイトル',
    publishedDatetime: null,
    complete: true,
    assets: [{ kind: 'image', assetId: 'a1', originalName: 'a', extension: '.png' }],
    ...overrides,
  };
}

function makeSavedAsset(overrides: Partial<SavedResult> = {}): SavedResult {
  return {
    kind: 'image',
    assetId: 'a1',
    archiveName: '001.png',
    outcome: 'written',
    zipName: 'out.zip',
    savedAt: 200,
    ...overrides,
  };
}

/** 世代が 1 つの保存実績の記録 */
function makeSaved(overrides: Partial<SavedGenerationUpdate> = {}): SavedPostRecord {
  const { postId, ...generation }: SavedGenerationUpdate = {
    postId: 'p1',
    archiveDirectory: 'タイトル [p1]',
    revision: REVISION,
    archiveFormatVersion: ARCHIVE_FORMAT_VERSION,
    savedAt: 200,
    bodyWritten: true,
    assets: [makeSavedAsset()],
    ...overrides,
  };
  return { postId, generations: [generation], retainedNames: [] };
}

function makeHistory(overrides: Partial<CreatorHistory> = {}): CreatorHistory {
  return {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    creatorId: 'c1',
    lastUsedAt: 300,
    catalog: [makeCatalog()],
    saved: [makeSaved()],
    scan: null,
    ...overrides,
  };
}

describe('凍結名の組み立て', () => {
  test('投稿ディレクトリとアセット名を postId で入れ子にして渡す (一度出した名前を編集で変えないため)。', () => {
    const frozen = buildFrozenArchiveNames(makeHistory());

    expect(frozen.postDirectories.get('p1')).toBe('タイトル [p1]');
    expect(frozen.assetNames.get('p1')?.get('image:a1')).toBe('001.png');
  });

  test('残る世代が持たないアセットにも、他の世代と退避した名前の name-only の名前を渡す (編集の回に選ばなかったアセットを次に選んだとき採番し直さないため)。', () => {
    const current = makeSaved({ savedAt: 300 }).generations[0];
    const older = {
      ...makeSaved({
        revision: 'older',
        savedAt: 200,
        assets: [makeSavedAsset({ assetId: 'a2', archiveName: '002.png' })],
      }).generations[0],
    };
    const retained = {
      kind: 'image' as const,
      assetId: 'a3',
      archiveFormatVersion: ARCHIVE_FORMAT_VERSION,
      archiveName: '003.png',
      zipName: 'old.zip',
      savedAt: 100,
      outcome: 'written' as const,
    };
    const history = makeHistory({
      saved: [{ postId: 'p1', generations: [current, older], retainedNames: [retained] }],
    });

    const names = buildFrozenArchiveNames(history).assetNames.get('p1');

    expect(names === undefined ? undefined : Object.fromEntries(names)).toEqual({
      'image:a1': '001.png',
      'image:a2': '002.png',
      'image:a3': '003.png',
    });
  });

  test('カバーは sentinel の鍵で渡す (投稿に高々一つなので assetId を持たないため)。', () => {
    const history = makeHistory({
      saved: [makeSaved({ assets: [makeSavedAsset({ kind: 'cover', assetId: undefined, archiveName: 'cover.jpg' })] })],
    });

    expect(buildFrozenArchiveNames(history).assetNames.get('p1')?.get('cover')).toBe('cover.jpg');
  });

  test('ARCHIVE_FORMAT_VERSION が違う投稿は凍結しない (別の採番規則で決めた名前を作り直せないため)。', () => {
    const history = makeHistory({ saved: [makeSaved({ archiveFormatVersion: ARCHIVE_FORMAT_VERSION + 1 })] });

    const frozen = buildFrozenArchiveNames(history);

    expect([frozen.postDirectories.size, frozen.assetNames.size]).toEqual([0, 0]);
  });
});

describe('履歴を使う収集の準備', () => {
  test('履歴が無ければ凍結名なしの allocator を返す (初回の収集を止めないため)。', () => {
    const plan = prepareHistoryPlan(utils, null);

    expect(plan.history).toBeNull();
    expect(typeof plan.allocator.allocatePostDirectoryNames).toBe('function');
  });

  test('凍結名が allocator に拒否されたら履歴ごと無いものとして扱う (破損した履歴で次のダウンロードを止めないため)。', () => {
    // encodeFileName が書き換える名前は復号を通りうるが、allocator は正規化されていないとして拒否する
    const history = makeHistory({ saved: [makeSaved({ archiveDirectory: 'a*b' })] });

    const plan = prepareHistoryPlan(utils, history);

    expect(plan.history).toBeNull();
  });

  test('凍結名が使えるなら履歴をそのまま返す (差分判定にも同じ履歴を使うため)。', () => {
    const history = makeHistory();

    expect(prepareHistoryPlan(utils, history).history).toBe(history);
  });

  // 3 つの保存実績のどの到着順でも、x は 001.jpg、y は 001.png を引き継ぐ
  const [older, unknownRevision, newest]: SavedGenerationUpdate[] = [
    {
      postId: 'p1',
      archiveDirectory: 'タイトル [p1]',
      revision: 'r2',
      archiveFormatVersion: ARCHIVE_FORMAT_VERSION,
      savedAt: 100,
      bodyWritten: true,
      assets: [
        makeSavedAsset({ assetId: 'x', archiveName: '002.jpg', savedAt: 100 }),
        makeSavedAsset({ assetId: 'y', archiveName: '001.png', savedAt: 100 }),
      ],
    },
    {
      postId: 'p1',
      archiveDirectory: 'タイトル [p1]',
      revision: null,
      archiveFormatVersion: ARCHIVE_FORMAT_VERSION,
      savedAt: 200,
      bodyWritten: true,
      assets: [makeSavedAsset({ assetId: 'x', archiveName: '001.jpg', savedAt: 200 })],
    },
    {
      postId: 'p1',
      archiveDirectory: 'タイトル [p1]',
      revision: 'r3',
      archiveFormatVersion: ARCHIVE_FORMAT_VERSION,
      savedAt: 300,
      bodyWritten: true,
      assets: [makeSavedAsset({ assetId: 'z', archiveName: '003.webp', savedAt: 300 })],
    },
  ];
  test.each([
    [[older, unknownRevision, newest]],
    [[older, newest, unknownRevision]],
    [[unknownRevision, older, newest]],
    [[unknownRevision, newest, older]],
    [[newest, older, unknownRevision]],
    [[newest, unknownRevision, older]],
  ])('別々の保存から引き継いだ名前の番号が重なっても、どの到着順でも ZIP の対象を作れる (%#)。', (updates) => {
    const history = updates.reduce<CreatorHistory | null>(
      (current, saved) => mergeCreatorHistory(current, { creatorId: 'c1', at: saved.savedAt, saved: [saved] }),
      null,
    );
    const plan = prepareHistoryPlan(utils, history);
    expect(plan.history).toBe(history);

    const downloadObject = new DownloadObject('c1', utils, plan.allocator);
    const post = downloadObject.addPost('p1', 'タイトル');
    for (const [assetId, extension] of [
      ['x', 'jpg'],
      ['y', 'png'],
      ['z', 'webp'],
      ['added', 'gif'],
    ]) {
      post.addFile({
        key: { kind: 'image', assetId },
        name: assetId,
        extension,
        url: `https://example.test/${assetId}`,
      });
    }
    downloadObject.addPost('p2', '別の投稿');

    const all = downloadObject.project(downloadObject.selectAll());
    expect(all.posts[0].files.map((file) => file.encodedName)).toEqual(['001.jpg', '001.png', '003.webp', '002.gif']);
    // 重なった投稿を選ばない保存も止めない (allocator は選ばなかった投稿の凍結名も読む)
    const other = downloadObject.project({ ...downloadObject.selectAll(), postIds: new Set(['p2']) });
    expect(other.posts.map((item) => item.postId)).toEqual(['p2']);
  });
});

describe('post.info を省略できる条件', () => {
  test('四条件が揃えば省略できると判定する。', () => {
    expect(canSkipPostInfo(makeHistory(), 'p1', REVISION)).toBe(true);
  });

  test('履歴が無ければ省略しない (初回の収集を差分にしないため)。', () => {
    expect(canSkipPostInfo(null, 'p1', REVISION)).toBe(false);
  });

  test('一覧の updatedDatetime が読めなければ省略しない (突き合わせる値が無いため)。', () => {
    expect(canSkipPostInfo(makeHistory(), 'p1', null)).toBe(false);
  });

  test('updatedDatetime が変わっていれば省略しない (投稿が編集されているため)。', () => {
    expect(canSkipPostInfo(makeHistory(), 'p1', '2025-01-01T00:00:00+09:00')).toBe(false);
  });

  test('カタログに載っていない投稿は省略しない (何が入っているか分からないため)。', () => {
    expect(canSkipPostInfo(makeHistory(), 'p2', REVISION)).toBe(false);
  });

  test('カタログが完全でなければ省略しない (アセットを取りこぼしている可能性があるため)。', () => {
    const history = makeHistory({ catalog: [makeCatalog({ complete: false })] });

    expect(canSkipPostInfo(history, 'p1', REVISION)).toBe(false);
  });

  test('保存実績が無ければ省略しない (収集しただけで保存していない投稿を保存済みにしないため)。', () => {
    expect(canSkipPostInfo(makeHistory({ saved: [] }), 'p1', REVISION)).toBe(false);
  });

  test('前回失敗したアセットがあれば省略しない (省略すると永久に落ちてこないため)。', () => {
    const history = makeHistory({ saved: [makeSaved({ assets: [makeSavedAsset({ outcome: 'failed' })] })] });

    expect(canSkipPostInfo(history, 'p1', REVISION)).toBe(false);
  });

  test('カタログにあるのに保存実績が無いアセットがあれば省略しない (前回選ばなかった対象を取り逃さないため)。', () => {
    const history = makeHistory({
      catalog: [
        makeCatalog({
          assets: [
            { kind: 'image', assetId: 'a1', originalName: 'a', extension: 'png' },
            { kind: 'file', assetId: 'a2', originalName: 'b', extension: 'zip' },
          ],
        }),
      ],
    });

    expect(canSkipPostInfo(history, 'p1', REVISION)).toBe(false);
  });

  test('保存実績の revision が今回の一覧と違えば省略しない (保存した後に編集された投稿を飛ばさないため)。', () => {
    const history = makeHistory({ saved: [makeSaved({ revision: '2023-01-01T00:00:00+09:00' })] });

    expect(canSkipPostInfo(history, 'p1', REVISION)).toBe(false);
  });

  test('ARCHIVE_FORMAT_VERSION が違えば省略しない (過去の ZIP は別の場所に入っているため)。', () => {
    const history = makeHistory({ saved: [makeSaved({ archiveFormatVersion: ARCHIVE_FORMAT_VERSION + 1 })] });

    expect(canSkipPostInfo(history, 'p1', REVISION)).toBe(false);
  });

  test('kind が違うアセットの実績では省略しない (image と file で同じ assetId が来ても別のアセットのため)。', () => {
    const history = makeHistory({
      saved: [makeSaved({ assets: [makeSavedAsset({ kind: 'file', archiveName: 'a_file_a1.zip' })] })],
    });

    expect(canSkipPostInfo(history, 'p1', REVISION)).toBe(false);
  });
});

describe('現在のコンテンツ条件に対する保存済み判定', () => {
  const isPostSavedForSelection = (
    history: CreatorHistory | null,
    ...args: Parameters<ReturnType<typeof createSavedPostCheck>>
  ) => createSavedPostCheck(history)(...args);

  const post: PostSummary = {
    postId: 'p1',
    name: 'タイトル',
    tags: [],
    files: [
      { key: { kind: 'image', assetId: 'a1' }, name: 'a', extension: '.png', metadata: {} },
      { key: { kind: 'file', assetId: 'a2' }, name: 'b', extension: '.zip', metadata: {} },
    ],
    cover: { key: { kind: 'cover' }, name: 'cover', extension: '.jpg', metadata: {} },
  };

  test('1 つの判定関数が、投稿ごとの記録で判定する', () => {
    const isSaved = createSavedPostCheck(
      makeHistory({
        catalog: [makeCatalog(), makeCatalog({ postId: 'p2' }), makeCatalog({ postId: 'p3' })],
        saved: [makeSaved(), makeSaved({ postId: 'p2', bodyWritten: false })],
      }),
    );
    const bodyOnly = { extensions: new Set<string>(), includeCover: false, includeBody: true };
    expect(['p1', 'p2', 'p3', 'p4'].map((postId) => isSaved({ ...post, postId }, REVISION, bodyOnly))).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  test('現在選ばれた拡張子の全アセットだけが保存済みなら true にする', () => {
    expect(
      isPostSavedForSelection(makeHistory(), post, REVISION, {
        extensions: new Set(['.png']),
        includeCover: false,
        includeBody: false,
      }),
    ).toBe(true);
  });

  test('選ばれていない拡張子の未保存アセットは判定に含めず、選び直した時点で未保存に戻す', () => {
    const history = makeHistory({
      catalog: [
        makeCatalog({
          assets: [
            { kind: 'image', assetId: 'a1', originalName: 'a', extension: '.png' },
            { kind: 'file', assetId: 'a2', originalName: 'b', extension: '.zip' },
          ],
        }),
      ],
    });

    expect(
      isPostSavedForSelection(history, post, REVISION, {
        extensions: new Set(['.png']),
        includeCover: false,
        includeBody: false,
      }),
    ).toBe(true);
    expect(
      isPostSavedForSelection(history, post, REVISION, {
        extensions: new Set(['.png', '.zip']),
        includeCover: false,
        includeBody: false,
      }),
    ).toBe(false);
  });

  test('本文を選んだ場合は bodyWritten、カバーを選んだ場合は cover の written を要求する', () => {
    const withoutBody = makeHistory({ saved: [makeSaved({ bodyWritten: false })] });
    expect(
      isPostSavedForSelection(withoutBody, post, REVISION, {
        extensions: new Set(['.png']),
        includeCover: false,
        includeBody: true,
      }),
    ).toBe(false);
    expect(
      isPostSavedForSelection(makeHistory(), post, REVISION, {
        extensions: new Set(['.png']),
        includeCover: true,
        includeBody: false,
      }),
    ).toBe(false);

    const withCover = makeHistory({
      saved: [
        makeSaved({
          assets: [makeSavedAsset(), makeSavedAsset({ kind: 'cover', assetId: undefined, archiveName: '002.jpg' })],
        }),
      ],
    });
    expect(
      isPostSavedForSelection(withCover, post, REVISION, {
        extensions: new Set(['.png']),
        includeCover: true,
        includeBody: true,
      }),
    ).toBe(true);
  });

  const OTHER_REVISION = '2025-01-01T00:00:00+09:00';
  // どの例も、名前の条件だけを崩し、ほかの条件はすべて保存済みの側にする
  test.each<[string, CreatorHistory | null, string | null]>([
    ['履歴が無い', null, REVISION],
    [
      '一覧、カタログ、保存実績の updatedDatetime がどれも分からない',
      makeHistory({ catalog: [makeCatalog({ updatedDatetime: null })], saved: [makeSaved({ revision: null })] }),
      null,
    ],
    ['カタログに投稿が無い', makeHistory({ catalog: [] }), REVISION],
    ['カタログが完全でない', makeHistory({ catalog: [makeCatalog({ complete: false })] }), REVISION],
    [
      'カタログの updatedDatetime だけが違う',
      makeHistory({ catalog: [makeCatalog({ updatedDatetime: OTHER_REVISION })] }),
      REVISION,
    ],
    ['保存実績が無い', makeHistory({ saved: [] }), REVISION],
    ['保存実績の revision だけが違う', makeHistory({ saved: [makeSaved({ revision: OTHER_REVISION })] }), REVISION],
    ['保存実績の revision が分からない', makeHistory({ saved: [makeSaved({ revision: null })] }), REVISION],
    [
      '採番規則のバージョンが違う',
      makeHistory({ saved: [makeSaved({ archiveFormatVersion: ARCHIVE_FORMAT_VERSION + 1 })] }),
      REVISION,
    ],
  ])('%sなら保存済みにしない (保存していない投稿が選択から外れ、抜けに気付けなくなるため)。', (_name, history, listed) => {
    for (const selection of [
      { extensions: new Set(['.png']), includeCover: false, includeBody: false },
      { extensions: new Set<string>(), includeCover: false, includeBody: true },
    ]) {
      expect(isPostSavedForSelection(makeHistory(), post, REVISION, selection)).toBe(true);
      expect(isPostSavedForSelection(history, post, listed, selection)).toBe(false);
    }
    expect(canSkipPostInfo(makeHistory(), post.postId, REVISION)).toBe(true);
    expect(canSkipPostInfo(history, post.postId, listed)).toBe(false);
  });

  test('本文だけ、カバーだけの選択でも、その対象の実績で判定する', () => {
    const none = { extensions: new Set<string>(), includeCover: false, includeBody: false };
    const cover = makeSavedAsset({ kind: 'cover', assetId: undefined, archiveName: '002.jpg' });
    const withCover = makeHistory({ saved: [makeSaved({ assets: [cover], bodyWritten: false })] });

    expect(isPostSavedForSelection(withCover, post, REVISION, { ...none, includeCover: true })).toBe(true);
    expect(isPostSavedForSelection(withCover, post, REVISION, { ...none, includeBody: true })).toBe(false);
    // カバーの無い投稿では、カバーだけの選択に保存する対象が無く、ほかの対象があればカバーの実績を求めない
    const { cover: _cover, ...withoutCover } = post;
    expect(isPostSavedForSelection(withCover, withoutCover, REVISION, { ...none, includeCover: true })).toBe(false);
    expect(
      isPostSavedForSelection(makeHistory(), withoutCover, REVISION, {
        ...none,
        extensions: new Set(['.png']),
        includeCover: true,
      }),
    ).toBe(true);
  });

  test('同じ種別の別のアセットの実績では保存済みにしない (投稿に後から足された画像の抜けに気付けなくなるため)。', () => {
    const added = { ...post.files[0], key: { kind: 'image' as const, assetId: 'a3' } };
    const selection = { extensions: new Set(['.png']), includeCover: false, includeBody: false };

    expect(
      isPostSavedForSelection(makeHistory(), { ...post, files: [post.files[0], added] }, REVISION, selection),
    ).toBe(false);
  });

  test('名前だけを引き継いだアセットは保存済みにしない (今の内容では保存していないファイルの抜けに気付けなくなるため)。', () => {
    const nameOnly = makeHistory({
      saved: [
        {
          ...makeSaved({ assets: [] }),
          retainedNames: [
            {
              kind: 'image',
              assetId: 'a1',
              archiveFormatVersion: ARCHIVE_FORMAT_VERSION,
              archiveName: '001.png',
              zipName: 'out.zip',
              savedAt: 100,
              outcome: 'written',
            },
          ],
        },
      ],
    });
    const selection = { extensions: new Set(['.png']), includeCover: false, includeBody: false };

    expect(isPostSavedForSelection(makeHistory(), post, REVISION, selection)).toBe(true);
    expect(isPostSavedForSelection(nameOnly, post, REVISION, selection)).toBe(false);
  });

  test('保存対象が一つも無い条件や世代が違う実績は保存済みにしない', () => {
    expect(
      isPostSavedForSelection(makeHistory(), post, REVISION, {
        extensions: new Set(),
        includeCover: false,
        includeBody: false,
      }),
    ).toBe(false);
    expect(
      isPostSavedForSelection(makeHistory(), post, '2025-01-01T00:00:00+09:00', {
        extensions: new Set(['.png']),
        includeCover: false,
        includeBody: false,
      }),
    ).toBe(false);
  });
});

describe('収集に渡す履歴の選別', () => {
  test('creator が一致する履歴だけを渡す (SPA 遷移で別の creator の保存実績を根拠に保存済みと判定しないため)。', () => {
    const history = makeHistory();

    expect(historyForCollect(history, 'c1')).toBe(history);
    expect(historyForCollect(history, 'c2')).toBeNull();
  });

  test('履歴が無ければ null を返す (初回の収集を止めないため)。', () => {
    expect(historyForCollect(null, 'c1')).toBeNull();
  });
});

describe('収集に使う履歴の取り直し', () => {
  test('進行中の削除が終わってから読む (削除したはずの履歴で保存済みと判定しないため)。', async () => {
    const order: string[] = [];
    let resolveDelete = () => {};
    const pendingDelete = new Promise<void>((resolve) => {
      resolveDelete = () => {
        order.push('delete');
        resolve();
      };
    });

    const acquired = acquireHistoryForCollect(pendingDelete, async () => {
      order.push('read');
      return null;
    });
    // 削除が解決するまで読みは走らない
    await Promise.resolve();
    expect(order).toEqual([]);

    resolveDelete();
    await acquired;

    expect(order).toEqual(['delete', 'read']);
  });

  test('進行中の削除が無ければそのまま読む (通常の収集を待たせないため)。', async () => {
    const history = makeHistory();

    expect(await acquireHistoryForCollect(undefined, async () => history)).toBe(history);
  });
});

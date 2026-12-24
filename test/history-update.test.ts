import { describe, expect, test } from 'bun:test';
import type { AssetWriteResult, DownloadManifest } from 'download-helper/download-helper';
import { ARCHIVE_FORMAT_VERSION } from '../src/content/archive-path';
import type { CollectResult } from '../src/content/fanbox/collector';
import {
  buildCatalog,
  buildObservationUpdate,
  buildSavedPosts,
  buildSaveUpdate,
  buildScanRecord,
} from '../src/content/history-update';

const COLLECTED_AT = 1_000;
const SAVED_AT = 2_000;

type PostSummaryStub = {
  postId: string;
  name: string;
  tags: string[];
  files: Array<{ key: { kind: 'image' | 'file'; assetId: string }; name: string; extension: string; metadata: object }>;
  cover?: { key: { kind: 'cover' }; name: string; extension: string; metadata: object };
  publishedDatetime?: string;
};

function makeResult(overrides: Partial<CollectResult> & { posts?: PostSummaryStub[] } = {}): CollectResult {
  const { posts = [], ...rest } = overrides;
  return {
    downloadObject: { listPosts: () => posts } as unknown as CollectResult['downloadObject'],
    addedPostCount: posts.length,
    postFailures: {
      unavailable: 0,
      unavailableRestricted: 0,
      unavailableMissingBody: 0,
      unsupported: 0,
      apiFailed: 0,
    },
    failedPageCount: 0,
    listedRevisions: new Map(),
    apiFailedPostIds: new Set(),
    skippedByHistoryPostIds: new Set(),
    collectedAt: COLLECTED_AT,
    scannedCreator: true,
    completedFullScan: true,
    limited: false,
    historyUsed: null,
    ...rest,
  };
}

function makeManifest(
  posts: Array<{
    postId: string;
    archiveDirectory: string;
    included: Array<{ kind: 'cover' | 'image' | 'file'; assetId?: string; archiveName: string }>;
  }>,
  includeBody = true,
): DownloadManifest {
  return {
    schemaVersion: 1,
    creatorId: 'creator-1',
    generatedAt: '2026-01-02T03:04:05.000Z',
    selection: {
      postIds: posts.map((post) => post.postId),
      extensions: ['png'],
      includeCover: true,
      includeBody,
    },
    posts: posts.map((post) => ({
      postId: post.postId,
      archiveDirectory: post.archiveDirectory,
      included: post.included.map((asset) => ({
        ...(asset.kind === 'cover' ? { kind: 'cover' as const } : { kind: asset.kind, assetId: asset.assetId ?? '' }),
        originalName: asset.archiveName,
        extension: 'png',
        archiveName: asset.archiveName,
      })),
      excluded: [],
    })),
    excludedPosts: [],
  };
}

const writeResult = (postIndex: number, archiveName: string, outcome: AssetWriteResult['outcome']): AssetWriteResult =>
  ({ postIndex, kind: 'file', archiveName, outcome }) as AssetWriteResult;

describe('観測カタログの組み立て', () => {
  test('取り込めた投稿だけを載せる (取り込めなかった投稿を載せても省略条件は成立せず保存量が増えるだけのため)。', () => {
    const result = makeResult({
      posts: [{ postId: 'p1', name: 'タイトル', tags: [], files: [] }],
      listedRevisions: new Map([
        ['p1', 'rev-1'],
        ['p2', 'rev-2'],
      ]),
    });

    expect(buildCatalog(result, COLLECTED_AT).map((post) => post.postId)).toEqual(['p1']);
  });

  test('カバーもアセットとして載せる (カバーの保存実績を突き合わせられないと省略できなくなるため)。', () => {
    const result = makeResult({
      posts: [
        {
          postId: 'p1',
          name: 'タイトル',
          tags: [],
          files: [{ key: { kind: 'image', assetId: 'a1' }, name: 'a', extension: 'png', metadata: {} }],
          cover: { key: { kind: 'cover' }, name: 'cover', extension: 'jpg', metadata: {} },
        },
      ],
    });

    expect(buildCatalog(result, COLLECTED_AT)[0].assets.map((asset) => asset.kind)).toEqual(['image', 'cover']);
  });

  test('size は非負の安全な整数のときだけ載せる (履歴の復号が同じ条件で弾くため)。', () => {
    const result = makeResult({
      posts: [
        {
          postId: 'p1',
          name: 'タイトル',
          tags: [],
          files: [
            { key: { kind: 'file', assetId: 'a1' }, name: 'a', extension: 'zip', metadata: { size: 10 } },
            { key: { kind: 'file', assetId: 'a2' }, name: 'b', extension: 'zip', metadata: { size: -1 } },
            { key: { kind: 'file', assetId: 'a3' }, name: 'c', extension: 'zip', metadata: {} },
          ],
        },
      ],
    });

    expect(buildCatalog(result, COLLECTED_AT)[0].assets.map((asset) => asset.size)).toEqual([10, undefined, undefined]);
  });

  test('updatedDatetime は一覧が返した値を使い、無ければ null にする (突き合わせる相手と同じ出所の値でなければ意味がないため)。', () => {
    const result = makeResult({
      posts: [
        { postId: 'p1', name: 'a', tags: [], files: [] },
        { postId: 'p2', name: 'b', tags: [], files: [] },
      ],
      listedRevisions: new Map([['p1', 'rev-1']]),
    });

    expect(buildCatalog(result, COLLECTED_AT).map((post) => post.updatedDatetime)).toEqual(['rev-1', null]);
  });

  test('observedAt には渡された観測時刻が入る (保存時刻で代用すると古い観測が新しい観測を上書きしうるため)。', () => {
    const result = makeResult({ posts: [{ postId: 'p1', name: 'a', tags: [], files: [] }] });

    expect(buildCatalog(result, COLLECTED_AT)[0].observedAt).toBe(COLLECTED_AT);
  });
});

describe('走査実績の組み立て', () => {
  test('単一投稿モードでは走査実績を作らない (一覧を見ていない収集で削除の判断材料を書かせないため)。', () => {
    expect(buildScanRecord(makeResult({ scannedCreator: false }), COLLECTED_AT)).toBeNull();
  });

  test('完走・失敗ページ数・打ち切り理由・件数上限をそのまま写す (後段が一覧の欠落を削除と誤認しないため)。', () => {
    const result = makeResult({
      completedFullScan: false,
      failedPageCount: 2,
      stoppedReason: 'rate-limit-exhausted',
      limited: true,
    });

    expect(buildScanRecord(result, COLLECTED_AT)).toEqual({
      completedFullScan: false,
      failedPageCount: 2,
      stoppedReason: 'rate-limit-exhausted',
      limited: true,
      scannedAt: COLLECTED_AT,
    });
  });
});

describe('保存実績の組み立て', () => {
  const manifest = makeManifest([
    {
      postId: 'p1',
      archiveDirectory: 'p1_dir',
      included: [
        { kind: 'cover', archiveName: '001.jpg' },
        { kind: 'image', assetId: 'a1', archiveName: '002.png' },
        { kind: 'file', assetId: 'a1', archiveName: '003.zip' },
      ],
    },
  ]);

  test('archive 名から AssetKey を引き当てる (共有層は archive 名でしか結果を指さないため)。', () => {
    const assets = [
      writeResult(0, '001.jpg', 'written'),
      writeResult(0, '002.png', 'written'),
      writeResult(0, '003.zip', 'failed'),
    ];

    const saved = buildSavedPosts(manifest, assets, new Map(), 'out.zip', SAVED_AT);

    expect(saved[0].assets.map((asset) => [asset.kind, asset.assetId, asset.outcome])).toEqual([
      ['cover', undefined, 'written'],
      ['image', 'a1', 'written'],
      ['file', 'a1', 'failed'],
    ]);
  });

  test('中断で書けなかったアセットは記録しない (書けたと確認できていないものを保存済みにしないため)。', () => {
    const assets = [writeResult(0, '002.png', 'skipped'), writeResult(0, '001.jpg', 'written')];

    const saved = buildSavedPosts(manifest, assets, new Map(), 'out.zip', SAVED_AT);

    expect(saved[0].assets.map((asset) => asset.archiveName)).toEqual(['001.jpg']);
  });

  test('archive 名が manifest に無ければ例外にする (allocator の不変条件が破れたのを黙って通さないため)。', () => {
    const assets = [writeResult(0, 'unknown.png', 'written')];

    expect(() => buildSavedPosts(manifest, assets, new Map(), 'out.zip', SAVED_AT)).toThrow();
  });

  test('archive 名が投稿内で二つに一致したら例外にする (別のアセットの実績として記録しないため)。', () => {
    const duplicated = makeManifest([
      {
        postId: 'p1',
        archiveDirectory: 'p1_dir',
        included: [
          { kind: 'image', assetId: 'a1', archiveName: 'same.png' },
          { kind: 'image', assetId: 'a2', archiveName: 'same.png' },
        ],
      },
    ]);

    expect(() =>
      buildSavedPosts(duplicated, [writeResult(0, 'same.png', 'written')], new Map(), 'z', SAVED_AT),
    ).toThrow();
  });

  test('postIndex が manifest の範囲外なら例外にする (別の投稿の実績として記録しないため)。', () => {
    expect(() => buildSavedPosts(manifest, [writeResult(5, '001.jpg', 'written')], new Map(), 'z', SAVED_AT)).toThrow();
  });

  test('revision には一覧が返した値を、無ければ null を入れる (世代の判定を一覧の値で行うため)。', () => {
    const assets = [writeResult(0, '001.jpg', 'written')];

    const withRevision = buildSavedPosts(manifest, assets, new Map([['p1', 'rev-1']]), 'z', SAVED_AT);
    const withoutRevision = buildSavedPosts(manifest, assets, new Map(), 'z', SAVED_AT);

    expect([withRevision[0].revision, withoutRevision[0].revision]).toEqual(['rev-1', null]);
  });

  test('現在の ARCHIVE_FORMAT_VERSION と保存元と保存時刻を記録する (採番規則が変われば過去の ZIP は別の場所に入るため)。', () => {
    const saved = buildSavedPosts(manifest, [writeResult(0, '001.jpg', 'written')], new Map(), 'out.zip', SAVED_AT);

    expect([saved[0].archiveFormatVersion, saved[0].assets[0].zipName, saved[0].assets[0].savedAt]).toEqual([
      ARCHIVE_FORMAT_VERSION,
      'out.zip',
      SAVED_AT,
    ]);
  });

  test.each([
    true,
    false,
  ])('本文を選んだかどうか (%p) をそのまま bodyWritten に記録する (選ばなかった本文を保存済みとして、次回の選択から外さないため)。', (includeBody) => {
    const textOnly = makeManifest([{ postId: 'p1', archiveDirectory: 'p1_dir', included: [] }], includeBody);

    expect(buildSavedPosts(textOnly, [], new Map(), 'out.zip', SAVED_AT)[0].bodyWritten).toBe(includeBody);
  });

  test('アセットを一つも持たない投稿にも実績を作る (本文だけの投稿で差分判定が一度も成立しなくなるため)。', () => {
    const textOnly = makeManifest([{ postId: 'p1', archiveDirectory: 'p1_dir', included: [] }]);

    const saved = buildSavedPosts(textOnly, [], new Map(), 'out.zip', SAVED_AT);

    expect(saved).toHaveLength(1);
    expect([saved[0].postId, saved[0].assets]).toEqual(['p1', []]);
  });

  test('書き込み結果の無い投稿も manifest にあれば実績を作る (選択から外したアセットしか無い投稿を記録から落とさないため)。', () => {
    const twoPosts = makeManifest([
      { postId: 'p1', archiveDirectory: 'p1_dir', included: [{ kind: 'cover', archiveName: 'cover.jpg' }] },
      { postId: 'p2', archiveDirectory: 'p2_dir', included: [] },
    ]);

    const saved = buildSavedPosts(twoPosts, [writeResult(0, 'cover.jpg', 'written')], new Map(), 'z', SAVED_AT);

    expect(saved.map((post) => post.postId)).toEqual(['p1', 'p2']);
  });

  test('投稿ディレクトリ名を manifest から写す (次回の凍結名として渡すため)。', () => {
    const saved = buildSavedPosts(manifest, [writeResult(0, '001.jpg', 'written')], new Map(), 'z', SAVED_AT);

    expect(saved[0].archiveDirectory).toBe('p1_dir');
  });
});

describe('履歴の差分の組み立て', () => {
  const manifest = makeManifest([
    { postId: 'p1', archiveDirectory: 'p1_dir', included: [{ kind: 'cover', archiveName: 'cover.jpg' }] },
  ]);

  test('観測の差分には収集の時刻を使い、保存実績は含めない (ZIP を作らない回にも書けるようにするため)。', () => {
    const result = makeResult({ posts: [{ postId: 'p1', name: 'a', tags: [], files: [] }] });

    const update = buildObservationUpdate('c1', result);

    expect([update.at, update.catalog?.[0].observedAt, update.scan?.scannedAt]).toEqual([
      COLLECTED_AT,
      COLLECTED_AT,
      COLLECTED_AT,
    ]);
    expect('saved' in update).toBe(false);
  });

  test('単一投稿モードでは観測の差分にカタログも走査実績も含めない (一覧の値と突き合わせられない revision で既存のカタログを潰さないため)。', () => {
    const result = makeResult({ scannedCreator: false, posts: [{ postId: 'p1', name: 'a', tags: [], files: [] }] });

    const update = buildObservationUpdate('c1', result);

    expect(update).toEqual({ creatorId: 'c1', at: COLLECTED_AT });
  });

  test('保存の差分には ZIP の時刻を使い、観測は含めない (観測は収集の時点で別に書いてあるため)。', () => {
    const result = makeResult({ posts: [{ postId: 'p1', name: 'a', tags: [], files: [] }] });

    const update = buildSaveUpdate('c1', result, manifest, [writeResult(0, 'cover.jpg', 'written')], 'z', SAVED_AT);

    expect([update.at, update.saved?.[0].savedAt, update.saved?.[0].assets[0].savedAt]).toEqual([
      SAVED_AT,
      SAVED_AT,
      SAVED_AT,
    ]);
    expect(['catalog' in update, 'scan' in update]).toEqual([false, false]);
  });
});

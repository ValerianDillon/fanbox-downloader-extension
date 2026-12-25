import { describe, expect, test } from 'bun:test';
import { DownloadObject, DownloadUtils } from 'download-helper/download-helper';
import { createPostIdArchivePathAllocator } from '../src/content/archive-path';
import {
  COLLECTION_FILE_KIND,
  COLLECTION_FILE_SCHEMA_VERSION,
  createCollectionFile,
  restoreCollectionFile,
} from '../src/content/collection-file';
import type { CollectResult } from '../src/content/fanbox/collector';

function makeResult(): CollectResult {
  const utils = new DownloadUtils();
  const downloadObject = new DownloadObject('creator', utils, createPostIdArchivePathAllocator(utils));
  const post = downloadObject.addPost('p1', '投稿');
  post.setInfo(JSON.stringify({ id: 'p1', title: '投稿' }));
  post.setUpdatedDatetime('2025-02-03T04:05:06+09:00');
  const image = post.addFile({
    key: { kind: 'image', assetId: 'a1' },
    name: '画像',
    extension: 'jpeg',
    url: 'https://downloads.fanbox.cc/a1.jpeg',
    metadata: { width: 640, height: 480 },
  });
  post.setHtml(post.getAutoAssignedLinkTag(image));
  return {
    downloadObject,
    addedPostCount: 1,
    postFailures: {
      unavailable: 1,
      unavailableRestricted: 1,
      unavailableMissingBody: 0,
      unsupported: 2,
      apiFailed: 3,
    },
    failedPageCount: 4,
    listedRevisions: new Map([['p1', '2025-02-03T04:05:06+09:00']]),
    skippedByHistoryPostIds: new Set(),
    collectedAt: 1234,
    stoppedReason: 'rate-limit-exhausted',
    scannedCreator: true,
    completedFullScan: false,
    limited: true,
    historyUsed: null,
  };
}

describe('投稿情報ファイル', () => {
  test('収集結果を JSON 往復し、選択可能な DownloadObject と診断値を復元する', () => {
    const source = makeResult();
    const file = createCollectionFile('creator', source, new Date('2026-01-02T03:04:05Z'));
    expect([file.schemaVersion, file.kind, file.exportedAt]).toEqual([
      COLLECTION_FILE_SCHEMA_VERSION,
      COLLECTION_FILE_KIND,
      '2026-01-02T03:04:05.000Z',
    ]);

    const utils = new DownloadUtils();
    const restored = restoreCollectionFile(
      JSON.parse(JSON.stringify(file)),
      utils,
      createPostIdArchivePathAllocator(utils),
      null,
    );
    expect(restored.creatorId).toBe('creator');
    expect(restored.result.downloadObject.listPosts()).toEqual(source.downloadObject.listPosts());
    expect(restored.result.listedRevisions).toEqual(source.listedRevisions);
    expect(restored.result.postFailures).toEqual(source.postFailures);
    expect([
      restored.result.failedPageCount,
      restored.result.collectedAt,
      restored.result.stoppedReason,
      restored.result.scannedCreator,
      restored.result.completedFullScan,
      restored.result.limited,
    ]).toEqual([4, 1234, 'rate-limit-exhausted', true, false, true]);
  });

  test('保存履歴はファイルから復元せず、現在の storage 由来の引数だけを使う', () => {
    const file = createCollectionFile('creator', makeResult());
    const history = { creatorId: 'creator' } as never;
    const utils = new DownloadUtils();
    const restored = restoreCollectionFile(file, utils, createPostIdArchivePathAllocator(utils), history);
    expect(restored.result.historyUsed).toBe(history);
    expect('history' in file).toBe(false);
  });

  test('項目の型が違う外部ファイルを、その項目を理由に拒否する (壊れた値のまま review や履歴の記録へ進ませないため)', () => {
    const failures = makeResult().postFailures;
    const wrong: Record<string, readonly unknown[]> = {
      schemaVersion: [2, null],
      exportedAt: [1, null],
      creatorId: [1, null],
      collectedAt: [1.5, '1', null],
      listedRevisions: [{}, null, ['p1'], [['p1']], [['p1', null, null]], [[1, null]], [['p1', 1]]],
      postFailures: [null, [], 'x', ...Object.keys(failures).map((key) => ({ ...failures, [key]: 0.5 }))],
      failedPageCount: [1.5, '1', null],
      stoppedReason: ['other', null],
      scannedCreator: [1, null],
      completedFullScan: [1, null],
      limited: [1, null],
    };
    const file = JSON.parse(JSON.stringify(createCollectionFile('creator', makeResult()))) as Record<string, unknown>;
    // 項目を足したときに、ここへ足し忘れないようにする。collection は共有層の試験が受け持つ
    expect(Object.keys(wrong).sort()).toEqual(
      Object.keys(file)
        .filter((key) => key !== 'kind' && key !== 'collection')
        .sort(),
    );

    const utils = new DownloadUtils();
    for (const [key, values] of Object.entries(wrong)) {
      for (const broken of values) {
        // 項目の間の食い違い (「creatorId と collection.id が一致しません」) で拒否しただけのものを除く
        expect(() =>
          restoreCollectionFile({ ...file, [key]: broken }, utils, createPostIdArchivePathAllocator(utils), null),
        ).toThrow(new RegExp(`読み込めません: ${key}(?! と )`));
      }
    }
  });

  test('通信の失敗で打ち切った収集も、打ち切りの理由を残して往復できる', () => {
    const file = createCollectionFile('creator', { ...makeResult(), stoppedReason: 'transport-exhausted' });
    const utils = new DownloadUtils();
    const { result } = restoreCollectionFile(
      JSON.parse(JSON.stringify(file)),
      utils,
      createPostIdArchivePathAllocator(utils),
      null,
    );
    expect(result.stoppedReason).toBe('transport-exhausted');
  });

  test('打ち切られていない収集と、更新日時の無い投稿も往復できる', () => {
    const { stoppedReason: _stoppedReason, ...completed } = makeResult();
    const file = createCollectionFile('creator', { ...completed, listedRevisions: new Map([['p1', null]]) });
    const utils = new DownloadUtils();
    const { result } = restoreCollectionFile(
      JSON.parse(JSON.stringify(file)),
      utils,
      createPostIdArchivePathAllocator(utils),
      null,
    );
    expect('stoppedReason' in result).toBe(false);
    expect(result.listedRevisions).toEqual(new Map([['p1', null]]));
  });

  test.each([
    ['kind', (value: Record<string, unknown>) => (value.kind = 'unknown')],
    ['creator mismatch', (value: Record<string, unknown>) => ((value.collection as { id: string }).id = 'other')],
    ['duplicate revision', (value: Record<string, unknown>) => (value.listedRevisions as unknown[]).push(['p1', null])],
    ['invalid count', (value: Record<string, unknown>) => (value.failedPageCount = -1)],
    ['invalid exportedAt', (value: Record<string, unknown>) => (value.exportedAt = 'not-a-date')],
    [
      'javascript creator URL',
      (value: Record<string, unknown>) =>
        ((value.collection as { url: string }).url = 'javascript:fetch("https://evil.test")'),
    ],
    [
      'script 付き投稿 HTML',
      (value: Record<string, unknown>) =>
        ((value.collection as { posts: Array<{ html: string[] }> }).posts[0].html = [
          '<script>globalThis.pwned=1</script>',
        ]),
    ],
  ])('%s が壊れた外部ファイルを理由付きで拒否する', (_label, mutate) => {
    const value = JSON.parse(JSON.stringify(createCollectionFile('creator', makeResult()))) as Record<string, unknown>;
    mutate(value);
    expect(() =>
      restoreCollectionFile(value, new DownloadUtils(), createPostIdArchivePathAllocator(new DownloadUtils()), null),
    ).toThrow('投稿情報ファイルを読み込めません');
  });
});

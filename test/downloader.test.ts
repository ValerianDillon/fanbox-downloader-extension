import { afterEach, describe, expect, test } from 'bun:test';
import type { DownloadJsonObj } from 'download-helper/download-helper';
import { DownloadHelper, DownloadUtils } from 'download-helper/download-helper';
import type { DownloadProgress, FileSystemFileHandle, MediaFetchAttempt } from '../src/content/downloader';
import {
  createConcurrentFetchFile,
  createMediaCooldown,
  describePostStart,
  discardEmptySaveFile,
  downloadAsZip,
  fetchWithRetry,
  formatDownloadLog,
  preflightDownload,
} from '../src/content/downloader';
import { installFakeMediaRuntime, simpleResponder } from './fake-media-port';

/**
 * 手組みの DownloadJsonObj に manifest を後付けする。
 *
 * download-helper v8 から manifest は projection を経た印であり、isDownloadJsonObj は
 * JSON の投稿・アセットと 1 対 1 で対応することまで検証する。テストの fixture は
 * projection を通していないので、対応する manifest をここで組み立てる
 */
type TestPost = {
  originalName: string;
  encodedName: string;
  informationText: string;
  htmlText: string;
  files: { url: string; originalName: string; encodedName: string }[];
  tags: string[];
  cover?: { url: string; name: string };
  publishedDatetime?: string;
};

function withManifest(obj: { id: string; posts: TestPost[]; [key: string]: unknown }): DownloadJsonObj {
  const normalizedPosts = obj.posts.map((post, index) => ({
    ...post,
    postId: `p${index + 1}`,
    bodyIncluded: true,
  }));
  const posts = normalizedPosts.map((post, i) => ({
    postId: post.postId,
    archiveDirectory: post.encodedName,
    included: [
      ...post.files.map((file, j) => ({
        kind: 'file' as const,
        assetId: `f${i + 1}-${j + 1}`,
        originalName: file.originalName,
        extension: '',
        archiveName: file.encodedName,
      })),
      ...(post.cover
        ? [{ kind: 'cover' as const, originalName: 'cover', extension: '', archiveName: post.cover.name }]
        : []),
    ],
    excluded: [],
  }));
  // 手組みの fixture なので、index signature を持つ obj のままでは DownloadJsonObj に代入できない。
  // downloadAsZip の入力型に合わせるためだけの cast であり、値の妥当性は isDownloadJsonObj が見る
  return {
    ...obj,
    manifest: {
      schemaVersion: 1,
      creatorId: obj.id,
      generatedAt: '2026-08-23T00:00:00.000Z',
      selection: { postIds: posts.map((it) => it.postId), extensions: [''], includeCover: true, includeBody: true },
      posts,
      excludedPosts: [],
    },
    posts: normalizedPosts,
  } as unknown as DownloadJsonObj;
}

// ZIP の書き込み先のモック。write() で渡る Uint8Array を蓄積する。
class MockWritableStream {
  chunks: Uint8Array[] = [];
  closed = false;
  async write(data: Uint8Array) {
    // zip.js がバッファを再利用する可能性に備えてコピーする
    this.chunks.push(new Uint8Array(data));
  }
  async close() {
    this.closed = true;
  }
  toBuffer(): Uint8Array {
    const len = this.chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(len);
    let o = 0;
    for (const c of this.chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }
}

const u16 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset).getUint16(o, true);
const u32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset).getUint32(o, true);
const i32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset).getInt32(o, true);

// extra field 群から指定 header id のブロック先頭オフセットと size を探す
function findExtra(extra: Uint8Array, id: number): { offset: number; size: number } | null {
  let off = 0;
  while (off + 4 <= extra.length) {
    const fid = extra[off] | (extra[off + 1] << 8);
    const size = extra[off + 2] | (extra[off + 3] << 8);
    if (fid === id) return { offset: off, size };
    off += 4 + size;
  }
  return null;
}

type Entry = { name: string; dosTime: number; dosDate: number; extraLen: number; utMtime: number | null };

// Central Directory File Header を走査する。zip.js は data descriptor を使うため、
// compressed size が未確定な Local File Header だけでは次の entry へ進めない。
function parseLocalEntries(buf: Uint8Array): Entry[] {
  const dec = new TextDecoder();
  const entries: Entry[] = [];
  let off = 0;
  while (off + 4 <= buf.length && u32(buf, off) !== 0x02014b50) off++;
  while (off + 46 <= buf.length && u32(buf, off) === 0x02014b50) {
    const nameLen = u16(buf, off + 28);
    const extraLen = u16(buf, off + 30);
    const commentLen = u16(buf, off + 32);
    const name = dec.decode(buf.slice(off + 46, off + 46 + nameLen));
    const extra = buf.slice(off + 46 + nameLen, off + 46 + nameLen + extraLen);
    const ut = findExtra(extra, 0x5455);
    let utMtime: number | null = null;
    if (ut) {
      const blk = extra.slice(ut.offset, ut.offset + 4 + ut.size);
      // blk[4] = flags(0x07), blk[5..] = mtime (Int32LE)
      utMtime = i32(blk, 5);
    }
    entries.push({ name, dosTime: u16(buf, off + 12), dosDate: u16(buf, off + 14), extraLen, utMtime });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function entryByName(entries: Entry[], name: string): Entry {
  const e = entries.find((it) => it.name === name);
  if (!e) throw new Error(`entry not found: ${name} (got: ${entries.map((it) => it.name).join(', ')})`);
  return e;
}

const noopProgress: DownloadProgress = {
  onProgress: () => {},
  onLog: () => {},
  onRemainTime: () => {},
};

function makeHandle(): { handle: FileSystemFileHandle; mock: MockWritableStream } {
  const mock = new MockWritableStream();
  const handle = { createWritable: async () => mock } as unknown as FileSystemFileHandle;
  return { handle, mock };
}

describe('downloadAsZip - publishedDatetime (info/html, chrome 不要)', () => {
  test('post 配下 info/index.html とルートは日時付与、publishedDatetime なしの post 配下は付与なし', async () => {
    const published = '2024-05-01T12:34:56Z';
    const expectedUnix = Math.floor(new Date(published).getTime() / 1000);
    const json = withManifest({
      id: 'u',
      url: '#main',
      tags: [],
      postCount: 2,
      fileCount: 0,
      posts: [
        {
          originalName: 'withDate',
          encodedName: 'withDate',
          informationText: '{"postId":"1"}',
          htmlText: '<p>a</p>',
          files: [],
          tags: [],
          publishedDatetime: published,
        },
        {
          originalName: 'noDate',
          encodedName: 'noDate',
          informationText: '{"postId":"2"}',
          htmlText: '<p>b</p>',
          files: [],
          tags: [],
        },
      ],
    });
    const { handle, mock } = makeHandle();
    await downloadAsZip(handle, json, noopProgress, new AbortController().signal);
    expect(mock.closed).toBe(true);

    const entries = parseLocalEntries(mock.toBuffer());

    // ルートディレクトリの日時は、投稿の publishedDatetime のうち有効な値の最大値
    // (このケースでは withDate のみが有効な値なので withDate の日時と一致する)
    const rootDir = entryByName(entries, 'u/');
    expect(rootDir.utMtime).toBe(expectedUnix);

    // ルート index.html にもルートディレクトリと同じ日時が付く (download-helper v4.6.0 以降)。
    // 日時を与えないと DOS date 0 となり、展開時に ZIP の epoch (1980-01-01) より前の
    // 不正な mtime になるため
    const root = entryByName(entries, 'u/index.html');
    expect(root.utMtime).toBe(expectedUnix);
    expect(root.dosDate).not.toBe(0);
    expect(root.extraLen).toBeGreaterThan(0);

    // publishedDatetime ありの post 配下は DOS time/date + UT extra
    for (const path of ['u/withDate/post.json', 'u/withDate/index.html']) {
      const e = entryByName(entries, path);
      expect(e.dosDate).not.toBe(0);
      expect(e.extraLen).toBeGreaterThan(0);
      expect(e.utMtime).toBe(expectedUnix);
    }

    // 投稿ディレクトリの UT extra の mtime も publishedDatetime と一致する
    const withDateDir = entryByName(entries, 'u/withDate/');
    expect(withDateDir.utMtime).toBe(expectedUnix);

    // publishedDatetime なしの post 配下は fallback (date なし)
    for (const path of ['u/noDate/post.json', 'u/noDate/index.html']) {
      const e = entryByName(entries, path);
      expect(e.dosTime).toBe(0);
      expect(e.dosDate).toBe(0);
      expect(e.extraLen).toBe(0);
      expect(e.utMtime).toBeNull();
    }

    // publishedDatetime なしの post ディレクトリも fallback (date なし)
    const noDateDir = entryByName(entries, 'u/noDate/');
    expect(noDateDir.dosTime).toBe(0);
    expect(noDateDir.dosDate).toBe(0);
    expect(noDateDir.extraLen).toBe(0);
    expect(noDateDir.utMtime).toBeNull();
  });

  test('不正値 publishedDatetime の post は date なし (fallback)', async () => {
    const json = withManifest({
      id: 'u',
      url: '#main',
      tags: [],
      postCount: 1,
      fileCount: 0,
      posts: [
        {
          originalName: 'bad',
          encodedName: 'bad',
          informationText: '{"postId":"3"}',
          htmlText: '<p>c</p>',
          files: [],
          tags: [],
          publishedDatetime: 'not-a-date',
        },
      ],
    });
    const { handle, mock } = makeHandle();
    await downloadAsZip(handle, json, noopProgress, new AbortController().signal);

    const entries = parseLocalEntries(mock.toBuffer());
    const e = entryByName(entries, 'u/bad/post.json');
    expect(e.dosTime).toBe(0);
    expect(e.dosDate).toBe(0);
    expect(e.extraLen).toBe(0);
    expect(e.utMtime).toBeNull();

    // 有効な publishedDatetime を持つ投稿が 1 件も無いので、投稿ディレクトリ・ルートディレクトリともに date なし
    const dir = entryByName(entries, 'u/bad/');
    expect(dir.dosTime).toBe(0);
    expect(dir.dosDate).toBe(0);
    expect(dir.extraLen).toBe(0);
    expect(dir.utMtime).toBeNull();

    const rootDir = entryByName(entries, 'u/');
    expect(rootDir.dosTime).toBe(0);
    expect(rootDir.dosDate).toBe(0);
    expect(rootDir.extraLen).toBe(0);
    expect(rootDir.utMtime).toBeNull();
  });

  test('ルートディレクトリの日時は複数投稿の publishedDatetime のうち最大値になる', async () => {
    const earlier = '2024-01-01T00:00:00Z';
    const later = '2024-12-31T23:59:59Z';
    const expectedEarlierUnix = Math.floor(new Date(earlier).getTime() / 1000);
    const expectedLaterUnix = Math.floor(new Date(later).getTime() / 1000);
    const json = withManifest({
      id: 'u',
      url: '#main',
      tags: [],
      postCount: 3,
      fileCount: 0,
      posts: [
        {
          originalName: 'earlier',
          encodedName: 'earlier',
          informationText: '{}',
          htmlText: '<p>a</p>',
          files: [],
          tags: [],
          publishedDatetime: earlier,
        },
        {
          originalName: 'later',
          encodedName: 'later',
          informationText: '{}',
          htmlText: '<p>b</p>',
          files: [],
          tags: [],
          publishedDatetime: later,
        },
        {
          originalName: 'none',
          encodedName: 'none',
          informationText: '{}',
          htmlText: '<p>c</p>',
          files: [],
          tags: [],
        },
      ],
    });
    const { handle, mock } = makeHandle();
    await downloadAsZip(handle, json, noopProgress, new AbortController().signal);

    const entries = parseLocalEntries(mock.toBuffer());

    // ルートディレクトリは最大値 (later) を採用し、最小値 (earlier) には引きずられない
    const rootDir = entryByName(entries, 'u/');
    expect(rootDir.utMtime).toBe(expectedLaterUnix);

    // 各投稿ディレクトリは自身の publishedDatetime をそのまま持つ
    expect(entryByName(entries, 'u/earlier/').utMtime).toBe(expectedEarlierUnix);
    expect(entryByName(entries, 'u/later/').utMtime).toBe(expectedLaterUnix);
    const noneDir = entryByName(entries, 'u/none/');
    expect(noneDir.dosTime).toBe(0);
    expect(noneDir.utMtime).toBeNull();
  });
});

describe('downloadAsZip - cover/files も日時付与 (chrome モック)', () => {
  let restoreRuntime: (() => void) | null = null;
  afterEach(() => {
    restoreRuntime?.();
    restoreRuntime = null;
  });

  test('cover と file の LFH の UT extra Mtime が publishedDatetime と一致し、戻り値 (zip/attempts) も正しく埋まる', async () => {
    const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    restoreRuntime = installFakeMediaRuntime(simpleResponder(() => ({ status: 200, body: data }))).restore;

    const published = '2023-08-15T09:00:00Z';
    const expectedUnix = Math.floor(new Date(published).getTime() / 1000);
    const json = withManifest({
      id: 'u',
      url: '#main',
      tags: [],
      postCount: 1,
      fileCount: 1,
      posts: [
        {
          originalName: 'p',
          encodedName: 'p',
          informationText: '{}',
          htmlText: '<p></p>',
          files: [{ url: 'https://example.test/f', originalName: 'f.bin', encodedName: 'f.bin' }],
          tags: [],
          cover: { url: 'https://example.test/c', name: 'cover.png' },
          publishedDatetime: published,
        },
      ],
    });
    const { handle, mock } = makeHandle();
    const { zip, attempts } = await downloadAsZip(handle, json, noopProgress, new AbortController().signal);

    const entries = parseLocalEntries(mock.toBuffer());
    for (const path of ['u/p/cover.png', 'u/p/f.bin']) {
      expect(entryByName(entries, path).utMtime).toBe(expectedUnix);
    }

    // 対象単位の集計 (DownloadZipResult): カバー + ファイルの 2 件とも成功
    expect(zip.failedFileCount).toBe(0);
    expect(zip.writtenFileCount).toBe(2);
    expect(zip.completedPostCount).toBe(1);
    expect(zip.totalPostCount).toBe(1);
    expect(zip.aborted).toBe(false);

    // 試行単位の記録: cover 用・file 用それぞれ 1 回ずつ、応答のステータス/Retry-After が反映されている
    expect(attempts.length).toBe(2);
    expect(attempts.every((a) => a.status === 200 && a.retryAfter === null && a.host === 'example.test')).toBe(true);
    // context.kind (download-helper から渡される取得対象の種別) が正しく attempts に伝わっている
    expect(attempts.map((a) => a.kind).sort()).toEqual(['cover', 'file']);
  });

  test('取得に 2 回とも失敗 (429) すると zip.failedFileCount に反映され、attempts にも 2 回分の 429 が残る', async () => {
    restoreRuntime = installFakeMediaRuntime(simpleResponder(() => ({ status: 429, retryAfter: '0' }))).restore;
    const origSetTimeout = globalThis.setTimeout;
    // fetchWithRetry の再試行間の 1 秒待機を仮想時間で進める
    globalThis.setTimeout = ((handler: TimerHandler) =>
      origSetTimeout(handler as () => void, 0)) as unknown as typeof setTimeout;

    try {
      const json = withManifest({
        id: 'u',
        url: '#main',
        tags: [],
        postCount: 1,
        fileCount: 1,
        posts: [
          {
            originalName: 'p',
            encodedName: 'p',
            informationText: '{}',
            htmlText: '<p></p>',
            files: [{ url: 'https://example.test/f', originalName: 'f.bin', encodedName: 'f.bin' }],
            tags: [],
          },
        ],
      });
      const { handle } = makeHandle();
      const { zip, attempts } = await downloadAsZip(handle, json, noopProgress, new AbortController().signal);

      expect(zip.failedFileCount).toBe(1);
      expect(zip.writtenFileCount).toBe(0);
      expect(zip.aborted).toBe(false);

      // 1 対象最大 2 試行なので、429 が 2 回とも記録に残る
      expect(attempts.length).toBe(2);
      expect(attempts.every((a) => a.status === 429 && a.retryAfter === '0' && a.kind === 'file')).toBe(true);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

/**
 * Issue #18 第 1 段階: fetchWithRetry の試行単位の観測記録のテスト。
 * downloadAsZip 経由の JSON 往復を挟まず、fetchWithRetry を直接呼んで検証する
 * (test/service-worker/handlers.test.ts が handleFetchApi を直接呼ぶのと同じ理由)。
 */
describe('fetchWithRetry の試行記録 (Issue #18)', () => {
  const origSetTimeout = globalThis.setTimeout;
  const origConsoleInfo = console.info;
  let restoreRuntime: (() => void) | null = null;

  afterEach(() => {
    restoreRuntime?.();
    restoreRuntime = null;
    globalThis.setTimeout = origSetTimeout;
    console.info = origConsoleInfo;
  });

  test('初回 429 → 再試行 200 で成功しても、初回の 429 が試行記録に残る', async () => {
    let calls = 0;
    const runtime = installFakeMediaRuntime(
      simpleResponder(() => {
        calls++;
        if (calls === 1) return { status: 429, retryAfter: '3' };
        return { status: 200, body: new TextEncoder().encode('ok') };
      }),
    );
    restoreRuntime = runtime.restore;
    const loggedAttempts: unknown[] = [];
    console.info = ((...args: unknown[]) => loggedAttempts.push(args[1])) as typeof console.info;

    const attempts: MediaFetchAttempt[] = [];
    let now = 0;
    const cooldown = createMediaCooldown({
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        return true;
      },
    });
    const blob = await fetchWithRetry(
      'https://downloads.fanbox.cc/f',
      'f.bin',
      1,
      undefined,
      'file',
      attempts,
      cooldown,
    );

    expect(blob).not.toBeNull();
    expect(calls).toBe(2);
    // 対象単位では最終的に成功しているが、試行記録には初回の 429 も残る
    expect(attempts.map((a) => a.status)).toEqual([429, 200]);
    expect(attempts[0].kind).toBe('file');
    expect(attempts[0].host).toBe('downloads.fanbox.cc');
    expect(attempts[0].retryAfter).toBe('3');
    expect(attempts[1].retryAfter).toBeNull();
    // 試行ごとに console.info へ単一オブジェクトとして構造化ログを出す
    expect(loggedAttempts).toEqual(attempts);
  });

  test('最初の 429 が同一 host の後続取得と全 retry を Retry-After まで止める', async () => {
    const calls: string[] = [];
    const runtime = installFakeMediaRuntime(
      simpleResponder((request) => {
        calls.push(request.url);
        if (request.url.endsWith('/a') && calls.length === 1) return { status: 429, retryAfter: '60' };
        return { status: 200, body: new TextEncoder().encode('ok') };
      }),
    );
    restoreRuntime = runtime.restore;
    let now = 1000;
    const sleepers: Array<{ until: number; resolve: (completed: boolean) => void }> = [];
    const cooldown = createMediaCooldown({
      now: () => now,
      sleep: (ms) =>
        new Promise<boolean>((resolve) => {
          sleepers.push({ until: now + ms, resolve });
        }),
    });
    const attempts: MediaFetchAttempt[] = [];
    const a = fetchWithRetry('https://downloads.fanbox.cc/a', 'a.bin', 1, undefined, 'file', attempts, cooldown);
    while (attempts.length === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    const b = fetchWithRetry('https://downloads.fanbox.cc/b', 'b.bin', 1, undefined, 'file', attempts, cooldown);
    await Promise.resolve();

    expect(calls).toEqual(['https://downloads.fanbox.cc/a']);
    expect(sleepers).toHaveLength(2);

    now += 60_000;
    for (const sleeper of sleepers.splice(0)) {
      expect(sleeper.until).toBe(now);
      sleeper.resolve(true);
    }
    const results = await Promise.all([a, b]);
    expect(results.every((blob) => blob !== null)).toBe(true);
    expect(calls.filter((url) => url.endsWith('/a'))).toHaveLength(2);
    expect(calls.filter((url) => url.endsWith('/b'))).toHaveLength(1);
  });

  test('通信失敗 (service worker が status:0 を返す) は 2 回とも status 0 で記録され、最終的に blob は null', async () => {
    globalThis.setTimeout = ((handler: TimerHandler) =>
      origSetTimeout(handler as () => void, 0)) as unknown as typeof setTimeout;

    restoreRuntime = installFakeMediaRuntime(simpleResponder(() => ({ status: 0 }))).restore;

    const attempts: MediaFetchAttempt[] = [];
    const blob = await fetchWithRetry('https://downloads.fanbox.cc/f', 'f.bin', 1, undefined, 'cover', attempts);

    expect(blob).toBeNull();
    expect(attempts.length).toBe(2);
    expect(attempts.every((a) => a.status === 0)).toBe(true);
    expect(attempts.every((a) => a.kind === 'cover')).toBe(true);
  });

  test('中断による打ち切りは失敗として記録されない (1 回目の応答後に中断すると 2 回目は試行されない)', async () => {
    let calls = 0;
    restoreRuntime = installFakeMediaRuntime(
      simpleResponder(() => {
        calls++;
        return { status: 429, retryAfter: '3' };
      }),
    ).restore;

    const controller = new AbortController();
    const attempts: MediaFetchAttempt[] = [];
    // 1 回目の試行が観測された直後 (attempts.push の瞬間) に中断させることで、
    // 「応答を受け取れた試行は記録されるが、中断により見送られた 2 回目は記録されない」を
    // タイミング競合なしに検証する
    const originalPush = attempts.push.bind(attempts);
    attempts.push = ((...items: MediaFetchAttempt[]) => {
      const result = originalPush(...items);
      controller.abort();
      return result;
    }) as typeof attempts.push;

    const blob = await fetchWithRetry('https://downloads.fanbox.cc/f', 'f.bin', 1, controller.signal, 'file', attempts);

    expect(blob).toBeNull();
    expect(calls).toBe(1);
    expect(attempts.length).toBe(1);
    expect(attempts[0].status).toBe(429);
  });

  test('呼び出し前から中断済みなら 1 回も試行せず、記録も残らない', async () => {
    let calls = 0;
    restoreRuntime = installFakeMediaRuntime(
      simpleResponder(() => {
        calls++;
        return { status: 200, body: new TextEncoder().encode('ok') };
      }),
    ).restore;
    const controller = new AbortController();
    controller.abort();
    const attempts: MediaFetchAttempt[] = [];

    const blob = await fetchWithRetry('https://downloads.fanbox.cc/f', 'f.bin', 1, controller.signal, 'file', attempts);

    expect(blob).toBeNull();
    expect(calls).toBe(0);
    expect(attempts.length).toBe(0);
  });

  test('0 バイトのファイル (chunk なしで end) は失敗ではなく空の Blob として成功する', async () => {
    // HTTP 2xx で本文 0 バイトのファイルは head → end (bytes 0) だけで届く。
    // これを失敗扱いすると正常な空ファイルを failedFileCount に誤計上してしまう
    restoreRuntime = installFakeMediaRuntime(simpleResponder(() => ({ status: 200, body: new Uint8Array() }))).restore;

    const attempts: MediaFetchAttempt[] = [];
    const blob = await fetchWithRetry('https://downloads.fanbox.cc/f', 'f.bin', 1, undefined, 'file', attempts);

    expect(blob).not.toBeNull();
    expect(blob?.size).toBe(0);
    expect(attempts.map((a) => a.status)).toEqual([200]);
  });
});

describe('メディアの並列取得', () => {
  const downloadObject = {
    posts: [
      {
        cover: { url: 'https://example.test/cover', name: '001.jpg' },
        files: [
          { url: 'https://example.test/a', encodedName: '002.png' },
          { url: 'https://example.test/b', encodedName: '003.png' },
        ],
      },
      { files: [{ url: 'https://example.test/c', encodedName: '001.zip' }] },
    ],
  } as unknown as DownloadJsonObj;

  test('引き渡し前のジョブを指定数に保ち、完了順が前後しても呼び出し順に結果を返す', async () => {
    const resolvers = new Map<string, (blob: Blob | null) => void>();
    const started: string[] = [];
    const directFetch = (url: string) => {
      started.push(url);
      return new Promise<Blob | null>((resolve) => {
        resolvers.set(url, resolve);
      });
    };
    const controller = new AbortController();
    const fetch = createConcurrentFetchFile(downloadObject, directFetch, 2, controller.signal);
    // ZIP writer の準備が済む前 (最初の呼び出しの前) には取得を始めない
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([]);

    const coverResult = fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    expect(started).toEqual(['https://example.test/cover', 'https://example.test/a']);

    // 2 件目を先に終えても、1 件目を引き渡すまでは 3 件目を始めない。
    // 始めると、書き込みが取得より遅いときに取得済みの Blob が溜まり続ける。
    resolvers.get('https://example.test/a')?.(new Blob(['a']));
    // 完了の後続処理 (then の連鎖) がすべて走ってから、取得が始まっていないことを確かめる
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(['https://example.test/cover', 'https://example.test/a']);

    const coverBlob = new Blob(['cover']);
    resolvers.get('https://example.test/cover')?.(coverBlob);
    expect(await coverResult).toBe(coverBlob);
    expect(started).toEqual(['https://example.test/cover', 'https://example.test/a', 'https://example.test/b']);
    expect(fetch.retainedHandedOverCount()).toBe(0);

    const aResult = await fetch('https://example.test/a', '002.png', { kind: 'file' });
    if (aResult === null) throw new Error('a の取得結果が null');
    expect(await aResult.text()).toBe('a');
    expect(started).toEqual([
      'https://example.test/cover',
      'https://example.test/a',
      'https://example.test/b',
      'https://example.test/c',
    ]);

    resolvers.get('https://example.test/b')?.(new Blob(['b']));
    resolvers.get('https://example.test/c')?.(new Blob(['c']));
    const bResult = await fetch('https://example.test/b', '003.png', { kind: 'file' });
    const cResult = await fetch('https://example.test/c', '001.zip', { kind: 'file' });
    if (bResult === null || cResult === null) throw new Error('先行取得したファイルの結果が null');
    expect(await bResult.text()).toBe('b');
    expect(await cResult.text()).toBe('c');
    // 引き渡した結果を持ち続けると、取得したメディアの合計ぶんの Blob が ZIP 実行の終わりまで残る
    expect(fetch.retainedHandedOverCount()).toBe(0);
  });

  test('後のジョブが先に失敗しても、その順番まで待って元の例外を投げ、失敗では補充しない', async () => {
    const failure = new Error('取得失敗');
    const started: string[] = [];
    let resolveCover: (blob: Blob) => void = () => {};
    let rejectA: (error: unknown) => void = () => {};
    const fetch = createConcurrentFetchFile(
      downloadObject,
      (url) => {
        started.push(url);
        if (url === 'https://example.test/cover') return new Promise<Blob>((resolve) => (resolveCover = resolve));
        if (url === 'https://example.test/a') return new Promise<Blob>((_, reject) => (rejectA = reject));
        return Promise.resolve(new Blob([url]));
      },
      2,
      new AbortController().signal,
    );

    const coverResult = fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    rejectA(failure);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // a の失敗では窓は進まない (cover を引き渡すまで b を始めない)
    expect(started).toEqual(['https://example.test/cover', 'https://example.test/a']);
    const coverBlob = new Blob(['cover']);
    resolveCover(coverBlob);
    expect(await coverResult).toBe(coverBlob);

    await expect(fetch('https://example.test/a', '002.png', { kind: 'file' })).rejects.toBe(failure);
    // 共有層は取得エラーで ZIP 実行を中止するので、失敗の引き渡しでは次の取得を始めない
    expect(started).toEqual(['https://example.test/cover', 'https://example.test/a', 'https://example.test/b']);
    // 失敗したジョブも引き渡し済みとして参照を外し、窓の起点を進める (呼び続ければ c が始まる)
    expect(fetch.retainedHandedOverCount()).toBe(0);
    const bResult = await fetch('https://example.test/b', '003.png', { kind: 'file' });
    expect(await bResult?.text()).toBe('https://example.test/b');
    expect(started).toContain('https://example.test/c');
  });

  test('並列数 1 で取得エラーの後も呼び続ければ、次の呼び出しで次のジョブを始める', async () => {
    const failure = new Error('取得失敗');
    const fetch = createConcurrentFetchFile(
      downloadObject,
      async (url) => {
        if (url === 'https://example.test/cover') throw failure;
        return new Blob([url]);
      },
      1,
      new AbortController().signal,
    );

    await expect(fetch('https://example.test/cover', '001.jpg', { kind: 'cover' })).rejects.toBe(failure);
    // 失敗の引き渡しでは補充しないので、a は次の呼び出しで始まる
    const aResult = await fetch('https://example.test/a', '002.png', { kind: 'file' });
    expect(await aResult?.text()).toBe('https://example.test/a');
  });

  test('取得関数の同期的な throw は、そのジョブの失敗として呼び出し順で投げる', async () => {
    const failure = new Error('同期的な失敗');
    const fetch = createConcurrentFetchFile(
      downloadObject,
      (url) => {
        if (url === 'https://example.test/a') throw failure;
        return Promise.resolve(new Blob([url]));
      },
      1,
      new AbortController().signal,
    );

    // cover の引き渡しで a を始めたときの throw が、cover の結果に漏れない
    const coverResult = await fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    expect(await coverResult?.text()).toBe('https://example.test/cover');
    await expect(fetch('https://example.test/a', '002.png', { kind: 'file' })).rejects.toBe(failure);
  });

  test('取得中に中断すると、取得中の結果は返し、未開始のジョブは取得せずに null で返す', async () => {
    const started: string[] = [];
    let resolveCover: (blob: Blob) => void = () => {};
    const controller = new AbortController();
    const fetch = createConcurrentFetchFile(
      downloadObject,
      (url) => {
        started.push(url);
        if (url === 'https://example.test/cover') return new Promise<Blob>((resolve) => (resolveCover = resolve));
        return Promise.resolve(new Blob([url]));
      },
      1,
      controller.signal,
    );

    const coverResult = fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    controller.abort();
    const coverBlob = new Blob(['cover']);
    resolveCover(coverBlob);
    expect(await coverResult).toBe(coverBlob);
    expect(await fetch('https://example.test/a', '002.png', { kind: 'file' })).toBeNull();
    expect(started).toEqual(['https://example.test/cover']);
  });

  test('取得関数の中で中断されたら、窓に空きがあっても次の取得関数を呼ばない', async () => {
    const started: string[] = [];
    const controller = new AbortController();
    const fetch = createConcurrentFetchFile(
      downloadObject,
      (url) => {
        started.push(url);
        controller.abort();
        return Promise.resolve(new Blob([url]));
      },
      2,
      controller.signal,
    );

    const coverResult = await fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    expect(await coverResult?.text()).toBe('https://example.test/cover');
    expect(await fetch('https://example.test/a', '002.png', { kind: 'file' })).toBeNull();
    expect(started).toEqual(['https://example.test/cover']);
  });

  test.each([
    ['URL', 'https://example.test/other', '001.jpg', 'cover'],
    ['名前', 'https://example.test/cover', 'other.jpg', 'cover'],
    ['種別', 'https://example.test/cover', '001.jpg', 'file'],
  ] as const)('共有層から来た取得順が計画と %s だけ違えば例外にし、計画どおりの次の呼び出しは続けられる', async (_, url, name, kind) => {
    const fetch = createConcurrentFetchFile(
      downloadObject,
      async (u) => new Blob([u]),
      1,
      new AbortController().signal,
    );

    await expect(fetch(url, name, { kind })).rejects.toThrow('メディア取得順が ZIP の書き込み計画と一致しません');
    const coverResult = await fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    expect(await coverResult?.text()).toBe('https://example.test/cover');
  });

  test('計画にあるメディアを使い切った後の呼び出しは例外にする', async () => {
    const fetch = createConcurrentFetchFile(
      downloadObject,
      async (u) => new Blob([u]),
      2,
      new AbortController().signal,
    );
    await fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    await fetch('https://example.test/a', '002.png', { kind: 'file' });
    await fetch('https://example.test/b', '003.png', { kind: 'file' });
    await fetch('https://example.test/c', '001.zip', { kind: 'file' });

    await expect(fetch('https://example.test/c', '001.zip', { kind: 'file' })).rejects.toThrow(
      'メディア取得順が ZIP の書き込み計画と一致しません',
    );
  });

  test('同時数は上限の 4 に丸める', async () => {
    // 丸めを外したときに 4 件より多く始まるよう、ジョブを 5 件にする
    const fiveJobs = {
      posts: [
        ...(downloadObject.posts as unknown[]),
        { files: [{ url: 'https://example.test/d', encodedName: '002.zip' }] },
      ],
    } as unknown as DownloadJsonObj;
    const pending: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const fetch = createConcurrentFetchFile(
      fiveJobs,
      async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => pending.push(resolve));
        active--;
        return new Blob();
      },
      99,
      new AbortController().signal,
    );

    const first = fetch('https://example.test/cover', '001.jpg', { kind: 'cover' });
    // 非同期に始まる取得も数えるよう、タイマー 1 回ぶん待ってから最大数を見る
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(maxActive).toBe(4);
    for (const resolve of pending) resolve();
    await first;
  });

  // FANBOX への要求の頻度は、共有層の待ちと次の取得の開始の前後関係で決まる
  test.each([
    [1, ['a', 'b', 'sleep', 'wake', 'c', 'sleep', 'wake', 'd', 'sleep', 'wake', 'e', 'sleep', 'wake']],
    [3, ['a', 'b', 'c', 'd', 'sleep', 'wake', 'e', 'sleep', 'wake', 'sleep', 'wake', 'sleep', 'wake']],
  ])('並列数 %i で、残りの要求は共有層の待ちを挟んで始まる', async (concurrency, expected) => {
    const files = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
      url: `https://example.test/${name}`,
      originalName: name,
      encodedName: name,
    }));
    const json = withManifest({
      id: 'u',
      url: '#main',
      tags: [],
      postCount: 1,
      fileCount: files.length,
      posts: [{ originalName: 'p', encodedName: 'p', informationText: '{}', htmlText: '', files, tags: [] }],
    });
    const events: string[] = [];
    // 待ちはすぐに終わらせない。共有層が待たずに先へ進むと、次の取得が 'wake' より前に始まる
    const utils = Object.assign(new DownloadUtils(), {
      sleep: async () => {
        events.push('sleep');
        await new Promise((resolve) => setTimeout(resolve, 0));
        events.push('wake');
      },
    });
    const fetchFile = createConcurrentFetchFile(
      json,
      async (url) => {
        events.push(url.replace('https://example.test/', ''));
        return new Blob(['x']);
      },
      concurrency,
      new AbortController().signal,
    );
    const writable = new MockWritableStream();
    await new DownloadHelper(utils).downloadZip(
      json,
      () => {},
      () => {},
      () => {},
      { handle: { createWritable: async () => writable } as unknown as FileSystemFileHandle, fetchFile },
    );

    expect(events).toEqual(expected);
  });
});

describe('ダウンロード進捗ログの表示', () => {
  test.each([
    ['@creator 投稿:12 ファイル:34', 'ZIP 作成開始: @creator / 投稿 12 件 / ファイル 34 件'],
    ['タイトル (2/12)', '投稿 2/12: タイトル'],
    ['download 003.jpg (3/10)', 'ファイル 3/10: 003.jpg'],
    ['download 001.jpg', '取得: 001.jpg'],
    ['003.jpgのダウンロードに失敗', '取得失敗: 003.jpg'],
    ['完了', 'ZIP 作成完了'],
    ['完了 (2件のダウンロードに失敗)', 'ZIP 作成完了: 2 件取得失敗'],
  ] as const)('%s を %s に整形する', (source, expected) => {
    expect(formatDownloadLog(source)).toBe(expected);
  });

  test('始まった投稿は題名と順番で見分け、ファイルの取得と取り違えない', () => {
    const names = ['タイトル', 'download 001.jpg'];
    const json = { posts: names.map((originalName) => ({ originalName })), postCount: 2 } as unknown as DownloadJsonObj;

    expect(describePostStart('タイトル (1/2)', json, 0)).toBe('投稿 1/2: タイトル');
    expect(describePostStart('download 001.jpg (2/2)', json, 1)).toBe('投稿 2/2: download 001.jpg');
    expect(describePostStart('download 002.jpg (2/2)', json, 1)).toBeNull();
    expect(describePostStart('完了', json, 2)).toBeNull();
  });

  test('未知のログは情報を捨てずそのまま表示する', () => {
    expect(formatDownloadLog('unknown event')).toBe('unknown event');
  });
});

/**
 * Issue #55: 保存先を確保する前の検証は共有層の `preflight` を通す。
 *
 * `showSaveFilePicker` は解決した時点で対象ファイルの中身を空にするので、picker の後で入力の不備が
 * 見つかると、書くものが無いまま利用者のファイルだけが空になる。`isDownloadJsonObj` だけでは
 * 型検証しか行わず、投稿ディレクトリ名の重複のように**型検証を通る入力**が picker の後で落ちる。
 */
describe('Issue #55: picker より前の検証 (preflightDownload)', () => {
  const helper = new DownloadHelper(new DownloadUtils());

  function withDuplicateDirectories(): DownloadJsonObj {
    const post = {
      originalName: 'a',
      encodedName: 'dup',
      informationText: '{}',
      htmlText: '<p>a</p>',
      files: [],
      tags: [],
    };
    return withManifest({
      id: 'u',
      url: '#main',
      tags: [],
      postCount: 2,
      fileCount: 0,
      posts: [post, { ...post }],
    });
  }

  test('型検証を通る入力でも、投稿ディレクトリ名が重複していれば弾く', () => {
    const obj = withDuplicateDirectories();

    // isDownloadJsonObj だけに戻す退行を検出するための対比
    expect(helper.isDownloadJsonObj(obj)).toBe(true);
    expect(() => preflightDownload(obj)).toThrow('post.encodedName が重複しています');
  });

  test('正常な入力は通す', () => {
    expect(() =>
      preflightDownload(
        withManifest({
          id: 'u',
          url: '#main',
          tags: [],
          postCount: 1,
          fileCount: 0,
          posts: [
            { originalName: 'a', encodedName: 'a', informationText: '{}', htmlText: '<p>a</p>', files: [], tags: [] },
          ],
        }),
      ),
    ).not.toThrow();
  });
});

describe('保存できなかったときの保存先', () => {
  type SaveFileOptions = {
    createFails?: Error;
    writeFails?: Error;
    closeFails?: Error;
    removeFails?: Error;
    /** close() が失敗を返しても、保存先には反映済みにする */
    commitsBeforeCloseFails?: boolean;
  };

  /** picker が返すハンドルの代わり。内容は close() が成功したときだけ反映し、開いたままのストリームがあれば消せない */
  function makeSaveFile(options: SaveFileOptions = {}) {
    const state = { exists: true, size: 0, open: false };
    let written = 0;
    const handle = {
      createWritable: async () => {
        if (options.createFails) throw options.createFails;
        state.open = true;
        return {
          write: async (data: Uint8Array) => {
            if (options.writeFails) throw options.writeFails;
            written += data.length;
          },
          close: async () => {
            if (options.closeFails) {
              if (options.commitsBeforeCloseFails) state.size = written;
              throw options.closeFails;
            }
            state.open = false;
            state.size = written;
          },
          abort: async () => {
            state.open = false;
          },
        };
      },
      getFile: async () => {
        if (!state.exists) throw new DOMException('見つからない', 'NotFoundError');
        return { size: state.size };
      },
      remove: async () => {
        if (options.removeFails) throw options.removeFails;
        if (state.open) throw new DOMException('使用中', 'NoModificationAllowedError');
        state.exists = false;
      },
    };
    return { handle: handle as unknown as FileSystemFileHandle, state };
  }

  const REMOVED_MESSAGE = '失敗の理由\nZIP は保存できていません。保存先に残った空のファイルは削除しました。';
  const url = 'https://downloads.fanbox.cc/f';
  const json = withManifest({
    id: 'u',
    url: '#main',
    tags: [],
    postCount: 1,
    fileCount: 1,
    posts: [
      {
        originalName: '投稿',
        encodedName: '投稿',
        informationText: '',
        htmlText: '',
        tags: [],
        files: [{ url, originalName: 'f.bin', encodedName: 'f.bin' }],
      },
    ],
  });

  let restoreRuntime: (() => void) | undefined;
  afterEach(() => {
    restoreRuntime?.();
    restoreRuntime = undefined;
  });

  async function save(handle: FileSystemFileHandle, signal = new AbortController().signal, progress = noopProgress) {
    restoreRuntime = installFakeMediaRuntime(
      simpleResponder(() => ({ status: 200, body: new Uint8Array([1]) })),
    ).restore;
    return downloadAsZip(handle, json, progress, signal);
  }

  test.each([
    ['createWritable()', { createFails: new Error('失敗の理由') }],
    ['書き込み', { writeFails: new Error('失敗の理由') }],
    ['close()', { closeFails: new Error('失敗の理由') }],
  ] as const)('%s が失敗したら空のファイルを消し、元の理由と消したことを伝える', async (_, options) => {
    const { handle, state } = makeSaveFile(options);

    const error = await save(handle).catch((e: unknown) => e as Error);

    expect(state.exists).toBe(false);
    expect((error as Error).message).toBe(REMOVED_MESSAGE);
  });

  test('中断した後で保存に失敗しても、空のファイルを消す', async () => {
    const { handle, state } = makeSaveFile({ closeFails: new Error('失敗の理由') });
    const controller = new AbortController();
    controller.abort();

    const error = await save(handle, controller.signal).catch((e: unknown) => e as Error);

    expect(state.exists).toBe(false);
    expect((error as Error).message).toBe(REMOVED_MESSAGE);
  });

  test('保存先を閉じてから進捗が100%になる', async () => {
    const { handle, state } = makeSaveFile();
    const updates: [number, boolean][] = [];
    await save(handle, undefined, {
      ...noopProgress,
      onProgress: (percent) => updates.push([percent, state.open]),
    });
    expect(updates).toEqual([
      [50, true],
      [99, true],
      [100, false],
    ]);
  });

  test('中断しても ZIP を閉じられたら、途中までの ZIP を残す', async () => {
    const { handle, state } = makeSaveFile();
    const controller = new AbortController();
    const percentages: number[] = [];
    const { zip } = await save(handle, controller.signal, {
      ...noopProgress,
      onProgress: (percent) => percentages.push(percent),
      onLog: (message) => {
        if (message.startsWith('download ')) controller.abort();
      },
    });

    expect(zip.aborted).toBe(true);
    expect(percentages).toEqual([]);
    expect(state.exists).toBe(true);
    expect(state.size).toBeGreaterThan(0);
  });

  test('消せなければ、空のファイルが残りうることを伝える', async () => {
    const { handle, state } = makeSaveFile({
      writeFails: new Error('失敗の理由'),
      removeFails: new DOMException('拒否', 'NotAllowedError'),
    });

    const error = await save(handle).catch((e: unknown) => e as Error);

    expect(state.exists).toBe(true);
    expect((error as Error).message).toBe(
      '失敗の理由\nZIP は保存できていません。保存先に空のファイルが残っていることがあります。不要であれば削除してください。',
    );
  });

  test('中身が反映された後の失敗では、ファイルを消さず元の例外をそのまま投げる', async () => {
    const failure = new Error('失敗の理由');
    const { handle, state } = makeSaveFile({ closeFails: failure, commitsBeforeCloseFails: true });

    await expect(save(handle)).rejects.toBe(failure);
    expect(state.exists).toBe(true);
  });

  test('保存先が既に無ければ、何も残っていないものとして扱う', async () => {
    const { handle, state } = makeSaveFile();
    state.exists = false;

    expect(await discardEmptySaveFile(handle)).toBe('none');
  });

  test('remove() の無いブラウザでは、残りうるものとして扱う', async () => {
    const { handle } = makeSaveFile();
    (handle as { remove?: unknown }).remove = undefined;

    expect(await discardEmptySaveFile(handle)).toBe('left');
  });
});

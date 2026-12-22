import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Diagnostics, describeError, retryAfterSeconds } from '../src/content/diagnostics';
import { ApiSession } from '../src/content/fanbox/api';
import { fetchMediaViaPort, type MediaTransfer } from '../src/content/media-stream';
import { ZipTrace } from '../src/content/zip-trace';
import {
  DIAG_SESSION_KEY,
  DIAG_UNIT_MAX_BYTES,
  type DiagMessage,
  type DiagUnit,
  diagUnitKey,
} from '../src/diagnostics-record';
import { estimateChromeBytes } from '../src/history-record';
import { fakeConnect, type Script, simpleResponder } from './fake-media-port';

const SESSION_A = '00000000-0000-4000-8000-00000000000a';
const SESSION_B = '00000000-0000-4000-8000-00000000000b';

describe('診断ログの記録 (Issue #78)', () => {
  const origChrome = (globalThis as { chrome?: unknown }).chrome;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let units: DiagUnit[];
  let timers: Map<number, () => void>;
  let changeSession: (value: string | undefined) => void;

  /** 記録を始められる状態の Diagnostics を作る */
  async function start(session: string | null = SESSION_A): Promise<Diagnostics> {
    let listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void = () => {};
    // biome-ignore lint/suspicious/noExplicitAny: chrome global mock
    (globalThis as any).chrome = {
      storage: {
        onChanged: {
          addListener: (callback: typeof listener) => {
            listener = callback;
          },
        },
        local: { get: async () => (session === null ? {} : { [DIAG_SESSION_KEY]: session }) },
      },
      runtime: {
        getManifest: () => ({ version: '3.0.0' }),
        sendMessage: async (message: DiagMessage) => {
          if (message.type === 'diagAppend') units.push(JSON.parse(JSON.stringify(message.unit)));
          return { ok: true };
        },
      },
    };
    changeSession = (value) => listener({ [DIAG_SESSION_KEY]: { newValue: value } }, 'local');
    const diagnostics = new Diagnostics();
    diagnostics.start();
    await Promise.resolve();
    await Promise.resolve();
    return diagnostics;
  }

  /** 送信の間隔が経ったことにする */
  function elapse() {
    const due = [...timers.values()];
    timers.clear();
    for (const callback of due) callback();
  }

  const events = () => units.flatMap((unit) => unit.events);

  beforeEach(() => {
    units = [];
    timers = new Map();
    let id = 0;
    // biome-ignore lint/suspicious/noExplicitAny: timer mock
    const g = globalThis as any;
    g.setTimeout = (callback: () => void, ms: number) => {
      if (ms < 5000) return origSetTimeout(callback, Math.min(ms, 20));
      timers.set(--id, callback);
      return id;
    };
    g.clearTimeout = (timer: number) => {
      if (!timers.delete(timer)) origClearTimeout(timer);
    };
  });

  afterEach(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    // biome-ignore lint/suspicious/noExplicitAny: chrome global mock
    (globalThis as any).chrome = origChrome;
  });

  test('オフの間は何もためず、オンにした後に始めた実行だけを記録する', async () => {
    const diagnostics = await start(null);
    const before = diagnostics.startRun('collect', {});
    expect(before.active).toBe(false);
    changeSession(SESSION_A);
    before.record('api', { ms: 1 });
    before.end('ok');
    elapse();
    expect(units).toEqual([]);

    diagnostics.startRun('collect', { limit: 3 }).end('ok', { posts: 2 });
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ session: SESSION_A, version: '3.0.0', seq: 0 });
    expect(units[0].runs['1']).toMatchObject({ kind: 'collect', from: null, settings: { limit: 3 } });
    expect(events().map((event) => event.type)).toEqual(['start', 'end']);
  });

  test('世代が変わったら、たまっている記録と、続いている実行の残りを捨てる', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('zip', {});
    run.record('media', { n: 0 });
    changeSession(SESSION_B);
    run.record('media', { n: 1 });
    run.end('ok');
    elapse();
    expect(units).toEqual([]);

    diagnostics.startRun('zip', {}).end('ok');
    expect(units.map((unit) => unit.session)).toEqual([SESSION_B]);
    // たまっていた記録も、前の実行の情報も、新しい世代の単位に混ざらない
    expect(events().map((event) => [event.run, event.type])).toEqual([
      [2, 'start'],
      [2, 'end'],
    ]);
    expect(Object.keys(units[0].runs)).toEqual(['2']);
  });

  test('一覧に無い文字列は、項目に渡されても区分に変わる', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('zip', { creator: 'secret-creator' as never });
    run.record('media', { status: 'secret-status' as never, nested: [{ name: 'secret-name' as never }] });
    run.fail('write', new Error('secret-message https://example.test/secret'));
    run.end('failed');
    const text = JSON.stringify(units);
    expect(text).not.toContain('secret');
    expect(events().find((event) => event.type === 'media')).toMatchObject({ status: 'other' });
  });

  test('ZIP の実行に、元の収集の番号を残す', async () => {
    const diagnostics = await start();
    const collect = diagnostics.startRun('collect', {});
    collect.end('ok');
    diagnostics.startRun('zip', {}, collect).end('ok');
    expect(units[1].runs['2']).toMatchObject({ kind: 'zip', from: 1 });
  });

  test('終わらない処理は、状態が変わったときに残し、変わらない間は書き続けない', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('zip', {});
    let stage: 'head' | 'body' = 'head';
    run.setSnapshot(() => ({ key: stage, fields: { stage } }));
    elapse();
    elapse();
    expect(units.map((unit) => unit.active)).toEqual([[{ run: 1, stage: 'head' }]]);
    stage = 'body';
    elapse();
    expect(units.at(-1)?.active).toEqual([{ run: 1, stage: 'body' }]);
    // 中断した実行には、最後の状態が残る
    run.end('aborted');
    expect(events().at(-1)).toMatchObject({ type: 'end', result: 'aborted', last: { stage: 'body' } });
    // 終わった後に届いた記録は捨てる
    run.record('media', {});
    elapse();
    expect(events().at(-1)?.type).toBe('end');
  });

  test('たまった記録が 1 単位の上限を超えるときは、分けて送る', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('zip', {});
    const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`field${i}`, 1_000_000 + i]));
    for (let i = 0; i < 150; i++) run.record('media', { n: i, ...wide });
    run.end('ok');
    expect(units.length).toBeGreaterThan(1);
    for (const unit of units) expect(estimateChromeBytes(diagUnitKey(unit), unit)).toBeLessThan(DIAG_UNIT_MAX_BYTES);
    expect(new Set(units.map((unit) => unit.seq)).size).toBe(units.length);
    expect(events().filter((event) => event.type === 'media')).toHaveLength(150);
  });

  test('終わった実行を、同じ単位に実行中として残さない', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('zip', {});
    run.setSnapshot(() => ({ key: 'x', fields: { stage: 'close' } }));
    // 始まりと終わりを足して、件数の上限 (200 件) ちょうどになる
    for (let i = 0; i < 198; i++) run.record('media', { n: i });
    run.end('failed');
    expect(units).toHaveLength(1);
    expect(events().at(-1)).toMatchObject({ type: 'end', last: { stage: 'close' } });
    expect(units[0].active).toEqual([]);
  });

  test('段階が終わったら、実行の途中でも送る', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('zip', {});
    new ZipTrace(run).finish(false);
    expect(events().map((event) => event.type)).toEqual(['start', 'zip']);
    expect(units[0].active).toMatchObject([{ run: 1, stage: 'history' }]);
    // 途中で終えた ZIP では、保存履歴を書かない
    const aborted = diagnostics.startRun('zip', {});
    new ZipTrace(aborted).finish(true);
    expect(aborted.snapshot()?.fields.stage).toBe('create');
  });

  test('保存先の作成か確定に失敗しても、かかった時間を残す', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('zip', {});
    const fail = async () => {
      await new Promise((resolve) => origSetTimeout(resolve, 20));
      throw new DOMException('secret', 'QuotaExceededError');
    };
    const broken = new ZipTrace(run).wrapHandle({ createWritable: fail } as never);
    await expect(broken.createWritable()).rejects.toThrow('secret');
    const writable = await new ZipTrace(run)
      .wrapHandle({ createWritable: async () => ({ close: fail }) } as never)
      .createWritable();
    await expect(writable.close()).rejects.toThrow('secret');
    run.end('failed');
    const stages = events().filter((event) => event.type === 'stage');
    expect(stages.map((event) => [event.stage, event.result])).toEqual([
      ['create', 'failed'],
      ['create', 'ok'],
      ['close', 'failed'],
    ]);
    expect(stages[0].ms).toBeGreaterThanOrEqual(15);
    expect(stages[2].ms).toBeGreaterThanOrEqual(15);
  });

  test('送る準備に失敗しても、呼び出し元の処理を止めない', async () => {
    const diagnostics = await start();
    const original = crypto.randomUUID;
    const warn = console.warn;
    // HTTPS でないページには randomUUID が無い
    crypto.randomUUID = undefined as never;
    console.warn = () => {};
    try {
      const run = diagnostics.startRun('collect', {});
      run.flush();
      run.end('ok');
    } finally {
      crypto.randomUUID = original;
      console.warn = warn;
    }
    expect(units).toEqual([]);
  });

  test('例外は、種類と、拡張のファイルの行と列だけにする', () => {
    const error = new TypeError('secret');
    error.stack = [
      'TypeError: secret',
      '    at secretFunction (chrome-extension://abcdefgh/content.js:12:34)',
      '    at https://www.fanbox.cc/@secret/content.js:1:2',
      '    at async chrome-extension://abcdefgh/service-worker.js:5:6',
    ].join('\n');
    const wrapped = new Error('secret wrapper', { cause: error });
    expect(describeError(wrapped)).toEqual({
      error: 'Error',
      cause: 'TypeError',
      frames: [
        ['content.js', 12, 34],
        ['service-worker.js', 5, 6],
      ],
    });
    expect(describeError(new DOMException('secret', 'NotFoundError')).error).toBe('NotFoundError');
    const forged = '\n    at x (chrome-extension://abcdefgh/content.js:20261222:7)\n';
    const real = '\n    at chrome-extension://abcdefgh/content.js:1:2';
    // bun の stack は Chrome と形が違うので、Chrome の形で入れる
    const chromeError = (message: string) => Object.assign(new Error(message), { stack: `Error: ${message}${real}` });
    expect(describeError(chromeError(`secret${forged}`)).frames).toEqual([['content.js', 1, 2]]);
    // 作った後でメッセージが変わると、stack の中の境目が分からない
    const renamed = Object.assign(chromeError(`secret${forged}`), { message: 'changed' });
    expect(describeError(renamed).frames).toEqual([]);
    expect(describeError('secret')).toEqual({ error: 'other', cause: undefined, frames: [] });
  });

  test('API の要求ごとに、種類、ステータス、待った時間を残し、URL と本文は残さない', async () => {
    const diagnostics = await start();
    const run = diagnostics.startRun('collect', {});
    const statuses = [200, 429, 200];
    const api = new ApiSession(
      50,
      async () => {
        const status = statuses.shift() ?? 200;
        return {
          kind: 'response',
          ok: status === 200,
          status,
          retryAfter: status === 429 ? '1' : null,
          body: status === 200 ? JSON.stringify({ body: { plans: [], featuredTags: [] } }) : 'secret-body',
        } as never;
      },
      run,
    );
    await api.fetchPlans('secret-creator');
    await api.fetchTags('secret-creator');
    run.end('ok');
    const requests = events().filter((event) => event.type === 'api');
    expect(requests.map((event) => [event.api, event.status, event.retryAfterSec])).toEqual([
      ['plan.listCreator', 200, null],
      ['tag.getFeatured', 429, 1],
      ['tag.getFeatured', 200, null],
    ]);
    expect(requests[0].waitMs).toBe(0);
    expect(requests[1].waitMs).toBeGreaterThanOrEqual(15);
    expect(requests[2].waitMs).toBeGreaterThanOrEqual(15);
    expect(JSON.stringify(units)).not.toContain('secret');
  });

  describe('メディアの取得', () => {
    const url = 'https://secret-host.pximg.net/secret';
    const newTransfer = (): MediaTransfer => ({
      stage: 'head',
      reason: 'aborted',
      status: 0,
      retryAfterSec: null,
      headMs: 0,
      bodyMs: 0,
      bytes: 0,
      resumes: 0,
      relayMs: null,
    });
    const okHead = { type: 'head', ok: true, status: 200, retryAfter: null, contentRange: null, etag: null } as const;
    const head = (contentLength: number) =>
      ({ ...okHead, contentLength, lastModified: null, contentEncoding: null }) as const;

    async function fetchWith(script: Script, signal?: AbortSignal) {
      const transfer = newTransfer();
      const deps = { connect: fakeConnect(script).connect, stallTimeoutMs: 20 };
      const result = await fetchMediaViaPort(url, signal, deps, transfer);
      return { transfer, result };
    }

    test('終わった理由を分けて残す', async () => {
      const http = await fetchWith(simpleResponder(() => ({ status: 404 })));
      expect(http.transfer).toMatchObject({ reason: 'http', bytes: 0 });
      const network = await fetchWith(simpleResponder(() => ({ status: 0 })));
      expect(network.transfer.reason).toBe('network');
      const ok = await fetchWith((_request, server) => {
        server.send(head(3));
        server.send({ type: 'chunk', data: btoa('abc') });
        server.send({ type: 'end', bytes: 3, relayMs: 7 });
      });
      expect(ok.transfer).toMatchObject({ stage: 'body', reason: 'complete', bytes: 3, relayMs: 7, resumes: 0 });
      const mismatch = await fetchWith((_request, server) => {
        server.send(head(3));
        server.send({ type: 'end', bytes: 0 });
      });
      expect(mismatch.transfer.reason).toBe('mismatch');
      const dropped = await fetchWith((_request, server) => server.drop());
      expect(dropped.transfer.reason).toBe('disconnect');
      const stalled = await fetchWith((_request, server) => server.send(head(3)));
      expect(stalled.transfer).toMatchObject({ stage: 'body', reason: 'stall' });
      // つなぎ直した後のヘッダー待ち (20 ms) も、所要時間に入る
      let connections = 0;
      const resumed = await fetchWith((_request, server) => {
        connections++;
        if (connections === 2) return;
        server.send(head(3));
        server.send({ type: 'chunk', data: btoa(connections === 1 ? 'a' : 'abc') });
        if (connections === 1) server.drop();
        else server.send({ type: 'end', bytes: 3, relayMs: 0 });
      });
      expect(resumed.transfer.resumes).toBe(1);
      expect(resumed.transfer.headMs).toBeGreaterThanOrEqual(15);
      const abort = new AbortController();
      const now = Date.now;
      const aborted = await fetchWith((_request, server) => {
        // 日付の Retry-After は、受け取った時刻から数える
        server.send({ ...head(3), retryAfter: new Date(Date.now() + 10_000).toUTCString() });
        server.send({ type: 'chunk', data: btoa('ab') });
        origSetTimeout(() => {
          Date.now = () => now() + 15_000;
          abort.abort();
        }, 5);
      }, abort.signal);
      Date.now = now;
      expect(aborted.transfer).toMatchObject({ reason: 'aborted', status: 200, bytes: 2 });
      expect(aborted.transfer.retryAfterSec).toBeGreaterThan(8);
    });

    test('1 件ごとに番号と試行と区分を残し、途中の状態からは取得中のものが分かる', async () => {
      const diagnostics = await start();
      const run = diagnostics.startRun('zip', {});
      const trace = new ZipTrace(run);
      const first = trace.media(url, 'cover').beginAttempt(0);
      const second = trace.media('https://downloads.fanbox.cc/secret', 'file').beginAttempt(0);
      Object.assign(first.startTransfer(), {
        reason: 'http',
        headMs: 5,
        retryAfterSec: retryAfterSeconds('secret-value'),
      });
      first.finish({ status: 429 });
      expect(run.snapshot()?.fields).toMatchObject({ stage: 'create', media: [{ n: 1, stage: 'waiting' }] });
      const transfer = second.startTransfer();
      transfer.status = 200;
      transfer.retryAfterSec = 1;
      transfer.relayMs = 3;
      expect(run.snapshot()?.fields).toMatchObject({ media: [{ n: 1, stage: 'head' }] });
      second.finish(null);
      second.finish({ status: 200 });
      run.end('ok');
      const media = events().filter((event) => event.type === 'media');
      expect(media).toHaveLength(2);
      expect(media[0]).toMatchObject({
        n: 0,
        kind: 'cover',
        host: 'pximg.net',
        status: 429,
        retryAfterSec: 'unreadable',
        reason: 'http',
      });
      expect(media[1]).toMatchObject({
        n: 1,
        kind: 'file',
        host: 'downloads.fanbox.cc',
        reason: 'aborted',
        status: 200,
        retryAfterSec: 1,
        relayMs: 3,
      });
      expect(JSON.stringify(units)).not.toContain('secret');
    });
  });
});

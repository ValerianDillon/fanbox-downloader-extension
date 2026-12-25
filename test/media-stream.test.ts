import { describe, expect, test } from 'bun:test';
import { fetchMediaViaPort, MAX_RESUMES } from '../src/content/media-stream';
import { type MediaStreamMessage, parseContentRange } from '../src/media-stream-protocol';
import { b64, fakeConnect, type ServerSide } from './fake-media-port';

/**
 * Issue #22: content script 側の分割転送受信 (fetchMediaViaPort) のテスト。
 * chrome.runtime.connect を、service worker の振る舞いをスクリプトで模したフェイク Port を返す関数
 * (test/fake-media-port.ts の fakeConnect) に差し替える。
 */

function bytesOf(length: number, seed = 7): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
}

/** head メッセージを既定値付きで組み立てる (etag/lastModified まで毎回書かずに済ませる) */
function head(
  partial: Partial<MediaStreamMessage & { type: 'head' }> & { ok: boolean; status: number },
): MediaStreamMessage {
  return {
    type: 'head',
    retryAfter: null,
    contentLength: null,
    contentRange: null,
    etag: null,
    lastModified: null,
    contentEncoding: null,
    ...partial,
  };
}

// 既定で strong ETag を持たせる (validator があると Range 再開が使えるので、多くの再開テストがこれを使う)。
// validator が無いケースは head({ ... }) を直接使って etag/lastModified を省く。
const okHead = (contentLength: number | null): MediaStreamMessage =>
  head({ ok: true, status: 200, contentLength, etag: '"v"' });

const URL_ = 'https://downloads.fanbox.cc/f';

/** 成功結果の Blob の中身を読む。blob が null なら (成功していなければ) 例外にして失敗を明示する */
async function blobBytes(result: Awaited<ReturnType<typeof fetchMediaViaPort>>): Promise<Uint8Array> {
  if (!result?.blob) throw new Error(`blob が null (status ${result?.status})`);
  return new Uint8Array(await result.blob.arrayBuffer());
}

describe('fetchMediaViaPort', () => {
  test('head → chunk × N → end を受け取り、連結した Blob を返す (chunk 境界は 3 の倍数でなくてよい)', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((_req, server) => {
      server.send(okHead(body.length));
      server.send({ type: 'chunk', data: b64(body.subarray(0, 301)) });
      server.send({ type: 'chunk', data: b64(body.subarray(301, 700)) });
      server.send({ type: 'chunk', data: b64(body.subarray(700)) });
      server.send({ type: 'end', bytes: body.length });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.status).toBe(200);
    expect(result?.blob).not.toBeNull();
    expect(await blobBytes(result)).toEqual(body);
    // 終端を受け取ったら content script 側が Port を切る
    expect(ports.length).toBe(1);
    expect(ports[0].clientDisconnected).toBe(true);
    expect(ports[0].request).toEqual({ type: 'start', url: URL_, offset: 0, ifRange: null });
  });

  test('0 バイトの本文 (chunk なしで end) は失敗ではなく空の Blob として成功する', async () => {
    const { connect } = fakeConnect((_req, server) => {
      server.send(okHead(0));
      server.send({ type: 'end', bytes: 0 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob?.size).toBe(0);
    expect(result?.status).toBe(200);
  });

  test('HTTP エラー (429) は blob:null で status/Retry-After を保持して返し、再開しない', async () => {
    const { connect, ports } = fakeConnect((_req, server) => {
      server.send(head({ ok: false, status: 429, retryAfter: '30' }));
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result).toEqual({ blob: null, status: 429, retryAfter: '30' });
    expect(ports.length).toBe(1);
  });

  test('通信失敗 (ok:false, status:0 の head) は blob:null, status:0 を返す', async () => {
    const { connect } = fakeConnect((_req, server) => {
      server.send(head({ ok: false, status: 0, error: 'x' }));
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result).toEqual({ blob: null, status: 0, retryAfter: null });
  });

  test('本文の途中で切断されたら、受信済みバイト数を offset にして Range で再開し、206 の続きを結合する', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(body.length));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      expect(req.offset).toBe(400);
      server.send(
        head({ ok: true, status: 206, etag: '"v"', contentLength: 600, contentRange: `bytes 400-999/${body.length}` }),
      );
      server.send({ type: 'chunk', data: b64(body.subarray(400)) });
      server.send({ type: 'end', bytes: 600 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).not.toBeNull();
    expect(await blobBytes(result)).toEqual(body);
    expect(ports.map((p) => p.request?.offset)).toEqual([0, 400]);
  });

  test('再開時にサーバが Range を無視して 200 を返したら、受信済みのぶんを捨てて先頭から受け直す', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0 && ports.length === 1) {
        server.send(okHead(body.length));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      // Range を無視: 200 で全体を返す
      server.send(okHead(body.length));
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: body.length });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    expect(ports.map((p) => p.request?.offset)).toEqual([0, 400]);
  });

  test('206 の Content-Range が要求 offset と一致しなければ受信済みデータを破棄して失敗にする (壊れたファイルを成功にしない)', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(body.length));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send(
        head({ ok: true, status: 206, etag: '"v"', contentLength: 700, contentRange: `bytes 300-999/${body.length}` }),
      );
      server.send({ type: 'chunk', data: b64(body.subarray(300)) });
      server.send({ type: 'end', bytes: 700 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(206);
    // 破棄後は received が 0 なので再開せず、失敗として返す (上位の fetchWithRetry に委ねる)
    expect(ports.length).toBe(2);
  });

  test('初回 Content-Length 不明でも、206 の Content-Range total を全体長に採用して欠落を検出する', async () => {
    // 初回応答に Content-Length が無く 400 bytes で切断。再開の 206 は Content-Range で /1000 を示すが
    // 899 までしか送らず切れる。total を採用しないと 900-byte Blob を「完全」として返してしまう (Codex #1)
    const body = bytesOf(1000);
    const { connect } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(null)); // Content-Length 不明
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      // 206 は total=1000 を示すが 400-899 (500 bytes) しか送らず end
      server.send(
        head({ ok: true, status: 206, etag: '"v"', contentLength: 500, contentRange: `bytes 400-899/${body.length}` }),
      );
      server.send({ type: 'chunk', data: b64(body.subarray(400, 900)) });
      server.send({ type: 'end', bytes: 500 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    // 900 !== 1000 (Content-Range total) なので成功にしない
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(206);
  });

  test('全体長が最後まで不明なまま途中から再開したストリームは、受け切っても成功にしない', async () => {
    // 初回 Content-Length 無し、206 の Content-Range total も `*` (不明)。欠落を検出できないので、
    // 途中再開 (baseOffset > 0) では end を受けても成功にしない
    const body = bytesOf(600);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(null));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 300)) });
        server.drop();
        return;
      }
      server.send(head({ ok: true, status: 206, etag: '"v"', contentLength: 300, contentRange: 'bytes 300-599/*' }));
      server.send({ type: 'chunk', data: b64(body.subarray(300)) });
      server.send({ type: 'end', bytes: 300 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(206);
    // 受信済みのぶんを続きに使わず、先頭から取り直す
    expect(ports.map((p) => p.request?.offset)).toEqual([0, 300, 0, 300]);
  });

  test.each([
    ['ETag', { etag: '"v1"' }, { etag: '"v2"' }],
    ['Last-Modified', { lastModified: 'Mon' }, { lastModified: 'Tue' }],
    // RFC 9110 §15.3.7 では、206 でも ETag を省けない
    ['ETag の有無', { etag: '"v1"' }, {}],
  ])('206 の %s が最初の応答と違えば、長さが合っても続きをつなげない (差し替わった本文を混ぜないため)', async (_name, first, second) => {
    const { connect } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(head({ ok: true, status: 200, contentLength: 1000, ...first }));
        server.send({ type: 'chunk', data: b64(bytesOf(400)) });
        server.drop();
        return;
      }
      server.send(head({ ok: true, status: 206, contentLength: 600, contentRange: 'bytes 400-999/1000', ...second }));
      server.send({ type: 'chunk', data: b64(bytesOf(600)) });
      server.send({ type: 'end', bytes: 600 });
    });

    expect(await fetchMediaViaPort(URL_, undefined, { connect })).toEqual({
      blob: null,
      status: 206,
      retryAfter: null,
    });
  });

  test('再開に 206/200 以外の成功 (204) が返っても、空 Blob を成功として返さない', async () => {
    // 204 を「Range 無視」として restart 扱いすると、end.bytes 0 で空 Blob が成功になる (Codex #3)
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(body.length));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send(head({ ok: true, status: 204 }));
      server.send({ type: 'end', bytes: 0 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(204);
    // 204 の後は受信済みのぶんを捨て、先頭から取り直す
    expect(ports.map((p) => p.request?.offset)).toEqual([0, 400, 0, 400]);
  });

  test('再開要求に初回応答の strong ETag を If-Range として渡す', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(head({ ok: true, status: 200, contentLength: body.length, etag: '"abc"', lastModified: 'Mon' }));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send(
        head({
          ok: true,
          status: 206,
          etag: '"abc"',
          contentLength: 600,
          contentRange: `bytes 400-999/${body.length}`,
        }),
      );
      server.send({ type: 'chunk', data: b64(body.subarray(400)) });
      server.send({ type: 'end', bytes: 600 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    // 初回 (offset 0) は If-Range 無し、再開 (offset 400) は strong ETag を If-Range として送る
    expect(ports.map((p) => p.request?.ifRange)).toEqual([null, '"abc"']);
  });

  test('引用符の無い ETag は If-Range に使わず、ほかの validator が無ければ先頭から取り直す', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((_req, server) => {
      server.send(head({ ok: true, status: 200, contentLength: body.length, etag: 'abc' }));
      if (ports.length === 1) {
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: body.length });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    expect(ports.map((p) => [p.request?.offset, p.request?.ifRange])).toEqual([
      [0, null],
      [0, null],
    ]);
  });

  test('weak ETag (W/) は If-Range に使えないので Last-Modified にフォールバックする (RFC 9110 §13.1.5)', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(head({ ok: true, status: 200, contentLength: body.length, etag: 'W/"abc"', lastModified: 'Mon' }));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send(head({ ok: true, status: 206, contentLength: 600, contentRange: `bytes 400-999/${body.length}` }));
      server.send({ type: 'chunk', data: b64(body.subarray(400)) });
      server.send({ type: 'end', bytes: 600 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    expect(ports[1].request?.ifRange).toBe('Mon');
  });

  test('validator が全く無ければ Range 再開せず、受信済みを捨てて先頭から取り直す (世代混在を防ぐ)', async () => {
    // validator が無い状態で Range 再開すると、切断中に同じ長さの別データへ差し替わったとき
    // 旧 prefix + 新 suffix を結合してしまう (Codex R2 #1)。validator 無しなら先頭から取り直す
    const body = bytesOf(1000);
    let firstAttemptDropped = false;
    const { connect, ports } = fakeConnect((_req, server) => {
      if (!firstAttemptDropped) {
        firstAttemptDropped = true;
        server.send(head({ ok: true, status: 200, contentLength: body.length })); // validator 無し
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      // 取り直しは先頭から (offset 0)。Range 再開ではない
      server.send(head({ ok: true, status: 200, contentLength: body.length }));
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: body.length });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    // 2 回目も offset 0 (Range を使わない) で、If-Range も付かない
    expect(ports.map((p) => p.request?.offset)).toEqual([0, 0]);
    expect(ports.every((p) => p.request?.ifRange === null || p.request?.ifRange === undefined)).toBe(true);
  });

  test('200 restart 後は新しい representation の validator を使う (旧 validator を送り続けない)', async () => {
    // 表現A を If-Range: "A" で再開 → 内容変更で 200 (表現B) → B を受信中に再切断。
    // 旧 "A" を送り続けると準拠サーバは毎回 200 を返し MAX_RESUMES で失敗する (Codex R2 #2)
    const body = bytesOf(900);
    let phase = 0;
    const { connect, ports } = fakeConnect((_req, server) => {
      phase++;
      if (phase === 1) {
        server.send(head({ ok: true, status: 200, contentLength: body.length, etag: '"A"' }));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 300)) });
        server.drop();
        return;
      }
      if (phase === 2) {
        // If-Range: "A" 不一致で 200 (表現B、新しい ETag)。先頭から受け直しの途中で再切断
        server.send(head({ ok: true, status: 200, contentLength: body.length, etag: '"B"' }));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 600)) });
        server.drop();
        return;
      }
      // 3 回目は "B" で 206 再開できる
      server.send(
        head({ ok: true, status: 206, etag: '"B"', contentLength: 300, contentRange: `bytes 600-899/${body.length}` }),
      );
      server.send({ type: 'chunk', data: b64(body.subarray(600)) });
      server.send({ type: 'end', bytes: 300 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    // 1: If-Range 無し, 2: "A" で再開 (→200), 3: 新しい "B" で再開 (→206)
    expect(ports.map((p) => p.request?.ifRange)).toEqual([null, '"A"', '"B"']);
    expect(ports.map((p) => p.request?.offset)).toEqual([0, 300, 600]);
  });

  test('圧縮応答 (Content-Encoding: gzip) では Content-Length を全体長に採用せず、展開後の本文を成功として受け取る', async () => {
    // fetch() の body は展開済みだが Content-Length は符号化後の長さ。照合すると正常な本文を
    // 長さ不一致として落としてしまう (Codex R3 #1)
    const body = bytesOf(1000); // 展開後 1000 bytes
    const { connect } = fakeConnect((_req, server) => {
      // Content-Length は符号化後の 700 (展開後と一致しない)
      server.send(head({ ok: true, status: 200, contentLength: 700, contentEncoding: 'gzip', etag: '"z"' }));
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: body.length });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
  });

  test('圧縮応答は切断後に Range 再開せず、先頭から取り直す', async () => {
    // offset は展開後バイト数で数えており、符号化表現に対する Range と対応しないため
    const body = bytesOf(1000);
    let dropped = false;
    const { connect, ports } = fakeConnect((_req, server) => {
      if (!dropped) {
        dropped = true;
        server.send(head({ ok: true, status: 200, contentLength: 700, contentEncoding: 'gzip', etag: '"z"' }));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send(head({ ok: true, status: 200, contentLength: 700, contentEncoding: 'gzip', etag: '"z"' }));
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: body.length });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    // 2 回目も offset 0 (Range を使わない)
    expect(ports.map((p) => p.request?.offset)).toEqual([0, 0]);
  });

  test('Content-Length の無い 206 でも、Content-Range の宣言幅より多い本文は成功にしない', async () => {
    // 宣言 100 bytes (bytes 400-499/1000) の応答に 600 bytes 載せると、合計 1000 で全体長とは
    // 一致してしまう。Port 単位の幅検証が無いと破損を成功として受理する (Codex R3 #2)
    const body = bytesOf(1000);
    const { connect } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(body.length));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send(head({ ok: true, status: 206, etag: '"v"', contentRange: `bytes 400-499/${body.length}` })); // Content-Length 無し
      server.send({ type: 'chunk', data: b64(body.subarray(400)) }); // 宣言 100 bytes に対し 600 bytes
      server.send({ type: 'end', bytes: 600 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(206);
  });

  test('206 の Content-Range の end が total 以上なら信用しない', async () => {
    const body = bytesOf(1000);
    const { connect } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(body.length));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      // end (1000) が total (1000) 以上の不正な Content-Range
      server.send(head({ ok: true, status: 206, etag: '"v"', contentRange: 'bytes 400-1000/1000' }));
      server.send({ type: 'chunk', data: b64(body.subarray(400)) });
      server.send({ type: 'end', bytes: 600 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
  });

  test('ping は無応答 watchdog をリセットするだけで、受信データに影響しない', async () => {
    const body = bytesOf(100);
    const { connect } = fakeConnect((_req, server) => {
      server.send({ type: 'ping' });
      server.send(okHead(body.length));
      server.send({ type: 'ping' });
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'ping' });
      server.send({ type: 'end', bytes: body.length });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
  });

  test('初回応答が 204 なら空 Blob を成功として返さない', async () => {
    const { connect } = fakeConnect((_req, server) => {
      server.send(head({ ok: true, status: 204 }));
      server.send({ type: 'end', bytes: 0 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(204);
  });

  test('初回応答が (要求していない) 部分 206 なら成功にしない', async () => {
    const body = bytesOf(4);
    const { connect } = fakeConnect((_req, server) => {
      server.send(head({ ok: true, status: 206, etag: '"v"', contentLength: 2, contentRange: 'bytes 0-1/4' }));
      server.send({ type: 'chunk', data: b64(body.subarray(0, 2)) });
      server.send({ type: 'end', bytes: 2 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(206);
  });

  test('ETag が無ければ Last-Modified を If-Range に使う', async () => {
    const body = bytesOf(500);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(
          head({ ok: true, status: 200, contentLength: body.length, lastModified: 'Wed, 21 Oct 2015 07:28:00 GMT' }),
        );
        server.send({ type: 'chunk', data: b64(body.subarray(0, 200)) });
        server.drop();
        return;
      }
      server.send(
        head({ ok: true, status: 206, etag: '"v"', contentLength: 300, contentRange: `bytes 200-499/${body.length}` }),
      );
      server.send({ type: 'chunk', data: b64(body.subarray(200)) });
      server.send({ type: 'end', bytes: 300 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    expect(ports[1].request?.ifRange).toBe('Wed, 21 Oct 2015 07:28:00 GMT');
  });

  test('head を受け取る前の切断 (受信 0 バイト) は再開せず通信失敗 (status 0) として返す', async () => {
    const { connect, ports } = fakeConnect((_req, server) => {
      server.drop();
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result).toEqual({ blob: null, status: 0, retryAfter: null });
    expect(ports.length).toBe(1);
  });

  test('切断が MAX_RESUMES 回を超えて続いたら諦めて失敗を返す', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(body.length));
      } else {
        server.send(
          head({
            ok: true,
            status: 206,
            etag: '"v"',
            contentLength: body.length - req.offset,
            contentRange: `bytes ${req.offset}-999/${body.length}`,
          }),
        );
      }
      // 毎回 100 バイトだけ送って切れる
      server.send({ type: 'chunk', data: b64(body.subarray(req.offset, req.offset + 100)) });
      server.drop();
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(206);
    // 初回 + MAX_RESUMES 回の再開
    expect(ports.length).toBe(1 + MAX_RESUMES);
  });

  test('end の bytes が受信数と一致しなければ失敗にする', async () => {
    const body = bytesOf(100);
    const { connect } = fakeConnect((_req, server) => {
      server.send(okHead(null));
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: 101 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
    expect(result?.status).toBe(200);
  });

  test('受信合計が Content-Length と一致しなければ失敗にする (途中で end が来ても成功にしない)', async () => {
    const body = bytesOf(100);
    const { connect } = fakeConnect((_req, server) => {
      server.send(okHead(200));
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: 100 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(result?.blob).toBeNull();
  });

  // どの例も、2 本目は要求された位置から正しい続きを返す。受信分を捨てずに再開すると、
  // 合計の長さだけが合った壊れた本文が成功になる
  test.each<[string, (body: Uint8Array, server: ServerSide) => void]>([
    [
      '途中の chunk が欠けて end の bytes と合わない',
      (body, server) => {
        server.send({ type: 'chunk', data: b64(body.subarray(0, 300)) });
        server.send({ type: 'chunk', data: b64(body.subarray(600)) });
        server.send({ type: 'end', bytes: body.length });
      },
    ],
    [
      '本文が宣言された長さに足りない',
      (body, server) => {
        server.send({ type: 'chunk', data: b64(body.subarray(300)) });
        server.send({ type: 'end', bytes: 700 });
      },
    ],
  ])('%s接続の後は、validator があっても受信分を捨てて先頭から取り直す。', async (_name, sendBroken) => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((req, server) => {
      if (ports.length === 1) {
        server.send(okHead(body.length));
        sendBroken(body, server);
        return;
      }
      const rest = body.subarray(req.offset);
      server.send(
        req.offset === 0
          ? okHead(body.length)
          : head({
              ok: true,
              status: 206,
              etag: '"v"',
              contentLength: rest.length,
              contentRange: `bytes ${req.offset}-999/1000`,
            }),
      );
      server.send({ type: 'chunk', data: b64(rest) });
      server.send({ type: 'end', bytes: rest.length });
    });

    const result = await fetchMediaViaPort(URL_, undefined, { connect });

    expect(await blobBytes(result)).toEqual(body);
    expect(ports.map((port) => port.request?.offset)).toEqual([0, 0]);
  });

  test.each<[string, Parameters<typeof head>[0]]>([
    ['全体長が初回の Content-Length と違う', { ok: true, status: 206, etag: '"v"', contentRange: 'bytes 400-899/900' }],
    [
      'Content-Encoding が付いた',
      { ok: true, status: 206, etag: '"v"', contentRange: 'bytes 400-999/1000', contentEncoding: 'gzip' },
    ],
  ])('%s 206 は、別の表現かもしれないので続きとして受け取らない。', async (_name, resumed) => {
    const first = bytesOf(1000);
    const rest = bytesOf(Number(resumed.contentRange?.split('/')[1]), 3).subarray(400);
    const { connect } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(first.length));
        server.send({ type: 'chunk', data: b64(first.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send(head(resumed));
      server.send({ type: 'chunk', data: b64(rest) });
      server.send({ type: 'end', bytes: rest.length });
    });

    const result = await fetchMediaViaPort(URL_, undefined, { connect });

    expect(result).toEqual({ blob: null, status: 206, retryAfter: null });
  });

  test('200 で受け直した応答が圧縮されていたら、次の切断では Range で再開しない (展開後のバイト数を offset に使えないため)。', async () => {
    const body = bytesOf(1000);
    const { connect, ports } = fakeConnect((_req, server) => {
      const attempt = ports.length;
      server.send(
        attempt === 1 ? okHead(body.length) : head({ ok: true, status: 200, etag: '"z"', contentEncoding: 'gzip' }),
      );
      if (attempt < 3) {
        server.send({ type: 'chunk', data: b64(body.subarray(0, 400)) });
        server.drop();
        return;
      }
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: body.length });
    });

    const result = await fetchMediaViaPort(URL_, undefined, { connect });

    expect(await blobBytes(result)).toEqual(body);
    expect(ports.map((port) => port.request?.offset)).toEqual([0, 400, 0]);
  });

  test('head より前に届いた chunk と end は受け取らない (応答ヘッダーを確認していない本文を成功にしないため)。', async () => {
    const body = bytesOf(100);
    const { connect } = fakeConnect((_req, server) => {
      server.send({ type: 'chunk', data: b64(bytesOf(50, 3)) });
      server.send({ type: 'end', bytes: 50 });
      server.send(okHead(body.length));
      server.send({ type: 'chunk', data: b64(body) });
      server.send({ type: 'end', bytes: body.length });
    });

    const result = await fetchMediaViaPort(URL_, undefined, { connect });

    expect(await blobBytes(result)).toEqual(body);
  });

  test('service worker 側の error は失敗として返す (受信済みがあれば再開を試みる)', async () => {
    const body = bytesOf(500);
    const { connect, ports } = fakeConnect((req, server) => {
      if (req.offset === 0) {
        server.send(okHead(body.length));
        server.send({ type: 'chunk', data: b64(body.subarray(0, 200)) });
        server.send({ type: 'error', error: 'body read failed' });
        return;
      }
      server.send(
        head({ ok: true, status: 206, etag: '"v"', contentLength: 300, contentRange: `bytes 200-499/${body.length}` }),
      );
      server.send({ type: 'chunk', data: b64(body.subarray(200)) });
      server.send({ type: 'end', bytes: 300 });
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect });
    expect(await blobBytes(result)).toEqual(body);
    expect(ports.length).toBe(2);
  });

  test('中断 (signal) されたら null を返し、Port を切断する (service worker 側が fetch を abort できるように)', async () => {
    const controller = new AbortController();
    const { connect, ports } = fakeConnect((_req, server) => {
      server.send(okHead(1000));
      // head を届けたあと、応答が続く前に中断される
      queueMicrotask(() => controller.abort());
    });
    const result = await fetchMediaViaPort(URL_, controller.signal, { connect });
    expect(result).toBeNull();
    expect(ports[0].clientDisconnected).toBe(true);
  });

  test('service worker が生きたまま何も送ってこなければ stallTimeoutMs で打ち切り、通信失敗として返す', async () => {
    const { connect, ports } = fakeConnect((_req, server) => {
      // head だけ送って以後沈黙する (切断もしない)
      server.send(okHead(1000));
    });
    const result = await fetchMediaViaPort(URL_, undefined, { connect, stallTimeoutMs: 20 });
    // head は受け取っているので status は 200、本文が揃わないので blob は null。received 0 なので再開しない
    expect(result).toEqual({ blob: null, status: 200, retryAfter: null });
    expect(ports.length).toBe(1);
    expect(ports[0].clientDisconnected).toBe(true);
  });

  test('呼び出し前から中断済みなら Port を開かず null を返す', async () => {
    const controller = new AbortController();
    controller.abort();
    const { connect, ports } = fakeConnect(() => {});
    const result = await fetchMediaViaPort(URL_, controller.signal, { connect });
    expect(result).toBeNull();
    expect(ports.length).toBe(0);
  });

  test('connect() が投げたら (拡張の再読み込み等) 通信失敗として返す', async () => {
    const result = await fetchMediaViaPort(URL_, undefined, {
      connect: () => {
        throw new Error('Extension context invalidated.');
      },
    });
    expect(result).toEqual({ blob: null, status: 0, retryAfter: null });
  });
});

describe('parseContentRange', () => {
  test('bytes <start>-<end>/<total> を読む', () => {
    expect(parseContentRange('bytes 400-999/1000')).toEqual({ start: 400, end: 999, total: 1000 });
    expect(parseContentRange('bytes 0-0/*')).toEqual({ start: 0, end: 0, total: null });
  });
  test('読めない形式は null', () => {
    expect(parseContentRange(null)).toBeNull();
    expect(parseContentRange('bytes */1000')).toBeNull();
    expect(parseContentRange('items 0-1/2')).toBeNull();
  });
});

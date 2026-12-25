import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import fc from 'fast-check';
import { fetchMediaViaPort, MAX_RESUMES, type MediaClientPort } from '../src/content/media-stream';
import type { MediaStreamMessage } from '../src/media-stream-protocol';
import { type MediaStreamDeps, type MediaStreamPort, streamMedia } from '../src/service-worker/media-stream';
import { propertyRunsFromEnv } from './property-runs';

/*
 * 分割転送の両側 (`fetchMediaViaPort` と `streamMedia`) をメモリ上の Port でつなぎ、
 * 応答するサーバーの種類と、接続ごとの故障の組み合わせに対する性質を確認する。
 *
 * サーバーは、`If-Range` が今のバージョンと一致したときだけ 206 を返し、一致しなければ全体を 200 で返す。
 * 範囲が本文の外なら 416 を返す。`If-Range` を見ずに 206 を返すサーバーも作るが、validator は正しく返す。
 * Range に対応しないサーバーと、validator や長さを返さないサーバーも含む。
 * 接続ごとにバージョンを選び直すので、切断の間に中身が差し替わる入力もできる。
 * 1 本の接続の故障は 1 つまでにする。chunk の欠落は終端の照合でしか見つからず、終端より前に切れる故障と
 * 同じ接続で重なると検出できない。Port は送った順にメッセージを届けるので、この組み合わせは守る対象にしない。
 * ほかの規則に従わない応答 (範囲の合わない 206 など) は例示テスト (`media-stream.test.ts`) が受け持つ。
 */

const PROPERTY_RUNS = propertyRunsFromEnv(process.env.FBDL_PBT_RUNS, 1000);
const URL_ = 'https://downloads.fanbox.cc/f';

type Validator = 'etag' | 'weak-etag' | 'last-modified' | 'none';

type ServerSpec = {
  readonly supportsRange: boolean;
  readonly validator: Validator;
  /** Range の要求に、`If-Range` を見ずに部分応答を返す */
  readonly ignoresIfRange: boolean;
  readonly sendsContentLength: boolean;
  /** 206 の Content-Range に全体長を書くか (`*` にするか) */
  readonly sendsTotal: boolean;
  /** Content-Encoding が付き、Content-Length が展開後の長さと違う応答 */
  readonly compressed: boolean;
};

/**
 * 1 本の接続で起きる故障。`after` は、drop と lost-chunk では chunk の数、ほかでは本文の断片の数で数える。
 * - drop: service worker が止まり、Port が切れる
 * - body-error: 本文の読み込みが途中で失敗する
 * - lost-chunk: chunk が 1 つ届かない
 * - truncate: 本文が宣言した長さより短いまま正常に終わる
 */
type Fault = { readonly kind: 'drop' | 'body-error' | 'lost-chunk' | 'truncate'; readonly after: number };

type ConnectionSpec = { readonly version: number; readonly pieceBytes: number; readonly fault: Fault | null };

type Scenario = {
  readonly versions: readonly Uint8Array[];
  readonly server: ServerSpec;
  readonly chunkBytes: number;
  readonly connections: readonly ConnectionSpec[];
};

// 受信分の扱いを誤った実装が壊れた本文を成功にするのは、再開できるサーバーで、故障した接続の次が同じバージョンを
// 正常に返したときに限られる。一様に選ぶとその入力がまれになるので、再開できる条件、複数の chunk に分かれる本文、正常な接続を多めに作る
const bodyArb = fc.oneof(
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 8 }) },
  { weight: 4, arbitrary: fc.uint8Array({ minLength: 16, maxLength: 40 }) },
);

const serverArb: fc.Arbitrary<ServerSpec> = fc.record({
  supportsRange: fc.boolean(),
  validator: fc.constantFrom<Validator>('etag', 'etag', 'last-modified', 'weak-etag', 'none'),
  ignoresIfRange: fc.constantFrom(false, false, true),
  sendsContentLength: fc.boolean(),
  sendsTotal: fc.boolean(),
  compressed: fc.constantFrom(false, false, false, true),
});

const faultArb: fc.Arbitrary<Fault> = fc.record({
  kind: fc.constantFrom<Fault['kind']>('drop', 'body-error', 'lost-chunk', 'truncate'),
  after: fc.integer({ min: 0, max: 3 }),
});

function scenarioArb(faults: fc.Arbitrary<Fault | null>, versions: fc.Arbitrary<number>): fc.Arbitrary<Scenario> {
  return fc.record({
    versions: fc.tuple(bodyArb, bodyArb),
    server: serverArb,
    chunkBytes: fc.integer({ min: 1, max: 8 }),
    connections: fc.array(
      fc.record({ version: versions, pieceBytes: fc.integer({ min: 1, max: 12 }), fault: faults }),
      { minLength: 1 + MAX_RESUMES, maxLength: 1 + MAX_RESUMES },
    ),
  });
}

function validatorOf(kind: Validator, version: number): { header: string; value: string } | null {
  switch (kind) {
    case 'etag':
      return { header: 'ETag', value: `"v${version}"` };
    case 'weak-etag':
      return { header: 'ETag', value: `W/"v${version}"` };
    case 'last-modified':
      return { header: 'Last-Modified', value: `Mon, 01 Jan 2024 00:00:0${version} GMT` };
    case 'none':
      return null;
  }
}

function respond(scenario: Scenario, connection: ConnectionSpec, init: RequestInit): Response {
  const { server } = scenario;
  const whole = scenario.versions[connection.version];
  const requested = init.headers as Record<string, string>;
  const validator = validatorOf(server.validator, connection.version);
  const headers = new Headers();
  if (validator !== null) headers.set(validator.header, validator.value);

  const start = Number(/^bytes=(\d+)-$/.exec(requested.Range ?? '')?.[1] ?? 0);
  const matches =
    server.ignoresIfRange ||
    requested['If-Range'] === undefined ||
    (server.validator !== 'weak-etag' && requested['If-Range'] === validator?.value);
  const partial = server.supportsRange && start > 0 && matches;
  if (partial && start >= whole.length) {
    return { status: 416, ok: false, headers, body: null } as unknown as Response;
  }
  const body = partial ? whole.subarray(start) : whole;
  if (partial) {
    headers.set('Content-Range', `bytes ${start}-${whole.length - 1}/${server.sendsTotal ? whole.length : '*'}`);
  }
  if (server.compressed) headers.set('Content-Encoding', 'gzip');
  if (server.sendsContentLength) headers.set('Content-Length', String(body.length + (server.compressed ? 1 : 0)));

  // 長さを宣言しない応答の途中終了は受け手から見分けられないので、宣言した応答だけを途中で終わらせる
  const declared = !server.compressed && (server.sendsContentLength || partial);
  const { fault, pieceBytes } = connection;
  let sent = 0;
  let pieces = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const reached = fault !== null && pieces >= fault.after;
      if (reached && fault.kind === 'body-error') {
        controller.error(new Error('body read failed'));
        return;
      }
      if (sent >= body.length || (reached && fault.kind === 'truncate' && declared)) {
        controller.close();
        return;
      }
      controller.enqueue(body.slice(sent, sent + pieceBytes));
      sent += pieceBytes;
      pieces++;
    },
  });
  return { status: partial ? 206 : 200, ok: true, headers, body: stream } as unknown as Response;
}

/** 両側をつないで 1 回の取得を動かす。`abortAfter` 個のメッセージが届いたところで利用者が中断する */
async function run(scenario: Scenario, abortAfter: number | null = null) {
  const user = new AbortController();
  /** 接続ごとの fetch の signal。fetch が呼ばれる前は null */
  const fetchSignals: (AbortSignal | null)[] = [];
  const relays: Promise<void>[] = [];
  let delivered = 0;
  /** 中断したときに転送中だったか (終端を受け取って Port を切った後の中断は false) */
  let abortedInFlight = false;

  const connect = (): MediaClientPort => {
    const index = fetchSignals.push(null) - 1;
    const connection = scenario.connections[index];
    if (connection === undefined) throw new Error('上限を超えて接続しました');
    const { fault } = connection;
    const clientMessage: ((message: unknown) => void)[] = [];
    const clientDisconnect: (() => void)[] = [];
    const serverDisconnect: (() => void)[] = [];
    let open = true;
    let chunks = 0;
    const close = (listeners: readonly (() => void)[]) => {
      if (!open) return;
      open = false;
      for (const listener of listeners) listener();
    };
    const deliver = (message: MediaStreamMessage) => {
      if (!open) return;
      if (message.type === 'chunk') {
        const lost = fault?.kind === 'lost-chunk' && chunks === fault.after;
        chunks++;
        if (lost) return;
      }
      for (const listener of clientMessage) listener(message);
      delivered++;
      if (abortAfter !== null && delivered >= abortAfter && !user.signal.aborted) {
        abortedInFlight = open;
        user.abort();
      }
      if (fault?.kind === 'drop' && chunks >= fault.after) close([...serverDisconnect, ...clientDisconnect]);
    };
    const serverPort: MediaStreamPort = {
      postMessage: (message) => {
        if (!open) throw new Error('Attempting to use a disconnected port object');
        queueMicrotask(() => deliver(message));
      },
      onDisconnect: { addListener: (callback) => serverDisconnect.push(callback) },
    };
    const deps: MediaStreamDeps = {
      fetch: async (_url, init) => {
        fetchSignals[index] = init.signal ?? null;
        return respond(scenario, connection, init);
      },
      chunkBytes: scenario.chunkBytes,
      setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearInterval: () => {},
    };
    return {
      postMessage: (message) => {
        relays.push(streamMedia(serverPort, message, deps));
      },
      disconnect: () => close(serverDisconnect),
      onMessage: { addListener: (callback) => clientMessage.push(callback) },
      onDisconnect: { addListener: (callback) => clientDisconnect.push(callback) },
    };
  };

  const result = await fetchMediaViaPort(URL_, user.signal, { connect });
  await Promise.all(relays);
  const bytes = result?.blob ? new Uint8Array(await result.blob.arrayBuffer()) : null;
  return { result, bytes, fetchSignals, abortedInFlight };
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

describe('分割転送の両側をつないだ性質', () => {
  let silenced: Mock<(...args: unknown[]) => void>[] = [];
  beforeEach(() => {
    // 故障のたびに警告が出るので、試行の数だけ出力が増える
    silenced = [
      spyOn(console, 'warn').mockImplementation(() => {}),
      spyOn(console, 'error').mockImplementation(() => {}),
    ];
  });
  afterEach(() => {
    for (const spy of silenced) spy.mockRestore();
  });

  test('成功として返した本文は、どれか 1 つのバージョンの全体と一致し、接続の数は上限を超えない (壊れたファイルを ZIP に入れないため)。', async () => {
    let succeeded = 0;
    await fc.assert(
      fc.asyncProperty(
        scenarioArb(fc.option(faultArb, { nil: null, freq: 2 }), fc.constantFrom(0, 0, 0, 1)),
        async (scenario) => {
          const { result, bytes, fetchSignals } = await run(scenario);

          expect(result).not.toBeNull();
          expect(fetchSignals.length).toBeLessThanOrEqual(1 + MAX_RESUMES);
          if (bytes === null) return;
          succeeded++;
          expect(scenario.versions.some((version) => same(version, bytes))).toBe(true);
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
    // 常に失敗を返す実装でも上の性質は成り立つので、成功した入力があったことも確認する
    expect(succeeded).toBeGreaterThan(0);
  });

  test('故障の無い接続では、サーバーの種類によらず 1 回で本文の全体を受け取る。', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb(fc.constant(null), fc.constant(0)), async (scenario) => {
        const { bytes, fetchSignals } = await run(scenario);

        expect(bytes !== null && same(scenario.versions[0], bytes)).toBe(true);
        expect(fetchSignals).toHaveLength(1);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('最初の接続だけが本文の途中で切れたら、サーバーの種類によらず続きか先頭から受け取って成功する (再開できる取得を失敗にしないため)。', async () => {
    let resumed = 0;
    await fc.assert(
      fc.asyncProperty(
        scenarioArb(fc.constant(null), fc.constant(0)),
        fc.integer({ min: 1, max: 3 }),
        async (base, after) => {
          const [first, ...rest] = base.connections;
          const scenario = { ...base, connections: [{ ...first, fault: { kind: 'drop' as const, after } }, ...rest] };
          const { result, bytes, fetchSignals } = await run(scenario);
          // 全体を受け取った後、終端の前に切れた。範囲の外の要求になるので、取得をやり直すのは上位の再試行である
          if (result?.status === 416) {
            expect(fetchSignals).toHaveLength(2);
            return;
          }

          expect(bytes !== null && same(scenario.versions[0], bytes)).toBe(true);
          const { server } = scenario;
          const canResume =
            server.supportsRange &&
            !server.compressed &&
            (server.validator === 'etag' || server.validator === 'last-modified') &&
            (server.sendsContentLength || server.sendsTotal);
          if (!canResume || fetchSignals.length === 1) return;
          resumed++;
          // 続きを受け取れるサーバーでは、つなぎ直しは 1 回で済む
          expect(fetchSignals).toHaveLength(2);
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
    expect(resumed).toBeGreaterThan(0);
  });

  test('利用者が中断したら null を返し、進行中の fetch も止める (キャンセルの後に転送を続けないため)。', async () => {
    let abortedRuns = 0;
    await fc.assert(
      fc.asyncProperty(
        scenarioArb(fc.option(faultArb, { nil: null, freq: 2 }), fc.constantFrom(0, 0, 0, 1)),
        fc.integer({ min: 1, max: 6 }),
        async (scenario, abortAfter) => {
          const { result, fetchSignals, abortedInFlight } = await run(scenario, abortAfter);
          if (!abortedInFlight) return;
          abortedRuns++;
          expect(result).toBeNull();
          expect(fetchSignals.every((signal) => signal?.aborted === true)).toBe(true);
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
    expect(abortedRuns).toBeGreaterThan(0);
  });
});

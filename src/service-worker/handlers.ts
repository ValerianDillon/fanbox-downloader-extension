import { parseRetryAfterMs } from 'download-helper/api-session';
import { type DiagResponse, decodeDiagMessage, LEGACY_MEDIA_ATTEMPTS_KEY } from '../diagnostics-record';
import { decodeHistoryMessage, HISTORY_BUDGET_BYTES, type HistoryResponse } from '../history-record';
import { BackoffStore } from './backoff-store';
import { DiagnosticsStore } from './diagnostics-store';
import { type HistoryStorageArea, HistoryStore } from './history-store';
import { StorageQueue } from './storage-queue';

/**
 * レート制限のバックオフ期限の SoT。
 *
 * すべての `fetchApi` がここを通るため、429 を検知できる唯一の choke point である。
 * content script 側 (別タブ・別セッション) をまたいで期限を共有するために service worker 側で
 * 一元管理する。詳細は BackoffStore のコメントおよび Issue #16 を参照。
 *
 * このモジュールは chrome.runtime.onMessage.addListener などの配線を持たない
 * (service-worker.ts がそれを担う)。import した時点で chrome.* を参照しないようにすることで、
 * ユニットテストから直接 import してもグローバルな chrome スタブなしに読み込める。
 */
const backoffStore = new BackoffStore();
export const API_FETCH_TIMEOUT_MS = 30_000;

type ApiFetchOptions = {
  timeoutMs?: number;
};

/**
 * store.get() を安全化する。BackoffStore の get()/record() は chrome.storage.session を
 * 叩くため失敗しうるが、期限を「知れなかった」ことが handleFetchApi 全体を失敗させる
 * 理由にはならない (呼び出し元の message ハンドラは必ず応答を返す契約を
 * 守る必要がある。応答を返し損なうと sendResponse が呼ばれず、content script は
 * 応答なしで待ち続けることになる)。失敗時は「未記録 (0)」に倒す。
 */
async function safeGet(store: BackoffStore): Promise<number> {
  try {
    return await store.get();
  } catch (e) {
    console.warn('バックオフ期限の取得に失敗。未記録 (0) として扱います:', e);
    return 0;
  }
}

/**
 * store.record() を安全化する。永続化 (chrome.storage.session.set) が失敗しても、
 * 候補値 (呼び出し元がローカルで計算した Date.now() + waitMs) をそのまま返す。
 * 429 という事実と Retry-After は fetch から確実に得られているので、それを呼び出し元に
 * 報告できないのは永続化の失敗であって fetch の失敗ではない。ここで例外を伝播させると、
 * handleFetchApi の外側の catch が応答全体を「通信障害 (status: 0)」にすり替えてしまい、
 * content script は既知の Retry-After を無視して短い間隔で再送してしまう。
 */
async function safeRecord(store: BackoffStore, candidateUntil: number): Promise<number> {
  try {
    return await store.record(candidateUntil);
  } catch (e) {
    console.warn('バックオフ期限の記録 (永続化) に失敗。ローカルで計算した候補値を返します:', e);
    return candidateUntil;
  }
}

export type ApiFetchResponse = {
  ok: boolean;
  status: number;
  retryAfter: string | null;
  body?: string;
  error?: string;
  /** 記録されている現在のバックオフ期限 (epoch ms)。content script 側のゲートが参照する */
  backoffUntil: number;
  /**
   * 実際に fetch を開始した時刻 (epoch ms)。content script 側のレート制御セッションが
   * 発行時刻の記録に使う (Issue #46)。
   *
   * セッションは transport (= sendMessage) を呼ぶ直前の時刻を発行時刻として記録するが、
   * 実際の fetch はここで起きるので、service worker の起動待ちなどで配送が遅れると
   * 記録と実発行がずれ、次のゲートがその遅延ぶん早く明けてしまう。
   * fetch を発行しなかった応答 (kind: 'backoff') では欠ける。
   */
  issuedAt?: number;
  /**
   * service worker 側の最終ゲートで、fetch を発行せずに拒否したことを示す。
   * 'backoff' のときは fetch していないので status / retryAfter / body / error に意味はない。
   * content script 側はこれを通信失敗として数えず、429 の再試行枠も消費しない
   * (専用の上限だけを設けて無限ループを防ぐ)。
   */
  kind?: 'backoff';
};

/**
 * api.fanbox.cc への fetch プロキシ本体。429 ならバックオフ期限を記録してから応答する。
 *
 * content script が sendMessageAbortable で待ち合わせを中断しても、その中断はこの関数へは
 * 伝播しない。そのため、中断された直後に届いた 429 の Retry-After も取りこぼさずに記録できる。
 * 一方、応答のない fetch は内部タイムアウトで打ち切り、message 応答を必ず返す。
 *
 * @param store 省略時はモジュール共有の singleton を使う。テストでは service worker の
 *   1 回のライフタイムを表す独立したインスタンスを都度渡すことで、同一プロセス内で
 *   複数の「起動」を再現できる (BackoffStore のコメント参照)。
 */
export async function handleFetchApi(
  url: string,
  store: BackoffStore = backoffStore,
  options: ApiFetchOptions = {},
): Promise<ApiFetchResponse> {
  // fetch を発行できたときだけ値が入る。catch 側は「発行前に失敗したか」を判別できないと
  // 実発行していない時刻を報告しかねないので、try の外で持つ
  let issuedAt: number | undefined;
  try {
    // fetch を発行する前に、既知の未経過期限がないか確認する (最終ゲート)。
    //
    // content script 側もローカルの参照値で既知の期限中は発行を控えるが、その値は自分が
    // 受け取った応答からしか更新されないため、別タブの 429 による延長を知らないことがある。
    // すべての fetchApi がここを通る以上、fetch を発行する権限を最終的に持つのはここである。
    // 応答に backoffUntil を載せるので、弾かれた content script は最新の期限を学習して待てる。
    //
    // この判定が保証するのは「読み取れた既知の未経過期限があるときに fetch を開始しない」ことである。
    // if 判定と直後の fetch() 呼び出しの間には await が無いため、そこに他メッセージの処理は
    // 割り込めない (run-to-completion)。ただし期限の読み取り (safeGet) 自体は await を挟むので、
    // 並行する別 fetch の 429 記録 (record) が storage.set を待っている間に、この読み取りが
    // 記録前の古い値を返し、そのまま fetch が発行される経路は残る。つまり不可避なのは
    // (1) 既に開始済みの別 fetch の 429 がこの fetch の開始後に判明するケースと、
    // (2) 最終ゲートの読み取りと 429 の記録処理が並行するケースの 2 つで、どちらも
    // 進行中の並行リクエストに由来する限定的なレースである (その 429 自体は通常どおり
    // 下の分岐で記録され、次のリクエストからはゲートに反映される)。
    const knownBackoffUntil = await safeGet(store);
    if (Date.now() < knownBackoffUntil) {
      return { ok: false, status: 0, retryAfter: null, backoffUntil: knownBackoffUntil, kind: 'backoff' };
    }

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? API_FETCH_TIMEOUT_MS;
    const timeoutId = setTimeout(() => {
      controller.abort(new DOMException(`FANBOX API が ${timeoutMs}ms 以内に応答しませんでした`, 'TimeoutError'));
    }, timeoutMs);
    try {
      // 発行時刻の記録は fetch の直前で採る。ここより前 (safeGet の前) で採ると、
      // 期限の読み取りに掛かった時間ぶん実発行より早い時刻を報告することになる
      issuedAt = Date.now();
      const r = await fetch(url, { credentials: 'include', signal: controller.signal });
      const retryAfter = r.headers.get('Retry-After');
      if (r.status === 429) {
        // 解釈は共有セッションと同じ実装 (download-helper/api-session) を使う。別実装にすると
        // 解釈が食い違い、セッションが「読めない値なので固定バックオフ」と判断した Retry-After を
        // service worker 側が期限として記録してしまう。記録はタブと収集をまたいで共有され、
        // 次の発行はその期限まで deferred で待たされるので、食い違いはそのまま長すぎる待機になる。
        const waitMs = parseRetryAfterMs(retryAfter, Date.now()) ?? null;
        // Retry-After が読めないときは新たな期限を主張しない (現在の記録をそのまま返す)。
        // 何秒待てばよいかの推測はサーバーの指示ではなく content script 側のポリシーなので、
        // ここで決め打ちにしない。
        //
        // record (永続化) には safeRecord を使う: 429 を受け取ったという事実と Retry-After は
        // fetch から確実に得られているので、永続化の失敗をここで例外にすると、この関数の外側の
        // catch が「通信障害 (status: 0)」にすり替えてしまい、content script は既知の
        // Retry-After を無視して短い間隔で再送してしまう。
        const backoffUntil = waitMs !== null ? await safeRecord(store, Date.now() + waitMs) : await safeGet(store);
        return { ok: false, status: 429, retryAfter, backoffUntil, issuedAt };
      }
      const backoffUntil = await safeGet(store);
      if (!r.ok) {
        return { ok: false, status: r.status, retryAfter, backoffUntil, issuedAt };
      }
      const body = await r.text();
      return { ok: true, status: r.status, retryAfter, body, backoffUntil, issuedAt };
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (e) {
    // ここに到達するのは fetch() 自体の失敗 (実際の通信障害) のみ。safeGet/safeRecord は
    // 例外を投げないので、store へのアクセス失敗がここに紛れ込んで「通信障害」を誤って
    // 報告することはない。
    return { ok: false, status: 0, retryAfter: null, error: String(e), backoffUntil: await safeGet(store), issuedAt };
  }
}

/**
 * 差分ダウンロードの履歴の書き込み口 (Issue #56)。
 *
 * `chrome.storage.local` へのアクセスは HistoryStore の内側でしか起きないので、
 * このモジュールを import した時点では chrome.* を参照しない (handleFetchApi と同じ理由)。
 * 生成を遅らせているのもそのためで、chrome のグローバルスタブなしにこのファイルを読み込める。
 */
let historyStore: HistoryStore | undefined;
let diagnosticsStore: DiagnosticsStore | undefined;
const storageQueue = new StorageQueue();

function getDiagnosticsStore(): DiagnosticsStore {
  diagnosticsStore ??= new DiagnosticsStore(chrome.storage.local as unknown as HistoryStorageArea, storageQueue);
  return diagnosticsStore;
}

function getHistoryStore(): HistoryStore {
  historyStore ??= new HistoryStore(
    chrome.storage.local as unknown as HistoryStorageArea,
    historyBudgetBytes(),
    storageQueue,
    storageQuotaBytes(),
    () => getDiagnosticsStore().forget(),
  );
  return historyStore;
}

/** `QUOTA_BYTES` を読めない環境では undefined */
function storageQuotaBytes(): number | undefined {
  const quota = chrome.storage.local.QUOTA_BYTES;
  return typeof quota === 'number' && Number.isFinite(quota) && quota > 0 ? quota : undefined;
}

/**
 * 履歴に使ってよい合計バイト数を実行時に決める。
 *
 * `chrome.storage.local` の既定容量は Chrome 114 以降が 10 MiB、それ以前は 5 MiB である。
 * 5 MiB の環境で 8 MiB を前提にすると LRU が働かないまま `set` だけが失敗し続ける。
 * `QUOTA_BYTES` を読めない環境では既定値に倒す (読めないことを理由に書き込みを止めない)。
 */
function historyBudgetBytes(): number {
  const quota = storageQuotaBytes();
  if (quota === undefined) return HISTORY_BUDGET_BYTES;
  // 履歴以外のデータも同じ領域を使う
  return Math.min(HISTORY_BUDGET_BYTES, Math.floor(quota * 0.8));
}

/** テスト用にストアを差し替える。通常の経路からは呼ばない */
export function setHistoryStoreForTest(store: HistoryStore | undefined): void {
  historyStore = store;
}

/**
 * 履歴の要求 (書き込み、削除、読み出し) を処理する。
 *
 * **失敗を握りつぶさない。** 「ZIP は保存したが履歴の更新に失敗した」を利用者に表示するために、
 * 呼び出し元は成否を知る必要がある。ただし例外は伝播させず応答オブジェクトに畳む
 * (handleFetchApi と同じく、応答を返し損なうと content script が待ち続けるため)。
 */
export async function handleHistoryMessage(message: unknown): Promise<HistoryResponse> {
  // ワイヤ境界では TypeScript の型が保証にならない。復号を通さずに扱うと、creatorId を欠いた
  // historyRemove が `fbdlHistory:undefined` を消しにいく (その creatorId の履歴を実際に消しうる)
  const decoded = decodeHistoryMessage(message);
  if (decoded === null) return { ok: false, error: '履歴の書き込み要求として解釈できません' };
  try {
    const store = getHistoryStore();
    if (decoded.type === 'historyApply') {
      await store.apply(decoded.update);
      return { ok: true };
    }
    if (decoded.type === 'historyRemove') {
      await store.remove(decoded.creatorId);
      return { ok: true };
    }
    // 読み出しも同じキューを通す。**別のタブが削除している最中でも、要求が届いた順に
    // 直列化されるので、削除より後に来た読み出しは削除後の状態を見る。**
    // content script が storage を直接引くと、この順序が保証されない
    return { ok: true, history: await store.read(decoded.creatorId) };
  } catch (e) {
    console.warn('履歴の更新に失敗しました:', e);
    return { ok: false, error: String(e) };
  }
}

/** 診断ログの要求を処理する (Issue #78)。失敗は応答に入れる */
export async function handleDiagMessage(
  message: unknown,
  store: DiagnosticsStore = getDiagnosticsStore(),
): Promise<DiagResponse> {
  const decoded = decodeDiagMessage(message);
  if (decoded === null) return { ok: false, error: '診断ログの要求として解釈できません' };
  try {
    switch (decoded.type) {
      case 'diagAppend':
        await store.append(decoded.unit);
        return { ok: true };
      case 'diagSetEnabled':
        await store.setEnabled(decoded.on);
        return { ok: true, status: await store.status() };
      case 'diagClear':
        await store.clear();
        return { ok: true, status: await store.status() };
      case 'diagStatus':
        return { ok: true, status: await store.status() };
      case 'diagExport':
        return { ok: true, units: await store.exportUnits() };
    }
  } catch (e) {
    console.warn('診断ログの操作に失敗しました:', e);
    return { ok: false, error: String(e) };
  }
}

/** 以前の試行記録を消す。残っていても害は無いので、失敗しても次の起動に任せる */
export async function removeLegacyMediaAttempts(): Promise<void> {
  try {
    await storageQueue.run('diagnostics', () => chrome.storage.local.remove(LEGACY_MEDIA_ATTEMPTS_KEY));
  } catch (e) {
    console.warn('以前の試行記録を消せませんでした:', e);
  }
}

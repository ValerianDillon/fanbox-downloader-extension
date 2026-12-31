import { parseRetryAfterMs } from 'download-helper/api-session';
import type {
  DownloadJsonObj,
  DownloadZipResult,
  FileSystemFileHandle,
  PreflightResult,
} from 'download-helper/download-helper';
import { DownloadHelper, DownloadUtils } from 'download-helper/download-helper';
import { type DiagRun, NO_DIAG_RUN } from './diagnostics';
import { fetchMediaViaPort } from './media-stream';
import { createTestSaveHandle, IS_TEST_BUILD, wrapFetchFileForTest } from './test-hooks';
import { type MediaTrace, ZipTrace } from './zip-trace';

export type { FileSystemFileHandle } from 'download-helper/download-helper';

const utils = new DownloadUtils();
const helper = new DownloadHelper(utils);

/** 同時に取得するメディア数の既定値。設定画面では 1〜4 の範囲で変更できる。 */
export const DEFAULT_MEDIA_CONCURRENCY = 3;
export const MAX_MEDIA_CONCURRENCY = 4;

/** ZIP フェーズの 1 回のメディア取得試行の記録 (Issue #18 第 1 段階の観測用契約) */
export type MediaFetchAttempt = {
  /** 取得先ホスト名 (downloads.fanbox.cc / *.pximg.net 等)。URL 解析に失敗した場合は 'unknown' */
  host: string;
  /** HTTP ステータス。fetchApi と揃え、通信失敗 (応答ヘッダを観測できなかった) は 0 とする */
  status: number;
  retryAfter: string | null;
  kind: 'cover' | 'file';
  /** 試行が完了した時刻 (epoch ms) */
  at: number;
};

/** downloadAsZip の戻り値。ZIP 生成本体の結果 (download-helper 由来) と試行記録を分けて持つ */
export type DownloadAsZipResult = {
  zip: DownloadZipResult;
  attempts: MediaFetchAttempt[];
};

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
}

type MediaCooldownDependencies = {
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<boolean>;
};

export type MediaCooldown = {
  /** 既知の期限まで待つ。中断された場合は false。 */
  readonly wait: (host: string, signal?: AbortSignal) => Promise<boolean>;
  /** 429 の Retry-After を host の共有期限へ反映する。読めない場合は 1 秒を使う。 */
  readonly defer: (host: string, retryAfter: string | null) => void;
};

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timeoutId = setTimeout(() => finish(true), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** 同一 ZIP 実行内で host ごとの Retry-After 期限を共有する。 */
export function createMediaCooldown(dependencies: Partial<MediaCooldownDependencies> = {}): MediaCooldown {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? sleepAbortable;
  const untilByHost = new Map<string, number>();
  return {
    async wait(host, signal) {
      for (;;) {
        if (signal?.aborted) return false;
        const remaining = (untilByHost.get(host) ?? 0) - now();
        if (remaining <= 0) return true;
        if (!(await sleep(remaining, signal))) return false;
        // 待機中に別 worker がより長い Retry-After を観測していれば、その期限も守る。
      }
    },
    defer(host, retryAfter) {
      const observedAt = now();
      const waitMs = parseRetryAfterMs(retryAfter, observedAt) ?? 1000;
      untilByHost.set(host, Math.max(untilByHost.get(host) ?? 0, observedAt + waitMs));
    },
  };
}

/**
 * リトライ付き fetch (service worker プロキシ経由)
 *
 * content script の fetch はページのオリジンとして扱われるため、downloads.fanbox.cc への fetch は
 * CORS でブロックされる。service worker 経由であれば host_permissions が適用される。本文は Port 上で
 * chunk に分けて転送される (Issue #22。単発メッセージの応答に載せる方式は runtime messaging の 64 MiB
 * 上限に当たり、約 48 MiB 以上のファイルが必ず失敗していた)。実装は ./media-stream.ts。
 *
 * ここでの再試行は「1 回の取得全体」の単位で、通信失敗・HTTP エラーが対象になる。転送途中の切断からの
 * 再開 (Range) は fetchMediaViaPort の内側で行うので、ここには現れない。サイズ起因で必ず失敗する経路は
 * 分割転送により存在しなくなったため、サイズ失敗を再試行から除外する分岐は持たない。
 *
 * 中断されたら即座に null を返す。downloadZip は次のループ境界で signal を見て
 * ZIP を閉じるので、ここで例外にする必要はない。固定待機と cooldown 待機も signal で打ち切る。
 *
 * 試行単位の観測 (Issue #18 第 1 段階): 実際に応答を受け取れた試行ごとに `attempts` へ記録し、
 * 併せて構造化ログとして console.info に単一オブジェクトで出力する。中断により応答を
 * 観測できなかった試行 (fetchMediaViaPort が null を返す場合) は記録しない — 実際に何が起きたか
 * 分からないものを「失敗」として記録すると、以後の集計 (対象単位の失敗集計) を汚すため。
 *
 * downloadAsZip からしか呼ばれないが、試行記録の性質 (429 → 成功でも初回の 429 が残る、
 * 通信失敗は status 0、中断は記録しない) を downloadAsZip 経由の JSON 往復なしに直接
 * 検証できるよう export している (handlers.ts の handleFetchApi と同じ理由)。
 * @param trace 診断ログの記録先。こちらは中断した試行も残す
 */
export async function fetchWithRetry(
  url: string,
  name: string,
  retries: number,
  signal: AbortSignal | undefined,
  kind: 'cover' | 'file',
  attempts: MediaFetchAttempt[],
  cooldown: MediaCooldown = createMediaCooldown(),
  trace?: MediaTrace,
): Promise<Blob | null> {
  const host = hostnameOf(url);
  let attemptTrace = trace?.beginAttempt(0);
  try {
    for (let i = 0; i <= retries; i++) {
      if (signal?.aborted) return null;
      if (!(await cooldown.wait(host, signal))) return null;
      const result = await fetchMediaViaPort(url, signal, undefined, attemptTrace?.startTransfer());
      attemptTrace?.finish(result);
      if (result) {
        const attempt: MediaFetchAttempt = {
          host,
          status: result.status,
          retryAfter: result.retryAfter,
          kind,
          at: Date.now(),
        };
        attempts.push(attempt);
        console.info('[FBDL] メディア取得', attempt);
        if (result.blob) return result.blob;
        if (result.status === 429) cooldown.defer(host, result.retryAfter);
      }
      if (signal?.aborted) return null;
      if (i < retries) {
        // 再試行の前の待機から、次の試行に数える
        attemptTrace = trace?.beginAttempt(i + 1);
        console.warn('[FBDL] メディア取得を再試行', {
          name,
          status: result?.status ?? 0,
          retry: i + 1,
          maxRetries: retries,
        });
        // 429 は host 共有の cooldown が次の loop 先頭で待つ。それ以外は対象単位で 1 秒待つ。
        if (result?.status !== 429 && !(await sleepAbortable(1000, signal))) return null;
      }
    }
    return null;
  } finally {
    // 待機の途中で中断した試行
    attemptTrace?.finish(null);
  }
}

export type DownloadProgress = {
  onFileFailure?: (path: string) => void;
  onProgress: (percent: number) => void;
  onLog: (message: string) => void;
  onRemainTime: (time: string) => void;
};

/**
 * 共有層の進捗ログが次の投稿の開始を表すなら、その表示を返す。違えば null。
 *
 * 書式だけで見分けると、`download ` で始まる題名の投稿がファイルの取得に見える。
 * @param startedPosts すでに始まった投稿の数
 */
export function describePostStart(
  message: string,
  { posts, postCount }: Pick<DownloadJsonObj, 'posts' | 'postCount'>,
  startedPosts: number,
): string | null {
  const name = posts[startedPosts]?.originalName;
  const position = `${startedPosts + 1}/${postCount}`;
  return name !== undefined && message === `${name} (${position})` ? `投稿 ${position}: ${name}` : null;
}

/** 共有層の短い進捗ログを、対象と段階が分かる表示へ整える。 */
export function formatDownloadLog(message: string): string {
  const start = /^@(.+) 投稿:(\d+) ファイル:(\d+)$/u.exec(message);
  if (start) return `ZIP 作成開始: @${start[1]} / 投稿 ${start[2]} 件 / ファイル ${start[3]} 件`;
  const post = /^(.*) \((\d+)\/(\d+)\)$/u.exec(message);
  if (post && !post[1].startsWith('download ')) return `投稿 ${post[2]}/${post[3]}: ${post[1]}`;
  const file = /^download (.*) \((\d+)\/(\d+)\)$/u.exec(message);
  if (file) return `ファイル ${file[2]}/${file[3]}: ${file[1]}`;
  const cover = /^download (.+)$/u.exec(message);
  if (cover) return `取得: ${cover[1]}`;
  const failed = /^(.+)のダウンロードに失敗$/u.exec(message);
  if (failed) return `取得失敗: ${failed[1]}`;
  if (message === '完了') return 'ZIP 作成完了';
  const completedWithFailures = /^完了 \((\d+)件のダウンロードに失敗\)$/u.exec(message);
  if (completedWithFailures) return `ZIP 作成完了: ${completedWithFailures[1]} 件取得失敗`;
  return message;
}

type FetchFile = NonNullable<Parameters<DownloadHelper['downloadZip']>[4]>['fetchFile'];

type MediaJob = {
  readonly url: string;
  readonly name: string;
  readonly kind: 'cover' | 'file';
};

/**
 * {@link createConcurrentFetchFile} の戻り値。共有層には `fetchFile` として渡す。
 * 呼び出し側は前の呼び出しの結果を待ってから次を呼ぶ (共有層の `downloadZip` はそうしている)。
 * 呼び出しが重なると、後の呼び出しの引き渡しで窓の起点が先へ進み、並列数を超えて取得を始めうる。
 */
export type ConcurrentFetchFile = NonNullable<FetchFile> & {
  /** 共有層へ引き渡し済みの位置に残っているスロットの数。常に 0 で、引き渡した結果を保持していないことの検証に使う */
  readonly retainedHandedOverCount: () => number;
};

/**
 * ZIP の書き込み順を保ったまま、先のメディアを指定数だけ先行取得する。
 *
 * 取得を始めてから共有層へ引き渡すまでのジョブを並列数以下に保ち、引き渡したジョブの結果は手放す。
 * 進行中の取得数だけで次を始めると、書き込みが取得より遅いときに取得済みの Blob が溜まり続ける。
 * 引き渡した結果を持ち続けると、取得したメディアの合計サイズぶんの Blob が ZIP 実行の終わりまで残る。
 * Chrome が Blob に使える領域 (64 ビットのデスクトップでメモリは基本値 2 GiB、ほかにディスクの一時領域) を使い切ると、
 * 以後に作る Blob が壊れ、その読み出しが `NotReadableError` で失敗しうる。
 */
export function createConcurrentFetchFile(
  downloadObj: DownloadJsonObj,
  fetchFile: NonNullable<FetchFile>,
  requestedConcurrency: number,
  signal: AbortSignal,
): ConcurrentFetchFile {
  const jobs: MediaJob[] = [];
  for (const post of downloadObj.posts) {
    if (post.cover) jobs.push({ url: post.cover.url, name: post.cover.name, kind: 'cover' });
    for (const file of post.files) jobs.push({ url: file.url, name: file.encodedName, kind: 'file' });
  }
  type Settled = { ok: true; value: Blob | null } | { ok: false; error: unknown };
  type Slot = { promise: Promise<Settled>; resolve: (value: Settled) => void; started: boolean };
  // 共有層へ引き渡したジョブは null にして、解決値の Blob への参照を外す
  const slots: Array<Slot | null> = jobs.map(() => {
    let resolve!: (value: Settled) => void;
    const promise = new Promise<Settled>((done) => {
      resolve = done;
    });
    return { promise, resolve, started: false };
  });
  const concurrency = Math.max(1, Math.min(MAX_MEDIA_CONCURRENCY, Math.trunc(requestedConcurrency) || 1));
  let nextToStart = 0;
  let nextToConsume = 0;
  // 共有層へ結果を引き渡し終えたジョブ数。先行取得の窓の起点で、結果を待っている間は進めない
  let handedOver = 0;
  const resolvePendingAsAborted = () => {
    for (const slot of slots) {
      if (slot && !slot.started) {
        slot.started = true;
        slot.resolve({ ok: true, value: null });
      }
    }
  };
  const pump = () => {
    if (signal.aborted) {
      resolvePendingAsAborted();
      return;
    }
    // 窓の中のジョブは取得中か取得済みで未消費のどちらかなので、進行中の取得数もこれで並列数以下になる
    while (nextToStart < jobs.length && nextToStart < handedOver + concurrency) {
      // 取得関数の呼び出し中に中断されうるので、1 件ごとに確かめる
      if (signal.aborted) {
        resolvePendingAsAborted();
        return;
      }
      const index = nextToStart++;
      const job = jobs[index];
      const slot = slots[index];
      if (!slot) continue;
      slot.started = true;
      // async で包み、取得関数の同期的な throw も、このジョブの失敗として結果に入れる。
      // そのまま呼ぶと、pump を呼んだ別のジョブの引き渡しへ例外が漏れる
      const run = async () => fetchFile(job.url, job.name, { kind: job.kind });
      void run()
        .then((value) => slot.resolve({ ok: true, value }))
        .catch((error: unknown) => slot.resolve({ ok: false, error }));
    }
  };
  signal.addEventListener('abort', resolvePendingAsAborted, { once: true });
  const fetchInOrder: NonNullable<FetchFile> = async (url, name, context) => {
    // downloadZip が writable と ZIP writer を準備する前に通信を始めない。
    // fetchFile の呼び出しを補充の合図にする。
    pump();
    const index = nextToConsume;
    const job = jobs[index];
    const slot = slots[index];
    if (job === undefined || !slot || job.url !== url || job.name !== name || job.kind !== context.kind) {
      throw new Error(`メディア取得順が ZIP の書き込み計画と一致しません (${name})`);
    }
    nextToConsume++;
    const result = await slot.promise;
    // 取得エラーで終わったジョブも、結果を返したジョブと同じく引き渡し済みとして参照を外す
    slots[index] = null;
    handedOver = index + 1;
    // 取得エラーでは補充しない。共有層はこの例外で ZIP 実行を中止するので、次の通信を始めても使われない
    if (!result.ok) throw result.error;
    pump();
    return result.value;
  };
  return Object.assign(fetchInOrder, {
    retainedHandedOverCount: () => slots.slice(0, handedOver).filter((slot) => slot !== null).length,
  });
}

/**
 * ZIP 入力として受け付けられるかを、保存先を確保する前に確かめる。
 *
 * **`showSaveFilePicker` は解決した時点で対象ファイルの中身を空にする。** 新規なら 0 バイトで
 * 作成し、既存ファイルを選べばその内容を消す (File System Access 仕様 3.4)。picker の後で
 * 入力の不備が見つかると、書くものが無いまま利用者のファイルだけが空になる。
 *
 * `isDownloadJsonObj` だけでは足りない。`downloadZip` は型検証の後にも投稿ディレクトリ名の重複や
 * 予約名との衝突を見ており、そちらは型検証を通る入力でも落ちうる (legacy allocator は投稿名が
 * `a` / `a` / `a_1` のとき `a_1` を 2 回割り当てる)。共有層の `preflight` は picker より前に
 * 走る検証をすべて持つので、それをそのまま呼ぶ。
 * 戻り値の `manifest` は検証を通った写しで、保存実績を記録するときの `AssetKey` の引き当てに使う
 * (`DownloadZipResult.assets` は archive 名でしか結果を指さない)。
 * @param value `DownloadObject.project()` の出力
 * @returns 検証を通った入力と manifest
 * @throws {Error} ZIP 入力として受け付けられない場合
 */
export function preflightDownload(value: unknown): PreflightResult {
  return helper.preflight(value);
}

/**
 * review 画面の確定ボタンのクリック中 (ユーザアクティベーション有効中) に呼ぶ。
 *
 * 以前は「ダウンロード開始」のクリック時に呼んでいた。収集が長引くとその間にアクティベーションが
 * 失効するため、収集より前に保存先を確保しておく必要があったからである。確定ボタンのクリック自体が
 * 新しいアクティベーションになるので、review 画面での操作が何分続いても保存先を確保できる (Issue #55)。
 * @param suggestedBaseName 既定のファイル名 (拡張子を除く)
 * @param shouldPublish テストビルドで観測状態を publish してよいかの判定 (通常ビルドでは使わない)
 */
export async function pickSaveHandle(
  suggestedBaseName: string,
  shouldPublish?: () => boolean,
): Promise<FileSystemFileHandle> {
  if (IS_TEST_BUILD) {
    return createTestSaveHandle(shouldPublish);
  }
  const safeName = utils.encodeFileName(suggestedBaseName);
  return showSaveFilePicker({ suggestedName: `${safeName}.zip` });
}

/** 保存に失敗した後、保存先に残った空のファイルを消したときに利用者へ伝える文言 */
const EMPTY_FILE_REMOVED_MESSAGE = 'ZIP は保存できていません。保存先に残った空のファイルは削除しました。';
/** 保存に失敗した後、保存先に空のファイルが残りうるときに利用者へ伝える文言 */
const EMPTY_FILE_LEFT_MESSAGE =
  'ZIP は保存できていません。保存先に空のファイルが残っていることがあります。不要であれば削除してください。';

/**
 * ZIP を保存できなかったときに、picker が空にしたままの保存先を消す。
 *
 * 新規に作られたファイルか、利用者が上書きを選んだ既存のファイルかは、ハンドルから区別できない。
 * どちらでも消すのは、既存のファイルの中身も picker の時点で失われていて、残しても戻らないためである。
 * 中身のあるファイルは消さない。`close()` が保存先へ反映した後で失敗を返した場合に、読める ZIP を
 * 失わせないためである。大きさを見てから消すまでの間に別のプログラムが書き込んだ中身は守れない
 * (大きさを条件に消す API が無い)。
 *
 * `remove()` は Chrome 110 以降の独自の API で、標準には無い。必要な権限は `createWritable()` と同じ
 * 書き込みの権限なので、picker で許可された後に確認の画面は出ない。
 * @returns 消したら `'removed'`、空のファイルが残りうるなら `'left'`、空のファイルが無ければ `'none'`
 */
export async function discardEmptySaveFile(handle: FileSystemFileHandle): Promise<'removed' | 'left' | 'none'> {
  // 共有層の型は createWritable() しか宣言していない
  const file = handle as FileSystemFileHandle & {
    getFile?: () => Promise<{ readonly size: number }>;
    remove?: () => Promise<void>;
  };
  try {
    if (!file.getFile || !file.remove) return 'left';
    if ((await file.getFile()).size > 0) return 'none';
    await file.remove();
    return 'removed';
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotFoundError') return 'none';
    console.error('保存先に残った空のファイルを削除できませんでした:', e);
    return 'left';
  }
}

/**
 * projection の結果を ZIP ファイルとして書き出す
 *
 * 受け取るのは `DownloadObject.project()` の出力そのもので、文字列を経由しない。呼び出し側は
 * picker を開く前に `preflightDownload` で検証済みなので、ここで再び文字列に落として読み直すと
 * 検証した値と書き出す値が別のオブジェクトになる。
 *
 * 戻り値の `zip` (DownloadZipResult) が対象単位の最終的な失敗集計 (カバー画像含む、中断由来は
 * 含まない) であり、`attempts` が試行単位の観測記録である。1 対象につき最大 2 回試行するため、
 * 初回 429 → 再試行 200 で成功しても、初回の 429 は attempts に残る (呼び出し元の完了画面は
 * zip 側の対象単位集計を見るべきで、attempts の件数と混同しないこと)。
 *
 * 例外で終わるときは、保存先に残った空のファイルを消し、その結果を元の例外の文言に足して投げる
 * (元の例外は `cause` に入る)。中断しても ZIP を閉じられた場合は例外にならないので、その ZIP は残る。
 * @param shouldPublish テストビルドで観測状態を publish してよいかの判定 (通常ビルドでは使わない)
 * @param run 診断ログの記録先
 */
export async function downloadAsZip(
  handle: FileSystemFileHandle,
  downloadObj: DownloadJsonObj,
  progress: DownloadProgress,
  signal: AbortSignal,
  shouldPublish?: () => boolean,
  mediaConcurrency = DEFAULT_MEDIA_CONCURRENCY,
  run: DiagRun = NO_DIAG_RUN,
): Promise<DownloadAsZipResult> {
  const trace = run.active ? new ZipTrace(run) : null;
  const attempts: MediaFetchAttempt[] = [];
  const cooldown = createMediaCooldown();
  const directFetchFile = wrapFetchFileForTest(
    (url, name, context) =>
      fetchWithRetry(url, name, 1, signal, context.kind, attempts, cooldown, trace?.media(url, context.kind)),
    shouldPublish,
  );
  const fetchInOrder = createConcurrentFetchFile(downloadObj, directFetchFile, mediaConcurrency, signal);
  try {
    const zip = await helper.downloadZip(downloadObj, progress.onProgress, progress.onLog, progress.onRemainTime, {
      onFileFailure: progress.onFileFailure,
      handle: trace ? trace.wrapHandle(handle) : handle,
      signal,
      fetchFile: trace
        ? (url, name, context) => trace.waitForFetch(() => fetchInOrder(url, name, context))
        : fetchInOrder,
    });
    trace?.finish(zip.aborted);
    return { zip, attempts };
  } catch (e) {
    trace?.fail(e);
    const discarded = await discardEmptySaveFile(handle);
    if (discarded === 'none') throw e;
    const note = discarded === 'removed' ? EMPTY_FILE_REMOVED_MESSAGE : EMPTY_FILE_LEFT_MESSAGE;
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n${note}`, { cause: e });
  }
}

declare function showSaveFilePicker(options?: {
  suggestedName?: string;
  types?: { description?: string; accept: Record<string, string[]> }[];
}): Promise<FileSystemFileHandle>;

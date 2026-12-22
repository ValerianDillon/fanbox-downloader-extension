import { parseRetryAfterMs } from 'download-helper/api-session';
import {
  DIAG_SESSION_KEY,
  DIAG_UNIT_MAX_BYTES,
  type DiagEvent,
  type DiagFields,
  type DiagMessage,
  type DiagResponse,
  type DiagRunInfo,
  type DiagUnit,
  type DiagValue,
  type DiagWord,
  isDiagKey,
  sanitizeDiagFields,
  toDiagWord,
} from '../diagnostics-record';

/**
 * 診断ログの記録 (Issue #78)。記録がオフの間は何もためない。
 *
 * 記録は実行 (収集、読み込み、ZIP) ごとに行い、**実行は、始めたときの世代に結び付ける。**
 * 途中で世代が変わったら (オフ、消去)、その実行の残りは記録しない。
 * 消す前に始まった計測が、消した後の記録に混ざらないようにするためである。
 */

export const DIAG_FLUSH_INTERVAL_MS = 5000;
const MAX_BUFFERED_EVENTS = 200;
/** 状態が変わらない間も、この間隔では途中の状態を残す (取得が止まったままタブを閉じた場合のため) */
const IDLE_SNAPSHOT_MS = 60_000;
const MAX_STACK_FRAMES = 8;

/** 終わっていない処理の状態。`key` が変わったら、件数や時間を待たずに次の送信で残す */
export type DiagSnapshot = { readonly key: string; readonly fields: DiagFields };

/** `Retry-After` を秒数にする。ヘッダーが無ければ null */
export function retryAfterSeconds(value: string | null): number | null | 'unreadable' {
  if (value === null) return null;
  const ms = parseRetryAfterMs(value, Date.now());
  return ms === undefined ? 'unreadable' : ms / 1000;
}

/** 例外の種類と、スタックトレースの位置だけを取り出す。メッセージは自由文なので使わない */
export function describeError(error: unknown): DiagFields {
  let root = error;
  while (root instanceof Error && root.cause instanceof Error) root = root.cause;
  const nameOf = (value: unknown) => toDiagWord(value instanceof Error ? value.name : '');
  const stack = root instanceof Error && typeof root.stack === 'string' ? root.stack : '';
  // スタックトレースはメッセージで始まる。改行を含むメッセージの一部を、位置として読まない
  const message = root instanceof Error ? root.message : '';
  const messageAt = stack.indexOf(message);
  const trace = messageAt === -1 ? '' : stack.slice(messageAt + message.length);
  const frames: DiagValue[] = [];
  for (const line of trace.split('\n')) {
    const match = /^\s+at .*chrome-extension:\/\/\w+\/(content|service-worker)\.js:(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    frames.push([toDiagWord(`${match[1]}.js`), Number(match[2]), Number(match[3])]);
    if (frames.length >= MAX_STACK_FRAMES) break;
  }
  return { error: nameOf(error), cause: root === error ? undefined : nameOf(root), frames };
}

/** 1 回の実行の記録。記録しない実行も同じ形で扱えるよう、オフのときも作る */
export class DiagRun {
  private snapshotSource: (() => DiagSnapshot) | null = null;
  private ended = false;
  private readonly startedAt = performance.now();

  /** @param recorder 記録しない実行では null */
  constructor(
    private readonly recorder: Diagnostics | null,
    readonly session: string | null,
    readonly id: number,
    readonly info: DiagRunInfo | null,
  ) {}

  get active(): boolean {
    return this.recorder !== null && this.session !== null && this.recorder.isCurrent(this.session);
  }

  /** 実行が終わった後に届いた記録は捨てる (中断した取得の後始末など)。終わりの記録に途中の状態を入れてある */
  record(type: DiagWord, fields: DiagFields): void {
    if (!this.ended && this.active) this.recorder?.add(this, type, fields);
  }

  fail(stage: DiagWord, error: unknown): void {
    this.record('error', { stage, ...describeError(error) });
  }

  setSnapshot(source: () => DiagSnapshot): void {
    this.snapshotSource = source;
  }

  snapshot(): DiagSnapshot | null {
    return this.ended ? null : (this.snapshotSource?.() ?? null);
  }

  /** 実行の中の段階が終わったときに呼ぶ。次の段階を待つ間にタブを閉じても、ここまでの記録を残す */
  flush(): void {
    if (this.active) this.recorder?.flush();
  }

  /** 実行の終わりを記録して送る。2 回目からは何もしない */
  end(result: DiagWord, fields: DiagFields = {}): void {
    if (this.ended) return;
    const last = result === 'ok' ? undefined : this.snapshotSource?.().fields;
    // 件数の上限に達して送るときに、終わった実行を実行中として残さない
    this.snapshotSource = null;
    this.record('end', {
      result,
      ms: performance.now() - this.startedAt,
      last,
      ...fields,
    });
    this.ended = true;
    this.recorder?.finish(this);
  }
}

/** 記録しない実行 */
export const NO_DIAG_RUN = new DiagRun(null, null, 0, null);

export class Diagnostics {
  private session: string | null = null;
  /** 世代の通知を受けた回数。読み出しの途中で通知が来たら、読んだ古い値で戻さない */
  private notified = 0;
  private tab: string | null = null;
  private seq = 0;
  private runCount = 0;
  private events: DiagEvent[] = [];
  private readonly runs = new Map<number, DiagRun>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSnapshot = '';
  private lastSentAt = 0;
  private onChange: () => void = () => {};

  /** 世代の変化を受け取り始める。拡張のストレージが無い環境では、オフのままにする */
  start(): void {
    const storage = typeof chrome !== 'undefined' ? chrome.storage : undefined;
    storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || !Object.keys(changes).some(isDiagKey)) return;
      if (DIAG_SESSION_KEY in changes) {
        this.notified++;
        this.setSession(changes[DIAG_SESSION_KEY].newValue);
      }
      this.onChange();
    });
    void this.refresh();
  }

  /** オンとオフか、保存済みの単位が変わったときに呼ぶ関数を決める (設定画面の表示用) */
  setOnChange(callback: () => void): void {
    this.onChange = callback;
  }

  isCurrent(session: string): boolean {
    return this.session === session;
  }

  startRun(kind: DiagWord, settings: DiagFields, from: DiagRun | null = null): DiagRun {
    if (this.session === null) return NO_DIAG_RUN;
    const id = ++this.runCount;
    const run = new DiagRun(this, this.session, id, {
      kind,
      startedAt: Date.now(),
      from: from?.active ? from.id : null,
      settings: sanitizeDiagFields(settings),
    });
    this.runs.set(id, run);
    run.record('start', {});
    return run;
  }

  /** 設定画面の操作。応答を受けてから、保存されている世代を読み直す */
  async request(message: DiagMessage): Promise<DiagResponse> {
    // この画面までの記録も、書き出しと消去の対象に入れる。
    // 状態を読むだけのときに送ると、送った単位の変更の通知でまた状態を読むことになり、終わらない
    if (message.type !== 'diagStatus') this.flush();
    try {
      const response = (await chrome.runtime.sendMessage(message)) as DiagResponse | undefined;
      await this.refresh();
      return response ?? { ok: false, error: '拡張から応答がありません' };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** DiagRun から呼ぶ */
  add(run: DiagRun, type: DiagWord, fields: DiagFields): void {
    this.events.push({ ...sanitizeDiagFields(fields), at: Date.now(), run: run.id, type });
    if (this.events.length >= MAX_BUFFERED_EVENTS) this.flush();
    this.arm();
  }

  /** DiagRun から呼ぶ */
  finish(run: DiagRun): void {
    if (run.active) this.flush();
    this.runs.delete(run.id);
  }

  private async refresh(): Promise<void> {
    const local = typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
    if (!local) return;
    const notified = this.notified;
    try {
      const stored = await local.get(DIAG_SESSION_KEY);
      if (this.notified === notified) this.setSession(stored[DIAG_SESSION_KEY]);
    } catch (e) {
      console.warn('診断ログの設定を読み出せませんでした:', e);
    }
  }

  private setSession(value: unknown): void {
    const session = typeof value === 'string' ? value : null;
    if (session === this.session) return;
    this.session = session;
    this.events = [];
    this.runs.clear();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.lastSnapshot = '';
    this.onChange();
  }

  private arm(): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
      if (this.runs.size > 0) this.arm();
    }, DIAG_FLUSH_INTERVAL_MS);
  }

  private tick(): void {
    const key = [...this.runs.values()].map((run) => run.snapshot()?.key ?? '').join('|');
    if (this.events.length === 0 && key === this.lastSnapshot && Date.now() - this.lastSentAt < IDLE_SNAPSHOT_MS) {
      return;
    }
    this.lastSnapshot = key;
    this.flush();
  }

  /** たまっている記録を送る。応答は待たず、失敗しても送り直さない。記録の失敗で、呼び出し元の処理を止めない */
  flush(): void {
    if (this.session === null) return;
    try {
      this.sendBuffered(this.session);
    } catch (e) {
      console.warn('診断ログを送れませんでした:', e);
    }
  }

  private sendBuffered(session: string): void {
    const active: DiagFields[] = [];
    for (const run of this.runs.values()) {
      const snapshot = run.snapshot();
      if (snapshot) active.push({ run: run.id, ...sanitizeDiagFields(snapshot.fields) });
    }
    const events = this.events;
    this.events = [];
    if (events.length === 0 && active.length === 0) return;
    this.lastSentAt = Date.now();
    this.send(session, events, active);
  }

  private send(session: string, events: readonly DiagEvent[], active: readonly DiagFields[]): void {
    this.tab ??= crypto.randomUUID();
    const runs: Record<string, DiagRunInfo> = {};
    for (const run of this.runs.values()) {
      if (run.info) runs[run.id] = run.info;
    }
    const unit: DiagUnit = {
      format: 1,
      session,
      tab: this.tab,
      seq: this.seq,
      at: Date.now(),
      version: chrome.runtime.getManifest?.().version ?? '',
      build: typeof __FBDL_BUILD_ID__ === 'undefined' ? '' : __FBDL_BUILD_ID__,
      runs,
      events,
      active,
    };
    // キーの分の余裕を引いておく。1 件でも上限を超える記録は無い
    if (events.length > 1 && JSON.stringify(unit).length > DIAG_UNIT_MAX_BYTES - 1024) {
      const half = events.length >> 1;
      this.send(session, events.slice(0, half), []);
      this.send(session, events.slice(half), active);
      return;
    }
    this.seq++;
    const message: DiagMessage = { type: 'diagAppend', unit };
    chrome.runtime.sendMessage(message).catch(() => undefined);
  }
}

/** このタブの記録 */
export const diagnostics = new Diagnostics();

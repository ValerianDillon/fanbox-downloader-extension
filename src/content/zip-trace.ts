import { parseRetryAfterMs } from 'download-helper/api-session';
import type { FileSystemFileHandle } from 'download-helper/download-helper';
import type { DiagFields, DiagWord } from '../diagnostics-record';
import type { DiagRun } from './diagnostics';
import type { MediaTransfer } from './media-stream';

/** `Retry-After` を秒数にする。ヘッダーが無ければ null */
export function retryAfterSeconds(value: string | null): number | null | 'unreadable' {
  if (value === null) return null;
  const ms = parseRetryAfterMs(value, Date.now());
  return ms === undefined ? 'unreadable' : ms / 1000;
}

/** メディアのホスト名には creator の ID が入りうるので、区分にする */
function hostWord(url: string): DiagWord {
  try {
    const host = new URL(url).hostname;
    if (host === 'downloads.fanbox.cc') return 'downloads.fanbox.cc';
    if (host === 'pximg.net' || host.endsWith('.pximg.net')) return 'pximg.net';
  } catch {
    // URL として読めない
  }
  return 'other';
}

/** メディア 1 件の、1 回の取得の試行 */
export type MediaAttemptTrace = {
  /** 要求の前の待機を終えて、取得を始めるときに呼ぶ。返した値に取得の経過を書き込んでもらう */
  readonly startTransfer: () => MediaTransfer;
  /** 試行の終わり。2 回目からは何もしない */
  readonly finish: (result: { readonly status: number; readonly retryAfter: string | null } | null) => void;
};

/** メディア 1 件の記録。`beginAttempt` は、要求の前の待機を始めるときに呼ぶ */
export type MediaTrace = { readonly beginAttempt: (attempt: number) => MediaAttemptTrace };

/** ZIP の 1 回の実行のうち、時間を要した工程の記録 (Issue #78) */
export class ZipTrace {
  private stage: 'create' | 'write' | 'close' | 'history' = 'create';
  private readonly startedAt = performance.now();
  private fetchWaitMs = 0;
  private writeMs = 0;
  private writeBytes = 0;
  private mediaCount = 0;
  private readonly inFlight = new Map<number, () => DiagFields>();

  constructor(private readonly run: DiagRun) {
    run.setSnapshot(() => {
      const media = [...this.inFlight.values()].map((read) => read());
      return {
        key: [this.stage, ...media.map((m) => `${m.n}:${m.attempt}:${m.stage}`)].join(','),
        fields: { stage: this.stage, ...this.totals(), media },
      };
    });
  }

  /** 書き込みと確定の時間を測るよう、保存先を包む */
  wrapHandle(handle: FileSystemFileHandle): FileSystemFileHandle {
    return {
      createWritable: async () => {
        const writable = await this.timed('create', () => handle.createWritable());
        this.stage = 'write';
        return {
          write: async (data: Uint8Array<ArrayBuffer>) => {
            const startedAt = performance.now();
            try {
              await writable.write(data);
              this.writeBytes += data.length;
            } finally {
              this.writeMs += performance.now() - startedAt;
            }
          },
          close: async () => {
            this.stage = 'close';
            await this.timed('close', () => writable.close());
          },
          abort: (reason?: unknown) => writable.abort(reason),
        } as FileSystemWritableFileStream;
      },
    } as FileSystemFileHandle;
  }

  /** 失敗したときも、かかった時間を残す */
  private async timed<T>(stage: 'create' | 'close', task: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    let result: 'ok' | 'failed' = 'failed';
    try {
      const value = await task();
      result = 'ok';
      return value;
    } finally {
      this.run.record('stage', { stage, result, ms: performance.now() - startedAt });
    }
  }

  /** 共有層が取得の結果を待った時間を測る。先に取得を終えていれば 0 に近い */
  async waitForFetch<T>(fetch: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      return await fetch();
    } finally {
      this.fetchWaitMs += performance.now() - startedAt;
    }
  }

  /** 取得を始める順に呼ぶ。番号は ZIP の書き込み順と同じになる */
  media(url: string, kind: 'cover' | 'file'): MediaTrace {
    const n = this.mediaCount++;
    const host = hostWord(url);
    return {
      beginAttempt: (attempt) => {
        const beganAt = performance.now();
        let waitMs: number | null = null;
        let transfer: MediaTransfer | null = null;
        let finished = false;
        this.inFlight.set(n, () => ({
          n,
          attempt,
          stage: transfer?.stage ?? 'waiting',
          ms: performance.now() - beganAt,
          bytes: transfer?.bytes ?? 0,
        }));
        return {
          startTransfer: () => {
            waitMs = performance.now() - beganAt;
            transfer = {
              stage: 'head',
              reason: 'aborted',
              status: 0,
              retryAfter: null,
              headMs: 0,
              bodyMs: 0,
              bytes: 0,
              resumes: 0,
              relayMs: null,
            };
            return transfer;
          },
          finish: (result) => {
            if (finished) return;
            finished = true;
            this.inFlight.delete(n);
            this.run.record('media', {
              n,
              attempt,
              kind,
              host,
              // 中断した取得には結果が無いが、応答ヘッダーは受け取っていることがある
              status: result?.status ?? (transfer?.status || null),
              retryAfterSec: retryAfterSeconds((result ?? transfer)?.retryAfter ?? null),
              waitMs: waitMs ?? performance.now() - beganAt,
              reason: result === null ? 'aborted' : (transfer?.reason ?? 'other'),
              headMs: transfer?.headMs ?? null,
              bodyMs: transfer?.bodyMs ?? null,
              bytes: transfer?.bytes ?? 0,
              resumes: transfer?.resumes ?? 0,
              relayMs: transfer?.relayMs ?? null,
            });
          },
        };
      },
    };
  }

  /** ZIP の生成が終わったとき (失敗を含む) の合計。この後は保存履歴を書く */
  finish(error?: unknown): void {
    if (error !== undefined) this.run.fail(this.stage, error);
    this.run.record('zip', { stage: this.stage, ms: performance.now() - this.startedAt, ...this.totals() });
    if (error === undefined) this.stage = 'history';
    this.run.flush();
  }

  private totals(): DiagFields {
    return { fetchWaitMs: this.fetchWaitMs, writeMs: this.writeMs, writeBytes: this.writeBytes };
  }
}

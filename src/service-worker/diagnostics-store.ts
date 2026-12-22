import {
  DIAG_SESSION_KEY,
  DIAG_TOTAL_MAX_BYTES,
  DIAG_UNIT_MAX_BYTES,
  DIAG_UNIT_PREFIX,
  type DiagStatus,
  type DiagUnit,
  diagUnitKey,
} from '../diagnostics-record';
import { estimateChromeBytes } from '../history-record';
import type { HistoryStorageArea } from './history-store';
import { StorageQueue } from './storage-queue';

/** 書き込みを待たせておく単位の上限。超えたら古いものから捨てる */
const MAX_WAITING_UNITS = 8;

/**
 * 診断ログの単位を保存する (Issue #78)。
 *
 * すべての操作を、保存履歴と同じキューに優先度の低い仕事として入れる。オフや消去の応答を返した後に、
 * それより前の世代の単位が書かれることは無い。書く直前に、今の世代と一致するかを見るためである。
 */
export class DiagnosticsStore {
  /**
   * 保存済みの単位。service worker が起動してから最初に使うときに数える。
   * 単位を足したり消したりするのはこのクラスと履歴の書き込みだけなので、起動している間はずれない。
   */
  private index: Map<string, IndexEntry> | null = null;
  private readonly waiting: DiagUnit[] = [];

  constructor(
    private readonly area: HistoryStorageArea,
    private readonly queue: StorageQueue = new StorageQueue(),
    private readonly totalMaxBytes: number = DIAG_TOTAL_MAX_BYTES,
  ) {}

  append(unit: DiagUnit): Promise<void> {
    this.waiting.push(unit);
    if (this.waiting.length > MAX_WAITING_UNITS) this.waiting.shift();
    return this.run(async () => {
      const next = this.waiting.shift();
      if (next) await this.write(next);
    });
  }

  setEnabled(on: boolean): Promise<void> {
    return this.run(async () => {
      // remove は容量の不足で失敗しない
      if (!on) return this.area.remove(DIAG_SESSION_KEY);
      if ((await this.session()) === null) await this.area.set({ [DIAG_SESSION_KEY]: crypto.randomUUID() });
    });
  }

  /**
   * 保存済みの単位をすべて消す。オンなら記録は続ける。
   *
   * 世代を先に替える。単位を先に消すと、途中で service worker が止まったときに、
   * ほかのタブにたまっている消す前の記録が、同じ世代のまま後から書かれる。
   */
  clear(): Promise<void> {
    return this.run(async () => {
      if ((await this.session()) !== null) await this.area.set({ [DIAG_SESSION_KEY]: crypto.randomUUID() });
      const index = await this.load();
      if (index.size === 0) return;
      await this.area.remove([...index.keys()]);
      index.clear();
    });
  }

  status(): Promise<DiagStatus> {
    return this.run(async () => {
      const index = await this.load();
      return { on: (await this.session()) !== null, count: index.size, bytes: total(index) };
    });
  }

  /** 保存済みの単位を古い順に返す */
  exportUnits(): Promise<DiagUnit[]> {
    return this.run(async () => {
      const keys = oldestFirst(await this.load());
      const stored = await this.area.get(keys);
      return keys.flatMap((key) => (stored[key] ? [stored[key] as DiagUnit] : []));
    });
  }

  /** 履歴の書き込みが容量を空けるために単位を消したときに呼ぶ。次に使うときに数え直す */
  forget(): void {
    this.index = null;
  }

  private async run<T>(task: () => Promise<T>): Promise<T> {
    return this.queue.run('diagnostics', async () => {
      try {
        return await task();
      } catch (e) {
        // どこまで反映されたか分からないので、次に使うときに数え直す
        this.index = null;
        throw e;
      }
    });
  }

  private async session(): Promise<string | null> {
    const value = (await this.area.get(DIAG_SESSION_KEY))[DIAG_SESSION_KEY];
    return typeof value === 'string' ? value : null;
  }

  private async load(): Promise<Map<string, IndexEntry>> {
    if (this.index) return this.index;
    const units = Object.entries(await this.area.get(null)).filter(([key]) => key.startsWith(DIAG_UNIT_PREFIX));
    this.index = new Map(
      units.map(([key, value]) => [
        key,
        { at: (value as Partial<DiagUnit> | null)?.at ?? 0, bytes: estimateChromeBytes(key, value) },
      ]),
    );
    return this.index;
  }

  private async write(unit: DiagUnit): Promise<void> {
    if ((await this.session()) !== unit.session) return;
    const key = diagUnitKey(unit);
    const bytes = estimateChromeBytes(key, unit);
    if (bytes > DIAG_UNIT_MAX_BYTES) return;
    const index = await this.load();
    const evicted: string[] = [];
    let remaining = total(index) + bytes;
    if (remaining > this.totalMaxBytes) {
      for (const oldKey of oldestFirst(index)) {
        const old = index.get(oldKey);
        if (!old || remaining <= this.totalMaxBytes) break;
        // 遅れて届いた単位がいちばん古い。それより新しいものは消さない
        if (old.at > unit.at) return;
        evicted.push(oldKey);
        remaining -= old.bytes;
      }
    }
    // 書いてから消すと、間に service worker が止まったときに上限を超えたまま残る
    if (evicted.length > 0) {
      await this.area.remove(evicted);
      for (const oldKey of evicted) index.delete(oldKey);
    }
    await this.area.set({ [key]: unit });
    index.set(key, { at: unit.at, bytes });
  }
}

type IndexEntry = { readonly at: number; readonly bytes: number };

function total(index: ReadonlyMap<string, IndexEntry>): number {
  let sum = 0;
  for (const { bytes } of index.values()) sum += bytes;
  return sum;
}

/** 単位を作った時刻の順。届いた順にすると、service worker が再起動して数え直したときに順番が変わる */
function oldestFirst(index: ReadonlyMap<string, IndexEntry>): string[] {
  return [...index].sort(([, a], [, b]) => a.at - b.at).map(([key]) => key);
}

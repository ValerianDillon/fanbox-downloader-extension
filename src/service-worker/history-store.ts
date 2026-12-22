import { isDiagKey } from '../diagnostics-record';
import {
  type CreatorHistory,
  type CreatorHistoryUpdate,
  creatorIdFromHistoryKey,
  decodeCreatorHistory,
  estimateChromeBytes,
  estimateEntryBytes,
  HISTORY_BUDGET_BYTES,
  HISTORY_KEY_PREFIX,
  historyKeyFor,
  mergeCreatorHistory,
} from '../history-record';
import { StorageQueue } from './storage-queue';

/**
 * `chrome.storage.local` のうち、このストアが使う操作だけを表す。
 * ユニットテストから chrome のグローバルスタブなしに呼べるようにするための境界である。
 */
export type HistoryStorageArea = {
  /** `null` を渡すと全エントリを返す (`chrome.storage.local.get` の契約) */
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
};

/** Chrome 114 以降の `chrome.storage.local.QUOTA_BYTES` */
const DEFAULT_QUOTA_BYTES = 10 * 1024 * 1024;
/** 大きさは見積もりなので、容量いっぱいまでは使わせない */
const QUOTA_SAFE_RATIO = 0.95;

/** 破棄の判断に使う、保存済み 1 エントリの情報 */
export type StoredEntry = {
  /**
   * storage のキーそのもの。
   *
   * creatorId から組み立て直さないのは、`fbdlHistory:` のように creatorId が空のキーを
   * 表せないため。表せないと、そこに残った大きな値が容量計算からも破棄候補からも
   * 永久に外れ、実際の上限に当たって以後の書き込みが失敗し続ける。
   */
  readonly key: string;
  /** 復号できなかったレコードは 0。順序上いちばん先に捨てられる */
  readonly lastUsedAt: number;
  readonly bytes: number;
};

/**
 * 差分ダウンロードの履歴を保持する (Issue #56)。
 *
 * **書き込みは service worker に一本化する。** 拡張の service worker は 1 プロセスの単一スレッドなので、
 * ここで直列化すれば全タブの書き込みが直列になる。content script 側で直列化しても他タブとは競合する。
 * `navigator.locks` では解けない — Web Locks は origin で分割され、ページ origin の content script と
 * 拡張 origin の service worker でロックを共有できない。
 *
 * **使用量の索引は持たない。** 別のキーに合計と更新時刻を持たせると、索引と実体がずれたときに
 * 実体が容量計算から永久に外れる (索引が壊れた・版が上がった場合、次にその creator を
 * 更新するまで戻ってこない)。ずれた索引を根拠に「まだ余裕がある」と判断すると、実際の
 * `chrome.storage.local` の上限に当たって以後の書き込みが失敗し続ける。
 * 書き込みのたびに全エントリを読んで数える方が、状態が 1 つで済む。書き込みは収集 1 回につき
 * 数回しか起きないので、この読み直しは問題にならない。
 *
 * service worker はメモリ上のキューごといつでも停止する。`get` と `set` の間で停止すれば
 * その差分は失われるが、失われる方向は「履歴が欠ける → 再ダウンロード」で安全側である。
 * だからこそ 1 メッセージが単独で完結する (= 冪等な upsert である) 必要がある。
 */
export class HistoryStore {
  /**
   * @param area 保存先
   * @param budgetBytes 履歴に使ってよい合計バイト数。
   *   `chrome.storage.local` の既定容量は Chrome 114 以降が 10 MiB、それ以前は 5 MiB なので、
   *   実行時の `QUOTA_BYTES` から決めた値を渡せるようにしてある。渡さなければ 10 MiB 前提の既定値を使う
   * @param queue 診断ログと共有するキュー
   * @param quotaBytes `chrome.storage.local` 全体の容量
   * @param onDiagnosticsDropped 容量を空けるために診断ログを消したときに呼ぶ
   */
  constructor(
    private readonly area: HistoryStorageArea,
    private readonly budgetBytes: number = HISTORY_BUDGET_BYTES,
    private readonly queue: StorageQueue = new StorageQueue(),
    private readonly quotaBytes: number = DEFAULT_QUOTA_BYTES,
    private readonly onDiagnosticsDropped: () => void = () => {},
  ) {}

  /** creator の履歴を読む。無い・読めない場合は null */
  async read(creatorId: string): Promise<CreatorHistory | null> {
    return this.enqueue(() => this.readLocked(creatorId));
  }

  /** 差分を適用する。冪等なので、同じ差分を送り直しても結果は変わらない */
  async apply(update: CreatorHistoryUpdate): Promise<void> {
    return this.enqueue(() => this.applyLocked(update));
  }

  /** creator の履歴を消す (利用者の操作) */
  async remove(creatorId: string): Promise<void> {
    return this.enqueue(() => this.area.remove(historyKeyFor(creatorId)));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    return this.queue.run('history', task);
  }

  /**
   * 書いた後の全体が容量に近づくなら、診断ログを世代のキーごと消して譲る (Issue #78)。
   *
   * `set` が失敗してから消してやり直すと、失敗と再試行の時間が履歴の要求の待ち時間に加わる。
   * 消せなくても履歴は書いてみる。
   */
  private async yieldQuota(all: Record<string, unknown>, items: Record<string, unknown>): Promise<void> {
    const diagKeys = Object.keys(all).filter(isDiagKey);
    if (diagKeys.length === 0) return;
    let total = 0;
    for (const [key, value] of Object.entries({ ...all, ...items })) total += estimateChromeBytes(key, value);
    if (total <= this.quotaBytes * QUOTA_SAFE_RATIO) return;
    try {
      await this.area.remove(diagKeys);
    } catch (e) {
      console.warn('診断ログを消せませんでした:', e);
    }
    this.onDiagnosticsDropped();
  }

  private async readLocked(creatorId: string): Promise<CreatorHistory | null> {
    const key = historyKeyFor(creatorId);
    const stored = await this.area.get(key);
    // キーから求めた creatorId を突き合わせる。キーと中身がずれたレコードを返すと、
    // 別の creator の保存実績を今の creator のものとして扱う
    return decodeCreatorHistory(stored[key], creatorId);
  }

  private async applyLocked(update: CreatorHistoryUpdate): Promise<void> {
    const all = await this.area.get(null);
    const key = historyKeyFor(update.creatorId);
    const merged = mergeCreatorHistory(decodeCreatorHistory(all[key], update.creatorId), update);
    const entries: StoredEntry[] = [];
    for (const [storedKey, value] of Object.entries(all)) {
      // 履歴の接頭辞を持つキーはすべて数える。creatorId として読めないキー
      // (`fbdlHistory:` そのものなど) も、容量を占める以上は破棄候補に入れる
      if (!storedKey.startsWith(HISTORY_KEY_PREFIX) || storedKey === key) continue;
      const creatorId = creatorIdFromHistoryKey(storedKey);
      const history = creatorId === null ? null : decodeCreatorHistory(value, creatorId);
      entries.push({
        key: storedKey,
        lastUsedAt: history?.lastUsedAt ?? 0,
        bytes: estimateEntryBytes(storedKey, value),
      });
    }
    entries.push({ key, lastUsedAt: merged.lastUsedAt, bytes: estimateEntryBytes(key, merged) });

    // **破棄と書き込みを 1 回の set にまとめる。** 先に remove してから set すると、その間に
    // service worker が停止したり set が失敗したりしたときに、更新対象と無関係な creator の
    // 履歴だけが消えて何も書かれない。捨てる側は null を書いて中身を空にする — 復号は null を
    // 「履歴が無い」として扱うので、これだけで破棄は成立し、容量も同じ set の中で解放される
    const { evicted } = evict(entries, key, this.budgetBytes);
    const items: Record<string, unknown> = { [key]: merged };
    for (const entry of evicted) items[entry.key] = null;
    await this.yieldQuota(all, items);
    await this.area.set(items);

    // 空にしたキー自体の後片付け。失敗しても状態は一貫している (null は履歴が無いのと同じ) ので、
    // ここでの失敗は呼び出し元へ伝えない
    if (evicted.length > 0) {
      try {
        await this.area.remove(evicted.map((entry) => entry.key));
      } catch (e) {
        console.warn('破棄した履歴のキーを削除できませんでした:', e);
      }
    }
  }
}

/**
 * 上限を超えていれば、最後に使った時刻の古い creator から丸ごと捨てる。
 *
 * **creator 単位でまとめて捨てる。** 投稿単位で部分的に捨てると「カタログが完全か」が誤って
 * true のまま残る経路ができる。creator ごと捨てれば履歴が無い状態に戻るだけなので、
 * 再ダウンロードになる方向にしか倒れない。
 *
 * 今まさに書こうとしている creator (`protected`) は捨てない。捨てるとその書き込みが無意味になる。
 * それ 1 件で上限を超える場合は、超えたまま書く (`chrome.storage.local` の実際の上限は
 * `HISTORY_BUDGET_BYTES` より大きく取ってあるので、そこで直ちに失敗はしない)。
 * @param entries 保存済みの全エントリ (`protectedKey` の分は更新後の値であること)
 * @param protectedKey 捨ててはいけないキー
 * @param budgetBytes 許す合計バイト数
 */
export function evict(
  entries: readonly StoredEntry[],
  protectedKey: string,
  budgetBytes: number = HISTORY_BUDGET_BYTES,
): { kept: StoredEntry[]; evicted: StoredEntry[] } {
  const kept = [...entries];
  const evicted: StoredEntry[] = [];
  let total = kept.reduce((sum, entry) => sum + entry.bytes, 0);
  while (total > budgetBytes) {
    let oldest = -1;
    for (let i = 0; i < kept.length; i++) {
      if (kept[i].key === protectedKey) continue;
      // 同じ時刻なら先に現れた方を捨てる。復号できなかったレコードは lastUsedAt が 0 なので
      // いちばん先に捨てられる (読めない以上、残しても容量を占めるだけである)
      if (oldest === -1 || kept[i].lastUsedAt < kept[oldest].lastUsedAt) oldest = i;
    }
    if (oldest === -1) break;
    total -= kept[oldest].bytes;
    evicted.push(kept[oldest]);
    kept.splice(oldest, 1);
  }
  return { kept, evicted };
}

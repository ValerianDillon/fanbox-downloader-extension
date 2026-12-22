type Job = () => Promise<void>;

/**
 * `chrome.storage.local` への操作を 1 つずつ行うキュー。保存履歴と診断ログで共有する。
 *
 * 履歴の操作が待っている間は、診断ログの操作を始めない。履歴の要求は content script が 35 秒で
 * 待つのをやめるので (`HISTORY_MESSAGE_TIMEOUT_MS`)、診断ログが集中しても履歴を後ろへ回さないためである。
 * キューを 2 本に分けないのは、履歴の「読む → 破棄を決める → 書く」の途中に診断ログの書き込みが入ると、
 * 決めたときに空いていた容量が埋まり、履歴の書き込みが失敗しうるためである。
 */
export class StorageQueue {
  private readonly history: Job[] = [];
  private readonly diagnostics: Job[] = [];
  private running = false;

  run<T>(kind: 'history' | 'diagnostics', task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // 失敗は呼び出し側へ返し、後続は止めない
      this[kind].push(async () => {
        try {
          resolve(await task());
        } catch (e) {
          reject(e);
        }
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    for (;;) {
      const job = this.history.shift() ?? this.diagnostics.shift();
      if (!job) break;
      await job();
    }
    this.running = false;
  }
}

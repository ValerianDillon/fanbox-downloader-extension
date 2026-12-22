import { beforeEach, describe, expect, test } from 'bun:test';
import {
  DIAG_SESSION_KEY,
  DIAG_UNIT_MAX_BYTES,
  DIAG_UNIT_PREFIX,
  type DiagUnit,
  diagUnitKey,
} from '../../src/diagnostics-record';
import { estimateChromeBytes, historyKeyFor } from '../../src/history-record';
import { DiagnosticsStore } from '../../src/service-worker/diagnostics-store';
import { handleDiagMessage, removeLegacyMediaAttempts } from '../../src/service-worker/handlers';
import { type HistoryStorageArea, HistoryStore } from '../../src/service-worker/history-store';
import { StorageQueue } from '../../src/service-worker/storage-queue';
import { createFakeLocalStorage } from './fake-storage';

const TAB = '00000000-0000-4000-8000-000000000001';

function makeUnit(session: string, seq: number, eventCount = 1): DiagUnit {
  return {
    format: 1,
    session,
    tab: TAB,
    seq,
    at: 1000 + seq,
    version: '3.0.0',
    build: 'abc',
    runs: {},
    events: Array.from({ length: eventCount }, (_, i) => ({ at: i, run: 1, type: 'api' as const })),
    active: [],
  };
}

/** Chrome が書く JSON を組み立てて数える。実装の見積もりが少なければ、上限か容量を超える */
function chromeBytes(key: string, value: unknown): number {
  const json = JSON.stringify(value)
    .replaceAll('<', '\\u003C')
    .replace(/(?<=[:,[])\d{10,}(?=[,}\]])/g, (digits) => Number(digits).toExponential());
  return new TextEncoder().encode(key + json).length;
}

describe('診断ログの保存 (Issue #78)', () => {
  let backing: Map<string, unknown>;
  let store: DiagnosticsStore;
  const session = () => backing.get(DIAG_SESSION_KEY) as string;
  const unitKeys = () => [...backing.keys()].filter((key) => key.startsWith(DIAG_UNIT_PREFIX));

  beforeEach(() => {
    backing = new Map();
    store = new DiagnosticsStore(createFakeLocalStorage(backing));
  });

  test('オンにするまで何も書かない', async () => {
    await store.append(makeUnit(crypto.randomUUID(), 0));
    expect(backing.size).toBe(0);
    expect(await store.status()).toEqual({ on: false, count: 0, bytes: 0 });
  });

  test('オンの間の単位を書き、オフの後も残して書き出せる', async () => {
    await store.setEnabled(true);
    const units = [makeUnit(session(), 0), makeUnit(session(), 1)];
    for (const unit of units) await store.append(unit);
    const old = session();
    await store.setEnabled(false);
    await store.append(makeUnit(old, 2));
    expect(await store.exportUnits()).toEqual(units);
    expect(await store.status()).toMatchObject({ on: false, count: 2 });
  });

  test('既にオンなら世代を替えない (ほかのタブの記録を捨てないため)', async () => {
    await store.setEnabled(true);
    const before = session();
    await store.setEnabled(true);
    expect(session()).toBe(before);
  });

  test('消した後は、消す前の世代の単位を書かず、記録は続ける', async () => {
    await store.setEnabled(true);
    const old = session();
    await store.append(makeUnit(old, 0));
    await store.clear();
    expect(unitKeys()).toEqual([]);
    await store.append(makeUnit(old, 1));
    expect(unitKeys()).toEqual([]);
    await store.append(makeUnit(session(), 2));
    expect(unitKeys()).toHaveLength(1);
  });

  test('消してもオフにしても、保存履歴とほかの設定は残す', async () => {
    const kept = { [historyKeyFor('creator')]: { creatorId: 'creator' }, fbdlPanelLayout: { position: null } };
    for (const [key, value] of Object.entries(kept)) backing.set(key, value);
    await store.setEnabled(true);
    await store.append(makeUnit(session(), 0));
    await store.clear();
    await store.setEnabled(false);
    expect(Object.fromEntries(backing)).toEqual(kept);
  });

  test('消す途中で止まっても、消す前の世代の単位はもう書かれない', async () => {
    const area = createFakeLocalStorage(backing);
    const failing: HistoryStorageArea = {
      ...area,
      remove: async () => {
        throw new Error('service worker stopped');
      },
    };
    store = new DiagnosticsStore(failing);
    await store.setEnabled(true);
    const old = session();
    await store.append(makeUnit(old, 0));
    await expect(store.clear()).rejects.toThrow('service worker stopped');
    await new DiagnosticsStore(area).append(makeUnit(old, 1));
    expect(unitKeys()).toEqual([diagUnitKey(makeUnit(old, 0))]);
  });

  test('全体の上限を超える前に古い単位を消し、service worker が再起動しても上限を守る', async () => {
    await store.setEnabled(true);
    const bytes = estimateChromeBytes(diagUnitKey(makeUnit(session(), 0)), makeUnit(session(), 0));
    const max = bytes * 3;
    const area = createFakeLocalStorage(backing);
    let peak = 0;
    const measured: HistoryStorageArea = {
      ...area,
      set: async (items) => {
        await area.set(items);
        peak = Math.max(
          peak,
          unitKeys().reduce((sum, key) => sum + chromeBytes(key, backing.get(key)), 0),
        );
      },
    };
    for (let seq = 0; seq < 8; seq++) {
      await new DiagnosticsStore(measured, new StorageQueue(), max).append(makeUnit(session(), seq));
    }
    expect(peak).toBeLessThanOrEqual(max);
    expect(unitKeys()).toEqual([5, 6, 7].map((seq) => diagUnitKey(makeUnit('', seq))));
  });

  test('届いた順によらず、作った時刻の古い単位から消す', async () => {
    await store.setEnabled(true);
    const unit = (at: number) => ({ ...makeUnit(session(), at), at });
    const bytes = estimateChromeBytes(diagUnitKey(unit(1000)), unit(1000));
    for (const restart of [false, true]) {
      for (const key of unitKeys()) backing.delete(key);
      const area = createFakeLocalStorage(backing);
      store = new DiagnosticsStore(area, undefined, bytes * 2);
      await store.append(unit(2000));
      await store.append(unit(1000));
      if (restart) store = new DiagnosticsStore(area, undefined, bytes * 2);
      await store.append(unit(3000));
      expect((await store.exportUnits()).map(({ at }) => at)).toEqual([2000, 3000]);
      // 遅れて届いた単位がいちばん古ければ、それを書かない
      await store.append(unit(1500));
      expect((await store.exportUnits()).map(({ at }) => at)).toEqual([2000, 3000]);
    }
  });

  test('1 単位の上限を超えるものは書かない', async () => {
    await store.setEnabled(true);
    await store.append(makeUnit(session(), 0, DIAG_UNIT_MAX_BYTES / 10));
    expect(unitKeys()).toEqual([]);
  });

  test('待たせておく単位は 8 個までで、古いものから捨てる', async () => {
    await store.setEnabled(true);
    await Promise.all(Array.from({ length: 20 }, (_, seq) => store.append(makeUnit(session(), seq))));
    // 先頭の 1 個は、届いた時点で書き始めている
    const kept = [0, 12, 13, 14, 15, 16, 17, 18, 19];
    expect(unitKeys()).toEqual(kept.map((seq) => diagUnitKey(makeUnit('', seq))));
  });

  test('同意なしに集めていた以前の試行記録だけを消す', async () => {
    const original = (globalThis as { chrome?: unknown }).chrome;
    backing.set('fbdlMediaAttempts', [{ host: 'downloads.fanbox.cc' }]);
    backing.set(historyKeyFor('creator-1'), {});
    // biome-ignore lint/suspicious/noExplicitAny: chrome global mock
    (globalThis as any).chrome = { storage: { local: createFakeLocalStorage(backing) } };
    try {
      await removeLegacyMediaAttempts();
    } finally {
      // biome-ignore lint/suspicious/noExplicitAny: chrome global mock
      (globalThis as any).chrome = original;
    }
    expect([...backing.keys()]).toEqual([historyKeyFor('creator-1')]);
  });

  test('世代やタブの形が違う要求は受け付けない', async () => {
    const unit = makeUnit(crypto.randomUUID(), 0);
    for (const broken of [
      { ...unit, tab: 'x' },
      { ...unit, session: 'x' },
      { ...unit, seq: 1.5 },
      { ...unit, format: 2 },
      null,
    ]) {
      expect((await handleDiagMessage({ type: 'diagAppend', unit: broken }, store)).ok).toBe(false);
    }
    expect((await handleDiagMessage({ type: 'diagSetEnabled' }, store)).ok).toBe(false);
    expect(await handleDiagMessage({ type: 'diagSetEnabled', on: true }, store)).toMatchObject({
      ok: true,
      status: { on: true, count: 0 },
    });
  });
});

describe('保存履歴の優先 (Issue #78)', () => {
  test('履歴の操作が待っている間は、診断ログの操作を始めない', async () => {
    const queue = new StorageQueue();
    const order: string[] = [];
    const job = (name: string) => async () => {
      order.push(name);
      await Promise.resolve();
    };
    await Promise.all([
      queue.run('diagnostics', job('d1')),
      queue.run('diagnostics', job('d2')),
      queue.run('history', job('h1')),
      queue.run('history', job('h2')),
    ]);
    expect(order).toEqual(['d1', 'h1', 'h2', 'd2']);
  });

  test('失敗した操作は呼び出し元へ伝え、後の操作は続ける', async () => {
    const queue = new StorageQueue();
    const failed = queue.run('history', async () => {
      throw new Error('x');
    });
    const thrown = queue.run('diagnostics', () => {
      throw new Error('y');
    });
    const next = queue.run('diagnostics', async () => 1);
    const results = await Promise.allSettled([failed, thrown, next]);
    expect(results).toMatchObject([
      { status: 'rejected', reason: { message: 'x' } },
      { status: 'rejected', reason: { message: 'y' } },
      { status: 'fulfilled', value: 1 },
    ]);
  });

  /** 容量を超える `set` を失敗させる */
  function withQuota(area: ReturnType<typeof createFakeLocalStorage>, backing: Map<string, unknown>, quota: number) {
    return {
      ...area,
      set: async (items: Record<string, unknown>) => {
        const after = Object.entries({ ...Object.fromEntries(backing), ...items });
        const total = after.reduce((sum, [key, value]) => sum + chromeBytes(key, value), 0);
        if (total > quota) throw new Error('QUOTA_BYTES quota exceeded');
        await area.set(items);
      },
    };
  }

  test('容量が足りなければ、診断ログを消して記録も止め、履歴を書く', async () => {
    const backing = new Map<string, unknown>();
    const quota = 20_000;
    const area = createFakeLocalStorage(backing);
    const limited = withQuota(area, backing, quota);
    const queue = new StorageQueue();
    const diagnostics = new DiagnosticsStore(limited, queue);
    const history = new HistoryStore(limited, quota * 0.8, queue, quota, () => diagnostics.forget());
    await diagnostics.setEnabled(true);
    const session = backing.get(DIAG_SESSION_KEY) as string;
    for (let seq = 0; seq < 3; seq++) await diagnostics.append(makeUnit(session, seq, 100));
    expect((await diagnostics.status()).count).toBe(3);

    const update = (title: string) => ({
      creatorId: 'creator-1',
      at: 1,
      catalog: [
        {
          postId: 'p',
          observedAt: 1,
          updatedDatetime: null,
          title,
          publishedDatetime: null,
          complete: true,
          assets: [],
        },
      ],
    });
    await history.apply(update('small'));
    expect((await diagnostics.status()).count).toBe(3);

    await history.apply({
      ...update('x'.repeat(10_000)),
      at: 2,
      catalog: [{ ...update('x'.repeat(10_000)).catalog[0], observedAt: 2 }],
    });
    expect((await history.read('creator-1'))?.catalog[0].title).toHaveLength(10_000);
    expect(await diagnostics.status()).toEqual({ on: false, count: 0, bytes: 0 });
    // 消える前に送られていた単位も書かれない
    await diagnostics.append(makeUnit(session, 9));
    expect([...backing.keys()]).toEqual([historyKeyFor('creator-1')]);
  });

  test('診断ログの大きさで、履歴が余分に捨てられることは無い', async () => {
    const backing = new Map<string, unknown>([
      [
        historyKeyFor('other'),
        { schemaVersion: 2, creatorId: 'other', lastUsedAt: 1, catalog: [], saved: [], scan: null },
      ],
      [`${DIAG_UNIT_PREFIX}${TAB}:0`, makeUnit(crypto.randomUUID(), 0, 1000)],
    ]);
    const history = new HistoryStore(createFakeLocalStorage(backing), 1000);
    await history.apply({ creatorId: 'creator-1', at: 2 });
    expect(await history.read('other')).not.toBeNull();
    expect(backing.has(`${DIAG_UNIT_PREFIX}${TAB}:0`)).toBe(true);
  });
});

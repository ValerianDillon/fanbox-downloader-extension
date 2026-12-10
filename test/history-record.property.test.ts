import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import {
  type CatalogPost,
  type CreatorHistory,
  type CreatorHistoryUpdate,
  compactSavedRecords,
  type HistoryAsset,
  type HistoryAssetKind,
  MAX_SAVED_GENERATIONS,
  mergeCreatorHistory,
  type SavedAsset,
  type SavedGenerationUpdate,
  type SavedPost,
  type SavedResult,
  type ScanRecord,
  savedPostOf,
} from '../src/history-record';

/*
 * `mergeCreatorHistory` の性質を、生成した差分の列に対して確認する。
 *
 * 生成器は衝突しやすさを優先して値の種類を絞る (投稿 2 件、アセット 4 種、revision 2 個と null、
 * 採番規則のバージョン 2 個、投稿ディレクトリ 2 個)。
 * 1 回の差分の保存実績は 1 回の ZIP 書き込みを表し、製品の `buildSavedPosts` と同じく投稿とアセットの
 * `savedAt` に差分の時刻を入れ、アセットの結果は `written` か `failed` にする (`name-only` はマージでしか生じない)。
 * それ以外は製品より広く生成する。製品は観測 (カタログと scan) と保存実績を別の差分で送り、1 回の ZIP の投稿は
 * 採番規則のバージョンと本文の保存を共有し、送るカタログは `complete: true` だが、ここでは 1 つの差分に混ぜ、
 * 投稿ごとに変え、`complete: false` も作る。マージの契約はどの組み合わせにも成り立つはずだからである。
 * archive 名は identity ごとに別の接頭辞を持たせ、凍結名の衝突 (`assertNoArchiveNameCollision` が投げる入力) を作らない。
 * 衝突の検査は例示テスト (`history-record.test.ts`) が受け持つ。
 *
 * ここで確認するのは、到着順、同時刻の扱い、記録の出所、入力を書き換えないことである。
 * 各項目の値は「同じか違うか」が分かる少数の種類に絞り、比べ方の細部 (文字列の正規化、時刻の粒度、
 * archive 名の衝突の鍵) は確認しない。それらは例示テストが受け持つ。
 */

const CREATOR_ID = 'creator-1';
const POST_IDS = ['post-1', 'post-2'] as const;

type Identity = { readonly kind: HistoryAssetKind; readonly assetId?: string };

/** `file:a` と `image:a` を両方置き、kind の違いで別アセットになる経路も通す */
const IDENTITIES: readonly Identity[] = [
  { kind: 'cover' },
  { kind: 'image', assetId: 'a' },
  { kind: 'image', assetId: 'b' },
  { kind: 'file', assetId: 'a' },
];

function identityKey(asset: Identity): string {
  return asset.kind === 'cover' ? 'cover' : `${asset.kind}:${asset.assetId}`;
}

function identityTag(asset: Identity): string {
  return asset.kind === 'cover' ? 'cover' : `${asset.kind}-${asset.assetId}`;
}

type SavedAssetSpec = {
  readonly identity: Identity;
  readonly outcome: 'written' | 'failed';
  readonly nameVariant: number;
};
type SavedPostSpec = {
  readonly postId: string;
  readonly revision: string | null;
  readonly archiveFormatVersion: number;
  readonly directoryVariant: number;
  readonly bodyWritten: boolean;
  readonly assets: readonly SavedAssetSpec[];
};
type CatalogPostSpec = {
  readonly postId: string;
  readonly revision: string | null;
  readonly published: string | null;
  readonly titleVariant: number;
  readonly complete: boolean;
  readonly assets: readonly CatalogAssetSpec[];
};
type CatalogAssetSpec = {
  readonly identity: Identity;
  readonly sizeVariant: number;
  readonly nameVariant: number;
  readonly extensionVariant: number;
};
type ScanSpec = Omit<ScanRecord, 'scannedAt'>;
type UpdateSpec = {
  /** 同じ時刻に終わった別々の ZIP 書き込みを区別するために、ZIP 名を時刻と別に選ぶ */
  readonly zipVariant: number;
  readonly catalog?: readonly CatalogPostSpec[];
  readonly saved?: readonly SavedPostSpec[];
  readonly scan?: ScanSpec;
};

const ALL_REVISIONS: readonly (string | null)[] = ['r1', 'r2', null];

/** 保存実績の世代を作る値の範囲 */
type GenerationRange = {
  readonly revisions: readonly (string | null)[];
  readonly formatVersions: readonly number[];
  readonly directoryVariants: readonly number[];
};
const ALL_GENERATIONS: GenerationRange = {
  revisions: ALL_REVISIONS,
  formatVersions: [1, 2],
  directoryVariants: [0, 1],
};

function savedPostSpecArb(range: GenerationRange): fc.Arbitrary<SavedPostSpec> {
  return fc.record({
    postId: fc.constantFrom(...POST_IDS),
    revision: fc.constantFrom(...range.revisions),
    archiveFormatVersion: fc.constantFrom(...range.formatVersions),
    directoryVariant: fc.constantFrom(...range.directoryVariants),
    bodyWritten: fc.boolean(),
    assets: fc.uniqueArray(
      fc.record({
        identity: fc.constantFrom(...IDENTITIES),
        outcome: fc.constantFrom<'written' | 'failed'>('written', 'failed'),
        nameVariant: fc.constantFrom(0, 1),
      }),
      { selector: (asset) => identityKey(asset.identity), maxLength: IDENTITIES.length },
    ),
  });
}

/**
 * カタログのアセットの範囲。
 *
 * 複数の投稿と保存実績を混ぜた差分の列でも、同時刻で食い違う観測が生じるように、保存実績より値の種類を絞る。
 * kind の違いで別アセットになる組 (`image:a` と `file:a`) は残す。
 * 1 項目だけ違う観測の組は、カタログの試験が専用の生成器で作る
 */
const CATALOG_IDENTITIES: readonly Identity[] = [
  { kind: 'image', assetId: 'a' },
  { kind: 'file', assetId: 'a' },
];

/** カタログの file 系アセットの size。省略と 0 を含める */
const CATALOG_SIZES: readonly (number | undefined)[] = [undefined, 0, 32, 64];

const catalogPostSpecArb: fc.Arbitrary<CatalogPostSpec> = fc.record({
  postId: fc.constantFrom(...POST_IDS),
  revision: fc.constantFrom<string | null>('r1', null),
  published: fc.constantFrom<string | null>('p1', null),
  titleVariant: fc.constant(0),
  complete: fc.boolean(),
  assets: fc.uniqueArray(
    fc.record({
      identity: fc.constantFrom(...CATALOG_IDENTITIES),
      sizeVariant: fc.integer({ min: 0, max: CATALOG_SIZES.length - 1 }),
      nameVariant: fc.constant(0),
      extensionVariant: fc.constant(0),
    }),
    { selector: (asset) => identityKey(asset.identity), maxLength: CATALOG_IDENTITIES.length },
  ),
});

// 製品では、失敗したページの後に打ち切りか件数上限のどちらかが続きうる (打ち切りと件数上限は別の終わり方である)。
// マージの入力としてはどの組も成り立つので、未完走の 3 項目は独立に選ぶ。完走は、全ページを見てどれも起きなかったときだけ。
// 独立に選ぶと完走がまれになり、完走と未完走が同時刻で食い違う入力が減るので、完走を半分の確率で作る
const scanSpecArb: fc.Arbitrary<ScanSpec> = fc.oneof(
  fc.constant<ScanSpec>({ completedFullScan: true, failedPageCount: 0, stoppedReason: null, limited: false }),
  fc
    .record({
      failedPageCount: fc.integer({ min: 0, max: 2 }),
      stoppedReason: fc.constantFrom<string | null>(null, 'rate-limit-exhausted', 'transport-exhausted'),
      limited: fc.boolean(),
    })
    .map((scan) => ({ ...scan, completedFullScan: false })),
);

function updateSpecArb(range: GenerationRange): fc.Arbitrary<UpdateSpec> {
  return fc.record(
    {
      zipVariant: fc.constantFrom(0, 1),
      catalog: fc.uniqueArray(catalogPostSpecArb, { selector: (post) => post.postId, maxLength: POST_IDS.length }),
      saved: fc.uniqueArray(savedPostSpecArb(range), {
        selector: (post) => post.postId,
        maxLength: POST_IDS.length,
      }),
      scan: scanSpecArb,
    },
    { requiredKeys: ['zipVariant'] },
  );
}

function buildSavedPost(spec: SavedPostSpec, at: number, zipName: string): SavedGenerationUpdate {
  return {
    postId: spec.postId,
    archiveDirectory: `${spec.postId}-dir${spec.directoryVariant}`,
    revision: spec.revision,
    archiveFormatVersion: spec.archiveFormatVersion,
    savedAt: at,
    bodyWritten: spec.bodyWritten,
    assets: spec.assets.map(
      (asset): SavedResult => ({
        ...asset.identity,
        archiveName: `${identityTag(asset.identity)}-${asset.nameVariant}.png`,
        outcome: asset.outcome,
        zipName,
        savedAt: at,
      }),
    ),
  };
}

function buildCatalogPost(spec: CatalogPostSpec, at: number): CatalogPost {
  return {
    postId: spec.postId,
    observedAt: at,
    updatedDatetime: spec.revision,
    title: `${spec.postId} title ${spec.titleVariant}`,
    publishedDatetime: spec.published,
    complete: spec.complete,
    assets: spec.assets.map(({ identity, sizeVariant, nameVariant, extensionVariant }): HistoryAsset => {
      // 元名は identity と無関係にする。製品は投稿の全ての画像に投稿の題名を元名として付ける
      const asset: HistoryAsset = {
        ...identity,
        originalName: `name-${nameVariant}`,
        extension: ['png', 'jpg'][extensionVariant],
      };
      // size は file 系のアセットにしか無く、取れないときは省かれ、0 のこともある
      const size = CATALOG_SIZES[sizeVariant];
      return identity.kind === 'file' && size !== undefined ? { ...asset, size } : asset;
    }),
  };
}

function buildUpdate(spec: UpdateSpec, at: number): CreatorHistoryUpdate {
  // ZIP 名は利用者が選ぶので、別の時刻の書き込みが同じ名前を使うことがある
  const zipName = `zip-${spec.zipVariant}.zip`;
  return {
    creatorId: CREATOR_ID,
    at,
    ...(spec.catalog === undefined ? {} : { catalog: spec.catalog.map((post) => buildCatalogPost(post, at)) }),
    ...(spec.saved === undefined ? {} : { saved: spec.saved.map((post) => buildSavedPost(post, at, zipName)) }),
    ...(spec.scan === undefined ? {} : { scan: { ...spec.scan, scannedAt: at } }),
  };
}

type UpdateSequence = {
  /** 時刻を付けた差分を、生成した順に並べたもの */
  readonly updates: readonly CreatorHistoryUpdate[];
  /** 同じ差分を別の到着順に並べたもの */
  readonly reordered: readonly CreatorHistoryUpdate[];
};

/**
 * 1 つの列の差分の数の上限 (長い列)。
 *
 * 投稿 2 件に差分を振り分けるので、1 件の投稿に `MAX_SAVED_GENERATIONS` を超える世代が届く入力も作れる。
 * 上限で世代を捨てる経路と、名前の退避を通すためである。
 */
const LONG_SEQUENCE = 8;

/**
 * 差分の列と、その到着順の入れ替えを生成する。
 *
 * `distinctTimes` が true なら差分ごとに時刻を変える。同時刻の食い違う観測は、カタログの内容と scan の中身が
 * 先に届いた方に依存するので、それらの到着順を比べるテストだけ時刻の重なりを除く。
 * false なら時刻を狭い範囲から選び、同時刻の衝突も作る。
 * 到着順は差分ごとの乱数の鍵で並べ替えて作る。
 */
function updateSequenceArb(options: {
  readonly distinctTimes: boolean;
  readonly generations: GenerationRange;
  readonly maxLength?: number;
}): fc.Arbitrary<UpdateSequence> {
  const maxLength = options.maxLength ?? 5;
  const entryArb = fc.record({
    spec: updateSpecArb(options.generations),
    at: options.distinctTimes ? fc.integer({ min: 1, max: 50 }) : fc.integer({ min: 1, max: 4 }),
    arrival: fc.nat(),
  });
  const entriesArb = options.distinctTimes
    ? fc.uniqueArray(entryArb, { selector: (entry) => entry.at, minLength: 1, maxLength })
    : fc.array(entryArb, { minLength: 1, maxLength });
  return entriesArb.map((entries) => {
    const updates = entries.map((entry) => buildUpdate(entry.spec, entry.at));
    const reordered = entries
      .map((entry, index) => ({ arrival: entry.arrival, update: updates[index] }))
      .sort((a, b) => a.arrival - b.arrival)
      .map((entry) => entry.update);
    return { updates, reordered };
  });
}

/**
 * 性質ごとの試行回数。
 *
 * 既定の 100 回では、同じ世代の同じアセットに同時刻の食い違う結果が届く入力のような、
 * 条件の重なる入力がほとんど生成されない。1 回の試行は数十マイクロ秒なので、回数を上げても所要は小さい。
 * 環境変数 `FBDL_PBT_RUNS` で上書きできる (多い試行回数で走らせる手順は `.claude/rules/testing.md`)。
 */
const PROPERTY_RUNS = propertyRunsFromEnv(process.env.FBDL_PBT_RUNS, 1000);

function propertyRunsFromEnv(value: string | undefined, fallback: number): number {
  // 空の値は既定に戻さない。空の置換で上書きが消えたまま既定の回数で通るのを避ける
  if (value === undefined) return fallback;
  const runs = Number(value);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`FBDL_PBT_RUNS は 1 以上の整数です: ${value}`);
  return runs;
}

/**
 * 値を深く凍結する。
 *
 * マージは渡された履歴と差分を書き換えてはならない (書き換えると、呼び出し側が持つ前の履歴や再送する差分が変わる)。
 * 凍結した値への書き込みは strict mode で例外になるので、全ての性質のテストがこの約束も確認する
 */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function applyAll(updates: readonly CreatorHistoryUpdate[]): CreatorHistory | null {
  return updates.reduce<CreatorHistory | null>(
    (history, update) => mergeCreatorHistory(deepFreeze(history), deepFreeze(update)),
    null,
  );
}

function generationKey(post: SavedPost | SavedGenerationUpdate): string {
  return JSON.stringify([post.revision, post.archiveFormatVersion, post.archiveDirectory]);
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byPostId<T extends { readonly postId: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => compareKeys(a.postId, b.postId));
}

function byIdentity<T extends Identity>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => compareKeys(identityKey(a), identityKey(b)));
}

/** 履歴の全ての投稿の、残る世代の保存実績 */
function savedPosts(history: CreatorHistory | null): SavedPost[] {
  return (history?.saved ?? []).map(savedPostOf);
}

function savedPostFor(history: CreatorHistory | null, postId: string): SavedPost | undefined {
  return savedPosts(history).find((post) => post.postId === postId);
}

/** 差分の列から、ある投稿の保存実績だけを集める */
function savedInputs(updates: readonly CreatorHistoryUpdate[], postId: string): SavedGenerationUpdate[] {
  return updates.flatMap((update) => (update.saved ?? []).filter((post) => post.postId === postId));
}

/** 残った投稿と同じ世代の保存実績を、差分の列から集める */
function sameGenerationInputs(updates: readonly CreatorHistoryUpdate[], post: SavedPost): SavedGenerationUpdate[] {
  return savedInputs(updates, post.postId).filter((input) => generationKey(input) === generationKey(post));
}

/** 差分の列の中の、ある投稿の世代の数 */
function generationCount(updates: readonly CreatorHistoryUpdate[], postId: string): number {
  return new Set(savedInputs(updates, postId).map(generationKey)).size;
}

const OUTCOME_RANK = { failed: 0, written: 1, 'name-only': 2 } as const;

/**
 * 同じアセットの 2 つの記録のうち、残す方を返す。
 * 保存時刻の新しい方、同時刻なら failed、written、name-only の順、それも同じなら archive 名、ZIP 名の小さい方
 */
function firstInRecordOrder<T extends SavedAsset>(a: T, b: T): T {
  const keyOf = (record: T) =>
    [-record.savedAt, OUTCOME_RANK[record.outcome], record.archiveName, record.zipName] as const;
  const [ka, kb] = [keyOf(a), keyOf(b)];
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return ka[i] < kb[i] ? a : b;
  }
  return a;
}

/**
 * 差分の集合から決まる残る世代の鍵と保存時刻。
 *
 * 世代ごとに保存時刻の最大値を求め、revision の分かっている世代、保存時刻、採番規則のバージョン、revision、
 * 投稿ディレクトリの順に大きい世代を選ぶ
 */
function expectedWinner(inputs: readonly SavedGenerationUpdate[]): { key: string; savedAt: number } {
  const generations = new Map<string, SavedGenerationUpdate>();
  for (const input of inputs) {
    const key = generationKey(input);
    const current = generations.get(key);
    if (current === undefined || input.savedAt > current.savedAt) generations.set(key, input);
  }
  const sortKey = (post: SavedGenerationUpdate) =>
    [
      post.revision === null ? 0 : 1,
      post.savedAt,
      post.archiveFormatVersion,
      post.revision ?? '',
      post.archiveDirectory,
    ] as const;
  const winner = [...generations.values()].reduce((best, post) => {
    const [kb, kp] = [sortKey(best), sortKey(post)];
    for (let i = 0; i < kb.length; i++) {
      if (kb[i] !== kp[i]) return kp[i] > kb[i] ? post : best;
    }
    return best;
  });
  return { key: generationKey(winner), savedAt: winner.savedAt };
}

describe('履歴のマージの性質', () => {
  test('同じ差分を二度適用しても一度の結果と同じになる (service worker が応答前に止まって再送されても履歴が揺れないため)。', () => {
    fc.assert(
      fc.property(updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS }), ({ updates }) => {
        const history = applyAll(updates.slice(0, -1));
        const last = updates[updates.length - 1];
        const once = deepFreeze(mergeCreatorHistory(history, deepFreeze(last)));
        expect(mergeCreatorHistory(once, last)).toEqual(once);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('投稿ごとの世代の数が上限以下なら、到着順を入れ替えても投稿ごとの保存実績の記録は同じになる (遅れて届いた差分で保存実績を変えないため)。', () => {
    // 時刻の重なり、revision が null の実績、採番規則のバージョンの違う世代も含めて生成する。
    // 上限を超える投稿は、上限で捨てた世代に後から差分が届くと結果が変わりうる (その経路は例示の試験で固定している)
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ updates, reordered }) => {
          const within: readonly string[] = POST_IDS.filter(
            (postId) => generationCount(updates, postId) <= MAX_SAVED_GENERATIONS,
          );
          const records = (history: CreatorHistory | null) =>
            byPostId(history?.saved ?? []).filter((record) => within.includes(record.postId));
          const expected = records(applyAll(updates));
          // 比べる記録が空のまま通らないよう、差分のある投稿の記録がそろっていることを先に確かめる
          expect(expected.map((record) => record.postId)).toEqual(
            within.filter((postId) => savedInputs(updates, postId).length > 0),
          );
          expect(records(applyAll(reordered))).toEqual(expected);
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('時刻の違う差分は、到着順を入れ替えてもカタログ、scan、履歴の lastUsedAt が変わらない (遅れて届いた観測で記録を巻き戻さないため)。', () => {
    // 同時刻の食い違う観測は、カタログの内容と scan の中身が先に届いた方に依存する (complete と完走は偽に倒すので、
    // 省略や削除の判定には使われない)。その扱いはこの性質ではなく下のカタログと scan の性質が確認する
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: true, generations: ALL_GENERATIONS }),
        ({ updates, reordered }) => {
          const view = (history: CreatorHistory | null) =>
            history === null
              ? null
              : {
                  lastUsedAt: history.lastUsedAt,
                  scan: history.scan,
                  catalog: byPostId(history.catalog).map((post) => ({ ...post, assets: byIdentity(post.assets) })),
                };
          expect(view(applyAll(reordered))).toEqual(view(applyAll(updates)));
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('残る世代は、revision の分かっている世代を優先し、次に保存時刻の新しい世代で、同時刻なら採番規則のバージョン、revision、投稿ディレクトリの大きい世代である (到着順ではなく記録の内容で決めるため)。', () => {
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ reordered }) => {
          const history = applyAll(reordered);
          for (const postId of POST_IDS) {
            const inputs = savedInputs(reordered, postId);
            const actual = savedPostFor(history, postId);
            if (inputs.length === 0) {
              expect(actual).toBeUndefined();
              continue;
            }
            const expected = expectedWinner(inputs);
            expect({ postId, winner: actual === undefined ? null : [generationKey(actual), actual.savedAt] }).toEqual({
              postId,
              winner: [expected.key, expected.savedAt],
            });
          }
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('世代の数が上限以下の投稿では、残る世代の各アセットはその世代の差分の記録のうち最も新しい結果 (同時刻なら failed) を残し、どれかの差分が本文を書けたと報告すれば bodyWritten が残る (最新の試行の失敗を古い保存済みで隠さず、書けた結果も落とさないため)。', () => {
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ reordered }) => {
          const history = applyAll(reordered);
          for (const postId of POST_IDS) {
            if (generationCount(reordered, postId) > MAX_SAVED_GENERATIONS) continue;
            const actual = savedPostFor(history, postId);
            // 差分のある投稿の記録が消えていれば、検査を飛ばさずに失敗させる
            expect({ postId, present: actual !== undefined }).toEqual({
              postId,
              present: savedInputs(reordered, postId).length > 0,
            });
            if (actual === undefined) continue;
            const winnerInputs = savedInputs(reordered, postId).filter(
              (input) => generationKey(input) === generationKey(actual),
            );
            const results = new Map<string, SavedAsset>();
            for (const record of winnerInputs.flatMap((input) => input.assets)) {
              const current = results.get(identityKey(record));
              results.set(identityKey(record), current === undefined ? record : firstInRecordOrder(current, record));
            }
            expect({
              postId,
              bodyWritten: actual.bodyWritten,
              results: byIdentity(actual.assets.filter((asset) => asset.outcome !== 'name-only')),
            }).toEqual({
              postId,
              bodyWritten: winnerInputs.some((input) => input.bodyWritten),
              results: byIdentity([...results.values()]),
            });
          }
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('残る世代が結果を持たないアセットは、同じ採番規則のバージョンの全ての差分の記録のうち最も新しい名前を name-only で残し、そのバージョンで名前を割り当てたアセットは記録から消えない (一度割り当てた名前を世代をまたいで保ち、前の規則の名前を混ぜないため)。', () => {
    // 上限で世代を捨てても名前は退避するので、この性質は上限を超える投稿でも成り立つ
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ reordered }) => {
          const history = applyAll(reordered);
          for (const postId of POST_IDS) {
            const actual = savedPostFor(history, postId);
            expect({ postId, present: actual !== undefined }).toEqual({
              postId,
              present: savedInputs(reordered, postId).length > 0,
            });
            if (actual === undefined) continue;
            const sameVersion = savedInputs(reordered, postId)
              .filter((input) => input.archiveFormatVersion === actual.archiveFormatVersion)
              .flatMap((input) => input.assets);
            expect({ postId, identities: byIdentity(actual.assets).map(identityKey) }).toEqual({
              postId,
              identities: [...new Set(byIdentity(sameVersion).map(identityKey))],
            });
            for (const asset of actual.assets) {
              if (asset.outcome !== 'name-only') continue;
              const newest = sameVersion
                .filter((record) => identityKey(record) === identityKey(asset))
                .reduce(firstInRecordOrder);
              expect({ postId, asset }).toEqual({ postId, asset: { ...newest, outcome: 'name-only' } });
            }
          }
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('written と bodyWritten は、残った世代の差分が書けたと報告したものにだけ付く (保存していないものを保存済みとして省略しないため)。', () => {
    // 上限で捨てた世代に後から差分が届いても、残る結果は残った世代の差分が報告したものに限られる
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ reordered }) => {
          const history = applyAll(reordered);
          for (const post of savedPosts(history)) {
            const inputs = sameGenerationInputs(reordered, post);
            for (const asset of post.assets) {
              if (asset.outcome !== 'written') continue;
              // zipName と savedAt まで一致を求める。別の ZIP で書けた事実を、この ZIP で書けたと主張しないため
              const reported = inputs.some((input) =>
                input.assets.some(
                  (candidate) =>
                    identityKey(candidate) === identityKey(asset) &&
                    candidate.outcome === 'written' &&
                    candidate.archiveName === asset.archiveName &&
                    candidate.zipName === asset.zipName &&
                    candidate.savedAt === asset.savedAt,
                ),
              );
              expect({ postId: post.postId, asset, reported }).toEqual({ postId: post.postId, asset, reported: true });
            }
            if (post.bodyWritten) {
              const reported = inputs.some((input) => input.bodyWritten);
              expect({ postId: post.postId, reported }).toEqual({ postId: post.postId, reported: true });
            }
          }
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('残ったアセットの名前は、残った投稿と同じ採番規則のバージョンの差分が割り当てたものに限る (前の規則で決めた名前を新しい規則の凍結名に混ぜないため)。', () => {
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ reordered }) => {
          const history = applyAll(reordered);
          for (const post of savedPosts(history)) {
            const inputs = savedInputs(reordered, post.postId).filter(
              (input) => input.archiveFormatVersion === post.archiveFormatVersion,
            );
            for (const asset of post.assets) {
              const assigned = inputs.some((input) =>
                input.assets.some(
                  (candidate) =>
                    identityKey(candidate) === identityKey(asset) &&
                    candidate.archiveName === asset.archiveName &&
                    candidate.zipName === asset.zipName &&
                    candidate.savedAt === asset.savedAt,
                ),
              );
              expect({ postId: post.postId, asset, assigned }).toEqual({ postId: post.postId, asset, assigned: true });
            }
          }
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('保存実績の記録を縮めても、導いた保存実績は変わらない (容量の予算を超えた creator の記録を縮めても差分判定と凍結名を変えないため)。', () => {
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ reordered }) => {
          const history = applyAll(reordered);
          if (history === null) throw new Error('差分を適用していません');
          const compacted = compactSavedRecords(history);
          expect(compacted.saved.every((record) => record.generations.length === 1)).toBe(true);
          expect(savedPosts(compacted)).toEqual(savedPosts(history));
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('投稿ごとの世代の記録は上限を超えない (記録が世代の数だけ増え続けないため)。', () => {
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS, maxLength: LONG_SEQUENCE }),
        ({ reordered }) => {
          for (const record of applyAll(reordered)?.saved ?? []) {
            expect(record.generations.length).toBeLessThanOrEqual(MAX_SAVED_GENERATIONS);
          }
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('カタログは最も新しい観測を残し、同時刻の観測が食い違えば complete を真にしない (古い観測や曖昧な観測で post.info の省略を成立させないため)。', () => {
    // 投稿 1 件に、時刻 1 か 2 の観測を 1〜4 件作る。各観測は共通の基準から 1 項目だけを変えるか、変えずに作り、
    // 同時刻で 1 項目だけ違う観測の組を多く生成する。変える項目は製品の観測で変わりうるもの
    // (updatedDatetime、題名、公開日時、カバーと画像の有無、画像の ID、添付の元名、拡張子、size) と、アセットの並びである。
    // 元名は全てのアセットで同じにして、画像の ID だけが違う観測と、画像 a が同じ ID の添付 a に変わった
    // (kind だけが違う) 観測を作る。そのため常に置く添付は ID を c にする。
    // 値は「違うかどうか」が分かる 2 種類か 4 種類に絞る。文字列の正規化や時刻の粒度のような比べ方の細部は、
    // この性質ではなく例示のテストが受け持つ
    const CHANGES = [
      'none',
      'revision',
      'title',
      'published',
      'cover',
      'image',
      'imageId',
      'name',
      'extension',
      'size',
      'order',
      'empty',
      'kind',
    ] as const;
    const imageA: Identity = { kind: 'image', assetId: 'a' };
    const imageB: Identity = { kind: 'image', assetId: 'b' };
    const fileA: Identity = { kind: 'file', assetId: 'a' };
    const fileC: Identity = { kind: 'file', assetId: 'c' };
    const observationsArb = fc.record({
      base: fc.record({
        revision: fc.constantFrom<string | null>('r1', null),
        published: fc.constantFrom<string | null>('p1', null),
        withCover: fc.boolean(),
        withImage: fc.boolean(),
        sizeVariant: fc.integer({ min: 0, max: CATALOG_SIZES.length - 1 }),
      }),
      observations: fc.array(
        fc.record({
          change: fc.constantFrom(...CHANGES),
          sizeShift: fc.integer({ min: 1, max: CATALOG_SIZES.length - 1 }),
          complete: fc.boolean(),
          // 製品はカタログと scan を同じ差分で送り、ページの取得に失敗した scan でも、取れた投稿は complete で送る
          scan: fc.option(scanSpecArb, { nil: undefined }),
          at: fc.integer({ min: 1, max: 2 }),
        }),
        { minLength: 1, maxLength: 4 },
      ),
    });
    fc.assert(
      fc.property(observationsArb, ({ base, observations }) => {
        const updates = observations.map(({ change, sizeShift, complete, scan, at }) => {
          const unchanged = { sizeVariant: 0, nameVariant: 0, extensionVariant: 0 };
          const withCover = change === 'cover' ? !base.withCover : base.withCover;
          const withImage = change === 'image' ? !base.withImage : base.withImage;
          const spec: CatalogPostSpec = {
            postId: 'post-1',
            revision: change === 'revision' ? (base.revision === null ? 'r1' : null) : base.revision,
            published: change === 'published' ? (base.published === null ? 'p1' : null) : base.published,
            titleVariant: change === 'title' ? 1 : 0,
            complete,
            assets: [
              ...(withCover ? [{ identity: IDENTITIES[0], ...unchanged }] : []),
              ...(withImage
                ? [{ identity: change === 'imageId' ? imageB : change === 'kind' ? fileA : imageA, ...unchanged }]
                : []),
              {
                identity: fileC,
                sizeVariant:
                  change === 'size' ? (base.sizeVariant + sizeShift) % CATALOG_SIZES.length : base.sizeVariant,
                nameVariant: change === 'name' ? 1 : 0,
                extensionVariant: change === 'extension' ? 1 : 0,
              },
            ],
          };
          // 並びだけが違う観測は食い違いではない (内容の比較はアセットを identity 順に並べ替えてから行う)。
          // アセットを 1 つも持たない観測も、最も新しければそのまま残る
          const ordered =
            change === 'order'
              ? { ...spec, assets: [...spec.assets].reverse() }
              : change === 'empty'
                ? { ...spec, assets: [] }
                : spec;
          return buildUpdate({ zipVariant: 0, catalog: [ordered], ...(scan === undefined ? {} : { scan }) }, at);
        });
        // マージが差分を書き換えても期待値が一緒に変わらないよう、マージの前に複製しておく
        const inputs = structuredClone(updates.flatMap((update) => update.catalog ?? []));
        const actual = applyAll(updates)?.catalog.find((post) => post.postId === 'post-1');
        const newestAt = Math.max(...inputs.map((post) => post.observedAt));
        const newest = inputs.filter((post) => post.observedAt === newestAt);
        expect(actual?.observedAt).toBe(newestAt);
        // 残った内容は最も新しい観測のどれかと同じで、complete はそれらが全て complete で内容が揃うときだけ、かつそのときは必ず真。
        // 内容には公開日時とアセットの size も含める (どちらかだけが違う観測も食い違いである)
        // キーの並びに左右されないよう、構造として比べる
        const content = (post: CatalogPost) => ({
          updatedDatetime: post.updatedDatetime,
          title: post.title,
          publishedDatetime: post.publishedDatetime,
          assets: byIdentity(post.assets),
        });
        const sameContent = (a: CatalogPost, b: CatalogPost) => Bun.deepEquals(content(a), content(b));
        expect(actual !== undefined && newest.some((post) => sameContent(post, actual))).toBe(true);
        const agreed = newest.every((post) => post.complete && sameContent(post, newest[0]));
        expect(actual?.complete).toBe(agreed);
      }),
      // 1 回の試行が軽く、特定の 1 項目だけが違い両方 complete の組は 1,000 回では毎回は生成されないので、回数を増やす
      { numRuns: PROPERTY_RUNS * 10 },
    );
  });

  test('scan は最も新しい観測を残し、同時刻の観測が食い違えば完走を真にしない (古い観測や曖昧な観測で削除の判定を成立させないため)。', () => {
    fc.assert(
      fc.property(updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS }), ({ reordered }) => {
        const history = applyAll(reordered);
        const scans = reordered.flatMap((update) => (update.scan === undefined ? [] : [update.scan]));
        if (scans.length === 0) {
          expect(history?.scan ?? null).toBeNull();
          return;
        }
        const newestAt = Math.max(...scans.map((scan) => scan.scannedAt));
        const newest = scans.filter((scan) => scan.scannedAt === newestAt);
        const scan = history?.scan ?? null;
        expect(scan).not.toBeNull();
        if (scan === null) return;
        expect(newest).toContainEqual(scan);
        expect(scan.completedFullScan).toBe(newest.every((candidate) => candidate.completedFullScan));
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });
});

/*
 * 同じ投稿に複数の世代の実績があっても、到着順によらず同じ保存実績になることを、例で固定する。
 *
 * 投稿ごとに 1 世代の実績しか持たないマージでは、勝つ世代が決まるたびに負けた世代の結果が捨てられ、
 * どの記録がどの順で出会うかで次のことが起きていた。
 * - 残る世代自身の記録が別の世代に一度負け、`name-only` に落ちるか消える (1 番目と 6 番目の例)
 * - 負けた世代の名前が、勝った世代に同じアセットの結果があるために捨てられる (2 番目と 4 番目の例)
 * - 負けた世代から引き継いだ `name-only` が、その世代自身の `written` と名前を上書きする (2 番目と 3 番目の例)
 * - バージョンの違う世代に一度負けた世代の名前が、残る世代に引き継がれずに消える (5 番目の例)
 * 世代ごとに記録を持ち、残る世代をそこから導くので、全ての到着順で同じ値になる。
 */
describe('同じ投稿の複数の世代の実績は到着順によらない', () => {
  /** 全ての到着順に並べた差分の列 */
  function permutations<T>(items: readonly T[]): T[][] {
    if (items.length <= 1) return [[...items]];
    return items.flatMap((item, index) =>
      permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
    );
  }

  /** 全ての到着順の結果を集め、重複を除いて返す。到着順によらなければ 1 種類になる */
  function resultsOfAllOrders<T>(updates: readonly CreatorHistoryUpdate[], pick: (post: SavedPost) => T): T[] {
    const orders = permutations(updates);
    const results = orders.map((order) => {
      const post = savedPostFor(applyAll(order), 'post-1');
      if (post === undefined) throw new Error('差分を適用したのに保存実績がありません');
      return pick(post);
    });
    // 全ての到着順 (差分の数の階乗通りの異なる並び) を適用したことを確かめる。一部の並びしか作らない
    // 不具合があると、到着順に依存する入力でも結果が 1 種類に見える
    const factorial = updates.reduce((product, _, index) => product * (index + 1), 1);
    const distinctOrders = new Set(orders.map((order) => order.map((update) => updates.indexOf(update)).join(',')));
    expect(distinctOrders.size).toBe(factorial);
    return [...new Map(results.map((result) => [JSON.stringify(result), result])).values()];
  }

  function savedUpdate(
    at: number,
    post: Omit<SavedGenerationUpdate, 'postId' | 'savedAt' | 'assets'>,
    assetIds: string[],
  ) {
    return {
      creatorId: CREATOR_ID,
      at,
      saved: [
        {
          ...post,
          postId: 'post-1',
          savedAt: at,
          assets: assetIds.map(
            (assetId): SavedResult => ({
              kind: 'image',
              assetId,
              archiveName: `${assetId}.png`,
              outcome: 'written',
              zipName: `zip-${at}.zip`,
              savedAt: at,
            }),
          ),
        },
      ],
    } satisfies CreatorHistoryUpdate;
  }

  /** 差分の全アセットの archive 名を差し替える */
  function named(update: CreatorHistoryUpdate, archiveName: string): CreatorHistoryUpdate {
    return {
      ...update,
      saved: update.saved?.map((post) => ({
        ...post,
        assets: post.assets.map((asset) => ({ ...asset, archiveName })),
      })),
    };
  }

  /** 差分の全アセットを書き込みに失敗したことにする */
  function failed(update: CreatorHistoryUpdate): CreatorHistoryUpdate {
    return {
      ...update,
      saved: update.saved?.map((post) => ({
        ...post,
        assets: post.assets.map((asset) => ({ ...asset, outcome: 'failed' as const })),
      })),
    };
  }

  function outcomeOfX(post: SavedPost) {
    const x = post.assets.find((asset) => asset.assetId === 'x');
    return { revision: post.revision, x: x === undefined ? null : [x.archiveName, x.outcome, x.zipName] };
  }

  test('同じ世代の実績の間の時刻に別世代の実績があっても、その世代で書けた結果と本文は残る。', () => {
    // A と C は同じ世代 r1 で、その間の時刻に別世代 r2 の B がある。残る世代は最も新しい C の r1 で、
    // r1 の記録は A と C のマージなので、A が書いた x と本文が残る
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1 };
    const updates = [
      savedUpdate(100, { ...generation, revision: 'r1', bodyWritten: true }, ['x']),
      savedUpdate(200, { ...generation, revision: 'r2', bodyWritten: false }, ['y']),
      savedUpdate(300, { ...generation, revision: 'r1', bodyWritten: false }, ['z']),
    ];

    const results = resultsOfAllOrders(updates, (post) => ({
      revision: post.revision,
      x: post.assets.find((asset) => asset.assetId === 'x')?.outcome,
      bodyWritten: post.bodyWritten,
    }));

    expect(results).toEqual([{ revision: 'r1', x: 'written', bodyWritten: true }]);
  });

  test('同じ世代の実績の間の時刻に別世代が別の名前を割り当てても、残る世代の written とその名前は残る。', () => {
    // r1 の記録が x の結果 (A) を持つので、B が r2 で割り当てた名前で上書きしない
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, bodyWritten: true };
    const updates = [
      named(savedUpdate(100, { ...generation, revision: 'r1' }, ['x']), 'x-r1.png'),
      named(savedUpdate(200, { ...generation, revision: 'r2' }, ['x']), 'x-r2.png'),
      savedUpdate(300, { ...generation, revision: 'r1' }, []),
    ];

    const results = resultsOfAllOrders(updates, outcomeOfX);

    expect(results).toEqual([{ revision: 'r1', x: ['x-r1.png', 'written', 'zip-100.zip'] }]);
  });

  test('revision が null のより新しい実績の名前は、残る世代の最新の written を上書きしない。', () => {
    // 残る世代は revision の分かっている r1 で、その最新の実績 C が x を書いている。
    // B は C より新しいが revision が null なので負け、r1 が x の結果を持つので B の名前は使わない
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, bodyWritten: true };
    const updates = [
      savedUpdate(100, { ...generation, revision: 'r1' }, []),
      named(savedUpdate(300, { ...generation, revision: null }, ['x']), 'x-unknown.png'),
      named(savedUpdate(200, { ...generation, revision: 'r1' }, ['x']), 'x-r1.png'),
    ];

    const results = resultsOfAllOrders(updates, outcomeOfX);

    expect(results).toEqual([{ revision: 'r1', x: ['x-r1.png', 'written', 'zip-200.zip'] }]);
  });

  test('残る世代が持たないアセットには、別の世代が割り当てた名前のうち最も新しいものを残す。', () => {
    // 残る世代は最も新しい C の r1 で、C は x を持たない。x の名前は A (null、時刻 200) と B (r2、時刻 100) が
    // 割り当てている。revision の分かっている B が A に勝つかどうかによらず、新しい A の名前を残す
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, bodyWritten: true };
    const updates = [
      named(savedUpdate(200, { ...generation, revision: null }, ['x']), 'x-unknown.png'),
      named(savedUpdate(100, { ...generation, revision: 'r2' }, ['x']), 'x-r2.png'),
      savedUpdate(300, { ...generation, revision: 'r1' }, []),
    ];

    const results = resultsOfAllOrders(updates, outcomeOfX);

    expect(results).toEqual([{ revision: 'r1', x: ['x-unknown.png', 'name-only', 'zip-200.zip'] }]);
  });

  test('採番規則のバージョンが違う世代を間に挟んでも、同じバージョンの古い世代の名前は残る。', () => {
    // A と C はバージョン 2 の別々の世代で、その間の時刻にバージョン 1 の B がある。残る世代は最も新しい C で、
    // C は x を持たないので、同じバージョンの A の名前を引き継ぐ。バージョン 1 の B の名前は使わない
    const updates = [
      savedUpdate(100, { archiveDirectory: 'post-1-dir', archiveFormatVersion: 2, revision: 'r1', bodyWritten: true }, [
        'x',
      ]),
      named(
        savedUpdate(
          200,
          { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, revision: 'r1', bodyWritten: true },
          ['x'],
        ),
        'x-v1.png',
      ),
      savedUpdate(300, { archiveDirectory: 'post-1-dir', archiveFormatVersion: 2, revision: 'r2', bodyWritten: true }, [
        'z',
      ]),
    ];

    const results = resultsOfAllOrders(updates, outcomeOfX);

    expect(results).toEqual([{ revision: 'r2', x: ['x.png', 'name-only', 'zip-100.zip'] }]);
  });

  test('世代が入れ替わっても、残る世代の最新の failed は古い written に隠されない (採番規則のバージョンが時刻の途中で戻る入力)。', () => {
    // A、B、D は同じ世代 (バージョン 2) で、B (時刻 200) は A (時刻 100) が書いた x の再試行に失敗している。
    // B と D の間の時刻にバージョン 1 の C がある。残る世代は D の世代で、x の最も新しい結果は B の failed である
    const generation = { archiveDirectory: 'post-1-dir', revision: 'r1', bodyWritten: true };
    const updates = [
      savedUpdate(100, { ...generation, archiveFormatVersion: 2 }, ['x']),
      failed(savedUpdate(200, { ...generation, archiveFormatVersion: 2 }, ['x'])),
      savedUpdate(300, { ...generation, archiveFormatVersion: 1 }, []),
      savedUpdate(400, { ...generation, archiveFormatVersion: 2 }, []),
    ];

    const results = resultsOfAllOrders(updates, outcomeOfX);

    expect(results).toEqual([{ revision: 'r1', x: ['x.png', 'failed', 'zip-200.zip'] }]);
  });

  test('世代が入れ替わっても、残る世代の最新の failed は古い written に隠されない (採番規則のバージョンが変わらない入力)。', () => {
    // 前の試験の C を同じバージョンの別の revision にし、C と同じ世代で x を書いた時刻 50 の実績 E を加える。
    // 残る世代は A、B、D の世代 (r1) で、x の最も新しい結果は B の failed である
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, bodyWritten: true };
    const updates = [
      savedUpdate(50, { ...generation, revision: 'r2' }, ['x']),
      savedUpdate(100, { ...generation, revision: 'r1' }, ['x']),
      failed(savedUpdate(200, { ...generation, revision: 'r1' }, ['x'])),
      savedUpdate(300, { ...generation, revision: 'r2' }, []),
      savedUpdate(400, { ...generation, revision: 'r1' }, []),
    ];

    const results = resultsOfAllOrders(updates, outcomeOfX);

    expect(results).toEqual([{ revision: 'r1', x: ['x.png', 'failed', 'zip-200.zip'] }]);
  });
});

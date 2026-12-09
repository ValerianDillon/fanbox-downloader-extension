import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import {
  type CatalogPost,
  type CreatorHistory,
  type CreatorHistoryUpdate,
  type HistoryAsset,
  type HistoryAssetKind,
  mergeCreatorHistory,
  type SavedAsset,
  type SavedPost,
  type ScanRecord,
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

/** 保存実績の世代を作る値の範囲。性質によっては、既知の挙動が起きる値を除いて生成する */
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
const SINGLE_FORMAT_VERSION: GenerationRange = { ...ALL_GENERATIONS, formatVersions: [1] };
/** 投稿ごとに世代が 1 つしかなく、世代の入れ替わりが起きない範囲 */
const SINGLE_GENERATION: GenerationRange = { revisions: ['r1'], formatVersions: [1], directoryVariants: [0] };
/** revision が null 同士も同じ世代なので、世代が 1 つの範囲は revision が null のものも作る */
const SINGLE_UNKNOWN_GENERATION: GenerationRange = { ...SINGLE_GENERATION, revisions: [null] };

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

function buildSavedPost(spec: SavedPostSpec, at: number, zipName: string): SavedPost {
  return {
    postId: spec.postId,
    archiveDirectory: `${spec.postId}-dir${spec.directoryVariant}`,
    revision: spec.revision,
    archiveFormatVersion: spec.archiveFormatVersion,
    savedAt: at,
    bodyWritten: spec.bodyWritten,
    assets: spec.assets.map(
      (asset): SavedAsset => ({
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
 * 差分の列と、その到着順の入れ替えを生成する。
 *
 * `distinctTimes` が true なら差分ごとに時刻を変える。製品のマージは同じミリ秒に終わった書き込みも扱うが、
 * 同時刻の別世代は先に届いた方を残す規則なので、到着順に依存しない性質を確認するテストだけ時刻の重なりを除く。
 * false なら時刻を狭い範囲から選び、同時刻の衝突も作る。
 * 到着順は差分ごとの乱数の鍵で並べ替えて作る。
 */
function updateSequenceArb(options: {
  readonly distinctTimes: boolean;
  readonly generations: GenerationRange;
}): fc.Arbitrary<UpdateSequence> {
  const entryArb = fc.record({
    spec: updateSpecArb(options.generations),
    at: options.distinctTimes ? fc.integer({ min: 1, max: 50 }) : fc.integer({ min: 1, max: 4 }),
    arrival: fc.nat(),
  });
  const entriesArb = options.distinctTimes
    ? fc.uniqueArray(entryArb, { selector: (entry) => entry.at, minLength: 1, maxLength: 5 })
    : fc.array(entryArb, { minLength: 1, maxLength: 5 });
  return entriesArb.map((entries) => {
    const updates = entries.map((entry) => buildUpdate(entry.spec, entry.at));
    const reordered = entries
      .map((entry, index) => ({ arrival: entry.arrival, update: updates[index] }))
      .sort((a, b) => a.arrival - b.arrival)
      .map((entry) => entry.update);
    return { updates, reordered };
  });
}

/** 投稿ごとの世代が 1 つだけの差分の列 (revision が r1 のものと null のもの) */
function singleGenerationSequenceArb(): fc.Arbitrary<UpdateSequence> {
  return fc.oneof(
    updateSequenceArb({ distinctTimes: false, generations: SINGLE_GENERATION }),
    updateSequenceArb({ distinctTimes: false, generations: SINGLE_UNKNOWN_GENERATION }),
  );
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

function generationKey(post: SavedPost): string {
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

/**
 * 到着順に依存しないはずの部分だけを、並びの違いを除いて取り出す。
 *
 * 投稿の並びは upsert の挿入順で、アセットの並びもマージの順で決まるので、比べる前に並べ替える。
 * 保存実績のアセットは identity の集合だけを比べ、`outcome`、`archiveName`、`bodyWritten` は含めない。
 * これらには到着順で変わる既知の挙動があり、下の「到着順に依存する既知の挙動」で今の結果を固定している。
 */
function orderIndependentView(history: CreatorHistory | null) {
  if (history === null) return null;
  return {
    lastUsedAt: history.lastUsedAt,
    scan: history.scan,
    catalog: byPostId(history.catalog).map((post) => ({ ...post, assets: byIdentity(post.assets) })),
    saved: byPostId(history.saved).map((post) => ({
      postId: post.postId,
      generation: generationKey(post),
      savedAt: post.savedAt,
      identities: byIdentity(post.assets).map(identityKey),
    })),
  };
}

/** 差分の列から、ある投稿の保存実績だけを集める */
function savedInputs(updates: readonly CreatorHistoryUpdate[], postId: string): SavedPost[] {
  return updates.flatMap((update) => (update.saved ?? []).filter((post) => post.postId === postId));
}

/** 残った投稿と同じ世代の保存実績を、差分の列から集める */
function sameGenerationInputs(updates: readonly CreatorHistoryUpdate[], post: SavedPost): SavedPost[] {
  return savedInputs(updates, post.postId).filter((input) => generationKey(input) === generationKey(post));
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

  test('採番規則のバージョンが同じで時刻の違う差分は、到着順を入れ替えても世代、投稿の savedAt、記録の残るアセット、カタログ、scan が変わらない (遅れて届いた差分で記録を巻き戻さないため)。', () => {
    // バージョンの違う世代をまたぐと名前の引き継ぎが止まり、到着順でアセットの記録が残るかが変わる。
    // その既知の挙動は下の「到着順に依存する既知の挙動」で固定している
    fc.assert(
      fc.property(
        updateSequenceArb({ distinctTimes: true, generations: SINGLE_FORMAT_VERSION }),
        ({ updates, reordered }) => {
          expect(orderIndependentView(applyAll(reordered))).toEqual(orderIndependentView(applyAll(updates)));
        },
      ),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('revision が分かり、時刻が違い、投稿の世代ごとに差分が 1 件で、採番規則のバージョンが同じなら、到着順を入れ替えても保存実績は結果と名前まで変わらない (既知の挙動の起きない範囲では到着順に依存させないため)。', () => {
    // 同じ世代の差分が 2 件以上あるとき、revision が null の差分があるとき、バージョンの違う世代があるときは、
    // 到着順で結果と名前が変わることがある。その既知の挙動は下の「到着順に依存する既知の挙動」で固定している
    // 投稿 1 件に、世代の違う差分を 2〜4 件作る (revision 2 個 × 投稿ディレクトリ 2 個 = 世代 4 個)。
    // 時刻は生成した順に 10 ずつ増やし、乱数の鍵で到着順を入れ替える
    const knownRevisions: GenerationRange = { revisions: ['r1', 'r2'], formatVersions: [1], directoryVariants: [0, 1] };
    const entriesArb = fc.uniqueArray(
      fc.record({ post: savedPostSpecArb(knownRevisions), zipVariant: fc.constantFrom(0, 1), arrival: fc.nat() }),
      {
        selector: (entry) => JSON.stringify([entry.post.revision, entry.post.directoryVariant]),
        minLength: 2,
        maxLength: 4,
      },
    );
    fc.assert(
      fc.property(entriesArb, (entries) => {
        const updates = entries.map((entry, index) =>
          buildUpdate({ zipVariant: entry.zipVariant, saved: [{ ...entry.post, postId: 'post-1' }] }, (index + 1) * 10),
        );
        const reordered = entries
          .map((entry, index) => ({ arrival: entry.arrival, update: updates[index] }))
          .sort((a, b) => a.arrival - b.arrival)
          .map((entry) => entry.update);
        const view = (history: CreatorHistory | null) =>
          (history?.saved ?? []).map((post) => ({ ...post, assets: byIdentity(post.assets) }));
        expect(view(applyAll(reordered))).toEqual(view(applyAll(updates)));
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('残る世代は revision の分かっている実績のうち最も新しいもので、その実績の結果は到着順によらず残る (到着順ではなく記録された時刻で新旧を決めるため)。', () => {
    fc.assert(
      fc.property(updateSequenceArb({ distinctTimes: true, generations: ALL_GENERATIONS }), ({ reordered }) => {
        const history = applyAll(reordered);
        for (const postId of POST_IDS) {
          const inputs = savedInputs(reordered, postId);
          const actual = history?.saved.find((post) => post.postId === postId);
          if (inputs.length === 0) {
            expect(actual).toBeUndefined();
            continue;
          }
          // revision の分かっている実績を、時刻によらず null の実績より優先する
          const rank = (post: SavedPost) => (post.revision === null ? 0 : 1_000_000) + post.savedAt;
          const expected = inputs.reduce((best, post) => (rank(post) > rank(best) ? post : best));
          expect(actual === undefined ? null : [generationKey(actual), actual.savedAt]).toEqual([
            generationKey(expected),
            expected.savedAt,
          ]);
          // 最も新しい ZIP の結果は、同じ世代の古い結果にも別の世代の名前にも上書きされない。
          // 例外は既知の挙動の 1 つだけである (下の「到着順に依存する既知の挙動」で固定している)。
          // revision が null のより新しい実績 N が、W と同じ世代の別の実績 I に負けて名前を name-only で残し、
          // その後に届いた最新の実績 W と同じ世代のマージで出会うと、時刻の新しい name-only が残る。
          // N が先に別の世代に負け、その世代を経て I に名前が渡る間接の経路も同じ結果になる。
          // 上書きした name-only は、W より後に届いたさらに新しい null の実績の名前に置き換わることもある
          // (名前だけの記録どうしは時刻の新しい方を残す)。
          // 判定は到着順と名前の一致だけで行う。W と同じ世代の別の実績と、そのアセットを持つ W より新しい
          // null の実績が W より先に届き、残った記録が W より新しいいずれかの null の実績の名前と時刻に一致し、
          // name-only であるときに例外とする。上書きが実際に起きたかまでは見ないので、例外の経路に当たらない
          // 入力 (I が同じアセットの結果を持ち引き継ぎを止める入力など) で W の結果が誤って上書きされても見逃しうる。
          // その緩さは、null の実績の名前が残った場合に限られる
          const arrival = (post: SavedPost) => reordered.findIndex((update) => update.saved?.includes(post));
          const intermediateMerged = inputs.some(
            (input) =>
              input !== expected &&
              generationKey(input) === generationKey(expected) &&
              arrival(input) < arrival(expected),
          );
          for (const asset of expected.assets) {
            const kept = actual?.assets.find((candidate) => identityKey(candidate) === identityKey(asset));
            const newerUnknown = inputs.filter(
              (input) =>
                input.revision === null &&
                input.savedAt > expected.savedAt &&
                input.assets.some((candidate) => identityKey(candidate) === identityKey(asset)),
            );
            const fromNewerUnknown =
              intermediateMerged &&
              kept?.outcome === 'name-only' &&
              newerUnknown.some((input) => arrival(input) < arrival(expected)) &&
              newerUnknown.some((input) =>
                input.assets.some(
                  (candidate) =>
                    identityKey(candidate) === identityKey(asset) &&
                    candidate.archiveName === kept.archiveName &&
                    candidate.savedAt === kept.savedAt,
                ),
              );
            if (!fromNewerUnknown) expect(kept).toEqual(asset);
          }
          if (expected.bodyWritten) expect(actual?.bodyWritten).toBe(true);
        }
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('時刻が同じでも、revision の分かっている実績は revision が null の実績に勝つ (更新時刻を取得できなかった実績で、分かっている世代の記録を置き換えないため)。', () => {
    // 最も優先される実績が 1 つに決まる投稿だけを比べる。revision の分かっている別世代が同時刻に並ぶと、
    // 先に届いた方を残す規則なので到着順で変わる (その規則は既存の例示テストが固定している)
    fc.assert(
      fc.property(updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS }), ({ reordered }) => {
        const history = applyAll(reordered);
        for (const postId of POST_IDS) {
          const inputs = savedInputs(reordered, postId);
          if (inputs.length === 0) continue;
          const rank = (post: SavedPost) => (post.revision === null ? 0 : 1_000_000) + post.savedAt;
          const best = Math.max(...inputs.map(rank));
          const winners = inputs.filter((post) => rank(post) === best);
          if (winners.length !== 1) continue;
          const actual = history?.saved.find((post) => post.postId === postId);
          expect(actual === undefined ? null : [generationKey(actual), actual.savedAt]).toEqual([
            generationKey(winners[0]),
            winners[0].savedAt,
          ]);
          // 実績が 2 件だけなら既知の挙動 (3 件以上の出会い方で起きる) は起きないので、
          // 勝った実績自身のアセットの結果が、同時刻の負けた側に上書きされずに残ることも確認する
          if (inputs.length !== 2) continue;
          for (const asset of winners[0].assets) {
            const kept = actual?.assets.find((candidate) => identityKey(candidate) === identityKey(asset));
            expect({ postId, kept }).toEqual({ postId, kept: asset });
          }
        }
      }),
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

  test('written と bodyWritten は、残った世代の差分が書けたと報告したものにだけ付く (保存していないものを保存済みとして省略しないため)。', () => {
    fc.assert(
      fc.property(updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS }), ({ reordered }) => {
        const history = applyAll(reordered);
        for (const post of history?.saved ?? []) {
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
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('残ったアセットの名前は、残った投稿と同じ採番規則のバージョンの差分が割り当てたものに限る (前の規則で決めた名前を新しい規則の凍結名に混ぜないため)。', () => {
    fc.assert(
      fc.property(updateSequenceArb({ distinctTimes: false, generations: ALL_GENERATIONS }), ({ reordered }) => {
        const history = applyAll(reordered);
        for (const post of history?.saved ?? []) {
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
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('世代が入れ替わらない投稿では、どれかの差分が本文を書けたと報告すれば bodyWritten が残る (添付だけを再試行した差分や同時刻の別の ZIP で、書けた本文を未保存に戻さないため)。', () => {
    // 世代が入れ替わる投稿で本文が落ちる例は、下の「到着順に依存する既知の挙動」で固定している
    fc.assert(
      fc.property(singleGenerationSequenceArb(), ({ reordered }) => {
        const history = applyAll(reordered);
        const postIds = new Set(reordered.flatMap((update) => (update.saved ?? []).map((input) => input.postId)));
        expect((history?.saved ?? []).map((post) => post.postId).sort()).toEqual([...postIds].sort());
        for (const post of history?.saved ?? []) {
          const reported = savedInputs(reordered, post.postId).some((input) => input.bodyWritten);
          expect({ postId: post.postId, bodyWritten: post.bodyWritten }).toEqual({
            postId: post.postId,
            bodyWritten: reported,
          });
        }
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  test('世代が入れ替わらない投稿では、各アセットは最も新しい時刻の結果を残し、同時刻で食い違えば written でない方を残す (最新の試行の失敗を古い保存済みで隠さず、書けた結果も落とさないため)。', () => {
    // 別の世代に一度置き換えられると、その世代の新しい結果が消えることがあり、後から届いた古い written が残る。
    // その既知の挙動は下の「到着順に依存する既知の挙動」で固定している
    fc.assert(
      fc.property(singleGenerationSequenceArb(), ({ reordered }) => {
        const history = applyAll(reordered);
        const postIds = [...new Set(reordered.flatMap((update) => (update.saved ?? []).map((input) => input.postId)))];
        expect((history?.saved ?? []).map((post) => post.postId).sort()).toEqual(postIds.sort());
        for (const post of history?.saved ?? []) {
          const records = savedInputs(reordered, post.postId).flatMap((input) => input.assets);
          const identities = [...new Set(records.map(identityKey))].sort();
          expect(byIdentity(post.assets).map(identityKey)).toEqual(identities);
          for (const asset of post.assets) {
            const candidates = records.filter((record) => identityKey(record) === identityKey(asset));
            const newestAt = Math.max(...candidates.map((record) => record.savedAt));
            const newest = candidates.filter((record) => record.savedAt === newestAt);
            const outcome = newest.some((record) => record.outcome === 'failed') ? 'failed' : 'written';
            // 残った記録は、最も新しい時刻にその結果を報告した差分のどれかと同じである
            const survivors = newest.filter((record) => record.outcome === outcome);
            expect({ postId: post.postId, asset }).toEqual({
              postId: post.postId,
              asset:
                survivors.find(
                  (record) => record.zipName === asset.zipName && record.archiveName === asset.archiveName,
                ) ?? survivors[0],
            });
          }
        }
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });
});

/*
 * 到着順で結果が変わることが分かっている入力の、今の結果を固定する。
 *
 * マージは投稿ごとに 1 世代の実績しか持たず、勝つ世代が決まるたびに、負けた世代の記録は引き継がれる分を除いて捨てられる。
 * 引き継がれるのは、採番規則のバージョンが同じで、勝った世代に結果の無いアセットの名前だけで、`name-only` として残る。
 * そのため同じ投稿に複数の世代の実績があると、どの記録がどの順で出会うかで次のことが起きる。
 * - 残る世代自身の記録が別の世代に一度負け、`name-only` に落ちるか消える (1 番目と 6 番目の例)。
 *   消えた記録がその世代のより新しい `failed` なら、後から届いた同じ世代の古い `written` がそのまま残る
 * - 負けた世代の名前が、勝った世代に同じアセットの結果があるために捨てられる (2 番目と 4 番目の例)
 * - 負けた世代から引き継いだ `name-only` が、同じ世代のマージで時刻の新しい結果として扱われ、
 *   その世代自身の `written` と名前を上書きする (2 番目と 3 番目の例)
 * - バージョンの違う世代に一度負けた世代の名前が、残る世代に引き継がれずに消える (5 番目の例)
 * 時刻の順に届いても起きることがある (1 番目の例の ABC)。
 * 誤りの向きは、保存済みのものを未保存として扱う (再ダウンロードが増える)、archive 名を付け替える、
 * 最新の試行の失敗を古い保存済みで隠す、のいずれかである。残る `written` は、どれも残った世代の差分が
 * その ZIP で書けたと報告したものに限られる (上の性質のテストが確認している)。
 *
 * 許すか直すかは決まっていない。直すなら、ここの期待を到着順によらない値に書き換え、
 * 上の性質のテストに置いた除外と制限 (注釈でこの describe を指しているもの) を外す。
 */
describe('到着順に依存する既知の挙動 (許すか直すかは未決定)', () => {
  /** 3 件の差分の全ての到着順について、結果を到着順の名前で引けるようにする */
  function resultsByOrder<T>(
    updates: Readonly<Record<'A' | 'B' | 'C', CreatorHistoryUpdate>>,
    pick: (history: CreatorHistory) => T,
  ): Record<string, T> {
    const orders = ['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA'];
    return Object.fromEntries(
      orders.map((order) => {
        const history = applyAll([...order].map((name) => updates[name as 'A' | 'B' | 'C']));
        if (history === null) throw new Error('差分を適用したのに履歴が空です');
        return [order, pick(history)];
      }),
    );
  }

  function savedUpdate(at: number, post: Omit<SavedPost, 'postId' | 'savedAt' | 'assets'>, assetIds: string[]) {
    return {
      creatorId: CREATOR_ID,
      at,
      saved: [
        {
          ...post,
          postId: 'post-1',
          savedAt: at,
          assets: assetIds.map(
            (assetId): SavedAsset => ({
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

  function outcomeOfX(history: CreatorHistory) {
    const post = history.saved[0];
    const x = post.assets.find((asset) => asset.assetId === 'x');
    return { revision: post.revision, x: x === undefined ? null : [x.archiveName, x.outcome] };
  }

  test('同じ世代の実績の間の時刻に別世代の実績があると、その世代で書けた結果が name-only と未保存に落ちることがある。', () => {
    // A と C は同じ世代 r1 で、その間の時刻に別世代 r2 の B がある。残る世代は最も新しい C の r1 である。
    // A が書いた x と本文は、A が C より先に B と出会った到着順 (時刻の順の ABC と、BAC) でだけ失われる
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1 };
    const updates = {
      A: savedUpdate(100, { ...generation, revision: 'r1', bodyWritten: true }, ['x']),
      B: savedUpdate(200, { ...generation, revision: 'r2', bodyWritten: false }, ['y']),
      C: savedUpdate(300, { ...generation, revision: 'r1', bodyWritten: false }, ['z']),
    };

    const results = resultsByOrder(updates, (history) => {
      const post = history.saved[0];
      const x: string | undefined = post.assets.find((asset) => asset.assetId === 'x')?.outcome;
      return { revision: post.revision, x, bodyWritten: post.bodyWritten };
    });

    const kept = { revision: 'r1', x: 'written', bodyWritten: true };
    const lost = { revision: 'r1', x: 'name-only', bodyWritten: false };
    expect(results).toEqual({ ABC: lost, ACB: kept, BAC: lost, BCA: kept, CAB: kept, CBA: kept });
  });

  test('同じ世代の実績の間の時刻に別世代が別の名前を割り当てると、残る世代の古い written とその名前が失われることがある。', () => {
    // A と C は同じ世代 r1 で、その間の時刻に別世代 r2 の B がある。B は x に別の名前を割り当てている。
    // ABC と BAC では A と B が先に出会い、B が勝つ。B 自身に x の結果があるので、A の x の結果は引き継がれない。
    // BCA と CBA では、B から引き継いだ x の name-only (時刻 200) と A の x の written (時刻 100) が
    // 同じ世代のマージで出会い、時刻の新しい name-only が残る。
    // A が B より先に C とマージされる到着順 (ACB と CAB) でだけ A の結果と名前が残る
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, bodyWritten: true };
    const updates = {
      A: named(savedUpdate(100, { ...generation, revision: 'r1' }, ['x']), 'x-r1.png'),
      B: named(savedUpdate(200, { ...generation, revision: 'r2' }, ['x']), 'x-r2.png'),
      C: savedUpdate(300, { ...generation, revision: 'r1' }, []),
    };

    const results = resultsByOrder(updates, outcomeOfX);

    const kept = { revision: 'r1', x: ['x-r1.png', 'written'] };
    const replaced = { revision: 'r1', x: ['x-r2.png', 'name-only'] };
    expect(results).toEqual({ ABC: replaced, ACB: kept, BAC: replaced, BCA: replaced, CAB: kept, CBA: replaced });
  });

  test('revision が null のより新しい実績から引き継いだ name-only が、残る世代の最新の written を上書きする。', () => {
    // 残る世代は revision の分かっている r1 で、その最新の実績 C が x を書いている。
    // B は C より新しいが revision が null なので負け、x の名前を name-only (時刻 300) として残す。
    // それが C の x の written (時刻 200) と同じ世代のマージで出会う到着順 (ABC と BAC) でだけ、C の結果が失われる
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, bodyWritten: true };
    const updates = {
      A: savedUpdate(100, { ...generation, revision: 'r1' }, []),
      B: named(savedUpdate(300, { ...generation, revision: null }, ['x']), 'x-unknown.png'),
      C: named(savedUpdate(200, { ...generation, revision: 'r1' }, ['x']), 'x-r1.png'),
    };

    const results = resultsByOrder(updates, outcomeOfX);

    const kept = { revision: 'r1', x: ['x-r1.png', 'written'] };
    const replaced = { revision: 'r1', x: ['x-unknown.png', 'name-only'] };
    expect(results).toEqual({ ABC: replaced, ACB: kept, BAC: replaced, BCA: kept, CAB: kept, CBA: kept });
  });

  test('revision が null の実績が割り当てた名前は、revision の分かっている古い実績に先に負けると、より新しい名前でも捨てられる。', () => {
    // 残る世代は最も新しい C の r1 で、C は x を持たない。x の名前は A (null、時刻 200) と B (r2、時刻 100) が割り当てている。
    // 名前だけの記録どうしでは後から割り当てた A の名前を残す規則だが、A が C より先に B と出会うと、
    // revision の分かっている B が勝ち、B 自身の x の結果があるので A の名前は引き継がれない (ABC と BAC)
    const generation = { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, bodyWritten: true };
    const updates = {
      A: named(savedUpdate(200, { ...generation, revision: null }, ['x']), 'x-unknown.png'),
      B: named(savedUpdate(100, { ...generation, revision: 'r2' }, ['x']), 'x-r2.png'),
      C: savedUpdate(300, { ...generation, revision: 'r1' }, []),
    };

    const results = resultsByOrder(updates, outcomeOfX);

    const kept = { revision: 'r1', x: ['x-unknown.png', 'name-only'] };
    const dropped = { revision: 'r1', x: ['x-r2.png', 'name-only'] };
    expect(results).toEqual({ ABC: dropped, ACB: kept, BAC: dropped, BCA: kept, CAB: kept, CBA: kept });
  });

  test('採番規則のバージョンが違う世代を間に挟むと、同じバージョンの古い世代の名前が残るかが到着順で変わる。', () => {
    // A と C はバージョン 2 の別々の世代で、その間の時刻にバージョン 1 の B がある。残る世代は最も新しい C である。
    // バージョンをまたぐ名前の引き継ぎはしないので、A が C より先に B と出会った到着順 (ABC と BAC) でだけ
    // A が割り当てた x の名前が消える
    const updates = {
      A: savedUpdate(
        100,
        { archiveDirectory: 'post-1-dir', archiveFormatVersion: 2, revision: 'r1', bodyWritten: true },
        ['x'],
      ),
      B: savedUpdate(
        200,
        { archiveDirectory: 'post-1-dir', archiveFormatVersion: 1, revision: 'r1', bodyWritten: true },
        ['y'],
      ),
      C: savedUpdate(
        300,
        { archiveDirectory: 'post-1-dir', archiveFormatVersion: 2, revision: 'r2', bodyWritten: true },
        ['z'],
      ),
    };

    const results = resultsByOrder(updates, outcomeOfX);

    const kept = { revision: 'r2', x: ['x.png', 'name-only'] };
    const lost = { revision: 'r2', x: null };
    expect(results).toEqual({ ABC: lost, ACB: kept, BAC: lost, BCA: kept, CAB: kept, CBA: kept });
  });

  test('世代の入れ替わりで同じ世代のより新しい failed が消えると、後から届いた古い written が残る。', () => {
    // A、B、D は同じ世代 (バージョン 2) で、B (時刻 200) は A (時刻 100) が書いた x の再試行に失敗している。
    // B と D の間の時刻にバージョン 1 の C がある。バージョンをまたぐ引き継ぎはしないので、B が C に置き換えられると
    // B の failed は消える。その後に A が届くと、残る世代 D に A の x の written だけが入る
    const generation = { archiveDirectory: 'post-1-dir', revision: 'r1', bodyWritten: true };
    const failed = (update: CreatorHistoryUpdate): CreatorHistoryUpdate => ({
      ...update,
      saved: update.saved?.map((post) => ({
        ...post,
        assets: post.assets.map((asset) => ({ ...asset, outcome: 'failed' as const })),
      })),
    });
    const A = savedUpdate(100, { ...generation, archiveFormatVersion: 2 }, ['x']);
    const B = failed(savedUpdate(200, { ...generation, archiveFormatVersion: 2 }, ['x']));
    const C = savedUpdate(300, { ...generation, archiveFormatVersion: 1 }, []);
    const D = savedUpdate(400, { ...generation, archiveFormatVersion: 2 }, []);
    const resultOf = (order: CreatorHistoryUpdate[]) => {
      const history = applyAll(order);
      if (history === null) throw new Error('差分を適用したのに履歴が空です');
      return outcomeOfX(history);
    };

    expect({ chronological: resultOf([A, B, C, D]), lateOldest: resultOf([B, C, D, A]) }).toEqual({
      chronological: { revision: 'r1', x: null },
      lateOldest: { revision: 'r1', x: ['x.png', 'written'] },
    });
  });
});

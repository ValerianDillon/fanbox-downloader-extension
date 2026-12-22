/**
 * 診断ログの形式と、content script と service worker の間のメッセージ (Issue #78)。
 *
 * **記録に入れてよい文字列は、`DIAG_WORDS` に並べた区分だけである。**
 * 投稿のタイトル、URL、ファイル名、例外のメッセージのような外から来た文字列は、数か区分へ変えてから記録する。
 * 型だけに頼ると、型の付かない値 (応答の `status` など) から文字列が入りうるので、
 * 記録の入口で `sanitizeDiagValue` にも通す。
 */

/** 記録がオンの間だけ置くキー。値は、オンにするたび、消すたびに変わる UUID (以下「世代」) */
export const DIAG_SESSION_KEY = 'fbdlDiagSession';
/** 記録の単位のキーの接頭辞。`<接頭辞><タブの UUID>:<連番>` */
export const DIAG_UNIT_PREFIX = 'fbdlDiag:';
/** この記録に役割を引き継いだ、以前の試行記録のキー。同意なしに集めたものなので、移さずに消す */
export const LEGACY_MEDIA_ATTEMPTS_KEY = 'fbdlMediaAttempts';

export const DIAG_UNIT_MAX_BYTES = 64 * 1024;
export const DIAG_TOTAL_MAX_BYTES = 3 * 1024 * 1024;

const DIAG_WORDS = [
  // 記録の種類
  'start',
  'end',
  'error',
  'api',
  'media',
  'history',
  'stage',
  'zip',
  // 実行の種類
  'collect',
  'import',
  // 結果
  'ok',
  'failed',
  'aborted',
  'timeout',
  'stopped',
  'rate-limit-exhausted',
  'transport-exhausted',
  'response',
  'deferred',
  'no-response',
  // 段階
  'read-history',
  'collecting',
  'read-file',
  'plans',
  'tags',
  'prepare',
  'picker',
  'create',
  'write',
  'close',
  'waiting',
  'head',
  'body',
  // メディアの種類と、取得が終わった理由
  'cover',
  'file',
  'complete',
  'http',
  'network',
  'connect',
  'disconnect',
  'stall',
  'mismatch',
  'body-error',
  // ホスト
  'downloads.fanbox.cc',
  'pximg.net',
  // API の種類
  'plan.listCreator',
  'tag.getFeatured',
  'post.info',
  'post.paginateCreator',
  'post.listCreator',
  // 履歴の操作
  'read',
  'apply',
  'remove',
  // 例外の種類
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'HttpError',
  'ApiShapeError',
  'ResponseParseError',
  'PostBodyInvalidError',
  'RateLimitExhaustedError',
  'TransportExhaustedError',
  'AbortError',
  'TimeoutError',
  'NotFoundError',
  'NotAllowedError',
  'NotReadableError',
  'NoModificationAllowedError',
  'InvalidStateError',
  'QuotaExceededError',
  'SecurityError',
  // スタックトレースのファイル
  'content.js',
  'service-worker.js',
  // 値を読めなかった、または一覧に無い
  'unreadable',
  'other',
] as const;

export type DiagWord = (typeof DIAG_WORDS)[number];
const WORDS: ReadonlySet<string> = new Set(DIAG_WORDS);

export function toDiagWord(value: string): DiagWord {
  return WORDS.has(value) ? (value as DiagWord) : 'other';
}

export type DiagValue = number | boolean | null | DiagWord | readonly DiagValue[] | DiagFields;
export type DiagFields = { readonly [key: string]: DiagValue | undefined };

/** 一覧に無い文字列を `'other'` に、数えられない値を null に変える */
export function sanitizeDiagValue(value: unknown): DiagValue {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return toDiagWord(value);
  if (Array.isArray(value)) return value.map(sanitizeDiagValue);
  if (typeof value === 'object' && value !== null) return sanitizeDiagFields(value as DiagFields);
  return null;
}

/** 項目の名前はコードに書いたものだけなので、値だけを見る */
export function sanitizeDiagFields(fields: DiagFields): DiagFields {
  const out: Record<string, DiagValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) out[key] = sanitizeDiagValue(value);
  }
  return out;
}

export type DiagEvent = {
  readonly at: number;
  /** タブの中での実行の番号 */
  readonly run: number;
  readonly type: DiagWord;
} & DiagFields;

export type DiagRunInfo = {
  readonly kind: DiagWord;
  readonly startedAt: number;
  /** ZIP の実行の元になった、同じタブの収集か読み込みの番号 */
  readonly from: number | null;
  readonly settings: DiagFields;
};

/** 1 回の `set` で書き、書いた後は変えない単位 */
export type DiagUnit = {
  readonly format: 1;
  readonly session: string;
  readonly tab: string;
  readonly seq: number;
  readonly at: number;
  readonly version: string;
  /** ビルドの出力のハッシュ。スタックトレースの行と列を、同じビルドの出力に対応付けるために使う */
  readonly build: string;
  /** この単位に出てくる実行。古い単位が消えても読めるように、単位ごとに入れる */
  readonly runs: { readonly [run: string]: DiagRunInfo };
  readonly events: readonly DiagEvent[];
  /** 単位を作った時点で終わっていない処理 */
  readonly active: readonly DiagFields[];
};

export function diagUnitKey(unit: Pick<DiagUnit, 'tab' | 'seq'>): string {
  return `${DIAG_UNIT_PREFIX}${unit.tab}:${unit.seq}`;
}

export function isDiagKey(key: string): boolean {
  return key === DIAG_SESSION_KEY || key.startsWith(DIAG_UNIT_PREFIX);
}

export type DiagStatus = { readonly on: boolean; readonly count: number; readonly bytes: number };

export type DiagMessage =
  | { readonly type: 'diagAppend'; readonly unit: DiagUnit }
  | { readonly type: 'diagSetEnabled'; readonly on: boolean }
  | { readonly type: 'diagClear' }
  | { readonly type: 'diagStatus' }
  | { readonly type: 'diagExport' };

export type DiagResponse =
  | { readonly ok: true; readonly status?: DiagStatus; readonly units?: readonly DiagUnit[] }
  | { readonly ok: false; readonly error: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** 受け取ったメッセージを読む。単位は、キーと世代の判断に使う項目だけを確かめる */
export function decodeDiagMessage(message: unknown): DiagMessage | null {
  if (typeof message !== 'object' || message === null) return null;
  const m = message as Record<string, unknown>;
  switch (m.type) {
    case 'diagClear':
    case 'diagStatus':
    case 'diagExport':
      return { type: m.type };
    case 'diagSetEnabled':
      return typeof m.on === 'boolean' ? { type: m.type, on: m.on } : null;
    case 'diagAppend': {
      const unit = m.unit as Partial<DiagUnit> | null | undefined;
      if (typeof unit !== 'object' || unit === null || unit.format !== 1) return null;
      if (typeof unit.session !== 'string' || !UUID.test(unit.session)) return null;
      if (typeof unit.tab !== 'string' || !UUID.test(unit.tab)) return null;
      if (!Number.isSafeInteger(unit.seq) || !Number.isFinite(unit.at) || !Array.isArray(unit.events)) return null;
      return { type: m.type, unit: unit as DiagUnit };
    }
    default:
      return null;
  }
}

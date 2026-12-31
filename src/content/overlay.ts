import type {
  DownloadJsonObj,
  DownloadManifest,
  DownloadZipResult,
  PostSummary,
} from 'download-helper/download-helper';
import { DownloadUtils } from 'download-helper/download-helper';
import type { DiagMessage, DiagStatus, DiagWord } from '../diagnostics-record';
import type { CreatorHistory, HistoryResponse } from '../history-record';
import { createCollectionFile, restoreCollectionFile } from './collection-file';
import { type DiagRun, diagnostics, NO_DIAG_RUN } from './diagnostics';
import type { DownloadProgress, FileSystemFileHandle } from './downloader';
import {
  DEFAULT_MEDIA_CONCURRENCY,
  describePostStart,
  discardEmptySaveFile,
  downloadAsZip,
  formatDownloadLog,
  MAX_MEDIA_CONCURRENCY,
  pickSaveHandle,
  preflightDownload,
} from './downloader';
import { ApiShapeError, type PageType, ResponseParseError } from './fanbox/api';
import type { CollectorSettings, CollectResult, PostFailureCounts } from './fanbox/collector';
import { collect, PostBodyInvalidError } from './fanbox/collector';
import { applyCreatorHistory, readCreatorHistory, readCreatorHistoryForCollect, removeCreatorHistory } from './history';
import { acquireHistoryForCollect, createSavedPostCheck, historyForCollect, prepareHistoryPlan } from './history-plan';
import { buildObservationUpdate, buildSaveUpdate } from './history-update';
import css from './overlay.css' with { type: 'text' };
import { PanelFrame } from './panel-frame';
import type { PanelKind } from './panel-layout';
import { buildNumberInput, buildProgressBar, buildSettingRow, buildSwitch, createIcon } from './panel-parts';
import {
  countContentAvailability,
  countSelection,
  createInitialSelection,
  describeMatchedCount,
  describeSelectionCounts,
  describeSizeEstimate,
  effectivePostIds,
  filterPosts,
  formatByteSize,
  hasSelectedContent,
  listExtensionOptions,
  localDateKey,
  type PostDateField,
  postPageUrl,
  type ReviewSelection,
  selectOnlyPosts,
  toSelection,
} from './review-model';
import { assertAllowedTransitionForTest, publishTestState, resetTestState, SHADOW_ROOT_MODE } from './test-hooks';

/**
 * オーバーレイの状態。
 *
 * `review` は収集が終わってからダウンロード対象の選択を確定するまでの区間である (Issue #55)。
 * 収集用と ZIP 用の AbortController の切り替わりもここで起きる。
 */
export type OverlayState = 'settings' | 'collecting' | 'review' | 'downloading' | 'complete';

/**
 * 許される状態遷移。
 *
 * ここが遷移の SoT で、テストビルドの `setState` がこの表に照らして検証する。
 * 表をテスト側に手で持つと、実装が表に無い遷移をするようになってもテストは通ってしまう。
 *
 * - `collecting → complete` (review / downloading を経由しない) は 3 経路が使う。
 *   collect() が正常に返って `addedPostCount === 0` (Issue #14)、未対応のレスポンス形式で例外、
 *   それ以外の例外 (枯渇や想定外のバグ) の catch。いずれも保存すべき ZIP が無いと分かった時点で着地する
 * - `review → complete` は無い。確定は必ず `downloading` を経由する。保存先の取得に失敗しても
 *   review に留まる (Issue #55)
 * - `settings → review` は投稿情報ファイルの import が使う。API 収集を再実行せず、検証済みの
 *   snapshot と現在の保存履歴から通常の review 状態を組み立てる
 * - `downloading → settings` はパネルの再オープン等による全破棄で、部分保存を活かす
 *   「ここまでの分を保存して終了」(→ complete) とは別物である
 */
export const OVERLAY_TRANSITIONS: Readonly<Record<OverlayState, readonly OverlayState[]>> = {
  settings: ['collecting', 'review'],
  collecting: ['review', 'settings', 'complete'],
  review: ['downloading', 'settings'],
  downloading: ['complete', 'settings'],
  complete: ['settings'],
};

/**
 * ダウンロード中に「ここまでの分を保存して終了」が押されて中断した場合の完了画面の文言。
 *
 * 全投稿を書き終えた直後 (最終の zip.close() の最中) に押された場合、ZIP は実際には
 * 完全にできあがっている可能性がある。download-helper v4.4.0 の DownloadZipResult.aborted も
 * 同じ境界 (zip.close() 実行中の中断) では反映されない仕様のため (Issue #17 の「完了直前に
 * 押された場合の文言」参照、DownloadZipResult のコメントも参照)、ここでは引き続き
 * content script 側の AbortSignal (signal.aborted) を見て判定し、完了・部分保存の
 * どちらであっても偽にならない断定しない表現にする。
 */
export const PARTIAL_DOWNLOAD_MESSAGE = 'ここまでの内容を保存して終了しました';

/** 失敗ゼロ・非中断の完了画面の見出し */
export const COMPLETE_HEADLINE = 'ダウンロードが完了しました';

/**
 * 収集フェーズ (postFailures の失敗 / failedPageCount) または ZIP フェーズ (failedFileCount) の
 * いずれかに欠落があった、非中断の完了画面の見出し (Issue #18 第 1 段階。Issue #14 で
 * 条件を ZIP フェーズのファイル欠落のみから収集フェーズの欠落も含める形に拡張した —
 * 拡張前は収集フェーズの欠落だけがあっても見出しが COMPLETE_HEADLINE のままで、
 * 本文に併記される欠落の詳細行と矛盾していた)。
 */
export const PARTIAL_FILE_FAILURE_HEADLINE = 'ZIP を保存しました (一部は取得できませんでした)';

/**
 * 選んだ内容はすべて保存でき、欠けたのが収集の段階だけだったときの見出し。
 * ZIP の中身が欠けたと読ませないよう、PARTIAL_FILE_FAILURE_HEADLINE と分ける。
 */
export const COLLECT_FAILURE_HEADLINE = '選んだ内容を ZIP に保存しました (収集で取得できなかったものがあります)';

/**
 * 新しく取得するものが無かったときの見出し (Issue #56)。
 *
 * 「取得済み」ではなく「前回保存済み」とする。拡張が主張できるのは書き込みの完了を確認した
 * ことまでで、その ZIP が今も存在するとは主張できない。
 */
export const ALREADY_SAVED_HEADLINE = '新しく保存する投稿はありませんでした (前回保存済み)';

/** 収集フェーズがレート制限で打ち切られた場合の完了画面の見出し */
export const RATE_LIMIT_EXHAUSTED_HEADLINE =
  'アクセス回数の制限のため途中で打ち切りました (取得できた分だけを保存しています)';
export const TRANSPORT_EXHAUSTED_HEADLINE = '通信に失敗したため途中で打ち切りました (取得できた分だけを保存しています)';

/**
 * addByPostInfo が 'added' を返した投稿が 0 件だった場合の完了画面の見出し (Issue #14)。
 *
 * この場合 review へ進まず ZIP も保存しない。保存先の確保は review の確定時に初めて行うので、
 * **この経路では showSaveFilePicker を呼ばず、0 バイトのファイルも残らない** (Issue #55)。
 * 以前は収集より前に picker を呼んでいたため、書き込みを一切しなくても 0 バイトのファイルが
 * 残っていた。
 */
export const NOTHING_SAVED_HEADLINE = '保存できる投稿がなかったため ZIP を保存しませんでした';

/**
 * 収集が「未対応のレスポンス形式」(ApiShapeError / ResponseParseError または
 * PostBodyInvalidError) で中断した場合の完了画面の見出し (Issue #14)。
 *
 * この場合 collect() が例外を投げるため CompleteMessageParams を経由せず、
 * OverlayController.startCollecting の catch から直接この見出しで complete 状態に遷移する。
 */
export const UNSUPPORTED_RESPONSE_HEADLINE = '未対応のデータ形式のため中断しました';

/**
 * 収集を止めた例外が「未対応のレスポンス形式」かを判定する。
 *
 * ApiShapeError は API 層のレスポンス形状違反、ResponseParseError は同じく API 層の
 * 本文を JSON として読めなかったケース、PostBodyInvalidError はライブラリ層
 * (addByPostInfo が読む本文フィールドの不一致) で、どれも「このバージョンでは安全に
 * 取り込めない仕様変更」を意味するため同じ見出しで扱う。
 *
 * 判定を関数に切り出しているのは、この分岐が OverlayController の catch の中にあり
 * DOM 無しでは検証できないため。収集の失敗のうちどれを仕様変更として扱うかは
 * 見出しの分岐そのものなので、純粋関数として固定する。
 */
export function isUnsupportedResponseError(e: unknown): boolean {
  return e instanceof ApiShapeError || e instanceof ResponseParseError || e instanceof PostBodyInvalidError;
}

/**
 * review 画面で保存先 (`showSaveFilePicker`) を確保できなかった場合の文言 (Issue #55)。
 *
 * 利用者が選択をやめた `AbortError` はエラーにせず review へ戻すので、この文言は出さない。
 */
export const PICKER_FAILED_MESSAGE = 'ファイルの保存先を用意できませんでした';

/** review 画面でダウンロード対象を導出できなかった場合の文言 (Issue #55) */
export const PROJECTION_FAILED_MESSAGE = 'ダウンロードの準備ができませんでした';

/** 拡張子を持たないアセットの選択肢に付ける表示名 */
export const NO_EXTENSION_LABEL = '(拡張子なし)';

/**
 * 選択が変わってから導出 (`project`) を走らせるまでの静穏時間 (ms)。
 *
 * 1000 投稿規模では `project()` だけで 100 ms 近くかかる。チェックのたびに走らせると
 * 連続操作でメインスレッドが目に見えて止まる。
 */
export const PROJECTION_DEBOUNCE_MS = 200;

/**
 * 保存先の取得に失敗したときに review 画面へ出す文言を返す。出さない場合は null。
 *
 * `AbortError` は「保存先を選ばずに閉じた」という正常な操作なので、エラーとして見せない。
 * それ以外 (`SecurityError` / `NotAllowedError` / 書き込み不能など) は理由を添えて出す。
 *
 * 分岐を純粋関数に切り出しているのは、`showSaveFilePicker` がネイティブダイアログを要求するため
 * ブラウザ自動化では失敗経路を再現できず、DOM 無しで検証するしかないためである。
 * @param e picker が投げた値
 */
export function describePickerFailure(e: unknown): string | null {
  if (e instanceof DOMException && e.name === 'AbortError') return null;
  return `${PICKER_FAILED_MESSAGE}: ${e instanceof Error ? e.message : String(e)}`;
}

export type CompleteMessageParams = {
  /** 「ここまでの分を保存して終了」による中断か (content script 側の AbortSignal 由来) */
  aborted: boolean;
  /**
   * addByPostInfo が 'added' を返した件数。0 なら他の値に関わらず NOTHING_SAVED_HEADLINE を
   * 最優先で返す (ZIP を保存していないので、それ以外の見出しは事実と矛盾する)。
   */
  addedPostCount: number;
  /** 収集フェーズで取得できなかった投稿の内訳 (理由別)。表示文言は PostFailureCounts 参照 */
  postFailures: PostFailureCounts;
  /** 収集フェーズで取得に失敗した投稿一覧ページ数 (欠落した投稿数は不明) */
  failedPageCount: number;
  /** ZIP フェーズでの対象単位の最終失敗数。カバー画像含み、中断由来は含まない (DownloadZipResult.failedFileCount) */
  failedFileCount: number;
  /** 収集フェーズが再試行の上限で打ち切られた場合、その理由 */
  stoppedReason?: 'rate-limit-exhausted' | 'transport-exhausted';
  /**
   * 履歴を根拠に `post.info` を省いた投稿数 (Issue #56)。
   *
   * 失敗ではないので見出しの判定には使わない。省いた投稿が ZIP に無い理由を書くためだけに持つ。
   */
  skippedByHistoryCount?: number;
  /**
   * 差分ダウンロードの履歴の更新に失敗した理由 (Issue #56)。成功または記録対象外なら null。
   *
   * ZIP は保存できているので見出しは変えない。次回の差分判定がこの回を知らないという
   * 事実だけを本文に足す (黙って落とすと、保存した投稿が次回も選ばれる理由が利用者に伝わらない)。
   */
  historyError?: string | null;
};

/**
 * 収集・ZIP 両フェーズの失敗を、理由ごとに独立した行として列挙する (Issue #14)。
 *
 * 支援プランの範囲外で閲覧できない投稿は失敗ではないため含めない (buildRestrictedLine で別に示す)。
 * 理由を混ぜて 1 文にすると原因を断定してしまうため、観測できた事実をカテゴリごとに分けて出す。
 */
function buildFailureLines(
  params: Pick<CompleteMessageParams, 'postFailures' | 'failedPageCount' | 'failedFileCount'>,
): string[] {
  const lines: string[] = [];
  if (params.postFailures.unavailableMissingBody > 0) {
    lines.push(`本文を取得できなかった投稿: ${params.postFailures.unavailableMissingBody} 件`);
  }
  if (params.postFailures.unsupported > 0) {
    lines.push(`未対応の本文形式: ${params.postFailures.unsupported} 件 (拡張機能の更新が必要な可能性があります)`);
  }
  if (params.postFailures.apiFailed > 0) {
    lines.push(`読み込めなかった投稿: ${params.postFailures.apiFailed} 件 (時間を置いて再試行してください)`);
  }
  if (params.failedPageCount > 0) {
    lines.push(`読み込めなかった投稿一覧: ${params.failedPageCount} ページ (含まれていた投稿の数は不明)`);
  }
  if (params.failedFileCount > 0) {
    // ZIP フェーズのファイル欠落 (Issue #18) は Issue #14 の分類の対象外だが、
    // 表示形式を揃えるため同じ「理由ごとに独立した行」に合流させる。
    // failedFileCount はカバー画像・添付ファイルを合わせた「ファイル数」の集計
    // (DownloadZipResult.failedFileCount) であり投稿数ではないため、1 投稿から
    // 複数ファイルが失敗した場合と数が食い違わないよう「投稿」ではなく「ファイル」と表記する
    lines.push(
      `取得できなかったファイル: ${params.failedFileCount} 件 (カバー画像含む。時間を置いて再試行してください)`,
    );
  }
  return lines;
}

/**
 * 支援プランの範囲外などで閲覧できない投稿の件数行を返す。該当が無ければ null。
 *
 * 範囲外は取得の失敗ではないため、失敗の行や見出しの判定には使わない。
 */
export function buildRestrictedLine(postFailures: PostFailureCounts): string | null {
  if (postFailures.unavailableRestricted === 0) return null;
  return `支援プランの範囲外などで閲覧できない投稿: ${postFailures.unavailableRestricted} 件 (保存の対象外です)`;
}

export function buildReviewWarning(
  result: Pick<CollectResult, 'postFailures' | 'failedPageCount' | 'stoppedReason'>,
): string | null {
  const lines = buildFailureLines({ ...result, failedFileCount: 0 });
  if (!result.stoppedReason && lines.length === 0) return null;

  let headline = '収集で取得できなかったものがあります';
  if (result.stoppedReason === 'rate-limit-exhausted') {
    headline = 'アクセス回数の制限のため収集を途中で打ち切りました (取得できた分だけを表示しています)';
  } else if (result.stoppedReason === 'transport-exhausted') {
    headline = '通信に失敗したため収集を途中で打ち切りました (取得できた分だけを表示しています)';
  }
  return [headline, ...lines].join('\n');
}

/**
 * 完了画面に表示するメッセージを組み立てる (Issue #18 第 1 段階、Issue #14 で拡張)。
 *
 * OverlayController.startCollecting から呼ばれる純粋関数として切り出している。DOM や
 * collect()/downloadAsZip() の実行を伴わずに、失敗件数の組み合わせごとの分岐をそのまま
 * ユニットテストできるようにするため。
 *
 * collect() は postFailures/failedPageCount があっても打ち切らず ZIP フェーズへ進むため、
 * 「aborted (ZIP フェーズの中断) なら収集フェーズの失敗は無い」という前提は成り立たない。
 * そのため収集フェーズ/ZIP フェーズの失敗の併記は aborted の有無に関わらず行う。
 *
 * 見出しの優先順位:
 * 1. addedPostCount === 0: NOTHING_SAVED_HEADLINE。ZIP を保存していない事実が最優先
 *    (addedPostCount === 0 かつ stoppedReason が同時に立つことは無い — collector.ts が
 *    その場合は打ち切りに変換せず例外にするため。念のため他の分岐より先に判定する)
 * 2. 収集フェーズの打ち切り (stoppedReason あり): 原因に応じた打ち切りの見出し。
 *    aborted かどうかに関わらず最優先 (非中断時と同じ見出し)。ZIP フェーズも中断していた場合は、
 *    その事実 (PARTIAL_DOWNLOAD_MESSAGE) を本文で併記する
 * 3. 単純な中断 (収集フェーズは打ち切りなく完了、ZIP フェーズのみ「ここまでの分を保存して終了」): PARTIAL_DOWNLOAD_MESSAGE
 * 4. 収集フェーズの失敗 (postFailures の本文なし・未対応・API 失敗、failedPageCount) または
 *    ZIP フェーズ (failedFileCount) のいずれかに欠落があれば: ZIP フェーズの欠落があるかで
 *    PARTIAL_FILE_FAILURE_HEADLINE と COLLECT_FAILURE_HEADLINE を分ける
 *    (buildFailureLines が 1 行でも出力される場合と同値。本文の詳細行と見出しが矛盾しないようにする)
 * 5. 何も無ければ COMPLETE_HEADLINE
 *
 * 「未対応のデータ形式のため中断しました」(UNSUPPORTED_RESPONSE_HEADLINE) はここには
 * 含まれない。collect() が例外を投げて CollectResult 自体を返さないケースなので、
 * OverlayController.startCollecting の catch から別経路で表示する。
 */
export function buildCompleteMessage(params: CompleteMessageParams): string {
  // 履歴の更新の失敗は「取得できなかった」ではないので、見出しの判定 (failureLines) には
  // 混ぜず、どの見出しになっても最後に足すだけにする。混ぜると、全部取得できているのに
  // 「一部は取得できませんでした」と出る
  const historySuffix = params.historyError
    ? `\n保存済みの記録を更新できませんでした: ${params.historyError} (今回の保存分は次回の差分判定に反映されません)`
    : '';
  const skipped = params.skippedByHistoryCount ?? 0;
  // 省いた投稿は取りこぼしではないので、これも見出しの判定には混ぜない
  const skippedSuffix = skipped > 0 ? `\n前回保存済みのため取得を省いた投稿: ${skipped} 件` : '';
  return `${buildDownloadOutcome(params)}${skippedSuffix}${historySuffix}`;
}

function buildDownloadOutcome(params: CompleteMessageParams): string {
  const failureLines = buildFailureLines(params);
  const restrictedLine = buildRestrictedLine(params.postFailures);
  const detailLines = restrictedLine ? [...failureLines, restrictedLine] : failureLines;
  const detailSuffix = detailLines.length ? `\n${detailLines.join('\n')}` : '';

  if (params.addedPostCount === 0) {
    // 全部が「前回保存済み」で省かれたなら、取りこぼしではなく更新が無かっただけである。
    // NOTHING_SAVED_HEADLINE のままだと、差分が無いことを失敗のように読ませてしまう
    if ((params.skippedByHistoryCount ?? 0) > 0 && failureLines.length === 0) {
      return `${ALREADY_SAVED_HEADLINE}${detailSuffix}`;
    }
    return `${NOTHING_SAVED_HEADLINE}${detailSuffix}`;
  }
  if (params.stoppedReason) {
    const abortedNote = params.aborted ? `\n${PARTIAL_DOWNLOAD_MESSAGE}` : '';
    // 原因で文言を分ける。レート制限なら時間を置けばよいが、通信の失敗は環境側を確認する必要がある
    const headline =
      params.stoppedReason === 'rate-limit-exhausted' ? RATE_LIMIT_EXHAUSTED_HEADLINE : TRANSPORT_EXHAUSTED_HEADLINE;
    return `${headline}${abortedNote}${detailSuffix}`;
  }
  if (params.aborted) {
    return `${PARTIAL_DOWNLOAD_MESSAGE}${detailSuffix}`;
  }
  // 収集フェーズ・ZIP フェーズのいずれかに欠落があれば COMPLETE_HEADLINE にしない。
  // failureLines は buildFailureLines が同じ 5 分類 (unavailableMissingBody/unsupported/apiFailed/
  // failedPageCount/failedFileCount) を見て組み立てるため、判定をそこに合わせておくことで
  // 「本文には欠落の行があるのに見出しは完了扱い」という矛盾を防ぐ
  let headline = COMPLETE_HEADLINE;
  if (params.failedFileCount > 0) headline = PARTIAL_FILE_FAILURE_HEADLINE;
  else if (failureLines.length > 0) headline = COLLECT_FAILURE_HEADLINE;
  return `${headline}${detailSuffix}`;
}

/** 完了画面のアイコンと色。文言を組み立てた buildCompleteMessage の見出しから決め、分岐を二重に持たない */
export function completeTone(message: string): 'success' | 'caution' {
  const [headline] = message.split('\n', 1);
  return headline === COMPLETE_HEADLINE || headline === ALREADY_SAVED_HEADLINE ? 'success' : 'caution';
}

function isSamePage(a: PageType, b: PageType): boolean {
  const postIdOf = (page: PageType) => (page?.type === 'post' ? page.postId : undefined);
  return a?.creatorId === b?.creatorId && postIdOf(a) === postIdOf(b);
}

/**
 * 保存先のファイル名。
 *
 * 共有層の `FileSystemFileHandle` は `createWritable()` しか宣言していないので、実際の
 * `name` は型に出てこない。利用者は picker で名前を変えられるため、こちらが渡した
 * 既定の名前で代用すると事実と食い違う。読めたときだけ使い、読めなければ既定へ倒す。
 */
function zipNameOf(handle: FileSystemFileHandle, fallbackBaseName: string): string {
  const name = (handle as { name?: unknown }).name;
  return typeof name === 'string' && name !== '' ? name : `${fallbackBaseName}.zip`;
}

function downloadJson(fileName: string, value: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** 手元の時刻を `20260102-030405` の形にする */
function formatFileTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  return `${day}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * 収集時の観測と保存実績、両方の記録の失敗をひとつの文言にまとめる (Issue #56)。
 *
 * 片方だけを採ると、両方落ちたときにもう片方の理由が消える。同じ理由なら 1 回だけ出す
 * (storage が一杯なら両方が同じ文言になる)。
 */
export function joinHistoryErrors(observationError: string | null, saveError: string | null): string | null {
  if (observationError === null || saveError === null) return observationError ?? saveError;
  if (observationError === saveError) return observationError;
  return `収集の記録: ${observationError} / 保存の記録: ${saveError}`;
}

/**
 * 収集で分かったこと (観測カタログと走査実績) を記録する (Issue #56)。失敗したらその理由を返す。
 *
 * ZIP を作るかに関わらず送る。理由は `buildObservationUpdate` の JSDoc を参照。
 */
export async function recordObservation(
  creatorId: string,
  result: CollectResult,
  signal?: AbortSignal,
  run: DiagRun = NO_DIAG_RUN,
): Promise<string | null> {
  try {
    const response = await applyCreatorHistory(buildObservationUpdate(creatorId, result), signal, run);
    return response.ok ? null : (response.error ?? '不明な理由');
  } catch (e) {
    console.error('収集結果の記録に失敗:', e);
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * 差分ダウンロードの履歴を記録する (Issue #56)。失敗したらその理由を返す。
 *
 * **中断で終わった実行は記録しない。** 書けたと確認できていないものを保存済みとして扱わない。
 * `downloadZip` は中断されても ZIP を閉じて正常に戻るので、ここで見ないと途中までの結果を
 * 保存実績にしてしまう。
 *
 * 判断は `zip.aborted` だけで行い、`signal.aborted` は見ない。**全データを書き終えた後、
 * `close()` の実行中に中断された場合は `zip.aborted` が false のまま返る** (共有層が
 * 「書けているものを誤って中断と報告しない」ためにそうしている)。signal で判断すると、
 * 完成した ZIP の実績を捨て、次回も同じ投稿を保存していないものとして選ぶことになる。
 *
 * 記録の失敗は ZIP の失敗ではないので例外にせず、完了画面に併記するための文言を返す。
 */
export async function recordHistory(
  ctx: Pick<ReviewContext, 'creatorId' | 'result'>,
  manifest: DownloadManifest,
  zip: DownloadZipResult,
  zipName: string,
  run: DiagRun = NO_DIAG_RUN,
): Promise<string | null> {
  if (zip.aborted) return null;
  try {
    const update = buildSaveUpdate(ctx.creatorId, ctx.result, manifest, zip.assets, zipName, Date.now());
    const response = await applyCreatorHistory(update, undefined, run);
    return response.ok ? null : (response.error ?? '不明な理由');
  } catch (e) {
    console.error('履歴の記録に失敗:', e);
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * 検証を通ったダウンロード対象。
 *
 * `manifest` は保存実績を記録するときに `AssetKey` を引き当てるために持つ
 * (`DownloadZipResult.assets` は archive 名でしか結果を指さない)。
 * `preflight` が返した写しをそのまま使い、`json.manifest` を読み直さない — 検証を通った値と
 * 記録に使う値を別々に読むと、片方だけが差し替わる余地ができる。
 */
type PreparedDownload = {
  readonly json: DownloadJsonObj;
  readonly manifest: DownloadManifest;
};

/** 投稿の一覧の 1 行のうち、選択の変更で書き換える要素 */
type PostRow = {
  readonly item: HTMLLIElement;
  readonly box: HTMLInputElement;
  /** 「前回保存済み」のラベル */
  readonly saved: HTMLSpanElement;
};

/**
 * review 画面 (収集完了からダウンロード対象の確定まで) が保持する状態 (Issue #55)。
 *
 * 収集結果 (`result`) は確定後も保持する。完了画面は収集フェーズの失敗件数も併記するため、
 * ZIP フェーズが終わった時点でも必要になる。
 */
type ReviewContext = {
  readonly creatorId: string;
  readonly result: CollectResult;
  readonly posts: PostSummary[];
  readonly selection: ReviewSelection;
  /** 前回保存済みかの判定。`history-plan.ts` の `createSavedPostCheck` が作る */
  readonly isSaved: ReturnType<typeof createSavedPostCheck>;
  /** 描画した投稿の行。選択の変更では作り直さず、フォーカスと、行の開閉の状態を保つ */
  readonly postRows: Map<PostSummary, PostRow>;
  readonly mediaConcurrency: number;
  /** この収集結果を作った実行の診断ログ。ZIP の実行の記録に、元の実行として残す */
  readonly sourceRun: DiagRun;
  /** 投稿リストの検索語 */
  query: string;
  dateField: PostDateField;
  dateFrom: string;
  dateTo: string;
  /**
   * 選択から導出済みかつ検証済みのダウンロード対象。導出が終わっていなければ null。
   *
   * 確定ボタンのハンドラで導出すると、`showSaveFilePicker` を呼ぶまでに重い処理を挟むことになる。
   * ユーザアクティベーションは時間で失効するので、選択が変わるたびに先に済ませておき、
   * ハンドラは読むだけにする。
   */
  prepared: PreparedDownload | null;
  /**
   * 収集時の観測 (カタログと走査実績) の記録に失敗した理由 (Issue #56)。成功なら null。
   *
   * 完了画面まで持ち越す。ここで落とすと、保存実績だけが記録されてカタログが古いまま残り、
   * 保存した投稿が次回も「前回保存済み」にならない理由が利用者に伝わらない。
   */
  observationError: string | null;
  /** 導出待ちのタイマー。連続した操作で導出が何度も走るのを 1 回にまとめる */
  prepareTimer: ReturnType<typeof setTimeout> | null;
  /** review 画面に表示するエラー。選択状態は保ったまま出す */
  errorMessage: string | null;
};

export class OverlayController {
  private state: OverlayState = 'settings';
  /** 読み込み済みの差分ダウンロードの履歴 (Issue #56)。未読または無ければ null */
  private history: CreatorHistory | null = null;
  /** 履歴の読み込みの世代。遅れて解決した読み込みが新しい画面を書き換えないようにする */
  private historyGeneration = 0;
  /**
   * 削除の応答を待っている creator と、その応答の Promise。
   *
   * 削除の途中で始まった読み込みは、まだ消える前の storage を読む。世代だけで守ると、
   * パネルを閉じて開き直したときに新しい世代の読み込みが旧履歴を戻してしまう。
   *
   * Promise を持つのは、**収集がこれを待ってから読む**ため (理由は `acquireHistoryForCollect`)。
   */
  private readonly deletingCreators = new Map<string, Promise<unknown>>();
  /** 履歴を一度でも読み終えたか。設定画面の表示を「確認中」と分けるために持つ */
  private historyLoaded = false;
  /**
   * 収集フェーズ用と ZIP フェーズ用で AbortController を分ける (Issue #55)。
   *
   * 選択の確定を待つ区間 (review) を 1 つの controller で覆うと、「キャンセル」の意味が
   * 段階ごとに変わってしまう。収集用は collect() が返った時点で役目を終え、ZIP 用は
   * 確定時に新しく作る。
   */
  private collectAbort: AbortController | null = null;
  private downloadAbort: AbortController | null = null;
  /**
   * ZIP フェーズの実行世代。
   *
   * `AbortController` は確定の後 (`startDownloading`) に作られるので、確定の時点で確保する
   * 保存先ハンドルからは参照できない。ZIP の書き込みは中断されても最後まで走るため、
   * パネルを閉じて別の収集を始めた後に旧実行の書き込み完了が届きうる。その時点で「まだ現行か」を
   * 判定できるよう、確定時に採番して以降の判定に使う。
   */
  private downloadRunId = 0;
  private review: ReviewContext | null = null;
  private beforeUnload: ((e: BeforeUnloadEvent) => void) | null = null;
  private shadowRoot: ShadowRoot;
  private panelEl: HTMLElement | null = null;
  private readonly frame: PanelFrame;
  private pageType: PageType = null;
  /** 診断ログの操作の番号。遅れて届いた応答で、新しい表示を戻さない */
  private diagnosticsRequest = 0;
  /** 利用者の最後の操作が失敗した理由。次の操作が終わるか、設定画面を開き直すまで表示する */
  private diagnosticsError: string | null = null;

  constructor(hostEl: HTMLElement) {
    // ほかのタブで切り替えたときも、開いている設定画面の表示を合わせる
    diagnostics.setOnChange(() => void this.requestDiagnostics({ type: 'diagStatus' }));
    this.shadowRoot = hostEl.attachShadow({ mode: SHADOW_ROOT_MODE });
    const style = document.createElement('style');
    style.textContent = css;
    this.shadowRoot.appendChild(style);
    this.frame = new PanelFrame(this.shadowRoot);
  }

  getState(): OverlayState {
    return this.state;
  }

  private setState(state: OverlayState) {
    assertAllowedTransitionForTest(this.state, state, OVERLAY_TRANSITIONS[this.state]);
    this.state = state;
    publishTestState({ 'overlay-state': state });
  }

  /**
   * signal がまだ「現行の」実行のものかを返す。
   *
   * startCollecting / startDownloading は連続で呼ばれ得る (キャンセル直後に再度開始する等)。
   * この時、旧実行の非同期処理 (collect / downloadAsZip 内の Promise) が abort による reject で
   * 遅れて解決すると、旧実行のクロージャが持つ signal はまだ aborted のままだが、controller は
   * 既に新しい実行のものに差し替わっている。
   *
   * **画面の更新も観測状態の publish も、これを確かめてから行う。** 判定を後回しにすると、
   * 旧実行の集計やエラー表示が新実行のものを上書きする。
   * @param signal 判定対象の signal
   */
  private isCurrentCollect(signal: AbortSignal): boolean {
    return signal === this.collectAbort?.signal;
  }

  /** signal がまだ現行の ZIP フェーズのものかを返す。判定の理由は isCurrentCollect を参照 */
  private isCurrentDownload(signal: AbortSignal): boolean {
    return signal === this.downloadAbort?.signal;
  }

  /**
   * 収集結果を失う遷移 (リロード・ページ遷移) を警告する。
   *
   * 収集の開始から完了画面までの全区間で維持する。review 画面で失われるのも実害は同じで、
   * 選択に時間をかけている間ほど失うものが大きい (Issue #55 の要検討事項をここで決めている)。
   */
  private guardUnload() {
    if (this.beforeUnload) return;
    this.beforeUnload = (e: BeforeUnloadEvent) => {
      e.returnValue = 'downloading';
    };
    window.addEventListener('beforeunload', this.beforeUnload);
  }

  private releaseUnloadGuard() {
    if (!this.beforeUnload) return;
    window.removeEventListener('beforeunload', this.beforeUnload);
    this.beforeUnload = null;
  }

  setPageType(pageType: PageType) {
    // SPA 遷移で creator が変わったら、読み込み済みの履歴も進行中の読み込みも捨てる。
    // 残すと別の creator の保存実績を、この creator の設定画面に表示しうる (Issue #56)
    const previous = this.pageType;
    if (pageType?.creatorId !== previous?.creatorId) {
      this.history = null;
      this.historyLoaded = false;
      this.historyGeneration++;
    }
    this.pageType = pageType;
    // 設定画面を開いたまま遷移したら、移った先の内容で開き直す。
    // 前の表示を残すと、「収集」と「記録を削除」が、表示と違う対象に効く
    if (this.state === 'settings' && this.panelEl && !isSamePage(previous, pageType)) this.showPanel();
  }

  /** 対象の無いページへ移った。収集を始めた後は、集めた結果や書きかけの ZIP を失わせないように続ける */
  leavePage() {
    if (this.state === 'settings') this.hidePanel();
  }

  showPanel() {
    this.setState('settings');
    this.renderPanel();
    // 履歴の読み出しは storage への往復なので、画面を出してから追いつかせる。
    // 待ってから描画すると、パネルが開くまでに間が空く
    void this.loadHistory();
  }

  /**
   * 差分ダウンロードの履歴を読み込み、設定画面に反映する (Issue #56)。
   *
   * 読めなければ履歴が無いものとして扱う (`readCreatorHistory` が null に倒す)。
   * 読み込み中に画面が変わっていたら描画しない。
   */
  private async loadHistory() {
    const creatorId = this.pageType?.creatorId;
    if (creatorId === undefined) {
      this.historyLoaded = true;
      return;
    }
    this.historyLoaded = false;
    const generation = ++this.historyGeneration;
    const history = await readCreatorHistory(creatorId);
    // 世代だけでなく creator も突き合わせる。世代を上げずに creator が戻ってくる経路
    // (A → B → A) では世代の一致だけでは足りない
    if (this.historyGeneration !== generation || this.pageType?.creatorId !== creatorId) return;
    // 削除の応答を待っている間に読んだ値は、消える前の storage のものである
    if (this.deletingCreators.has(creatorId)) return;
    this.history = history;
    this.historyLoaded = true;
    if (this.state === 'settings') this.renderHistoryRow();
  }

  hidePanel() {
    // 進行中の ZIP フェーズはここで無効になる。以降その実行が届けても状態を触らせない
    this.downloadRunId++;
    this.collectAbort?.abort();
    this.collectAbort = null;
    this.downloadAbort?.abort();
    this.downloadAbort = null;
    this.discardReview();
    this.releaseUnloadGuard();
    this.frame.close();
    this.panelEl = null;
    this.setState('settings');
  }

  /** review 状態を破棄する。導出待ちのタイマーが残ると、既に閉じた画面に向けて publish が走る */
  private discardReview() {
    this.cancelPreparation();
    this.review = null;
  }

  private cancelPreparation() {
    const timer = this.review?.prepareTimer;
    if (timer === null || timer === undefined) return;
    clearTimeout(timer);
    if (this.review) this.review.prepareTimer = null;
  }

  private renderPanel() {
    this.hidePanel();
    this.panelEl = this.frame.open(() => {
      if (this.state === 'settings') this.hidePanel();
    });
    this.renderSettings();
  }

  /** 見出しを描き、中身を入れる要素を返す */
  private openScreen(panel: HTMLElement, kind: PanelKind, title: string, closable: boolean): HTMLElement {
    this.frame.showScreen(kind);
    const h2 = document.createElement('h2');
    h2.textContent = title;
    panel.appendChild(h2);
    if (closable) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'btn-close';
      closeBtn.title = '閉じる';
      closeBtn.setAttribute('aria-label', '閉じる');
      closeBtn.appendChild(createIcon('close', 20));
      closeBtn.addEventListener('click', () => this.hidePanel());
      panel.appendChild(closeBtn);
    }
    const body = document.createElement('div');
    body.className = 'panel-body';
    panel.appendChild(body);
    return body;
  }

  /** スクロールしても残る下端に、操作を並べる */
  private appendFooter(panel: HTMLElement, ...children: HTMLElement[]) {
    const footer = document.createElement('div');
    footer.className = 'panel-footer';
    footer.append(...children);
    panel.appendChild(footer);
  }

  private renderSettings() {
    if (!this.panelEl || !this.pageType) return;
    const isCreator = this.pageType.type === 'creator';
    const body = this.openScreen(this.panelEl, 'other', 'FANBOX Downloader', true);

    const target = document.createElement('p');
    target.className = 'panel-target';
    target.textContent = isCreator
      ? `@${this.pageType.creatorId} の投稿を集めて、保存するものを選びます`
      : `投稿 #${this.pageType.type === 'post' ? this.pageType.postId : ''} を読み込んで、保存する内容を選びます`;
    body.appendChild(target);

    const group = document.createElement('div');
    group.className = 'setting-group';
    body.appendChild(group);
    const advanced = document.createElement('details');
    advanced.className = 'settings-advanced';
    const advancedSummary = document.createElement('summary');
    advancedSummary.textContent = '詳細設定と診断ログ';
    const advancedGroup = document.createElement('div');
    advancedGroup.className = 'setting-group';
    advanced.append(advancedSummary, advancedGroup);
    body.appendChild(advanced);

    let ignoreFreeCheckbox: HTMLInputElement | undefined;
    let limitInput: HTMLInputElement | undefined;
    let intervalInput: HTMLInputElement | undefined;

    if (isCreator) {
      ignoreFreeCheckbox = buildSwitch();
      group.appendChild(buildSettingRow('無料の投稿を除外', ignoreFreeCheckbox));

      limitInput = buildNumberInput({ min: 0 });
      limitInput.placeholder = '無制限';
      group.appendChild(buildSettingRow('収集する件数の上限', limitInput));

      intervalInput = buildNumberInput({ min: 100, max: 2000, step: 50 });
      intervalInput.value = '500';
      advancedGroup.appendChild(
        buildSettingRow('投稿情報の取得間隔 (ミリ秒)', intervalInput, '投稿を 1 件ずつ読み込む間隔 (100〜2000)'),
      );
    }

    // 履歴の行は読み込みが済んでから埋める。ここでは器だけ置く
    const historyRow = document.createElement('div');
    historyRow.id = 'history-row';
    group.appendChild(historyRow);
    this.renderHistoryRow();

    const mediaConcurrencyInput = buildNumberInput({ min: 1, max: MAX_MEDIA_CONCURRENCY, step: 1 });
    mediaConcurrencyInput.value = String(DEFAULT_MEDIA_CONCURRENCY);
    advancedGroup.appendChild(
      buildSettingRow(
        '同時に取得するファイルの数',
        mediaConcurrencyInput,
        `画像、カバー、添付ファイルを並行して取得する数 (1〜${MAX_MEDIA_CONCURRENCY})`,
      ),
    );

    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.json,application/json';
    importInput.hidden = true;
    const importRow = document.createElement('div');
    importRow.className = 'setting-row';
    const importText = document.createElement('span');
    importText.className = 'setting-text';
    importText.textContent = '投稿情報ファイルを読み込む';
    const importNote = document.createElement('span');
    importNote.className = 'setting-note';
    importNote.textContent =
      '選択画面で書き出したファイルを使い、収集せずに選択画面へ進みます。このクリエイターのファイルだけ読み込めます。';
    importText.appendChild(importNote);
    const importBtn = this.buildActionButton('ファイルを選ぶ', () => importInput.click());
    importInput.addEventListener('change', () => {
      const file = importInput.files?.[0];
      importInput.value = '';
      if (file) void this.importCollectionFile(file, importBtn);
    });
    importRow.append(importText, importBtn, importInput);
    advancedGroup.appendChild(importRow);

    const importError = document.createElement('p');
    importError.className = 'review-error';
    importError.id = 'import-error';
    importError.hidden = true;
    advancedGroup.appendChild(importError);

    const diagnosticsSection = document.createElement('section');
    diagnosticsSection.id = 'diagnostics';
    advancedGroup.appendChild(diagnosticsSection);
    this.diagnosticsError = null;
    this.renderDiagnostics(null);
    void this.requestDiagnostics({ type: 'diagStatus' });

    const collectBtn = document.createElement('button');
    collectBtn.className = 'btn-primary';
    // 保存先の確保はここではなく review 画面の確定時に行うので、この操作は収集までしか進めない
    collectBtn.textContent = '投稿を収集';
    collectBtn.addEventListener('click', () => {
      if (!this.pageType) return;
      const settings: CollectorSettings = {
        isIgnoreFree: ignoreFreeCheckbox?.checked ?? false,
        limit: limitInput?.value ? Number.parseInt(limitInput.value, 10) : null,
        apiIntervalMs: intervalInput?.value ? Number.parseInt(intervalInput.value, 10) : null,
        mediaConcurrency: mediaConcurrencyInput.value
          ? Number.parseInt(mediaConcurrencyInput.value, 10)
          : DEFAULT_MEDIA_CONCURRENCY,
      };
      const ignoreHistory =
        (this.shadowRoot.getElementById('history-ignore') as HTMLInputElement | null)?.checked ?? false;
      this.startCollecting(settings, ignoreHistory);
    });
    this.appendFooter(this.panelEl, collectBtn);
  }

  /**
   * 設定画面の履歴の行を描く (Issue #56)。
   *
   * **表示は「取得済み」ではなく「前回保存済み」とする。** 拡張が主張できるのは
   * 「この拡張が日時 X の ZIP 生成で当該エントリの書き込み完了を確認した」までで、
   * その ZIP が今も存在するとは主張できない。
   */
  private renderHistoryRow() {
    const row = this.shadowRoot.getElementById('history-row');
    if (!row) return;
    const summary = document.createElement('div');
    summary.className = 'setting-row';
    const text = document.createElement('span');
    text.className = 'setting-text';
    summary.appendChild(text);
    row.replaceChildren(summary);
    if (!this.historyLoaded) {
      text.textContent = '前回保存済みの記録を確認中';
      return;
    }
    const savedCount = this.history?.saved.length ?? 0;
    if (savedCount === 0) {
      text.textContent = '前回保存済みの記録はありません';
      return;
    }

    text.textContent = `前回保存済み: ${savedCount} 件`;
    const forgetBtn = this.buildActionButton('記録を削除', () => void this.forgetHistory(forgetBtn));
    forgetBtn.classList.add('is-danger');
    forgetBtn.id = 'history-forget';
    summary.appendChild(forgetBtn);

    const ignoreBox = buildSwitch();
    ignoreBox.id = 'history-ignore';
    row.appendChild(buildSettingRow('前回保存済みの投稿も選択した状態で表示', ignoreBox));
  }

  /**
   * この creator の履歴を消す (Issue #56 の利用者の操作)。
   *
   * 消してよいかは利用者に確かめる。消すと、次回は保存済みの投稿も選ばれた状態で始まり、
   * 後から編集された投稿は、過去の ZIP と違う archive 名になりうる。
   */
  private async forgetHistory(button: HTMLButtonElement) {
    const creatorId = this.pageType?.creatorId;
    if (creatorId === undefined) return;
    if (
      !confirm(
        `@${creatorId} の「前回保存済み」の記録を削除しますか (保存した ZIP は消えません。次回は、集めた投稿がすべて選択された状態で始まります)`,
      )
    )
      return;
    button.disabled = true;
    // 進行中の読み込みを無効にしてから消す。無効にしないと、削除の前に始まった読み込みが
    // 後から解決して、消したはずの履歴をメモリ上へ戻す
    const generation = ++this.historyGeneration;
    // メモリ上の履歴もここで落とす。落とさないと、応答を待つ間に描き直した設定画面に
    // 「削除したつもり」の履歴が表示される
    const previous = this.history;
    this.history = null;
    const pending = removeCreatorHistory(creatorId);
    this.deletingCreators.set(creatorId, pending);
    let response: HistoryResponse;
    try {
      response = await pending;
    } finally {
      this.deletingCreators.delete(creatorId);
    }
    // 削除を待つ間に別の creator へ移っていたら、こちらの状態には触らない
    if (this.pageType?.creatorId !== creatorId) return;
    if (!response.ok) {
      if (this.historyGeneration === generation) {
        // 消せていないので元に戻す。戻さないと、履歴があるのに設定画面が「記録はありません」と表示する
        this.history = previous;
        this.historyLoaded = true;
      } else {
        // 世代が進んでいる = この削除の間に読み込みが走っており、その結果は
        // `deletingCreators` で捨てられている。放っておくと storage には履歴があるのに
        // 画面もメモリも「履歴なし」のままになるので、読み直す
        void this.loadHistory();
      }
      if (this.state === 'settings') {
        button.disabled = false;
        button.textContent = `削除できません: ${response.error ?? '不明な理由'}`;
      }
      return;
    }
    // **削除の前に始まった読み込みをすべて無効にする。** `deletingCreators` は応答が返った
    // 時点で外れるので、それより後に解決した読み込みは素通りして削除済みの履歴を戻してしまう。
    // 世代を進めれば、削除より前に始まった読み込みは結果を捨てる
    this.historyGeneration++;
    this.history = null;
    // 読み込みを捨てたまま「確認中」で止めない
    this.historyLoaded = true;
    if (this.state === 'settings') this.renderHistoryRow();
  }

  /**
   * 設定画面の診断ログの欄を描く (Issue #78)。
   * @param status 保存済みの状態。まだ分からなければ null で、操作できない形で描く
   */
  private renderDiagnostics(status: DiagStatus | null, errorMessage: string | null = null) {
    const section = this.shadowRoot.getElementById('diagnostics');
    if (!section) return;
    const focusedId = section.contains(this.shadowRoot.activeElement) ? this.shadowRoot.activeElement?.id : undefined;
    section.innerHTML = '';

    const checkbox = buildSwitch();
    checkbox.id = 'diagnostics-enabled';
    checkbox.checked = status?.on ?? false;
    checkbox.disabled = status === null;
    // 状態を読めなかったときに、オフと読める表示にしない
    checkbox.indeterminate = status === null && errorMessage !== null;
    // 表示は service worker の応答を受けてから変える。先にオフと表示すると、
    // その後に、書き込みを待っていた記録が残りうる
    checkbox.addEventListener('click', (e) => {
      e.preventDefault();
      checkbox.disabled = true;
      void this.requestDiagnostics({ type: 'diagSetEnabled', on: !status?.on });
    });
    section.appendChild(
      buildSettingRow(
        '診断ログを記録する',
        checkbox,
        'エラーや遅さの原因を調べるために、時刻、かかった時間、件数、大きさ、エラーの種類をこのブラウザに保存します。クリエイター名、投稿名、URL、ファイル名は保存しません。外部へは送信しません。',
      ),
    );

    const row = document.createElement('div');
    row.className = 'setting-actions';
    const hasRecords = (status?.count ?? 0) > 0;
    const exportBtn = this.buildActionButton('診断ログを書き出す', () => {
      exportBtn.disabled = true;
      void this.requestDiagnostics({ type: 'diagExport' });
    });
    exportBtn.id = 'diagnostics-export';
    exportBtn.disabled = !hasRecords;
    row.appendChild(exportBtn);
    const clearBtn = this.buildActionButton('診断ログを削除', () => {
      if (!confirm('保存した診断ログをすべて削除しますか')) return;
      clearBtn.disabled = true;
      void this.requestDiagnostics({ type: 'diagClear' });
    });
    clearBtn.classList.add('is-danger');
    clearBtn.id = 'diagnostics-clear';
    clearBtn.disabled = !hasRecords;
    row.appendChild(clearBtn);
    if (hasRecords) {
      const size = document.createElement('span');
      size.className = 'setting-note';
      size.textContent = formatByteSize(status?.bytes ?? 0);
      row.appendChild(size);
    }
    section.appendChild(row);

    if (errorMessage !== null) {
      const error = document.createElement('p');
      error.className = 'review-error';
      error.textContent = `診断ログを操作できませんでした: ${errorMessage}`;
      section.appendChild(error);
      // 状態は設定画面を開くたびに読むので、閉じた詳細設定の中で失敗しうる
      section.closest('details')?.setAttribute('open', '');
    }
    // ほかのタブの記録が増えるたびに描き直すので、キーボードで操作している位置を保つ
    if (focusedId) this.shadowRoot.getElementById(focusedId)?.focus();
  }

  /** 診断ログの操作を service worker に頼み、終わった後の状態で欄を描き直す */
  private async requestDiagnostics(message: DiagMessage) {
    if (!this.shadowRoot.getElementById('diagnostics')) return;
    if (message.type !== 'diagStatus') {
      const response = await diagnostics.request(message);
      if (response.ok && response.units) {
        downloadJson(`fanbox-diagnostics-${formatFileTimestamp(new Date())}.json`, {
          format: 1,
          exportedAt: Date.now(),
          units: response.units,
        });
      }
      this.diagnosticsError = response.ok ? null : response.error;
    }
    // 操作の応答の状態は使わない。応答を待つ間に、ほかのタブが変えていることがある
    const request = ++this.diagnosticsRequest;
    const response = await diagnostics.request({ type: 'diagStatus' });
    // 後から始めた要求の応答のほうが新しい
    if (request !== this.diagnosticsRequest) return;
    if (response.ok) this.renderDiagnostics(response.status ?? null, this.diagnosticsError);
    else this.renderDiagnostics(null, this.diagnosticsError ?? response.error);
  }

  /** 投稿情報ファイルを検証して、通信せず通常の review へ復元する。 */
  private async importCollectionFile(file: File, button: HTMLButtonElement) {
    const pageCreatorId = this.pageType?.creatorId;
    if (pageCreatorId === undefined || this.state !== 'settings') return;
    // 読み込みの間に設定画面を閉じるか、ページを移って開き直したら、結果を今の画面へ持ち込まない
    const panel = this.panelEl;
    button.disabled = true;
    const errorEl = this.shadowRoot.getElementById('import-error');
    if (errorEl) errorEl.hidden = true;
    const run = diagnostics.startRun('import', { fileBytes: file.size });
    try {
      const value = JSON.parse(await file.text()) as unknown;
      const currentHistory = await acquireHistoryForCollect(this.deletingCreators.get(pageCreatorId), () =>
        readCreatorHistoryForCollect(pageCreatorId, undefined, run),
      );
      if (this.panelEl !== panel || this.state !== 'settings') return;
      const utils = new DownloadUtils();
      const plan = prepareHistoryPlan(utils, historyForCollect(currentHistory, pageCreatorId));
      const imported = restoreCollectionFile(value, utils, plan.allocator, plan.history);
      if (imported.creatorId !== pageCreatorId) {
        throw new Error(`このページは @${pageCreatorId} ですが、ファイルは @${imported.creatorId} のものです`);
      }
      this.guardUnload();
      this.enterReview(pageCreatorId, imported.result, null, false, run, DEFAULT_MEDIA_CONCURRENCY);
      run.end('ok', { posts: imported.result.addedPostCount });
    } catch (error) {
      run.fail('read-file', error);
      run.end('failed');
      if (this.panelEl !== panel || this.state !== 'settings') return;
      if (errorEl) {
        errorEl.textContent = error instanceof Error ? error.message : String(error);
        errorEl.hidden = false;
      }
      button.disabled = false;
    } finally {
      // 読み込みの途中で画面が変わった
      run.end('aborted');
    }
  }

  private renderCollecting() {
    if (!this.panelEl) return;
    const body = this.openScreen(this.panelEl, 'other', '投稿情報を収集中', false);

    const progress = document.createElement('p');
    progress.className = 'progress-value';
    progress.id = 'collect-progress';
    progress.textContent = '準備中';
    const { track, fill } = buildProgressBar('collect-progress-fill');
    fill.classList.add('is-waiting');
    body.append(progress, track);

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn-secondary';
    cancelBtn.textContent = 'キャンセル';
    cancelBtn.addEventListener('click', () => {
      this.collectAbort?.abort();
      this.hidePanel();
    });
    this.appendFooter(this.panelEl, cancelBtn);
  }

  /**
   * review 画面を組み立てる (Issue #55)。
   *
   * 選択の SoT は `ReviewContext.selection` であり、チェックボックスの状態ではない。
   * 絞り込みから外れた投稿の行は DOM に無く、対象が無い項目のチェックは外して見せるため、
   * DOM を SoT にすると、絞り込みや別の項目の操作だけで選択が変わってしまう。
   */
  private renderReview() {
    const ctx = this.review;
    if (!this.panelEl || !ctx) return;
    const body = this.openScreen(this.panelEl, 'review', 'ダウンロード対象を選択', true);

    const warning = buildReviewWarning(ctx.result);
    if (warning) {
      const notice = document.createElement('p');
      notice.id = 'review-warning';
      notice.textContent = warning;
      body.appendChild(notice);
    }

    const restricted = buildRestrictedLine(ctx.result.postFailures);
    if (restricted) {
      const restrictedEl = document.createElement('p');
      restrictedEl.className = 'progress-text';
      restrictedEl.id = 'review-restricted';
      restrictedEl.textContent = restricted;
      body.appendChild(restrictedEl);
    }

    body.append(...this.buildContentSection(ctx), ...this.buildPostSection(ctx));

    const error = document.createElement('p');
    error.className = 'review-error';
    error.id = 'review-error';
    error.hidden = true;

    const exportPanel = document.createElement('div');
    exportPanel.className = 'review-export';
    exportPanel.hidden = true;
    const exportNote = document.createElement('p');
    exportNote.className = 'review-note';
    exportNote.id = 'review-export-note';
    exportNote.textContent = `選択に関わらず、集めた投稿 ${ctx.posts.length} 件すべてを書き出します。次回はこのファイルから、収集せずにこの画面を開けます。投稿本文と、画像やファイルの直接リンクが含まれるため、公開しないでください。`;
    const exportBtn = this.buildActionButton('ファイルに保存', () => this.exportCollectionFile(ctx));
    exportBtn.className = 'btn-secondary';
    exportBtn.setAttribute('aria-describedby', exportNote.id);
    exportPanel.append(exportNote, exportBtn);
    // 狭いパネルで下端の操作が一覧の高さを奪わないよう、開いた説明は中身の側に置く
    body.appendChild(exportPanel);

    const summary = document.createElement('div');
    summary.className = 'review-summary';
    const counts = document.createElement('p');
    counts.className = 'review-counts';
    counts.id = 'review-counts';
    const size = document.createElement('p');
    size.className = 'progress-text';
    size.id = 'review-size';
    summary.append(counts, size);

    const exportToggle = this.buildActionButton('投稿情報の書き出し', () => {
      exportPanel.hidden = !exportPanel.hidden;
      exportToggle.setAttribute('aria-expanded', String(!exportPanel.hidden));
      if (exportPanel.hidden) return;
      // 説明は一覧の後ろに開き、Tab の順では確定ボタンが先になるので、フォーカスを移す
      exportPanel.scrollIntoView({ block: 'nearest' });
      exportBtn.focus();
    });
    exportToggle.setAttribute('aria-expanded', 'false');

    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'btn-primary';
    confirmBtn.id = 'review-confirm';
    confirmBtn.addEventListener('click', () => this.confirmReview(confirmBtn));
    this.appendFooter(this.panelEl, error, summary, exportToggle, confirmBtn);

    this.renderPostList();
    // 初期選択に対する導出もここから始める。ハンドラが読むだけで済む状態を最初から作る
    this.onSelectionChanged();
  }

  /** 現在の収集結果を、後から review へ戻せる JSON ファイルとして保存する。 */
  private exportCollectionFile(ctx: ReviewContext) {
    downloadJson(
      `${new DownloadUtils().encodeFileName(ctx.creatorId)}-fanbox-posts.json`,
      createCollectionFile(ctx.creatorId, ctx.result),
    );
  }

  /** 投稿本文、カバー、添付拡張子の選択欄を組み立てる。 */
  private buildContentSection(ctx: ReviewContext): HTMLElement[] {
    const headingRow = document.createElement('div');
    headingRow.className = 'review-heading';
    const heading = document.createElement('h3');
    heading.textContent = '保存する内容';
    const note = document.createElement('p');
    note.className = 'review-note';
    note.textContent = '選択中の投稿に含まれる件数です。0 件の種類は、それを含む投稿を選ぶと選べます。';
    headingRow.append(heading, note);

    const chips = document.createElement('div');
    chips.className = 'review-chip-list';
    const buildChip = (onChange: (checked: boolean) => void) => {
      const label = document.createElement('label');
      label.className = 'review-chip';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.addEventListener('change', () => {
        onChange(box.checked);
        this.onSelectionChanged();
      });
      const text = document.createElement('span');
      label.append(box, text);
      return { label, box, text };
    };
    const body = buildChip((checked) => {
      ctx.selection.includeBody = checked;
    });
    body.box.id = 'review-body';
    body.text.id = 'review-body-label';
    const cover = buildChip((checked) => {
      ctx.selection.includeCover = checked;
    });
    cover.box.id = 'review-cover';
    cover.text.id = 'review-cover-label';

    const list = document.createElement('div');
    list.id = 'review-extension-list';
    // 項目は全投稿の拡張子から決まり、選択では増減しない。件数と可否は renderContentOptions が書く
    const extensions = listExtensionOptions(ctx.posts);
    for (const { extension } of extensions) {
      const { label } = buildChip((checked) => {
        if (checked) ctx.selection.extensions.add(extension);
        else ctx.selection.extensions.delete(extension);
      });
      list.appendChild(label);
    }
    chips.append(body.label, cover.label, list);
    if (extensions.length > 0) return [headingRow, chips];

    const empty = document.createElement('p');
    empty.className = 'progress-text';
    empty.textContent = '添付を持つ投稿がありません';
    return [headingRow, chips, empty];
  }

  /** 投稿選択に応じて内容オプションの件数・checked・disabled を更新する。 */
  private renderContentOptions() {
    const ctx = this.review;
    if (!ctx) return;
    const availability = countContentAvailability(ctx.posts, ctx.selection.postIds);
    const updateToggle = (id: string, labelId: string, desired: boolean, count: number, label: string) => {
      const box = this.shadowRoot.getElementById(id) as HTMLInputElement | null;
      const text = this.shadowRoot.getElementById(labelId);
      if (box) {
        box.disabled = count === 0;
        box.checked = count > 0 && desired;
      }
      if (text) text.textContent = `${label} (${count})`;
    };
    updateToggle('review-body', 'review-body-label', ctx.selection.includeBody, availability.bodyCount, '投稿本文');
    updateToggle(
      'review-cover',
      'review-cover-label',
      ctx.selection.includeCover,
      availability.coverCount,
      'カバー画像',
    );

    const labels = this.shadowRoot.querySelectorAll('#review-extension-list > label');
    for (const [index, { extension, fileCount }] of availability.extensions.entries()) {
      const label = labels[index];
      const box = label.querySelector('input');
      const text = label.querySelector('span');
      if (!box || !text) continue;
      box.disabled = fileCount === 0;
      box.checked = fileCount > 0 && ctx.selection.extensions.has(extension);
      text.textContent = `${extension === '' ? NO_EXTENSION_LABEL : extension} (${fileCount})`;
    }
  }

  /** 投稿の検索・一括操作・一覧を組み立てる */
  private buildPostSection(ctx: ReviewContext): HTMLElement[] {
    const filter = document.createElement('div');
    filter.className = 'review-filter';

    const search = document.createElement('input');
    search.type = 'search';
    search.id = 'review-search';
    search.className = 'review-search';
    search.placeholder = 'タイトルか投稿 ID で絞り込み';
    search.addEventListener('input', () => {
      ctx.query = search.value;
      this.renderPostList();
    });
    filter.appendChild(search);

    const dateRow = document.createElement('div');
    dateRow.className = 'review-date-filter';
    const dateField = document.createElement('select');
    dateField.id = 'review-date-field';
    dateField.setAttribute('aria-label', '絞り込みに使う日付');
    for (const [value, label] of [
      ['updated', '更新日'],
      ['published', '公開日'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      dateField.appendChild(option);
    }
    dateField.value = ctx.dateField;
    dateField.addEventListener('change', () => {
      ctx.dateField = dateField.value === 'published' ? 'published' : 'updated';
      this.renderPostList();
    });
    dateRow.appendChild(dateField);
    const from = document.createElement('input');
    from.type = 'date';
    from.id = 'review-date-from';
    from.title = 'この日以降 (含む)';
    from.setAttribute('aria-label', '開始日');
    from.addEventListener('change', () => {
      ctx.dateFrom = from.value;
      this.renderPostList();
    });
    dateRow.appendChild(from);
    const to = document.createElement('input');
    to.type = 'date';
    to.id = 'review-date-to';
    to.title = 'この日以前 (含む)。開始日と同じ日にすると 1 日指定';
    to.setAttribute('aria-label', '終了日');
    to.addEventListener('change', () => {
      ctx.dateTo = to.value;
      this.renderPostList();
    });
    dateRow.appendChild(document.createTextNode('〜'));
    dateRow.appendChild(to);
    filter.appendChild(dateRow);

    const actions = document.createElement('div');
    actions.className = 'review-actions';
    // 操作は 全選択 / 全解除 / 検索結果の選択 / 検索結果の解除 / 検索結果だけの選択 の 5 つに限る。
    // 反転は、現在の選択を確認しないまま大きく変えてしまいやすいため入れない。
    actions.appendChild(
      this.buildActionButton('全選択', () => {
        for (const post of ctx.posts) ctx.selection.postIds.add(post.postId);
        this.onSelectionChanged();
      }),
    );
    actions.appendChild(
      this.buildActionButton('全解除', () => {
        ctx.selection.postIds.clear();
        this.onSelectionChanged();
      }),
    );
    const selectMatched = this.buildActionButton('検索結果も選択', () => {
      for (const post of this.filteredReviewPosts(ctx)) ctx.selection.postIds.add(post.postId);
      this.onSelectionChanged();
    });
    selectMatched.id = 'review-select-matched';
    actions.appendChild(selectMatched);
    const clearMatched = this.buildActionButton('検索結果の選択を外す', () => {
      for (const post of this.filteredReviewPosts(ctx)) ctx.selection.postIds.delete(post.postId);
      this.onSelectionChanged();
    });
    clearMatched.id = 'review-clear-matched';
    actions.appendChild(clearMatched);
    const selectOnlyMatched = this.buildActionButton('検索結果だけを選択', () => {
      selectOnlyPosts(ctx.selection, this.filteredReviewPosts(ctx));
      this.onSelectionChanged();
    });
    selectOnlyMatched.id = 'review-select-only-matched';
    actions.appendChild(selectOnlyMatched);

    const range = document.createElement('h3');
    range.id = 'review-range';
    const bar = document.createElement('div');
    bar.className = 'review-bar';
    const hidden = document.createElement('p');
    hidden.id = 'review-hidden-selected';
    hidden.className = 'progress-text';
    bar.append(range, hidden, actions);

    const list = document.createElement('ul');
    list.className = 'review-post-list';
    list.id = 'review-list';
    return [filter, bar, list];
  }

  private filteredReviewPosts(ctx: ReviewContext): PostSummary[] {
    return filterPosts(ctx.posts, {
      query: ctx.query,
      dateField: ctx.dateField,
      from: ctx.dateFrom,
      to: ctx.dateTo,
    });
  }

  private buildActionButton(label: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn-link';
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
  }

  /**
   * 絞り込みに一致した投稿の行をすべて並べる。CSS のスクロール領域内に収める。
   *
   * 行の要素は使い回す。作り直すと、開いた「ファイル一覧」が絞り込みのたびに閉じる。
   */
  private renderPostList() {
    const ctx = this.review;
    const list = this.shadowRoot.getElementById('review-list');
    const range = this.shadowRoot.getElementById('review-range');
    if (!ctx || !list) return;

    const matched = this.filteredReviewPosts(ctx);
    const rows = matched.map((post) => {
      const row = ctx.postRows.get(post) ?? this.buildPostRow(ctx, post);
      ctx.postRows.set(post, row);
      this.refreshPostRow(ctx, post, row);
      return row.item;
    });
    list.replaceChildren(...rows);

    const hasQuery = ctx.query.trim() !== '' || ctx.dateFrom !== '' || ctx.dateTo !== '';
    if (range) range.textContent = describeMatchedCount(matched.length, ctx.posts.length, hasQuery);
    for (const id of ['review-select-matched', 'review-clear-matched', 'review-select-only-matched']) {
      const button = this.shadowRoot.getElementById(id);
      // 検索語が無いときは「検索結果」が全件と同義になり、全選択 / 全解除と区別が付かない
      if (button) button.hidden = !hasQuery;
    }
    this.renderHiddenSelection(ctx, matched);
  }

  /** 絞り込みで隠れた投稿も保存されるので、選んだままの件数を一覧の上に出す */
  private renderHiddenSelection(ctx: ReviewContext, matched: PostSummary[]) {
    const el = this.shadowRoot.getElementById('review-hidden-selected');
    if (!el) return;
    const count = countSelection(ctx.posts, ctx.selection).postCount - countSelection(matched, ctx.selection).postCount;
    el.hidden = count === 0;
    el.textContent = `表示していない投稿も ${count} 件選択中`;
  }

  /** 投稿の行を組み立てる。選択で変わる部分は refreshPostRow が書く */
  private buildPostRow(ctx: ReviewContext, post: PostSummary): PostRow {
    const item = document.createElement('li');
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.addEventListener('change', () => {
      if (box.checked) {
        ctx.selection.postIds.add(post.postId);
      } else {
        ctx.selection.postIds.delete(post.postId);
      }
      this.onSelectionChanged();
    });
    label.appendChild(box);
    const title = document.createElement('span');
    title.className = 'review-post-title';
    const url = postPageUrl(ctx.creatorId, post.postId);
    if (url === null) {
      title.textContent = post.name;
    } else {
      // label の中のリンクは、クリックしても label の動作 (チェックの切り替え) を起こさない (HTML 仕様の
      // interactive content の扱い)。そのため stopPropagation や label の外への移動は要らない。
      // span で包むのは、行の余白まで広がる要素をリンクにすると、余白のクリックでも投稿が開くためである
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      // 題名が空だとリンクの幅が 0 になり、押せない
      link.textContent = post.name || '(無題)';
      title.appendChild(link);
    }
    const saved = document.createElement('span');
    saved.className = 'review-saved';
    saved.textContent = '前回保存済み';
    title.append(' ', saved);
    label.appendChild(title);
    const meta = document.createElement('span');
    meta.className = 'review-post-meta';
    const published = localDateKey(post.publishedDatetime);
    const updated = localDateKey(post.updatedDatetime);
    const facts = [
      ...(published ? [`公開 ${published}`] : []),
      ...(updated ? [`更新 ${updated}`] : []),
      `ファイル ${post.files.length} 件`,
      ...(post.cover ? ['カバーあり'] : []),
      `#${post.postId}`,
    ];
    meta.textContent = facts.join('・');
    label.appendChild(meta);
    item.appendChild(label);

    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'ファイル一覧';
    details.appendChild(summary);
    const files = document.createElement('ul');
    const body = document.createElement('li');
    body.textContent = '投稿本文 → index.html';
    files.appendChild(body);
    if (post.cover)
      files.appendChild(this.buildAssetDetail('カバー', post.cover.name, post.cover.extension, post.cover.metadata));
    for (const file of post.files) {
      files.appendChild(
        this.buildAssetDetail(file.key.kind === 'image' ? '画像' : '添付', file.name, file.extension, file.metadata),
      );
    }
    const metadata = document.createElement('li');
    metadata.textContent = '投稿データ → post.json';
    files.appendChild(metadata);
    details.appendChild(files);
    item.appendChild(details);
    return { item, box, saved };
  }

  /** 投稿の行のチェック、可否、前回保存済みの表示を、現在の選択に合わせる */
  private refreshPostRow(ctx: ReviewContext, post: PostSummary, { item, box, saved: savedMark }: PostRow) {
    const available = hasSelectedContent(post, ctx.selection);
    const saved = ctx.isSaved(post, ctx.result.listedRevisions.get(post.postId) ?? null, ctx.selection);
    item.classList.toggle('is-disabled', !available);
    item.classList.toggle('is-saved', saved);
    box.disabled = !available;
    box.checked = available && ctx.selection.postIds.has(post.postId);
    savedMark.hidden = !saved;
  }

  private buildAssetDetail(
    kind: string,
    name: string,
    extension: string,
    metadata: { readonly size?: number; readonly width?: number; readonly height?: number },
  ): HTMLLIElement {
    const item = document.createElement('li');
    const dimensions =
      metadata.width !== undefined && metadata.height !== undefined ? ` / ${metadata.width}×${metadata.height}` : '';
    const size = metadata.size === undefined ? 'サイズ不明' : formatByteSize(metadata.size);
    item.textContent = `${kind}: ${name}${extension} / ${size}${dimensions}`;
    return item;
  }

  /**
   * 選択が変わったときの処理。
   *
   * 導出 (`project`) はここでは行わず、操作が止まってから走らせる。1000 投稿規模では
   * `project()` だけで 100 ms 近くかかるため、チェックのたびに走らせるとメインスレッドが
   * 目に見えて止まる。
   */
  private onSelectionChanged() {
    const ctx = this.review;
    if (!ctx) return;
    ctx.prepared = null;
    ctx.errorMessage = null;
    if (ctx.prepareTimer !== null) clearTimeout(ctx.prepareTimer);
    ctx.prepareTimer = setTimeout(() => {
      ctx.prepareTimer = null;
      this.prepareProjection(ctx);
    }, PROJECTION_DEBOUNCE_MS);
    this.renderContentOptions();
    // 絞り込みから外れている行は、次に並べるときに renderPostList が合わせる
    const matched = this.filteredReviewPosts(ctx);
    for (const post of matched) {
      const row = ctx.postRows.get(post);
      if (row) this.refreshPostRow(ctx, post, row);
    }
    this.renderHiddenSelection(ctx, matched);
    this.refreshReviewSummary();
  }

  /**
   * 選択からダウンロード対象を導出し、ZIP 入力として受け付けられる形かまで確かめる。
   *
   * `showSaveFilePicker` は呼ぶだけで新規ファイルを作るため、導出や検証で落ちる可能性を
   * picker より前に潰しておく。ここで落ちた場合は確定ボタンを無効のままにする。
   * @param ctx 導出対象の review 状態
   */
  private prepareProjection(ctx: ReviewContext) {
    // 導出待ちの間にパネルが閉じられた、または再収集された場合は捨てる
    if (this.review !== ctx) return;
    try {
      const json = ctx.result.downloadObject.project(toSelection(ctx.posts, ctx.selection));
      const { manifest } = preflightDownload(json);
      ctx.prepared = { json, manifest };
      ctx.errorMessage = null;
    } catch (e) {
      console.error('ダウンロード対象の導出に失敗:', e);
      ctx.prepared = null;
      ctx.errorMessage = `${PROJECTION_FAILED_MESSAGE}: ${e instanceof Error ? e.message : String(e)}`;
    }
    // 件数は選択が変わった時点で更新済みで、導出では変わらない。ここで数え直さない
    this.refreshConfirmState();
  }

  /** 件数とサイズを現在の選択に合わせる */
  private refreshReviewSummary() {
    const ctx = this.review;
    if (!ctx) return;
    const counts = countSelection(ctx.posts, ctx.selection);

    const countsEl = this.shadowRoot.getElementById('review-counts');
    if (countsEl) countsEl.textContent = describeSelectionCounts(counts);
    const sizeEl = this.shadowRoot.getElementById('review-size');
    if (sizeEl) sizeEl.textContent = describeSizeEstimate(counts);
    const confirmBtn = this.shadowRoot.getElementById('review-confirm');
    if (confirmBtn) {
      confirmBtn.textContent = counts.postCount > 0 ? `ダウンロード (${counts.postCount} 件)` : 'ダウンロード';
    }
    publishTestState({
      'selected-post-count': String(counts.postCount),
      'selected-body-count': String(counts.bodyCount),
      'selected-file-count': String(counts.fileCount),
      'selected-cover-count': String(counts.coverCount),
    });
    this.refreshConfirmState();
  }

  /** エラー表示と確定ボタンの可否を更新する。件数の再集計を伴わない */
  private refreshConfirmState() {
    const ctx = this.review;
    if (!ctx) return;
    const errorEl = this.shadowRoot.getElementById('review-error');
    if (errorEl) {
      errorEl.textContent = ctx.errorMessage ?? '';
      errorEl.hidden = ctx.errorMessage === null;
    }
    const confirmBtn = this.shadowRoot.getElementById('review-confirm') as HTMLButtonElement | null;
    if (confirmBtn) {
      // 投稿が 0 件なら picker を出さない。押せてしまうと、書くものが無いのに新規ファイルだけ作る。
      // 収集済みの投稿から作った集合なので、要素があれば必ずどれかの投稿に対応する
      confirmBtn.disabled = effectivePostIds(ctx.posts, ctx.selection).size === 0 || ctx.prepared === null;
    }
  }

  /**
   * review の確定。**`pickSaveHandle` より前に await も重い処理も置かないこと。**
   *
   * `showSaveFilePicker` はユーザアクティベーションが有効な間しか開けない。導出と検証は
   * `prepareProjection` が選択のたびに済ませてあるので、ここは読むだけで済む。
   * @param confirmBtn 二重操作を防ぐために無効化する確定ボタン
   */
  private confirmReview(confirmBtn: HTMLButtonElement) {
    const ctx = this.review;
    if (!ctx || ctx.prepared === null) return;
    const prepared = ctx.prepared;
    const runId = ++this.downloadRunId;
    confirmBtn.disabled = true;
    const run = diagnostics.startRun('zip', { mediaConcurrency: ctx.mediaConcurrency }, ctx.sourceRun);
    run.setSnapshot(() => ({ key: 'picker', fields: { stage: 'picker' } }));
    const pickedAt = performance.now();
    pickSaveHandle(ctx.creatorId, () => this.downloadRunId === runId)
      .then((handle) => {
        run.record('stage', { stage: 'picker', ms: performance.now() - pickedAt });
        if (this.downloadRunId !== runId || this.review !== ctx) {
          // 保存先を選んでいる間に review が閉じられた。書き込みは始めないので、picker が作った空のファイルを残さない
          void discardEmptySaveFile(handle);
          run.end('aborted');
          return;
        }
        this.startDownloading(ctx, runId, prepared, handle, run);
      })
      .catch((e: unknown) => {
        const canceled = describePickerFailure(e) === null;
        if (!canceled) run.fail('picker', e);
        run.end(canceled ? 'aborted' : 'failed');
        if (this.downloadRunId !== runId || this.review !== ctx) return;
        // 失敗しても選択状態 (ctx.selection) には触れない。選び直せば同じ対象で再試行できる
        confirmBtn.disabled = false;
        const message = describePickerFailure(e);
        // 保存先の選択をやめただけなら、文言も出さずに review に留まる
        if (message === null) return;
        console.error('ファイル保存先の取得に失敗:', e);
        ctx.errorMessage = message;
        this.refreshConfirmState();
      });
  }

  private renderDownloading() {
    if (!this.panelEl) return;
    const body = this.openScreen(this.panelEl, 'other', 'ダウンロード中', false);

    const head = document.createElement('div');
    head.className = 'progress-head';
    const percent = document.createElement('p');
    percent.className = 'progress-value';
    percent.id = 'dl-percent';
    percent.textContent = '0%';
    const remain = document.createElement('p');
    remain.className = 'progress-text';
    remain.id = 'dl-remain';
    remain.textContent = '残りおよそ -:--';
    head.append(percent, remain);
    // ファイルの番号は投稿の中の番号なので、どの投稿かと並べて出す
    const lines = ['dl-post', 'dl-current'].map((id) => {
      const line = document.createElement('p');
      line.className = 'progress-text progress-current';
      line.id = id;
      return line;
    });
    body.append(head, buildProgressBar('dl-progress-fill').track, ...lines);

    const logDetails = document.createElement('details');
    logDetails.className = 'log-details';
    const logSummary = document.createElement('summary');
    logSummary.textContent = 'ログ';
    // textarea は追記のたびに全文を書き戻すので、行の要素を足していく
    const logArea = document.createElement('div');
    logArea.className = 'log-area';
    logArea.id = 'dl-log';
    logArea.tabIndex = 0;
    // div の全選択はページ全体に及ぶので、ログの中だけに限る
    logArea.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'a') return;
      e.preventDefault();
      window.getSelection()?.selectAllChildren(logArea);
    });
    // 閉じている間は末尾へ送れないので、開いたときに合わせる
    logDetails.addEventListener('toggle', () => {
      logArea.scrollTop = logArea.scrollHeight;
    });
    logDetails.append(logSummary, logArea);
    body.appendChild(logDetails);

    const stopBtn = document.createElement('button');
    stopBtn.className = 'btn-secondary';
    stopBtn.textContent = 'ここまでの分を保存して終了';
    stopBtn.addEventListener('click', () => {
      // 二重操作 (連打・非同期の停止処理中の再クリック) を防ぐため即座に無効化する。
      // hidePanel() はここでは呼ばない: 全破棄ではなく、downloadZip が閉じた
      // 部分保存の ZIP を活かして完了画面へ遷移させたいため (startDownloading 側で処理する)。
      stopBtn.disabled = true;
      this.downloadAbort?.abort();
    });
    this.appendFooter(this.panelEl, stopBtn);
  }

  private renderComplete(message: string, failed: boolean, failures?: HTMLElement) {
    if (!this.panelEl) return;
    const body = this.openScreen(this.panelEl, 'other', failed ? 'エラー' : '完了', false);

    const tone = failed ? 'error' : completeTone(message);
    const result = document.createElement('div');
    result.className = `result is-${tone}`;
    const text = document.createElement('div');
    text.className = 'result-text';
    const [headline, ...lines] = message.split('\n');
    const strong = document.createElement('strong');
    strong.textContent = headline;
    text.appendChild(strong);
    if (lines.length > 0) {
      const list = document.createElement('ul');
      for (const line of lines) {
        const item = document.createElement('li');
        item.textContent = line;
        list.appendChild(item);
      }
      text.appendChild(list);
    }
    result.append(createIcon(tone === 'success' ? 'success' : 'caution'), text);
    body.appendChild(result);
    if (failures) body.appendChild(failures);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn-primary';
    closeBtn.textContent = '閉じる';
    closeBtn.addEventListener('click', () => this.hidePanel());
    this.appendFooter(this.panelEl, closeBtn);
  }

  /**
   * 完了画面へ遷移する。ここから先はページを離れても失うものが無いので unload の警告も外す。
   *
   * 収集結果も併せて捨てる。完了画面が使う値は呼び出し側で既に取り出してあり、保持し続けると
   * 大きいクリエイターでは投稿・アセット・導出結果を抱えたまま画面を閉じるまで解放されない。
   */
  private finish(message: string, failed = false, failures?: HTMLElement) {
    this.releaseUnloadGuard();
    this.discardReview();
    this.setState('complete');
    this.renderComplete(message, failed, failures);
  }

  private async startCollecting(settings: CollectorSettings, includePreviouslySaved = false) {
    // 収集の途中でページが変わっても、始めたときの対象を集める
    const pageType = this.pageType;
    if (!pageType) return;
    resetTestState();
    // 新しい収集を始めた時点で、前の ZIP フェーズの結果は観測状態に載せてはいけない
    this.downloadRunId++;
    // 前の収集が走ったままなら止める。止めずに差し替えると、旧実行の signal が aborted に
    // ならないまま進み、集計を publish して review を上書きしうる
    this.collectAbort?.abort();
    this.discardReview();
    this.setState('collecting');
    this.renderCollecting();
    this.collectAbort = new AbortController();
    const signal = this.collectAbort.signal;
    this.guardUnload();

    let stage: DiagWord = 'read-history';
    let done = 0;
    let total = 0;
    const run = diagnostics.startRun('collect', {
      creator: pageType.type === 'creator',
      ignoreFree: settings.isIgnoreFree,
      limit: settings.limit,
      apiIntervalMs: settings.apiIntervalMs,
      includePreviouslySaved,
    });
    run.setSnapshot(() => ({ key: `${stage}:${done}`, fields: { stage, done, total } }));

    try {
      // 進行中の削除を待ってから履歴を読み直す (理由は acquireHistoryForCollect の JSDoc)。
      // 保存先の確保は review の確定時なので、ここで待ってもユーザアクティベーションは失効しない
      const { creatorId } = pageType;
      const history = await acquireHistoryForCollect(this.deletingCreators.get(creatorId), () =>
        readCreatorHistoryForCollect(creatorId, signal, run),
      );
      if (!this.isCurrentCollect(signal)) return;
      const postId = pageType.type === 'post' ? pageType.postId : undefined;

      stage = 'collecting';
      const result = await collect(
        creatorId,
        postId,
        settings,
        (current, estimate) => {
          done = current;
          total = estimate;
          // await の後の判定ではコールバックに間に合わない。旧実行の進捗が新実行の画面を
          // 塗り替えないよう、呼び出しごとに現行かを見る
          if (!this.isCurrentCollect(signal)) return;
          const el = this.shadowRoot.getElementById('collect-progress');
          if (el) el.textContent = `${current} / 約 ${estimate} 件`;
          const fill = this.shadowRoot.getElementById('collect-progress-fill');
          if (fill && estimate > 0) {
            fill.classList.remove('is-waiting');
            fill.style.width = `${Math.min(100, (current / estimate) * 100)}%`;
          }
        },
        signal,
        historyForCollect(history, creatorId),
        // 編集検出と review での再選択に post.info が必要なので、保存実績があっても常に収集する。
        false,
        run,
      );

      if (!signal.aborted) {
        stage = 'history';
        run.flush();
      }

      // 状態に触る前に現行かを見る (ZIP フェーズと同じ順序)
      if (!this.isCurrentCollect(signal)) return;
      if (signal.aborted) {
        publishTestState({ aborted: '1' });
        return;
      }

      // 収集で分かったことは ZIP を作るかに関わらず記録する。review で保存せずに終えた回は ZIP を
      // 作らないので、ここで書かないと走査実績と最終利用時刻がその回だけ残らない
      const observationError = await recordObservation(creatorId, result, signal, run);
      if (!signal.aborted) {
        run.end(result.stoppedReason ? 'stopped' : 'ok', {
          reason: result.stoppedReason,
          posts: result.addedPostCount,
          unavailable: result.postFailures.unavailable,
          unsupported: result.postFailures.unsupported,
          apiFailed: result.postFailures.apiFailed,
          failedPages: result.failedPageCount,
        });
      }
      if (!this.isCurrentCollect(signal)) return;

      publishTestState({
        'added-post-count': String(result.addedPostCount),
        'unavailable-post-count': String(result.postFailures.unavailable),
        'unsupported-post-count': String(result.postFailures.unsupported),
        'api-failed-post-count': String(result.postFailures.apiFailed),
        'failed-page-count': String(result.failedPageCount),
        ...(result.stoppedReason ? { 'stopped-reason': result.stoppedReason } : {}),
      });

      if (result.addedPostCount === 0) {
        // 登録できた投稿が無いので review へ進まず、ZIP も保存しない (Issue #14)。
        // 保存先の確保は review の確定時に初めて行うので、0 バイトのファイルも作られない
        // (Issue #55 でこの経路の「空ファイルが残る」問題は解消した)
        this.finish(
          buildCompleteMessage({
            aborted: false,
            addedPostCount: result.addedPostCount,
            postFailures: result.postFailures,
            failedPageCount: result.failedPageCount,
            failedFileCount: 0,
            skippedByHistoryCount: result.skippedByHistoryPostIds.size,
            historyError: observationError,
          }),
        );
        return;
      }

      this.enterReview(creatorId, result, observationError, includePreviouslySaved, run, settings.mediaConcurrency);
    } catch (e) {
      if (!signal.aborted) {
        run.fail(stage, e);
        run.end('failed');
      }
      // hidePanel() や新しい収集が既に走っているなら、旧実行はここで降りる。
      // エラー表示も publish も新実行のものを上書きしてしまう
      if (!this.isCurrentCollect(signal)) return;
      if (signal.aborted) {
        publishTestState({ aborted: '1' });
        // 収集中のキャンセルは renderCollecting() のボタンが hidePanel() を伴うため、
        // 上の判定で弾かれてここには来ない。到達したなら契約違反なので素直にエラーを出す
        console.error('収集エラー (中断中の契約違反):', e);
        publishTestState({ error: '1' });
        this.finish(`エラーが発生しました: ${e instanceof Error ? e.message : String(e)}`, true);
        return;
      }
      if (isUnsupportedResponseError(e)) {
        // 未対応のレスポンス形式による中断 (Issue #14。内訳は isUnsupportedResponseError 参照)。
        // review へ進まないので保存先も確保せず、ZIP も空ファイルも残らない
        console.error('収集を中断しました (未対応のレスポンス形式):', e);
        publishTestState({ 'unsupported-response': '1' });
        this.finish(UNSUPPORTED_RESPONSE_HEADLINE, true);
        return;
      }
      console.error('収集エラー:', e);
      publishTestState({ error: '1' });
      this.finish(`エラーが発生しました: ${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      run.end('aborted');
      // 無条件に null 化すると、旧実行が遅れて解決した際に新実行の controller を消してしまう
      if (this.isCurrentCollect(signal)) {
        this.collectAbort = null;
      }
    }
  }

  /** 収集結果を review 画面に載せる。収集用の controller はここで役目を終える */
  private enterReview(
    creatorId: string,
    result: CollectResult,
    observationError: string | null,
    includePreviouslySaved: boolean,
    sourceRun: DiagRun,
    mediaConcurrency = DEFAULT_MEDIA_CONCURRENCY,
  ) {
    const posts = result.downloadObject.listPosts();
    const selectAll = createInitialSelection(posts);
    const isSaved = createSavedPostCheck(result.historyUsed);
    const savedPostIds = new Set(
      posts
        .filter((post) => isSaved(post, result.listedRevisions.get(post.postId) ?? null, selectAll))
        .map((post) => post.postId),
    );
    this.review = {
      creatorId,
      result,
      posts,
      selection: createInitialSelection(posts, includePreviouslySaved ? new Set() : savedPostIds),
      isSaved,
      postRows: new Map(),
      mediaConcurrency: Math.max(1, Math.min(MAX_MEDIA_CONCURRENCY, Math.trunc(mediaConcurrency) || 1)),
      sourceRun,
      query: '',
      dateField: 'updated',
      dateFrom: '',
      dateTo: '',
      prepared: null,
      prepareTimer: null,
      errorMessage: null,
      observationError,
    };
    this.setState('review');
    this.renderReview();
  }

  private async startDownloading(
    ctx: ReviewContext,
    runId: number,
    prepared: PreparedDownload,
    saveHandle: FileSystemFileHandle,
    run: DiagRun,
  ) {
    // 確定した時点で選択はもう変わらない。残った導出待ちを走らせても捨てるだけになる
    this.cancelPreparation();
    this.downloadAbort = new AbortController();
    const signal = this.downloadAbort.signal;
    this.setState('downloading');
    this.renderDownloading();
    const { addedPostCount, postFailures, failedPageCount, stoppedReason } = ctx.result;

    try {
      // コールバックは downloadZip の中から呼ばれるので、await の後の判定では間に合わない。
      // 旧実行の進捗が新実行の画面を塗り替えないよう、各呼び出しで現行かを見る
      let startedPosts = 0;
      let failures: HTMLElement | undefined;
      const paths = document.createElement('ul');
      const count = document.createElement('strong');
      const downloadProgress: DownloadProgress = {
        onFileFailure: (path) => {
          if (this.downloadRunId !== runId) return;
          if (!failures) {
            failures = document.createElement('div');
            failures.id = 'dl-failures';
            failures.className = 'review-error';
            failures.append(count, paths);
            this.shadowRoot.getElementById('dl-post')?.before(failures);
          }
          const item = document.createElement('li');
          item.textContent = path;
          paths.prepend(item);
          count.textContent = `取得失敗: ${paths.childElementCount} 件`;
        },
        onProgress: (percent) => {
          if (this.downloadRunId !== runId) return;
          const fill = this.shadowRoot.getElementById('dl-progress-fill');
          if (fill) fill.style.width = `${percent}%`;
          const text = this.shadowRoot.getElementById('dl-percent');
          if (text) text.textContent = `${Math.floor(percent)}%`;
        },
        onLog: (message) => {
          if (this.downloadRunId !== runId) return;
          const logArea = this.shadowRoot.getElementById('dl-log');
          if (logArea) {
            const line = document.createElement('div');
            const post = this.shadowRoot.getElementById('dl-post');
            const current = this.shadowRoot.getElementById('dl-current');
            const started = describePostStart(message, prepared.json, startedPosts);
            line.textContent = started ?? formatDownloadLog(message);
            if (post && started !== null) post.textContent = started;
            if (current) current.textContent = started === null ? line.textContent : '';
            if (started !== null) startedPosts++;
            logArea.appendChild(line);
            logArea.scrollTop = logArea.scrollHeight;
          }
        },
        onRemainTime: (time) => {
          if (this.downloadRunId !== runId) return;
          const el = this.shadowRoot.getElementById('dl-remain');
          if (el) el.textContent = `残りおよそ ${time}`;
        },
      };

      const { zip } = await downloadAsZip(
        saveHandle,
        prepared.json,
        downloadProgress,
        signal,
        () => this.downloadRunId === runId,
        ctx.mediaConcurrency,
        run,
      );
      // 履歴の記録は現行かの判定より前に行う。ZIP を書けたという事実は、その実行が
      // 今の画面のものかどうかに依らない (Issue #56)
      const saveError = await recordHistory(ctx, prepared.manifest, zip, zipNameOf(saveHandle, ctx.creatorId), run);
      run.end(zip.aborted ? 'aborted' : 'ok', { assets: zip.assets.length, failedFiles: zip.failedFileCount });
      // 収集時の観測の失敗も併せて出す。どちらが落ちても次回は差分にならないので、
      // 保存実績が書けたことだけを見て「記録は正常」と読ませない
      const historyError = joinHistoryErrors(ctx.observationError, saveError);
      // 状態を触る前に現行の実行かを見る。旧実行の遅延解決が新実行の画面と観測状態を
      // 上書きするのを防ぐ (中断してすぐ再実行したときに起こりうる)
      if (this.downloadRunId !== runId || !this.isCurrentDownload(signal)) return;
      // zip.failedFileCount はカバー画像を含む対象単位の最終失敗数 (中断由来は含まない)。
      // 試行単位の記録 (attempts) とは別物なので、完了画面には対象単位の集計だけを反映する
      publishTestState({ 'failed-file-count': String(zip.failedFileCount) });

      // downloadZip は中断されても ZIP を閉じて正常に戻るため、ここで見ないと
      // 途中までの ZIP を「完了しました」と表示してしまう。
      // ここまで残っている中断は「ここまでの分を保存して終了」ボタンによるものだけである
      if (signal.aborted) publishTestState({ aborted: '1' });
      this.finish(
        buildCompleteMessage({
          aborted: signal.aborted,
          addedPostCount,
          postFailures,
          failedPageCount,
          failedFileCount: zip.failedFileCount,
          stoppedReason,
          skippedByHistoryCount: ctx.result.skippedByHistoryPostIds.size,
          historyError,
        }),
        false,
        failures,
      );
    } catch (e) {
      if (this.downloadRunId !== runId || !this.isCurrentDownload(signal)) return;
      if (signal.aborted) {
        publishTestState({ aborted: '1' });
        // 「ここまでの分を保存して終了」による中断中に例外が発生したケース。downloadZip の契約上
        // 中断は正常 return のはずだが、契約違反として素直にログを残しつつ、
        // 「ダウンロード中」画面のまま固まらせないよう通常のエラー表示に合流させる
        // (部分保存の保証はできないため「保存して終了しました」ではなく素直にエラーと伝える)。
        console.error('ダウンロードエラー (中断中の契約違反):', e);
      } else {
        console.error('ダウンロードエラー:', e);
      }
      publishTestState({ error: '1' });
      this.finish(`エラーが発生しました: ${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      // 例外で終わった場合。例外の種類は ZipTrace が残している
      run.end('failed');
      if (this.isCurrentDownload(signal)) {
        this.downloadAbort = null;
      }
    }
  }
}

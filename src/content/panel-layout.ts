/**
 * overlay のパネルの位置と大きさの計算と、その記憶 (Issue #77)。
 *
 * 覚えるのは利用者が決めた値だけで、表示領域に収めるための補正は表示のときにだけ掛ける。
 * 補正した値を覚えると、窓を一度狭めただけで、広げ直しても元の大きさに戻らない。
 */

/** 大きさを別々に覚える画面の区分。投稿の一覧がある review だけ、既定の幅も使いたい大きさも違う */
export type PanelKind = 'review' | 'other';

/** 外枠の大きさ (px)。利用者が変えていない向きは null で、CSS の既定に任せる */
export type PanelSize = { readonly width: number | null; readonly height: number | null };

export type PanelLayout = {
  /** 左上の位置 (px)。利用者が動かしていなければ null で、画面の中央に出す */
  readonly position: { readonly left: number; readonly top: number } | null;
  readonly sizes: Readonly<Record<PanelKind, PanelSize>>;
};

export type Rect = { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
export type Viewport = { readonly width: number; readonly height: number };

/** 動かしている縁。角は 2 文字 (`'nw'` など) */
export const RESIZE_EDGES = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'] as const;
export type ResizeEdge = (typeof RESIZE_EDGES)[number];

export const MIN_PANEL_WIDTH = 320;
export const MIN_PANEL_HEIGHT = 240;

export const PANEL_LAYOUT_STORAGE_KEY = 'fbdlPanelLayout';

const AUTO_SIZE: PanelSize = { width: null, height: null };
export const DEFAULT_PANEL_LAYOUT: PanelLayout = { position: null, sizes: { review: AUTO_SIZE, other: AUTO_SIZE } };

/** 上限が下限より小さいときは下限を返す */
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/** 覚えている大きさを、下限と表示領域に収める。表示領域が下限より小さければ表示領域に合わせる */
export function fitSize(size: PanelSize, viewport: Viewport): PanelSize {
  return {
    width: size.width === null ? null : Math.min(Math.max(size.width, MIN_PANEL_WIDTH), viewport.width),
    height: size.height === null ? null : Math.min(Math.max(size.height, MIN_PANEL_HEIGHT), viewport.height),
  };
}

/** パネル全体が表示領域に入る位置へ寄せる。パネルのほうが大きければ、見出しのある左上を優先する */
export function fitPosition(
  position: { left: number; top: number },
  size: Viewport,
  viewport: Viewport,
): { left: number; top: number } {
  return {
    left: clamp(position.left, 0, viewport.width - size.width),
    top: clamp(position.top, 0, viewport.height - size.height),
  };
}

/** 縁か角を dx, dy だけ動かした後の外枠。反対側の縁は動かさない */
export function resizeRect(start: Rect, edge: ResizeEdge, dx: number, dy: number, viewport: Viewport): Rect {
  const right = start.left + start.width;
  const bottom = start.top + start.height;
  const minWidth = Math.min(MIN_PANEL_WIDTH, viewport.width);
  const minHeight = Math.min(MIN_PANEL_HEIGHT, viewport.height);
  let { left, top, width, height } = start;
  if (edge.includes('e')) width = resizeLength(width, dx, minWidth, viewport.width - left);
  if (edge.includes('s')) height = resizeLength(height, dy, minHeight, viewport.height - top);
  if (edge.includes('w')) {
    width = resizeLength(width, -dx, minWidth, right);
    left = right - width;
  }
  if (edge.includes('n')) {
    height = resizeLength(height, -dy, minHeight, bottom);
    top = bottom - height;
  }
  return { left, top, width, height };
}

/**
 * 中身に合わせたパネルは、下限より低いことがある。
 * その向きを動かしていないときと、縮める向きに動かしたときは、下限へ広げずに元の長さのままにする
 */
function resizeLength(length: number, delta: number, min: number, max: number): number {
  if (length < min && delta <= 0) return length;
  // 下限までの余白が無いときは、表示領域の縁で止める
  return clamp(length + delta, Math.min(min, max), max);
}

/** 保存した値を読む。読めない部分は、利用者が変えていないものとして扱う */
export function decodePanelLayout(value: unknown): PanelLayout {
  const record = (v: unknown): Record<string, unknown> =>
    typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  const px = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const size = (v: unknown): PanelSize => ({ width: px(record(v).width), height: px(record(v).height) });
  const root = record(value);
  const left = px(record(root.position).left);
  const top = px(record(root.position).top);
  const sizes = record(root.sizes);
  return {
    position: left === null || top === null ? null : { left, top },
    sizes: { review: size(sizes.review), other: size(sizes.other) },
  };
}

function storageArea(): chrome.storage.StorageArea | undefined {
  return typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
}

/**
 * 覚えている値を読み、以後の変更 (このタブとほかのタブ) も受け取る。
 * 見た目の設定なので、読めなくても利用者には知らせない。
 */
export function watchPanelLayout(onLayout: (layout: PanelLayout) => void): void {
  const area = storageArea();
  if (!area) return;
  let changed = false;
  chrome.storage.onChanged?.addListener((changes, areaName) => {
    if (areaName !== 'local' || !(PANEL_LAYOUT_STORAGE_KEY in changes)) return;
    changed = true;
    onLayout(decodePanelLayout(changes[PANEL_LAYOUT_STORAGE_KEY].newValue));
  });
  area.get(PANEL_LAYOUT_STORAGE_KEY).then(
    (stored) => {
      // 読み出しの途中で変わっていたら、読んだ値のほうが古い
      if (!changed) onLayout(decodePanelLayout(stored[PANEL_LAYOUT_STORAGE_KEY]));
    },
    (e) => console.warn('パネルの位置と大きさを読み出せませんでした:', e),
  );
}

export async function savePanelLayout(layout: PanelLayout): Promise<void> {
  try {
    await storageArea()?.set({ [PANEL_LAYOUT_STORAGE_KEY]: layout });
  } catch (e) {
    console.warn('パネルの位置と大きさを保存できませんでした:', e);
  }
}

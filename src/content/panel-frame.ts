import {
  DEFAULT_PANEL_LAYOUT,
  fitPosition,
  fitSize,
  loadPanelLayout,
  type PanelKind,
  type PanelLayout,
  type PanelSize,
  RESIZE_EDGES,
  type Rect,
  type ResizeEdge,
  resizeRect,
  savePanelLayout,
  type Viewport,
} from './panel-layout';

type Drag = {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly start: Rect;
  /** null は移動 */
  readonly edge: ResizeEdge | null;
  /** 動かしていなければ null。押しただけの操作を、位置を決めた操作として覚えないため */
  rect: Rect | null;
};

/**
 * overlay の背景とパネルの外枠。移動、サイズ変更、位置と大きさの復元を受け持つ (Issue #77)。
 *
 * 中身を描く要素 (`panel`) と外枠を分けるのは、画面が変わるたびに中身を空にしても、
 * サイズ変更のつまみと pointer capture の対象が残るようにするためである。
 */
export class PanelFrame {
  private layout: PanelLayout = DEFAULT_PANEL_LAYOUT;
  /** 利用者の操作で layout が変わった回数。読み出しの途中で操作されたら、読んだ古い値で上書きしない */
  private changes = 0;
  private kind: PanelKind = 'other';
  private drag: Drag | null = null;
  private backdrop: HTMLElement | null = null;
  private frame: HTMLElement | null = null;
  private panel: HTMLElement | null = null;
  private observer: ResizeObserver | null = null;

  constructor(private readonly root: ShadowRoot) {
    // 開いた後に読み終えるとパネルが動いて見えるので、開く前から読んでおく
    void this.reload();
  }

  /**
   * 背景とパネルを作る。
   * @param onBackdropClick 背景を押して、背景の上で離したときに呼ぶ
   * @returns 画面の中身を描く要素
   */
  open(onBackdropClick: () => void): HTMLElement {
    this.close();
    const backdrop = document.createElement('div');
    backdrop.className = 'overlay-backdrop';
    // パネルの中で押して背景の上で離すと、click は共通の祖先である背景に届く (文字の選択など)。
    // 背景で押し始めたものだけを、背景のクリックとして扱う
    let pressedOnBackdrop = false;
    backdrop.addEventListener('pointerdown', (e) => {
      pressedOnBackdrop = e.target === backdrop;
    });
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && pressedOnBackdrop) onBackdropClick();
    });

    const frame = document.createElement('div');
    frame.className = 'overlay-frame';
    const panel = document.createElement('div');
    panel.className = 'overlay-panel';
    frame.appendChild(panel);
    for (const edge of RESIZE_EDGES) {
      const handle = document.createElement('div');
      handle.className = `overlay-resize overlay-resize-${edge}`;
      handle.addEventListener('pointerdown', (e) => this.startDrag(e, edge));
      frame.appendChild(handle);
    }
    let pressedOnHeading = false;
    frame.addEventListener('pointerdown', (e) => {
      pressedOnHeading = e.target instanceof Element && e.target.closest('h2') !== null;
      if (pressedOnHeading) this.startDrag(e, null);
    });
    // 押した時点で外枠が pointer capture を持つので、dblclick の target は見出しにならない
    frame.addEventListener('dblclick', () => {
      if (pressedOnHeading) this.reset();
    });
    frame.addEventListener('pointermove', (e) => this.moveDrag(e));
    // pointerup でも pointercancel でも、capture が外れるときに届く
    frame.addEventListener('lostpointercapture', (e) => {
      if (this.drag?.pointerId === e.pointerId) this.endDrag();
    });

    backdrop.appendChild(frame);
    this.root.appendChild(backdrop);
    this.backdrop = backdrop;
    this.frame = frame;
    this.panel = panel;
    // 窓の大きさは背景に、中身の増減は外枠に現れる
    this.observer = new ResizeObserver(() => this.apply());
    this.observer.observe(backdrop);
    this.observer.observe(frame);
    // ほかのタブで変えた位置と大きさを取り込む
    void this.reload();
    return panel;
  }

  /** 画面を切り替える。中身を空にし、途中のドラッグはそこまでの位置と大きさで終える */
  showScreen(kind: PanelKind): void {
    if (!this.panel) return;
    this.endDrag();
    this.kind = kind;
    this.panel.className = kind === 'review' ? 'overlay-panel overlay-panel-wide' : 'overlay-panel';
    this.panel.innerHTML = '';
    this.apply();
  }

  close(): void {
    this.endDrag();
    this.observer?.disconnect();
    this.observer = null;
    this.backdrop?.remove();
    this.backdrop = null;
    this.frame = null;
    this.panel = null;
  }

  private async reload(): Promise<void> {
    const changes = this.changes;
    const layout = await loadPanelLayout();
    if (layout === null || this.changes !== changes || this.drag) return;
    this.layout = layout;
    this.apply();
  }

  private viewport(): Viewport {
    return { width: this.backdrop?.clientWidth ?? 0, height: this.backdrop?.clientHeight ?? 0 };
  }

  private startDrag(e: PointerEvent, edge: ResizeEdge | null): void {
    if (!this.frame || this.drag || e.button !== 0 || !e.isPrimary) return;
    // 見出しやつまみから文字の選択を始めさせない
    e.preventDefault();
    const { left, top, width, height } = this.frame.getBoundingClientRect();
    this.drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      start: { left, top, width, height },
      edge,
      rect: null,
    };
    this.frame.setPointerCapture(e.pointerId);
  }

  private moveDrag(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (drag.rect === null && dx === 0 && dy === 0) return;
    const { start, edge } = drag;
    const viewport = this.viewport();
    drag.rect = edge
      ? resizeRect(start, edge, dx, dy, viewport)
      : { ...start, ...fitPosition({ left: start.left + dx, top: start.top + dy }, start, viewport) };
    this.place(drag.rect, fitSize(this.sizeAfter(drag), viewport));
  }

  /** ドラッグした向きの大きさだけを変える。横だけ変えたパネルの高さは、中身に合わせたままにする */
  private sizeAfter({ edge, rect }: Drag): PanelSize {
    const size = this.layout.sizes[this.kind];
    if (!edge || !rect) return size;
    return {
      width: /[ew]/.test(edge) ? rect.width : size.width,
      height: /[ns]/.test(edge) ? rect.height : size.height,
    };
  }

  private endDrag(): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (this.frame?.hasPointerCapture(drag.pointerId)) this.frame.releasePointerCapture(drag.pointerId);
    if (!drag.rect) return;
    this.change({ left: drag.rect.left, top: drag.rect.top }, this.sizeAfter(drag));
  }

  private reset(): void {
    this.change(null, { width: null, height: null });
  }

  private change(position: PanelLayout['position'], size: PanelSize): void {
    this.changes++;
    this.layout = { position, sizes: { ...this.layout.sizes, [this.kind]: size } };
    this.apply();
    void savePanelLayout(this.layout);
  }

  /** 覚えている位置と大きさを、今の表示領域に収めて表示する */
  private apply(): void {
    if (!this.frame || this.drag?.rect) return;
    this.place(this.layout.position, fitSize(this.layout.sizes[this.kind], this.viewport()));
  }

  private place(position: PanelLayout['position'], size: PanelSize): void {
    const frame = this.frame;
    if (!frame) return;
    const px = (value: number | null) => (value === null ? '' : `${value}px`);
    frame.classList.toggle('has-width', size.width !== null);
    frame.classList.toggle('has-height', size.height !== null);
    frame.style.width = px(size.width);
    frame.style.height = px(size.height);
    frame.classList.toggle('is-placed', position !== null);
    // 中身に合わせる向きの大きさは、上の指定を反映した後でないと決まらない
    const fitted = position && fitPosition(position, frame.getBoundingClientRect(), this.viewport());
    frame.style.left = px(fitted?.left ?? null);
    frame.style.top = px(fitted?.top ?? null);
  }
}

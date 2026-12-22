import {
  DEFAULT_PANEL_LAYOUT,
  fitPosition,
  fitSize,
  type PanelKind,
  type PanelLayout,
  type PanelSize,
  RESIZE_EDGES,
  type Rect,
  type ResizeEdge,
  resizeRect,
  savePanelLayout,
  type Viewport,
  watchPanelLayout,
} from './panel-layout';

/** ダブルクリックの間に、ポインターがこれだけ動いてもクリックとみなす */
const CLICK_SLOP_PX = 4;

type Drag = {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly start: Rect;
  /** null は移動 */
  readonly edge: ResizeEdge | null;
  /** 押したときの表示領域。変わったらドラッグを終える */
  readonly viewport: Viewport;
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
  private kind: PanelKind = 'other';
  private drag: Drag | null = null;
  /**
   * 見出しを、動かさずに続けて押した回数。
   * つまみと見出しを続けて押したときも、クリックの直後にドラッグしたときも、外枠には dblclick が届く
   */
  private headingPresses = 0;
  private backdrop: HTMLElement | null = null;
  private frame: HTMLElement | null = null;
  private panel: HTMLElement | null = null;
  private observer: ResizeObserver | null = null;

  constructor(private readonly root: ShadowRoot) {
    // 開いた後に読み終えるとパネルが動いて見えるので、開く前から読んでおく。
    // ほかのタブの変更も取り込み続ける。古い値を持ったまま一部だけを変えて書くと、その変更を消してしまう
    watchPanelLayout((layout) => {
      this.layout = layout;
      this.apply();
    });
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
    // パネルと背景にまたがる操作 (文字の選択など) では、click は共通の祖先である背景に届く。
    // 背景で押して背景で離したものだけを、背景のクリックとして扱う
    let pressedOnBackdrop = false;
    backdrop.addEventListener('pointerdown', (e) => {
      pressedOnBackdrop = e.target === backdrop;
    });
    backdrop.addEventListener('pointerup', (e) => {
      // タッチでは、離した場所によらず、押した要素に pointerup が届く
      if (this.root.elementFromPoint(e.clientX, e.clientY) !== backdrop) pressedOnBackdrop = false;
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
    frame.addEventListener('pointerdown', (e) => {
      const onHeading = e.target instanceof Element && e.target.closest('h2') !== null;
      this.headingPresses = onHeading ? this.headingPresses + 1 : 0;
      if (onHeading) this.startDrag(e, null);
    });
    // 押した時点で外枠が pointer capture を持つので、dblclick の target は見出しにならない
    frame.addEventListener('dblclick', () => {
      if (this.headingPresses >= 2) this.reset();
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
    this.observer = new ResizeObserver(() => {
      this.endDragIfResized();
      this.apply();
    });
    this.observer.observe(backdrop);
    this.observer.observe(frame);
    return panel;
  }

  /** 画面を切り替える。中身を空にし、途中のドラッグはそこまでの位置と大きさで終える */
  showScreen(kind: PanelKind): void {
    if (!this.panel) return;
    this.interruptDrag();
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
      viewport: this.viewport(),
      rect: null,
    };
    this.frame.setPointerCapture(e.pointerId);
  }

  private moveDrag(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointerId !== e.pointerId || this.endDragIfResized()) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (drag.rect === null && dx === 0 && dy === 0) return;
    if (Math.hypot(dx, dy) > CLICK_SLOP_PX) this.headingPresses = 0;
    const { start, edge, viewport } = drag;
    drag.rect = edge
      ? resizeRect(start, edge, dx, dy, viewport)
      : { ...start, ...fitPosition({ left: start.left + dx, top: start.top + dy }, start, viewport) };
    this.apply();
  }

  /**
   * ドラッグで動いた向きの値だけを、覚えている値に反映する。
   * 動いていない向きは、中身に合わせた高さや、表示領域に収めるために補正した値でありうる。
   * 大きさだけが動いた向きでは、位置も見えているとおりに覚える。補正する前の位置を残すと、離したときにパネルが動く
   */
  private layoutAfter({ start, rect }: Drag): PanelLayout {
    const { position, sizes } = this.layout;
    if (!rect) return this.layout;
    const size = sizes[this.kind];
    const movedX = rect.left !== start.left || rect.width !== start.width;
    const movedY = rect.top !== start.top || rect.height !== start.height;
    if (!movedX && !movedY) return this.layout;
    return {
      position: {
        left: position && !movedX ? position.left : rect.left,
        top: position && !movedY ? position.top : rect.top,
      },
      sizes: {
        ...sizes,
        [this.kind]: {
          width: rect.width === start.width ? size.width : rect.width,
          height: rect.height === start.height ? size.height : rect.height,
        },
      },
    };
  }

  /**
   * 窓の大きさが変わっていたら、そこまでの値でドラッグを終える。
   * 続けると、新しい表示領域に収めるための補正と、利用者が動かした量を分けられない
   */
  private endDragIfResized(): boolean {
    if (!this.drag) return false;
    const { width, height } = this.viewport();
    if (width === this.drag.viewport.width && height === this.drag.viewport.height) return false;
    this.interruptDrag();
    return true;
  }

  /** 離す前にドラッグを終える。この後の動きが分からないので、ダブルクリックの 1 回に数えない */
  private interruptDrag(): void {
    this.endDrag();
    this.headingPresses = 0;
  }

  private endDrag(): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (this.frame?.hasPointerCapture(drag.pointerId)) this.frame.releasePointerCapture(drag.pointerId);
    if (drag.rect) this.change(this.layoutAfter(drag));
  }

  private reset(): void {
    this.change({ position: null, sizes: { ...this.layout.sizes, [this.kind]: { width: null, height: null } } });
  }

  private change(layout: PanelLayout): void {
    this.layout = layout;
    this.apply();
    void savePanelLayout(layout);
  }

  /** 覚えている位置と大きさを、今の表示領域に収めて表示する。ドラッグ中は、今離したら覚える値で表示する */
  private apply(): void {
    const { position, sizes } = this.drag ? this.layoutAfter(this.drag) : this.layout;
    this.place(position, fitSize(sizes[this.kind], this.viewport()));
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

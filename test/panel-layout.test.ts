import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_PANEL_LAYOUT,
  decodePanelLayout,
  fitPosition,
  fitSize,
  MIN_PANEL_HEIGHT,
  MIN_PANEL_WIDTH,
  RESIZE_EDGES,
  type ResizeEdge,
  resizeRect,
} from '../src/content/panel-layout';

const VIEWPORT = { width: 1000, height: 800 };

describe('fitSize', () => {
  test('表示領域に入る大きさは変えない', () => {
    expect(fitSize({ width: 600, height: 500 }, VIEWPORT)).toEqual({ width: 600, height: 500 });
  });

  test('変えていない向きは自動のままにする', () => {
    expect(fitSize({ width: null, height: null }, VIEWPORT)).toEqual({ width: null, height: null });
  });

  test('表示領域より大きければ表示領域に、小さすぎれば下限に合わせる', () => {
    expect(fitSize({ width: 1200, height: 10 }, VIEWPORT)).toEqual({ width: 1000, height: MIN_PANEL_HEIGHT });
    expect(fitSize({ width: 10, height: 900 }, VIEWPORT)).toEqual({ width: MIN_PANEL_WIDTH, height: 800 });
  });

  test('表示領域が下限より小さければ表示領域に合わせる', () => {
    expect(fitSize({ width: 600, height: 500 }, { width: 200, height: 100 })).toEqual({ width: 200, height: 100 });
  });
});

describe('fitPosition', () => {
  const size = { width: 400, height: 300 };

  test('全体が入る位置は変えない', () => {
    expect(fitPosition({ left: 30, top: 40 }, size, VIEWPORT)).toEqual({ left: 30, top: 40 });
  });

  test('はみ出す分だけ内側へ寄せる', () => {
    expect(fitPosition({ left: 900, top: 700 }, size, VIEWPORT)).toEqual({ left: 600, top: 500 });
    expect(fitPosition({ left: -50, top: -60 }, size, VIEWPORT)).toEqual({ left: 0, top: 0 });
  });

  test('パネルのほうが大きければ左上に合わせる', () => {
    expect(fitPosition({ left: 50, top: 60 }, { width: 1200, height: 900 }, VIEWPORT)).toEqual({ left: 0, top: 0 });
  });
});

describe('resizeRect', () => {
  const start = { left: 200, top: 100, width: 400, height: 300 };

  const moved: Record<ResizeEdge, typeof start> = {
    n: { left: 200, top: 120, width: 400, height: 280 },
    s: { left: 200, top: 100, width: 400, height: 320 },
    e: { left: 200, top: 100, width: 410, height: 300 },
    w: { left: 210, top: 100, width: 390, height: 300 },
    nw: { left: 210, top: 120, width: 390, height: 280 },
    ne: { left: 200, top: 120, width: 410, height: 280 },
    sw: { left: 210, top: 100, width: 390, height: 320 },
    se: { left: 200, top: 100, width: 410, height: 320 },
  };
  for (const edge of RESIZE_EDGES) {
    test(`${edge}: つかんだ縁だけが動き、反対側の縁は動かない`, () => {
      expect(resizeRect(start, edge, 10, 20, VIEWPORT)).toEqual(moved[edge]);
    });
  }

  test('表示領域の端で止まる', () => {
    expect(resizeRect(start, 'se', 5000, 5000, VIEWPORT)).toEqual({ left: 200, top: 100, width: 800, height: 700 });
    expect(resizeRect(start, 'nw', -5000, -5000, VIEWPORT)).toEqual({ left: 0, top: 0, width: 600, height: 400 });
  });

  test('下限で止まり、反対側の縁を押さない', () => {
    expect(resizeRect(start, 'se', -5000, -5000, VIEWPORT)).toEqual({ left: 200, top: 100, width: 320, height: 240 });
    expect(resizeRect(start, 'nw', 5000, 5000, VIEWPORT)).toEqual({ left: 280, top: 160, width: 320, height: 240 });
  });

  test('下限より小さいときは、広げる向きに動かすまで変えない', () => {
    const low = { left: 200, top: 100, width: 300, height: 160 };
    expect(resizeRect(low, 'se', 50, 0, VIEWPORT)).toEqual({ ...low, width: 350 });
    expect(resizeRect(low, 'nw', -50, 0, VIEWPORT)).toEqual({ ...low, left: 150, width: 350 });
    expect(resizeRect(low, 'se', 0, 100, VIEWPORT)).toEqual({ ...low, height: 260 });
    expect(resizeRect(low, 's', 0, -1, VIEWPORT)).toEqual(low);
    expect(resizeRect(low, 'n', 0, 1, VIEWPORT)).toEqual(low);
    expect(resizeRect(low, 's', 0, 1, VIEWPORT)).toEqual({ ...low, height: 240 });
    // 下限まで広げる余白が無いときは、表示領域の縁で止める
    expect(resizeRect({ ...low, top: 5 }, 'n', 0, -1, VIEWPORT)).toEqual({ ...low, top: 0, height: 165 });
    const atBottom = { ...low, top: VIEWPORT.height - 165 };
    expect(resizeRect(atBottom, 's', 0, 1, VIEWPORT)).toEqual({ ...atBottom, height: 165 });
    expect(resizeRect(low, 'nw', 0, -100, VIEWPORT)).toEqual({ ...low, top: 0, height: 260 });
  });

  test('下限より小さい表示領域からはみ出さない', () => {
    const viewport = { width: 200, height: 100 };
    const full = { left: 0, top: 0, width: 200, height: 100 };
    expect(resizeRect(full, 'se', 50, 50, viewport)).toEqual(full);
    expect(resizeRect(full, 'nw', 50, 50, viewport)).toEqual(full);
  });
});

describe('decodePanelLayout', () => {
  test('保存した値をそのまま読む', () => {
    const layout = {
      position: { left: 12.5, top: 0 },
      sizes: { review: { width: 800, height: 600 }, other: { width: 400, height: null } },
    };
    expect(decodePanelLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
  });

  test.each([[undefined], [null], ['x'], [[]], [{ position: 1, sizes: 2 }]])('読めない値 %p は既定にする', (value) => {
    expect(decodePanelLayout(value)).toEqual(DEFAULT_PANEL_LAYOUT);
  });

  test('読めない部分だけを既定にする', () => {
    expect(
      decodePanelLayout({
        position: { left: 10, top: 'x' },
        sizes: { review: { width: Number.NaN, height: 500 }, other: { width: -1, height: 300 } },
      }),
    ).toEqual({
      position: null,
      sizes: { review: { width: null, height: 500 }, other: { width: null, height: 300 } },
    });
  });
});

/** パネルと FAB で使う DOM の組み立て */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 24x24 の線画。文字の絵柄 (⬇ など) は書体で形が変わるので使わない */
const ICON_PATHS = {
  download: 'M12 4v11M7 10.5l5 5 5-5M5 20h14',
  close: 'M6 6l12 12M18 6L6 18',
  success: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M8 12.5l2.8 2.8L16 9.5',
  caution: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7.5v5.5M12 16.4v.1',
} as const;

export function createIcon(name: keyof typeof ICON_PATHS, size = 24): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(key, value);
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICON_PATHS[name]);
  svg.appendChild(path);
  return svg;
}

/** 左に名前と説明、右に入力欄を置く設定の行。行のどこを押しても入力欄に届く */
export function buildSettingRow(name: string, input: HTMLInputElement, note?: string): HTMLLabelElement {
  const row = document.createElement('label');
  row.className = 'setting-row';
  const text = document.createElement('span');
  text.className = 'setting-text';
  text.textContent = name;
  if (note !== undefined) {
    const noteEl = document.createElement('span');
    noteEl.className = 'setting-note';
    noteEl.textContent = note;
    text.appendChild(noteEl);
  }
  row.append(text, input);
  return row;
}

export function buildSwitch(): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'switch';
  return input;
}

export function buildNumberInput(attributes: { min: number; max?: number; step?: number }): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'number';
  for (const [key, value] of Object.entries(attributes)) input.setAttribute(key, String(value));
  return input;
}

/** 進み具合の棒。全体の件数が分かるまでは is-waiting を付けておく */
export function buildProgressBar(fillId: string): { track: HTMLElement; fill: HTMLElement } {
  const track = document.createElement('div');
  track.className = 'progress-bar-track';
  const fill = document.createElement('div');
  fill.className = 'progress-bar-fill';
  fill.id = fillId;
  track.appendChild(fill);
  return { track, fill };
}

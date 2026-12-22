import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

const REPOSITORY = 'https://github.com/ValerianDillon/fanbox-downloader-extension';
const NOTICE_HEADING = '更新するときの注意';
const CHANGE_HEADINGS = ['新しい機能', '直した不具合', 'そのほかの変更'];

const FORMAT = `release-notes/<バージョン>.md の形式:

## ${NOTICE_HEADING}

(更新すると使えなくなるもの、変わる動作、必要な操作。無ければ「特にありません。」)

## 新しい機能 / ## 直した不具合 / ## そのほかの変更 (この順に、当てはまるものだけ。1 つ以上)

- 利用者から見た変化を、変更ごとに 1 行で書く (#PR の番号)。

**すべての変更**: ${REPOSITORY}/compare/v<前のバージョン>...v<バージョン>

非公式の拡張であることの断りは release.yml が先頭に足すので、書かない。`;

/** 形式に合わないところを返す。空なら合っている。 */
function releaseNoteProblems(note: string, version: string): string[] {
  const problems: string[] = [];
  const lines = note.trimEnd().split('\n');
  const link = lines.pop() ?? '';
  const compare = link.match(/^\*\*すべての変更\*\*: (.+)\/compare\/v(\d+(?:\.\d+){0,3})\.\.\.v(.+)$/);
  if (compare?.[1] !== REPOSITORY || compare[2] === version || compare[3] !== version) {
    problems.push(`最後の行が「**すべての変更**: ${REPOSITORY}/compare/v<前のバージョン>...v${version}」ではない`);
  }

  const [preamble, ...sections] = `\n${lines.join('\n')}`.split('\n## ').map((part) => {
    const [heading, ...body] = part.split('\n');
    return { heading: heading ?? '', body: body.filter((line) => line.trim() !== '') };
  });
  if (preamble && (preamble.heading !== '' || preamble.body.length > 0)) {
    problems.push('最初の見出しより前に文がある');
  }

  const [notice, ...changes] = sections;
  if (notice?.heading !== NOTICE_HEADING) problems.push(`最初の見出しが「${NOTICE_HEADING}」ではない`);
  if (changes.length === 0) problems.push('変更の見出しが無い');
  const order = changes.map(({ heading }) => CHANGE_HEADINGS.indexOf(heading));
  if (order.some((position, i) => position <= (order[i - 1] ?? -1))) {
    problems.push(`変更の見出しが ${CHANGE_HEADINGS.join('、')} の順ではない`);
  }
  for (const { heading, body } of sections) {
    if (body.length === 0) problems.push(`「${heading}」の中身が無い`);
  }
  for (const { heading, body } of changes) {
    for (const line of body) {
      if (!/^- \S.* \((#\d+)(, #\d+)*\)。$/.test(line)) {
        problems.push(`「${heading}」の行が「- 変更 (#番号)。」ではない: ${line}`);
      }
    }
  }
  return problems;
}

describe('リリースノート', () => {
  test('package.json のバージョンのリリースノートがあり、形式に合っている', () => {
    const { version } = JSON.parse(readFileSync('package.json', 'utf-8'));
    const path = `release-notes/${version}.md`;
    const problems = existsSync(path) ? releaseNoteProblems(readFileSync(path, 'utf-8'), version) : [`${path} が無い`];
    if (problems.length > 0) throw new Error(`${problems.join('\n')}\n\n${FORMAT}`);
  });

  const link = `**すべての変更**: ${REPOSITORY}/compare/v1.0.0...v1.1.0`;
  const notice = '## 更新するときの注意\n\n特にありません。\n';
  const feature = '## 新しい機能\n\n- 検索できるようにしました (#1)。\n';
  const other = '## そのほかの変更\n\n- 説明を直しました (#4)。\n';
  const fix = '## 直した不具合\n\n- 保存に失敗していました (#2, #3)。\n';

  test('注意と、当てはまる変更の見出しだけのリリースノートを受け付ける', () => {
    expect(releaseNoteProblems(`${notice}\n${feature}\n${fix}\n${link}\n`, '1.1.0')).toEqual([]);
    expect(releaseNoteProblems(`${notice}\n${fix}\n${link}\n`, '1.1.0')).toEqual([]);
    expect(releaseNoteProblems(`${notice}\n${feature}\n${fix}\n${other}\n${link}\n`, '1.1.0')).toEqual([]);
  });

  test.each([
    ['空', '', '最後の行'],
    ['比較のリンクが無い', `${notice}\n${feature}`, '最後の行'],
    ['ほかのバージョンへの比較', `${notice}\n${feature}\n${link.replace('v1.1.0', 'v1.2.0')}`, '最後の行'],
    ['同じバージョンどうしの比較', `${notice}\n${feature}\n${link.replace('v1.0.0', 'v1.1.0')}`, '最後の行'],
    ['ほかのリポジトリへの比較', `${notice}\n${feature}\n${link.replace('ValerianDillon', 'someone')}`, '最後の行'],
    ['前のバージョンが番号ではない比較', `${notice}\n${feature}\n${link.replace('v1.0.0', 'v1.x')}`, '最後の行'],
    ['見出しより前の文', `はじめに\n\n${notice}\n${feature}\n${link}`, '最初の見出しより前'],
    ['注意が無い', `${feature}\n${link}`, '最初の見出しが'],
    ['注意の中身が無い', `## 更新するときの注意\n\n${feature}\n${link}`, '中身が無い'],
    ['変更の見出しが無い', `${notice}\n${link}`, '変更の見出しが無い'],
    ['変更の見出しの順が逆', `${notice}\n${fix}\n${feature}\n${link}`, '順ではない'],
    ['同じ見出しが 2 つある', `${notice}\n${fix}\n${fix}\n${link}`, '順ではない'],
    ['決めていない見出し', `${notice}\n## 改善\n\n- 速くしました (#1)。\n\n${link}`, '順ではない'],
    ['PR の番号が無い', `${notice}\n${feature.replace(' (#1)', '')}\n${link}`, '行が'],
    ['句点の無い変更', `${notice}\n${feature.replace('。', '')}\n${link}`, '行が'],
    ['箇条書きではない変更', `${notice}\n${feature.replace('- ', '')}\n${link}`, '行が'],
  ])('%s: 拒否する', (_, note, problem) => {
    expect(releaseNoteProblems(note, '1.1.0').join('\n')).toContain(problem);
  });
});

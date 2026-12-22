import { describe, expect, test } from 'bun:test';
import { embedBuildId, PLACEHOLDER_BUILD_ID } from '../scripts/lib/build-id';

describe('ビルドのハッシュ', () => {
  const outputs = [`var id = "${PLACEHOLDER_BUILD_ID}";\nrun();`, 'other();'];

  test('長さを変えずに埋め込み、同じ出力からは同じ値になる', () => {
    const embedded = embedBuildId(outputs);
    expect(embedded[0]).toMatch(/^var id = "[0-9a-f]{12}";\nrun\(\);$/);
    expect(embedded[0]).toHaveLength(outputs[0].length);
    expect(embedBuildId(outputs)).toEqual(embedded);
  });

  test('どちらの出力が変わっても値が変わる', () => {
    expect(embedBuildId([outputs[0], 'changed();'])[0]).not.toBe(embedBuildId(outputs)[0]);
  });

  test('入れる場所が無ければ失敗する', () => {
    expect(() => embedBuildId(['x'])).toThrow();
  });
});

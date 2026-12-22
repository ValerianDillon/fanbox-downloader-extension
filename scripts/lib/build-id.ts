import { createHash } from 'node:crypto';

/** 出力の中のハッシュを入れる場所。同じ長さで置き換えるので、行と列はずれない */
export const PLACEHOLDER_BUILD_ID = '__build_id__';

/**
 * 出力全体のハッシュを、出力の中の仮の値と置き換える。
 *
 * 診断ログのスタックトレースは出力の行と列なので、どのビルドの出力かが分からないと読めない。
 * 同じコミットを同じバージョンの bun でビルドし直せば、同じ値になる。
 */
export function embedBuildId(outputs: readonly string[]): string[] {
  const hash = createHash('sha256');
  for (const output of outputs) hash.update(output);
  const id = hash.digest('hex').slice(0, PLACEHOLDER_BUILD_ID.length);
  if (!outputs.some((output) => output.includes(PLACEHOLDER_BUILD_ID))) {
    throw new Error('ビルドの出力に、ハッシュを入れる場所がありません');
  }
  return outputs.map((output) => output.replaceAll(PLACEHOLDER_BUILD_ID, id));
}

/**
 * 性質の試験の試行回数を、環境変数 `FBDL_PBT_RUNS` の値から決める。
 *
 * 空の値は既定に戻さず例外にする。空の置換で上書きが消えたまま、既定の回数で通るのを避けるためである。
 */
export function propertyRunsFromEnv(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const runs = Number(value);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`FBDL_PBT_RUNS は 1 以上の整数です: ${value}`);
  return runs;
}

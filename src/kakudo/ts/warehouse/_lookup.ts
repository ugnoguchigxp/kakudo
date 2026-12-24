/** Reads a value that must exist, and names the missing key otherwise. */
export function required<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new RangeError(String(key) + "が見つかりません。");
  return value;
}

/** Reads an item whose index is known to be inside the list. */
export function itemAt<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new RangeError("一覧の" + index + "番目がありません。");
  return value;
}

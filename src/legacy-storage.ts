// Alice became Topiary. This browser may hold settings under the old `alice-*` keys. Before anything reads them,
// each one fills its `topiary-*` name when that is unset, so the UI reads and writes only `topiary-*` and nobody loses a
// setting. The old keys stay put for one release; dropping them later is this file plus its import in entry.tsx.

/**
 * Copies every `alice-*` key in `storage` to its `topiary-*` name, unless that name already has a value. It runs once
 * per storage: after that a missing `topiary-*` key means the setting was cleared, not that it was never copied.
 */
export function adoptLegacyStorage(storage: Storage): void {
  if (storage.getItem("topiary-adopted-alice-keys") !== null) return;
  storage.setItem("topiary-adopted-alice-keys", "1");
  const legacy: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith("alice-")) legacy.push(key);
  }
  for (const key of legacy) {
    const name = `topiary-${key.slice("alice-".length)}`;
    const value = storage.getItem(key);
    if (value !== null && storage.getItem(name) === null)
      storage.setItem(name, value);
  }
}

for (const storage of ["localStorage", "sessionStorage"] as const) {
  try {
    adoptLegacyStorage(globalThis[storage]);
  } catch {
    // Storage can be disabled or full; the UI then starts from its defaults.
  }
}

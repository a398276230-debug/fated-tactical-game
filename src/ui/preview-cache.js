function commandKey(command) {
  return JSON.stringify(command, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    : value);
}

/** Cache read-only action plans for one immutable state view. */
export function createScopedPreviewCache(preview, limit = 512) {
  let scope;
  let entries = new Map();
  return (nextScope, command) => {
    if (!Object.is(scope, nextScope)) {
      scope = nextScope;
      entries = new Map();
    }
    const key = commandKey(command);
    if (entries.has(key)) {
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    }
    const value = preview(nextScope, command);
    entries.set(key, value);
    if (entries.size > limit) entries.delete(entries.keys().next().value);
    return value;
  };
}

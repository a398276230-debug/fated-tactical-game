const TAG_PATTERN = /^[vV]?(\d+)\.(\d+)\.(\d+)$/;
export const VERSION_CACHE_KEY = 'fated-tactical/version-check';
export const VERSION_CACHE_COOLDOWN_MS = 5 * 60 * 1000;

export function parseVersion(value) {
  if (value && typeof value === 'object' && Number.isInteger(value.major) && Number.isInteger(value.minor) && Number.isInteger(value.patch)) return value;
  const match = String(value ?? '').trim().match(TAG_PATTERN);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), text: `v${match[1]}.${match[2]}.${match[3]}` } : null;
}

export function compareVersions(left, right) {
  const a = typeof left === 'object' ? left : parseVersion(left);
  const b = typeof right === 'object' ? right : parseVersion(right);
  if (!a || !b) return 0;
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function formalVersions(values) {
  return [...new Map((Array.isArray(values) ? values : []).map(value => {
    const name = typeof value === 'string' ? value : value?.name ?? value?.tag_name ?? value?.version;
    const version = parseVersion(name);
    return version ? [version.text, version] : null;
  }).filter(Boolean))].map(([, version]) => version).sort(compareVersions);
}

export function latestVersion(values) { return formalVersions(values).at(-1) ?? null; }
export function worldbookVersionFor(scriptVersion) {
  const version = typeof scriptVersion === 'object' ? scriptVersion : parseVersion(scriptVersion);
  return version ? parseVersion(`${version.major}.${version.minor}.0`) : null;
}

export function deriveReleaseInfo(tags, scriptVersion, worldbookVersion) {
  const script = typeof scriptVersion === 'object' ? scriptVersion : parseVersion(scriptVersion);
  const worldbook = typeof worldbookVersion === 'object' ? worldbookVersion : parseVersion(worldbookVersion);
  const versions = formalVersions(tags);
  const latestFrontend = versions.at(-1) ?? null;
  const latestWorldbook = worldbookVersionFor(latestFrontend);
  const compatibleFrontend = worldbook ? versions.filter(version => version.major === worldbook.major && version.minor === worldbook.minor).at(-1) ?? null : null;
  const scriptBranch = script ? versions.filter(version => version.major === script.major && version.minor === script.minor).at(-1) ?? script : null;
  return { script, worldbook, versions, latestFrontend, latestWorldbook, compatibleFrontend, scriptBranch };
}

function versionFromEntry(entry) {
  const text = [entry?.comment, entry?.name, entry?.title, entry?.content].filter(Boolean).join('\n');
  const match = text.match(/(?:@version\s+|(?:沙盘战斗|世界书)[^\n]*?)(v?\d+\.\d+\.\d+)/i) || text.match(/v?\d+\.\d+\.\d+/i);
  return parseVersion(match?.[1] ?? match?.[0]);
}
function entriesFrom(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.entries)) return value.entries;
  if (Array.isArray(value?.items)) return value.items;
  return value && typeof value === 'object' ? Object.values(value) : [];
}

export function inspectWorldbook(entries, expectedPrefix = '[沙盘战斗]') {
  const all = entriesFrom(entries).filter(Boolean);
  const core = all.filter(entry => String(entry.comment ?? entry.name ?? entry.title ?? '').includes(expectedPrefix));
  const enabled = core.filter(entry => entry.disable !== true && entry.enabled !== false);
  const versions = core.map(versionFromEntry).filter(Boolean);
  const uniqueVersions = [...new Map(versions.map(version => [version.text, version])).values()];
  const current = uniqueVersions.sort(compareVersions).at(-1) ?? null;
  const hasDisabled = core.some(entry => entry.disable === true || entry.enabled === false);
  const hasConflict = new Set(enabled.map(versionFromEntry).filter(Boolean).map(version => version.text)).size > 1;
  return { entries: core, enabled, current, hasDisabled, hasConflict, usable: enabled.length > 0 };
}

export function assessVersionState(info, worldbookState, { scriptVersion, worldbookVersion } = {}) {
  const script = parseVersion(scriptVersion ?? info?.script);
  const expected = parseVersion(worldbookVersion ?? info?.worldbook ?? worldbookVersionFor(script));
  const current = worldbookState?.current;
  const reasons = [];
  let status = 'matched';
  if (!worldbookState?.interfaceAvailable) status = 'unavailable';
  else if (!worldbookState.usable || worldbookState.hasDisabled || worldbookState.hasConflict) { status = 'abnormal'; reasons.push('世界书核心条目未完整启用或存在多套版本冲突'); }
  else if (current && script && compareVersions(current, script) > 0) { status = 'script-low'; reasons.push(`脚本版本偏低，请更新/切换脚本至 v${current.major}.${current.minor}.x`); }
  else if (current && expected && compareVersions(current, expected) < 0) { status = 'worldbook-old'; reasons.push(`世界书过旧，建议更新世界书至 ${expected.text}`); }
  const latestCompatible = info?.compatibleFrontend ?? null;
  const update = Boolean((latestCompatible && script && compareVersions(latestCompatible, script) > 0) || (info?.latestWorldbook && expected && compareVersions(info.latestWorldbook, expected) > 0));
  return { status, update, attention: status !== 'matched' || update, reasons, current, expected, latestCompatible, latestFrontend: info?.latestFrontend ?? null, latestWorldbook: info?.latestWorldbook ?? null };
}

export function hostWorldbookEntries(host, { hostScopes = scopes } = {}) {
  const names = [];
  const entries = [];
  for (const scope of hostScopes(host)) {
    for (const name of ['getChatWorldbookNames', 'getCharWorldbookNames', 'getGlobalWorldbookNames']) {
      try { const result = scope?.[name]?.(); if (Array.isArray(result)) names.push(...result); } catch (_) {}
    }
    for (const name of ['getWorldbook', 'getLorebookEntries']) {
      try { const result = scope?.[name]?.(); entries.push(...entriesFrom(result)); } catch (_) {}
    }
  }
  return { interfaceAvailable: names.length > 0 || entries.length > 0, names: [...new Set(names.map(String))], entries };
}

export function scopes(host, local = globalThis) {
  const result = new Set([local, host]);
  for (const scope of [...result]) { try { if (scope?.TavernHelper) result.add(scope.TavernHelper); } catch (_) {} }
  return [...result].filter(Boolean);
}

async function fetchJSON(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 0}`);
  return response.json();
}

export async function checkVersions({ fetch: fetchImpl = globalThis.fetch, storage, force = false, now = Date.now(), scriptVersion, worldbookVersion, host, readWorldbook = hostWorldbookEntries } = {}) {
  const store = storage ?? null;
  let cached = null;
  try { cached = JSON.parse(store?.getItem(VERSION_CACHE_KEY) ?? 'null'); } catch (_) {}
  if (!force && cached?.checkedAt && now - cached.checkedAt < VERSION_CACHE_COOLDOWN_MS) return { ...cached.result, cached: true };
  let tags = [], source = 'github', error = null;
  try { tags = (await fetchJSON(fetchImpl, 'https://api.github.com/repos/a398276230-debug/fated-tactical-game/tags?per_page=100')).map(item => item.name); }
  catch (cause) {
    error = String(cause?.message ?? cause); source = 'jsdelivr';
    try { const data = await fetchJSON(fetchImpl, 'https://data.jsdelivr.com/v1/package/gh/a398276230-debug/fated-tactical-game'); tags = [...(data.tags ?? []), ...(data.versions ?? [])].map(item => typeof item === 'string' ? item : item?.version ?? item?.name).filter(Boolean); }
    catch (fallback) { error = `${error}; ${String(fallback?.message ?? fallback)}`; }
  }
  const worldbook = readWorldbook(host);
  const worldbookState = { ...inspectWorldbook(worldbook.entries), interfaceAvailable: worldbook.interfaceAvailable };
  const info = deriveReleaseInfo(tags, scriptVersion, worldbookVersion ?? worldbookState.current);
  const state = assessVersionState(info, worldbookState, { scriptVersion, worldbookVersion });
  const result = { ...state, info, source, error, worldbookState, checkedAt: now };
  try { store?.setItem(VERSION_CACHE_KEY, JSON.stringify({ checkedAt: now, result })); } catch (_) {}
  return result;
}

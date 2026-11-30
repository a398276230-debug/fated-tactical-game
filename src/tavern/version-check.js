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
  for (const field of [entry.comment, entry.name, entry.title, entry.content]) {
    const match = String(field ?? '').match(/(?:@version\s+|\[版本信息\]\s*[:：]?\s*)(v?\d+\.\d+\.\d+)(?![\w.+-])/i);
    if (match) return parseVersion(match[1]);
  }
  return null;
}
function entriesFrom(value) {
  if (Array.isArray(value)) return value;
  if (value?.entries && typeof value.entries === 'object') return Object.values(value.entries);
  if (Array.isArray(value?.items)) return value.items;
  return value && typeof value === 'object' ? Object.values(value) : [];
}

export function inspectWorldbook(entries, expectedPrefix = '[沙盘战斗]') {
  const label = entry => String(entry.comment ?? entry.name ?? entry.title ?? '').trimStart();
  const core = entriesFrom(entries).filter(entry => entry && (label(entry).startsWith(expectedPrefix) || label(entry).startsWith('[扩展]' + expectedPrefix)));
  const enabled = core.filter(entry => entry.disable !== true && entry.enabled !== false);
  const versions = formalVersions(enabled.map(entry => versionFromEntry(entry)?.text));
  return { entries: core, enabled, versions, current: versions.at(-1) ?? null, hasDisabled: enabled.length !== core.length,
    independent: enabled.some(entry => label(entry).startsWith(expectedPrefix) && versionFromEntry(entry)),
    hasConflict: versions.length > 1, usable: enabled.length > 0, hasCore: core.length > 0,
    hasUnversionedCore: core.length > 0 && !core.some(versionFromEntry) };
}

function inspectActiveBooks(scan) {
  const books = (scan.books ?? [{ name: '', entries: scan.entries }]).map(book => ({ name: book.name, ...inspectWorldbook(book.entries) }));
  const relevant = books.filter(book => book.hasCore);
  // Only an enabled independent marker identifies an active, versioned installation.
  const independent = relevant.filter(book => book.independent);
  const selected = independent.length ? independent : relevant;
  const versions = formalVersions(relevant.flatMap(book => book.versions.map(v => v.text)));
  return { interfaceAvailable: scan.interfaceAvailable, scannedBooks: scan.names ?? books.map(b => b.name).filter(Boolean),
    matchedBooks: selected.map(b => b.name).filter(Boolean), readErrors: scan.readErrors ?? [], current: versions.at(-1) ?? null,
    usable: selected.some(b => b.usable), hasCore: relevant.length > 0,
    hasDisabled: selected.some(b => b.hasDisabled), hasConflict: versions.length > 1,
    hasUnversionedCore: relevant.length > 0 && relevant.every(b => b.hasUnversionedCore) };
}

export function assessVersionState(info, worldbookState, { scriptVersion, worldbookVersion } = {}) {
  const script = parseVersion(scriptVersion ?? info?.script);
  const expected = parseVersion(worldbookVersion ?? info?.worldbook ?? worldbookVersionFor(script));
  const current = worldbookState?.current;
  const reasons = [];
  let status = 'matched';
  if (!worldbookState?.interfaceAvailable) status = 'unavailable';
  else if (worldbookState.readErrors?.length) { status = 'abnormal'; reasons.push('未能完整读取：' + worldbookState.readErrors.map(e => e.name + '（' + e.error + '）').join('、')); }
  else if (worldbookState.hasUnversionedCore) { status = 'worldbook-unmarked'; reasons.push('仅找到无版本标记的沙盘条目；请确认独立的沙盘战斗世界书已激活且包含版本标记'); }
  else if (!worldbookState.usable || worldbookState.hasDisabled || worldbookState.hasConflict) {
    status = 'abnormal';
    if (!worldbookState.hasCore) reasons.push('已扫描的世界书中没有沙盘核心条目，请确认沙盘战斗世界书已激活');
    if (worldbookState.hasDisabled) reasons.push('沙盘世界书内有未启用的核心条目');
    if (worldbookState.hasConflict) reasons.push('已启用的沙盘版本标记存在多个不同版本');
  }
  else if (current && script && compareVersions(current, script) > 0) { status = 'script-low'; reasons.push(`脚本版本偏低，请更新/切换脚本至 v${current.major}.${current.minor}.x`); }
  else if (current && expected && compareVersions(current, expected) < 0) { status = 'worldbook-old'; reasons.push(`世界书过旧，建议更新世界书至 ${expected.text}`); }
  const latestCompatible = info?.compatibleFrontend ?? null;
  const update = Boolean((latestCompatible && script && compareVersions(latestCompatible, script) > 0) || (info?.latestWorldbook && expected && compareVersions(info.latestWorldbook, expected) > 0));
  return { status, update, attention: status !== 'matched' || update, reasons, current, expected, latestCompatible, latestFrontend: info?.latestFrontend ?? null, latestWorldbook: info?.latestWorldbook ?? null };
}

function worldbookNames(value) {
  if (Array.isArray(value)) return value.flatMap(worldbookNames);
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return [value.primary, ...(Array.isArray(value.additional) ? value.additional : [])].flatMap(worldbookNames);
}

export async function hostWorldbookEntries(host, { hostScopes = scopes } = {}) {
  const names = new Set(), books = [], readErrors = [];
  const scopesForHost = hostScopes(host);
  for (const scope of scopesForHost) {
    for (const method of ['getChatWorldbookName', 'getChatWorldbookNames', 'getCharWorldbookNames', 'getGlobalWorldbookNames']) {
      try {
        const result = method === 'getGlobalWorldbookNames' ? await scope?.[method]?.() : await scope?.[method]?.('current');
        for (const name of worldbookNames(result)) if (name) names.add(name);
      } catch (_) {}
    }
  }
  for (const name of names) {
    let entries;
    const errors = new Set();
    for (const scope of scopesForHost) {
      for (const read of [() => scope?.getWorldbook?.(name), () => scope?.getLorebookEntries?.(name), async () => (await scope?.SillyTavern?.getContext?.())?.loadWorldInfo?.(name)]) {
        try {
          const value = await read();
          if (value != null) { entries = entriesFrom(value); break; }
        } catch (error) { errors.add(String(error?.message ?? error)); }
      }
      if (entries) break;
    }
    if (entries) books.push({ name, entries });
    else readErrors.push({ name, error: [...errors].join('; ') || '无可用读取接口或未返回内容' });
  }
  return { interfaceAvailable: names.size > 0, names: [...names], entries: books.flatMap(b => b.entries), books, readErrors };
}

export function scopes(host, local = globalThis) {
  const result = new Set([local, host]);
  for (const scope of [...result]) for (const key of ['parent', 'top']) {
    try { if (scope?.[key]) result.add(scope[key]); } catch (_) {}
  }
  for (const scope of [...result]) { try { if (scope?.TavernHelper) result.add(scope.TavernHelper); } catch (_) {} }
  return [...result].filter(Boolean);
}

const DEFAULT_CHECK_REPO = 'a398276230-debug/fated-tactical-game';
const JSDELIVR_URL = `https://data.jsdelivr.com/v1/package/gh/${DEFAULT_CHECK_REPO}`;
const GITHUB_TAGS_URL = `https://api.github.com/repos/${DEFAULT_CHECK_REPO}/tags?per_page=100`;

function packageUrlsForRepo(repo) {
  const cleaned = String(repo ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned === DEFAULT_CHECK_REPO) {
    return { jsdelivrUrl: JSDELIVR_URL, githubTagsUrl: GITHUB_TAGS_URL };
  }
  return {
    jsdelivrUrl: `https://data.jsdelivr.com/v1/package/gh/${cleaned}`,
    githubTagsUrl: `https://api.github.com/repos/${cleaned}/tags?per_page=100`,
  };
}

export function extractVersionTags(payload) {
  const pick = item => (typeof item === 'string' ? item : (item?.name ?? item?.tag_name ?? item?.version ?? ''));
  if (Array.isArray(payload)) return payload.map(pick).filter(Boolean);
  if (payload && typeof payload === 'object') {
    const tagsPart = Array.isArray(payload.tags)
      ? payload.tags
      : payload.tags && typeof payload.tags === 'object'
        ? Object.values(payload.tags)
        : [];
    const versionsPart = Array.isArray(payload.versions) ? payload.versions : [];
    return [...tagsPart, ...versionsPart].map(pick).filter(Boolean);
  }
  return [];
}

async function fetchJSON(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!response?.ok) throw new Error(`HTTP ${response?.status ?? 0}`);
  return response.json();
}

export async function checkVersions({ fetch: fetchImpl = globalThis.fetch, storage, force = false, now = Date.now(), scriptVersion, worldbookVersion, repo, host, readWorldbook = hostWorldbookEntries } = {}) {
  const store = storage ?? null;
  let cached = null;
  try { cached = JSON.parse(store?.getItem(VERSION_CACHE_KEY) ?? 'null'); } catch (_) {}
  const useCache = !force && cached?.repo === (repo || DEFAULT_CHECK_REPO) && Array.isArray(cached.result?.rawTags) && now - cached.checkedAt < VERSION_CACHE_COOLDOWN_MS;
  let remote = cached?.result;
  if (!useCache) {
    const { jsdelivrUrl, githubTagsUrl } = packageUrlsForRepo(repo);
    const failures = [];
    for (const [source, url] of [['github', githubTagsUrl], ['jsdelivr', jsdelivrUrl]]) {
      try {
        const rawTags = extractVersionTags(await fetchJSON(fetchImpl, url));
        if (!formalVersions(rawTags).length) throw new Error('未返回有效语义化版本');
        remote = { rawTags, source, error: null };
        break;
      } catch (cause) {
        failures.push(source + ': ' + (cause?.message ?? cause));
        remote = { rawTags: [], source, error: failures.join('; ') };
      }
    }
    try { store?.setItem(VERSION_CACHE_KEY, JSON.stringify({ checkedAt: now, repo: repo || DEFAULT_CHECK_REPO, result: remote })); } catch (_) {}
  }
  const { rawTags: tags, source, error } = remote;

  const worldbook = await readWorldbook(host);
  const worldbookState = inspectActiveBooks(worldbook);
  const info = deriveReleaseInfo(tags, scriptVersion, worldbookState.current ?? worldbookVersion);
  const state = assessVersionState(info, worldbookState, { scriptVersion, worldbookVersion });
  return { ...state, info, cached: Boolean(useCache), rawTags: tags, source, error, worldbookState, checkedAt: now };
}

import { VERSION_CACHE_KEY, formalVersions } from './version-check.js';
export * from './version-check.js';

export const CDN_OVERRIDE_KEY = 'fated-tactical/cdn-override';
export const VERSION_CARD_OPEN_KEY = 'fated-tactical/version-card-open';

export const DEFAULT_CDN_REPO = 'a398276230-debug/fated-tactical-game';
export const DEFAULT_CDN_FILE_PATH = 'dist/tavern.iife.js';

export const CDN_BOOT_GUARD_PROP = '__FATED_CDN_BOOT_GUARD__';
export const CDN_RUNTIME_STATE_PROP = '__FATED_CDN_RUNTIME__';
export const CDN_HANDOVER_PROP = '__FATED_CDN_HANDOVER__';

export const JSDELIVR_MIRRORS = [
  'cdn.jsdelivr.net',
  'testingcf.jsdelivr.net',
  'fastly.jsdelivr.net',
  'gcore.jsdelivr.net',
];

const MIN_SCRIPT_LENGTH = 32;
export function normalizeCdnRepo(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^https?:\/\/(?:github\.com|raw\.githubusercontent\.com|(?:cdn|testingcf|fastly|gcore)\.jsdelivr\.net\/gh)\//i, '')
    .replace(/^\/+|\/+$/g, '')
    .split('@')[0]
    .split(/[?#]/)[0];
  const parts = cleaned.split('/').map(s => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
  }
  return cleaned || DEFAULT_CDN_REPO;
}

export function encodeCdnFilePath(filePath, fallback = DEFAULT_CDN_FILE_PATH) {
  const raw = String(filePath ?? '').trim().replace(/^\/+/, '') || fallback;
  return raw
    .split('/')
    .filter(Boolean)
    .map(segment => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch (_) {
        return encodeURIComponent(segment);
      }
    })
    .join('/');
}

export function normalizeCdnRef(rawVer, { fallback = '' } = {}) {
  const trimmed = String(rawVer ?? '').trim().replace(/^[@#]+/, '').trim();
  if (!trimmed) return fallback;
  if (/^V\d/.test(trimmed)) return `v${trimmed.slice(1)}`;
  return trimmed;
}

export function canonicalVersionKey(rawVer) {
  const ref = normalizeCdnRef(rawVer);
  if (!ref) return '';
  if (/^[vV]?\d/.test(ref)) return ref.replace(/^[vV]/, '').toLowerCase();
  return ref.toLowerCase();
}

export function sameCdnVersion(left, right) {
  const a = canonicalVersionKey(left);
  const b = canonicalVersionKey(right);
  return Boolean(a && b && a === b);
}

function rawTagStrings(remoteTags) {
  if (!Array.isArray(remoteTags)) return [];
  return remoteTags
    .map(item => (typeof item === 'string' ? item : (item?.name ?? item?.tag_name ?? item?.version ?? item?.text ?? '')))
    .map(s => String(s ?? '').trim())
    .filter(Boolean);
}

export function cachedRemoteTags(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(VERSION_CACHE_KEY) ?? 'null');
    const result = parsed?.result ?? parsed;
    if (Array.isArray(result?.rawTags) && result.rawTags.length) return result.rawTags;
    if (Array.isArray(result?.info?.versions)) return result.info.versions.map(v => v?.text ?? v).filter(Boolean);
  } catch (_) {}
  return [];
}

export function candidateCdnRefs(rawVer, { remoteTags = [] } = {}) {
  const clean = normalizeCdnRef(rawVer);
  const knownTags = rawTagStrings(remoteTags);
  const out = [];
  const push = value => {
    const v = String(value ?? '').trim();
    if (v && !/[\s?#\\]/.test(v) && !out.includes(v)) out.push(v);
  };

  if (!clean) return [];
  if (/^latest$/i.test(clean)) {
    const latestFormal = formalVersions(knownTags).at(-1);
    if (latestFormal) {
      const bare = `${latestFormal.major}.${latestFormal.minor}.${latestFormal.patch}`;
      for (const tag of knownTags) {
        if (canonicalVersionKey(tag) === bare) push(tag);
      }
      push(bare);
      push(`v${bare}`);
    }
    push('latest');
    push('master');
    push('main');
    return out;
  }

  if (/[\s?#\\/]/.test(clean)) return [];

  if (/^[vV]?\d/.test(clean)) {
    const bare = clean.replace(/^[vV]/, '');
    const withV = `v${bare}`;
    const targetKey = bare.toLowerCase();
    for (const tag of knownTags) {
      if (canonicalVersionKey(tag) === targetKey) push(tag);
    }
    push(clean);
    push(clean.startsWith('v') ? bare : withV);
    return out;
  }

  push(clean);
  return out;
}

export function buildJsdelivrUrl({
  mirror = JSDELIVR_MIRRORS[0],
  repo = DEFAULT_CDN_REPO,
  ref,
  filePath = DEFAULT_CDN_FILE_PATH,
} = {}) {
  const normalizedRepo = normalizeCdnRepo(repo);
  const encodedPath = encodeCdnFilePath(filePath);
  return `https://${mirror}/gh/${normalizedRepo}@${encodeURIComponent(ref)}/${encodedPath}`;
}

export function buildCdnCandidateUrls({
  targetVersion,
  repo = DEFAULT_CDN_REPO,
  filePath = DEFAULT_CDN_FILE_PATH,
  mirrors = JSDELIVR_MIRRORS,
  remoteTags = [],
} = {}) {
  const normalizedRepo = normalizeCdnRepo(repo);
  const refs = candidateCdnRefs(targetVersion, { remoteTags });
  const hostList = Array.isArray(mirrors) && mirrors.length ? mirrors : JSDELIVR_MIRRORS;
  const candidates = [];
  for (const ref of refs) {
    for (const mirror of hostList) {
      candidates.push({
        url: buildJsdelivrUrl({ mirror, repo: normalizedRepo, ref, filePath }),
        mirror,
        ref,
        repo: normalizedRepo,
        filePath,
      });
    }
  }
  return candidates;
}

export function loadCdnOverride(storage, { builtinVersion = '' } = {}) {
  let raw = null;
  try { raw = JSON.parse(storage?.getItem(CDN_OVERRIDE_KEY) ?? 'null'); } catch (_) {}
  const repo = normalizeCdnRepo(raw?.repo || DEFAULT_CDN_REPO);
  const customRepo = Boolean(raw?.customRepo && repo !== DEFAULT_CDN_REPO);
  const effectiveRepo = customRepo ? repo : (raw?.repo && repo !== DEFAULT_CDN_REPO ? repo : DEFAULT_CDN_REPO);
  const targetVersion = normalizeCdnRef(raw?.targetVersion ?? '');
  const filePath = String(raw?.filePath ?? '').trim().replace(/^\/+/, '') || DEFAULT_CDN_FILE_PATH;
  return {
    enabled: Boolean(raw?.enabled && targetVersion),
    repo: effectiveRepo,
    customRepo: effectiveRepo !== DEFAULT_CDN_REPO,
    targetVersion,
    filePath,
    builtinVersion: String(builtinVersion || raw?.builtinVersion || ''),
    updatedAt: raw?.updatedAt ?? null,
  };
}

export function saveCdnOverride(storage, patch = {}, { builtinVersion = '' } = {}) {
  const current = loadCdnOverride(storage, { builtinVersion });
  const mergedRepo = patch.repo !== undefined ? normalizeCdnRepo(patch.repo) : current.repo;
  const targetVersion = patch.targetVersion !== undefined ? normalizeCdnRef(patch.targetVersion) : current.targetVersion;
  const filePath = patch.filePath !== undefined
    ? (String(patch.filePath || '').trim().replace(/^\/+/, '') || DEFAULT_CDN_FILE_PATH)
    : current.filePath;
  const enabled = patch.enabled !== undefined ? Boolean(patch.enabled && targetVersion) : Boolean(current.enabled && targetVersion);
  const next = {
    enabled,
    repo: mergedRepo || DEFAULT_CDN_REPO,
    customRepo: (mergedRepo || DEFAULT_CDN_REPO) !== DEFAULT_CDN_REPO,
    targetVersion,
    filePath,
    updatedAt: patch.updatedAt ?? Date.now(),
  };
  try { storage?.setItem(CDN_OVERRIDE_KEY, JSON.stringify(next)); } catch (_) {}
  return next;
}

export function disableCdnOverride(storage, { builtinVersion = '' } = {}) {
  return saveCdnOverride(storage, { enabled: false }, { builtinVersion });
}

export function buildBootGuardToken(cfg) {
  if (!cfg?.targetVersion) return '';
  const repo = normalizeCdnRepo(cfg.repo || DEFAULT_CDN_REPO);
  const refKey = canonicalVersionKey(cfg.targetVersion);
  const filePath = encodeCdnFilePath(cfg.filePath || DEFAULT_CDN_FILE_PATH);
  return `${repo}@${refKey}/${filePath}`;
}

export function decideCdnBoot({ storage, host, builtinVersion = '' } = {}) {
  const cfg = loadCdnOverride(storage, { builtinVersion });
  const token = buildBootGuardToken(cfg);
  const guard = String(host?.[CDN_BOOT_GUARD_PROP] ?? '');
  if (!cfg.enabled || !cfg.targetVersion) return { decision: 'disabled', cfg, token, guard };
  if (!cfg.repo || !cfg.repo.includes('/')) return { decision: 'missing_repo', cfg, token, guard };
  if (!cfg.customRepo && cfg.filePath === DEFAULT_CDN_FILE_PATH && sameCdnVersion(cfg.targetVersion, builtinVersion)) {
    return { decision: 'same_version', cfg, token, guard };
  }
  if (guard && guard === token) return { decision: 'already_loading_target', cfg, token, guard };
  return { decision: 'attempt_remote_takeover', cfg, token, guard };
}

export function validateScriptPayload(rawText, contentType = '') {
  const ct = String(contentType || '').trim();
  if (ct && /(?:text\/html|application\/xhtml\+xml)/i.test(ct)) {
    return { ok: false, error: `MIME 异常(${ct})` };
  }
  if (ct && !/(?:javascript|ecmascript|application\/json|text\/plain|octet-stream)/i.test(ct)) {
    return { ok: false, error: `MIME 异常(${ct})` };
  }
  let code = String(rawText ?? '');
  const trimmed = code.trim();
  if (!trimmed) return { ok: false, error: '返回内容为空' };
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.content === 'string') {
        code = parsed.content;
      } else {
        return { ok: false, error: '返回 JSON 不含有效脚本 content 字段' };
      }
    } catch (_) {
      // Not JSON; keep raw JS (e.g. block statement)
    }
  }
  const checkText = code.trim();
  if (!checkText || checkText.length < MIN_SCRIPT_LENGTH) {
    return { ok: false, error: '返回脚本内容过短或无效' };
  }
  if (/^(?:<!doctype\s+html|<html|<head|<body|<meta|<title|<\?xml)/i.test(checkText) || /^\s*</.test(checkText)) {
    return { ok: false, error: '返回内容为 HTML 错误页而非脚本' };
  }
  return { ok: true, code };
}

async function fetchFromJsdelivrCandidates({
  refs,
  repo = DEFAULT_CDN_REPO,
  filePath = DEFAULT_CDN_FILE_PATH,
  mirrors = JSDELIVR_MIRRORS,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 10000,
  validate,
}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, reason: 'no_fetch', error: '当前环境不支持 fetch 网络请求', attempts: [] };
  }
  const normalizedRepo = normalizeCdnRepo(repo);
  const hostList = Array.isArray(mirrors) && mirrors.length ? [...mirrors] : [...JSDELIVR_MIRRORS];
  const degradedMirrors = new Set();
  const deferred = [];
  const attempts = [];
  let lastErr = '未找到可用候选地址';

  const tryOne = async (mirror, ref) => {
    const url = buildJsdelivrUrl({ mirror, repo: normalizedRepo, ref, filePath });
    const fetchOpts = { cache: 'no-store' };
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(timeoutMs);
    }
    try {
      const res = await fetchImpl(url, fetchOpts);
      if (!res || !res.ok) {
        const status = res?.status ?? 0;
        lastErr = `HTTP ${status || 'ERR'}`;
        attempts.push({ url, mirror, ref, status, error: lastErr });
        return { ok: false, status, isNotFound: status === 404 || status === 400 };
      }
      const ct = typeof res.headers?.get === 'function' ? String(res.headers.get('content-type') || '') : '';
      const rawText = typeof res.text === 'function'
        ? await res.text()
        : (typeof res.json === 'function' ? JSON.stringify(await res.json()) : '');
      const verdict = validate(rawText, ct);
      if (!verdict.ok) {
        lastErr = verdict.error || '返回内容校验未通过';
        attempts.push({ url, mirror, ref, status: res.status ?? 200, error: lastErr });
        return { ok: false, status: res.status ?? 200, isNotFound: false };
      }
      attempts.push({ url, mirror, ref, status: res.status ?? 200, ok: true });
      return { ok: true, url, mirror, ref, repo: normalizedRepo, ...verdict };
    } catch (err) {
      lastErr = err?.message || String(err);
      attempts.push({ url, mirror, ref, status: 0, error: lastErr });
      return { ok: false, status: 0, isNotFound: false };
    }
  };

  for (let rIdx = 0; rIdx < refs.length; rIdx++) {
    const ref = refs[rIdx];
    const orderedMirrors = [
      ...hostList.filter(m => !degradedMirrors.has(m)),
      ...hostList.filter(m => degradedMirrors.has(m)),
    ];
    for (let mIdx = 0; mIdx < orderedMirrors.length; mIdx++) {
      const mirror = orderedMirrors[mIdx];
      const outcome = await tryOne(mirror, ref);
      if (outcome.ok) return { ...outcome, attempts };
      if (outcome.isNotFound && refs.length > 1) {
        for (let rest = mIdx + 1; rest < orderedMirrors.length; rest++) {
          deferred.push({ mirror: orderedMirrors[rest], ref });
        }
        break;
      }
      if (!outcome.isNotFound) degradedMirrors.add(mirror);
    }
  }

  if (deferred.length) {
    const orderedDeferred = [
      ...deferred.filter(item => !degradedMirrors.has(item.mirror)),
      ...deferred.filter(item => degradedMirrors.has(item.mirror)),
    ];
    for (const { mirror, ref } of orderedDeferred) {
      const outcome = await tryOne(mirror, ref);
      if (outcome.ok) return { ...outcome, attempts };
      if (!outcome.isNotFound) degradedMirrors.add(mirror);
    }
  }

  return { ok: false, reason: 'fetch_failed', error: lastErr, attempts };
}

export async function defaultExecuteScript(code, { host } = {}) {
  const targetHost = host || globalThis;
  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([code], { type: 'application/javascript;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    try {
      await import(blobUrl);
      return 'blob-import';
    } catch (importErr) {
      if (targetHost?.__fatedTacticalTavern) throw importErr;
    } finally {
      try { URL.revokeObjectURL(blobUrl); } catch (_) {}
    }
  }
  (0, eval)(code);
  return 'eval';
}

export async function fetchAndRunCdnBundle({
  host = globalThis,
  storage = null,
  cfg,
  builtinVersion = '',
  fetch: fetchImpl = globalThis.fetch,
  executor = null,
  dryRun = false,
  mirrors = JSDELIVR_MIRRORS,
  remoteTags = [],
  timeoutMs = 10000,
  handover = null,
} = {}) {
  const effectiveCfg = {
    repo: normalizeCdnRepo(cfg?.repo || DEFAULT_CDN_REPO),
    targetVersion: normalizeCdnRef(cfg?.targetVersion ?? ''),
    filePath: String(cfg?.filePath ?? '').trim().replace(/^\/+/, '') || DEFAULT_CDN_FILE_PATH,
  };
  const tags = remoteTags.length ? remoteTags : cachedRemoteTags(storage);
  const refs = candidateCdnRefs(effectiveCfg.targetVersion, { remoteTags: tags });
  if (!refs.length) {
    return {
      ok: false,
      reason: 'invalid_ref',
      message: '请输入合法的目标版本号或分支名（如 0.5.7、v0.2.2、0.5.5beta 或 master）',
      attempts: [],
    };
  }

  const fetched = await fetchFromJsdelivrCandidates({
    refs,
    repo: effectiveCfg.repo,
    filePath: effectiveCfg.filePath,
    mirrors,
    fetch: fetchImpl,
    timeoutMs,
    validate: validateScriptPayload,
  });

  if (!fetched.ok) {
    return {
      ok: false,
      reason: fetched.reason || 'fetch_failed',
      error: fetched.error,
      attempts: fetched.attempts,
      message: `拉取远端脚本 @${effectiveCfg.targetVersion} 失败（${fetched.error}）`,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      url: fetched.url,
      mirror: fetched.mirror,
      resolvedRef: fetched.ref,
      repo: fetched.repo,
      codeLength: fetched.code.length,
      attempts: fetched.attempts,
      message: `已验证远端脚本 @${fetched.ref}（${fetched.mirror}，${fetched.code.length} 字符）`,
    };
  }

  const token = buildBootGuardToken(effectiveCfg);
  const prevRuntime = host?.[CDN_RUNTIME_STATE_PROP];
  const originBuiltin = builtinVersion || prevRuntime?.builtinVersion || '';

  try {
    if (host && typeof host === 'object') {
      host[CDN_BOOT_GUARD_PROP] = token;
      host[CDN_RUNTIME_STATE_PROP] = {
        active: true,
        mode: 'remote',
        targetVersion: effectiveCfg.targetVersion,
        resolvedRef: fetched.ref,
        repo: fetched.repo,
        mirror: fetched.mirror,
        url: fetched.url,
        builtinVersion: originBuiltin,
        updatedAt: Date.now(),
        message: `已从 ${fetched.mirror} 热载入 @${fetched.ref}`,
      };
      if (handover) host[CDN_HANDOVER_PROP] = handover;
    }
    try { host?.__fatedTacticalTavern?.dispose?.(); } catch (_) {}
    const run = executor || defaultExecuteScript;
    await run(fetched.code, {
      url: fetched.url,
      mirror: fetched.mirror,
      ref: fetched.ref,
      repo: fetched.repo,
      host,
    });
    if (handover?.wasOpen && host?.[CDN_HANDOVER_PROP] && host?.__fatedTacticalTavern?.open) {
      delete host[CDN_HANDOVER_PROP];
      try { await host.__fatedTacticalTavern.open(); } catch (_) {}
    }
    return {
      ok: true,
      url: fetched.url,
      mirror: fetched.mirror,
      resolvedRef: fetched.ref,
      repo: fetched.repo,
      attempts: fetched.attempts,
      message: `已从 ${fetched.mirror} 热载入脚本 @${fetched.ref}`,
    };
  } catch (err) {
    const errMsg = err?.message || String(err);
    if (host && typeof host === 'object') {
      delete host[CDN_HANDOVER_PROP];
      host[CDN_RUNTIME_STATE_PROP] = {
        active: false,
        mode: 'exec_failed',
        targetVersion: effectiveCfg.targetVersion,
        resolvedRef: fetched.ref,
        repo: fetched.repo,
        mirror: fetched.mirror,
        url: fetched.url,
        builtinVersion: originBuiltin,
        error: errMsg,
        updatedAt: Date.now(),
      };
    }
    return {
      ok: false,
      reason: 'exec_failed',
      url: fetched.url,
      mirror: fetched.mirror,
      resolvedRef: fetched.ref,
      error: errMsg,
      attempts: fetched.attempts,
      message: `远端脚本执行失败：${errMsg}`,
    };
  } finally {
    if (host && typeof host === 'object' && host[CDN_BOOT_GUARD_PROP] === token) {
      host[CDN_BOOT_GUARD_PROP] = '';
    }
  }
}

export async function switchCdnVersion({
  host = globalThis,
  storage = null,
  targetVersion,
  repo = DEFAULT_CDN_REPO,
  filePath = DEFAULT_CDN_FILE_PATH,
  builtinVersion = '',
  fetch: fetchImpl = globalThis.fetch,
  executor = null,
  dryRun = false,
  mirrors = JSDELIVR_MIRRORS,
  remoteTags = [],
  handover = null,
} = {}) {
  const normalizedTarget = normalizeCdnRef(targetVersion);
  if (!normalizedTarget) {
    return { ok: false, reason: 'empty_version', message: '请输入目标版本号或分支名（如 0.5.7 或 master）' };
  }
  const normalizedRepo = normalizeCdnRepo(repo || DEFAULT_CDN_REPO);
  const nextCfg = dryRun
    ? { enabled: true, repo: normalizedRepo, customRepo: normalizedRepo !== DEFAULT_CDN_REPO, targetVersion: normalizedTarget, filePath }
    : saveCdnOverride(storage, { enabled: true, repo: normalizedRepo, targetVersion: normalizedTarget, filePath }, { builtinVersion });

  return fetchAndRunCdnBundle({
    host,
    storage,
    cfg: nextCfg,
    builtinVersion,
    fetch: fetchImpl,
    executor,
    dryRun,
    mirrors,
    remoteTags,
    handover,
  });
}

export function resetCdnToBuiltin({ host = globalThis, storage = null, builtinVersion = '' } = {}) {
  const cfg = disableCdnOverride(storage, { builtinVersion });
  const prevRuntime = host?.[CDN_RUNTIME_STATE_PROP];
  if (host && typeof host === 'object') {
    host[CDN_BOOT_GUARD_PROP] = '';
    if (prevRuntime?.active) {
      host[CDN_RUNTIME_STATE_PROP] = {
        ...prevRuntime,
        pendingReloadToBuiltin: true,
        updatedAt: Date.now(),
      };
      return {
        ok: true,
        cfg,
        needsReload: true,
        message: '已清除远端覆盖配置；刷新页面后恢复内置脚本版本',
      };
    }
    delete host[CDN_RUNTIME_STATE_PROP];
  }
  return {
    ok: true,
    cfg,
    needsReload: false,
    message: `已恢复内置脚本模式${builtinVersion ? `（v${String(builtinVersion).replace(/^[vV]/, '')}）` : ''}`,
  };
}

export function bootTavernWithCdnOverride({
  host = globalThis,
  storage = null,
  builtinVersion = '',
  initBuiltin,
  fetch: fetchImpl = globalThis.fetch,
  executor = null,
  mirrors = JSDELIVR_MIRRORS,
} = {}) {
  const effectiveStorage = storage ?? (() => { try { return host?.localStorage ?? globalThis.localStorage; } catch (_) { return null; } })();
  const boot = decideCdnBoot({ storage: effectiveStorage, host, builtinVersion });
  if (boot.decision !== 'attempt_remote_takeover') {
    if (boot.decision === 'same_version' && host && typeof host === 'object' && !host[CDN_RUNTIME_STATE_PROP]?.active) {
      delete host[CDN_RUNTIME_STATE_PROP];
    }
    const instance = initBuiltin?.();
    return { ...boot, instance };
  }

  const remotePromise = fetchAndRunCdnBundle({
    host,
    storage: effectiveStorage,
    cfg: boot.cfg,
    builtinVersion,
    fetch: fetchImpl,
    executor,
    mirrors,
  }).then(res => {
    if (res?.ok) return { ...boot, status: 'remote_loaded', result: res };
    if (host && typeof host === 'object') {
      host[CDN_RUNTIME_STATE_PROP] = {
        active: false,
        mode: 'fallback',
        targetVersion: boot.cfg.targetVersion,
        repo: boot.cfg.repo,
        builtinVersion,
        error: res?.error || res?.message || '远端拉取失败',
        updatedAt: Date.now(),
        message: `远端 @${boot.cfg.targetVersion} 拉取失败，已自动回退内置 v${String(builtinVersion).replace(/^[vV]/, '')}`,
      };
    }
    const instance = initBuiltin?.();
    return { ...boot, status: 'fallback_to_builtin', result: res, instance };
  }).catch(err => {
    const errMsg = err?.message || String(err);
    if (host && typeof host === 'object') {
      host[CDN_RUNTIME_STATE_PROP] = {
        active: false,
        mode: 'fallback',
        targetVersion: boot.cfg.targetVersion,
        repo: boot.cfg.repo,
        builtinVersion,
        error: errMsg,
        updatedAt: Date.now(),
        message: `远端 @${boot.cfg.targetVersion} 异常，已自动回退内置 v${String(builtinVersion).replace(/^[vV]/, '')}`,
      };
    }
    const instance = initBuiltin?.();
    return { ...boot, status: 'fallback_to_builtin', error: errMsg, instance };
  });

  return { ...boot, promise: remotePromise };
}

import { classifyWarnings, diagnosticText, diagnosticTitle, remainingDiagnostics, normalizationCandidates, isSceneZoneWarning, hasPendingSceneWarnings, warningEntryKey, warningKey } from './resolved-warnings.js';
import { createMutationBatch } from './mutation-batch.js';
import { hydrateFromSources as hydrateBattleState, parseBattleInit, parseSimpleYaml, warningsForUnit } from './converter.js';
import { semanticExemptionKey } from './exemption-ledger.js';
import { activeNarrativeExemptions, normalizationLimit, normalizationLimits, normalizationPath, planNormalizationBatches, runOrderedBatches, warningReference } from './normalization-batches.js';
import { mount as defaultMount } from '../ui/mount.js';
import { validateState as defaultValidateState } from '../api/validation.js';
import { refreshOpeningInitiative, refreshOutcome, replayOpeningBattle, syncEquipmentEffects } from '../core/combat.js';
import { getPool } from '../core/vm-pools.js';
import { battleReportToMvuPatch } from './converter-patch.js';
import { outcomeDigest, rollbackBattleOutcome, writeBattleOutcome, writebackReceipt } from './mvu-writeback.js';
import { hostMethod, invalidateBattleVariableReads, probeMvuWriteCapability, readBattleVariables, readChatMessages, statData } from './host.js';
import { tavernTheme } from './theme.js';
import { readBattlePortraits } from './portraits.js';
import { assembleMessages, describeSlots, resolveSlotContent } from './prompts.js';
import { normalizationApiConfig, requestViaTavern, requestViaCustomApi } from './api.js';
import { renderSettings } from './settings.js';
import { createAiSessions } from './ai-sessions.js';
import { characterRecords, stableSourceJson } from './char-snapshots.js';
import { entryRoot, normalizationTransactions, replayNormalization } from './normalization-replay.js';
import { duplicateMappings, duplicateOperations, instanceGroups } from './instance-groups.js';
import { fillInstance } from './instance-card.js';
import { mountAiPage } from './ai-page.js';
import { chatUndoChanges, chatInversePatch } from './ai-patch-undo.js';
import { acceptNormalizationResponse, rejectedWarning, repairWarnings, runNormalizationRepair } from './normalization-commit.js';
import { buildAIRequest, extractJsonBlocks, messageMeta, parseAIResponse, preferredJson, requestAI, requestTavernAI, safeKey } from './overlay-ai.js';
import { applyPatch, fingerprintAt, formatRejectedItem, parseJSONPatch, prepareChatPatch, trialChatPatch } from './overlay-patch.js';
import { LARGE_CONFIG_KEYS, TAVERN_VERSION, battleEntryIndex, chatId, configFor, isQuotaExceededError, openingConverterInput, putConfig, separateConfigKey, sourceBundle, tavernIdentity, tavernMessages } from './overlay-sources.js';
import { style, isAutoAdjustedDiagnostic, normalizeDiagnosticsBuckets } from './overlay-diagnostics-view.js';
import { computeStorageDiagnostics, loadCustomElements, mergeCustomElements, pruneBattleScopedMap, pruneBattleStorageExcept as pruneStoredBattles,
  toPersistedOpeningSource, toStoredCharSnapshot } from './overlay-storage.js';
import { detectLegacyCombatScripts, washChatMessages, washPromptText } from './preset-stripper.js';
import {
  CDN_HANDOVER_PROP,
  CDN_RUNTIME_STATE_PROP,
  DEFAULT_CDN_REPO,
  VERSION_CARD_OPEN_KEY,
  checkVersions,
  loadCdnOverride,
  resetCdnToBuiltin,
  saveCdnOverride,
  switchCdnVersion,
} from './version-switch.js';
import { setTheme, THEMES } from '../ui/theme-preference.js';

/*
 * Tavern integration.  This file deliberately has no dependency on SillyTavern: it
 * can be loaded from an iframe, from a normal web page, or from a test DOM.  The
 * game and converter are supplied by the library entry point (or by options).
 */

const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const isObject = v => v && typeof v === 'object' && !Array.isArray(v);
const safeProperty = key => !['__proto__', 'prototype', 'constructor'].includes(key);
const clone = value => {
  try { return structuredClone(value); } catch (_) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
  }
};

function hostWindow() {
  const w = typeof window !== 'undefined' ? window : globalThis;
  try { return w.parent && w.parent.document ? w.parent : w; } catch (_) { return w; }
}
function hostDocument(preferred) {
  const w = preferred || hostWindow();
  try { return w.document || document; } catch (_) { return typeof document !== 'undefined' ? document : null; }
}
function getGlobal(host, name) {
  try { return host?.[name] ?? globalThis?.[name]; } catch (_) { return undefined; }
}
function safeStorage(host) {
  try { return host.localStorage; } catch (_) { return null; }
}
function text(value) { return value == null ? '' : String(value); }
function el(doc, tag, attrs, content) {
  const n = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'class') n.className = value;
    else if (key === 'style') n.style.cssText = value;
    else if (key === 'text') n.textContent = value;
    else if (value != null) n.setAttribute(key, value);
  }
  if (content != null) n.textContent = content;
  return n;
}
function parseJSON(value, fallback = null) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch (_) { return fallback; }
}
function balancedJSONObjects(source) {
  const value = text(source).replaceAll('&quot;', '"').replaceAll('&#34;', '"');
  const results = [];
  for (let start = 0; start < value.length; start++) {
    if (value[start] !== '{') continue;
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < value.length; i++) {
      const ch = value[i];
      if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
      if (ch === '"') { quoted = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        const parsed = parseJSON(value.slice(start, i + 1), null);
        if (parsed) results.push(parsed);
        break;
      }
    }
  }
  return results;
}
function findBattleJSON(source) {
  return balancedJSONObjects(source).reverse().find(value => isObject(value) && (Array.isArray(value.units) || Array.isArray(value.participants) || value.battleId || value.title || value.sceneTitle)) || null;
}
function deepMerge(base, extra) {
  const result = isObject(base) ? clone(base) : {};
  if (!isObject(extra)) return result;
  for (const [key, value] of Object.entries(extra)) {
    if (!safeProperty(key)) continue;
    if (isObject(value) && isObject(result[key])) result[key] = deepMerge(result[key], value);
    else result[key] = clone(value);
  }
  return result;
}
function deletePath(object, path) {
  if (!path) return;
  const parts = String(path).trim().replace(/^\$\.?/, '').split('.').filter(Boolean);
  if (!parts.length || !parts.every(safeProperty)) return;
  let cursor = object;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cursor || typeof cursor !== 'object') return;
    cursor = cursor[parts[i]];
  }
  if (cursor && typeof cursor === 'object') delete cursor[parts.at(-1)];
}
function excludedList(value) {
  if (Array.isArray(value)) return value.flatMap(excludedList);
  if (typeof value !== 'string') return [];
  return value.split(/[,\n]/).map(x => x.trim()).filter(Boolean);
}

/** Build an OpenAI-compatible request without mutating user configuration. */
export function mountTavernOverlay(options = {}) {
  const host = options.host || hostWindow();
  const doc = options.document || hostDocument(host);
  if (!doc || !doc.createElement) return { dispose() {}, open() {}, close() {} };
  try { host.__fatedTacticalTavern?.dispose?.(); } catch (_) { /* stale instance */ }
  style(doc);
  const storage = options.storage || safeStorage(host);
  const initialTheme = (() => { try { return ['amethyst', 'night-gold', 'frost-silver'].includes(storage?.getItem('fated-tactical/theme')) ? storage.getItem('fated-tactical/theme') : 'amethyst'; } catch (_) { return 'amethyst'; } })();
  const id = options.instanceId || chatId(host);
  const configKey = `fated-tactical/tavern/${id}`;
  const stateKey = `fated-tactical/instances/${id}`;
  let config = configFor(storage, configKey);
  const storedLlmAi = (() => { try { return storage?.getItem('fated-tactical/llm-enemy-ai'); } catch (_) { return null; } })();
  if (storedLlmAi !== null) {
    config.battleAiEnabled = storedLlmAi === 'true' || storedLlmAi === '1';
  } else {
    try { storage?.setItem('fated-tactical/llm-enemy-ai', String(Boolean(config.battleAiEnabled))); } catch (_) {}
  }
  const aiSessions = createAiSessions(config.aiSessions, value => persistSettings({ aiSessions: value }));

  let disposed = false, gameMount = null, sources = {}, currentState = null, scanEpoch = 0, activeBattleKey = null;
  let selectedMessageId = null, selectedBattleText = '', aiController = null, aiFinished, retryAI = null, stopAI = null, aiPage = null;
  const manualStopBattles = new Set();
  let characters = {}, scanStatus = '', duplicatePaths = new Map();
  const groupId = id => config.instances[id]?.archetypeId ?? characters[id]?.archetypeId ?? id;
  const openingSources = new Map();
  const selectedIds = () => [...new Set((config.rosterSelection ?? Object.keys(config.instances)).filter(key => own(config.instances,key)).map(groupId))];
  const batches = key => config.normalizationBatches?.[key] ?? [];
  const operations = key => batches(key).flatMap(batch=>batch.patch);
  let battleObserver = null, diagnostics = { phase: 'created' };
  let versionState = { status: 'checking', attention: false, update: false };
  let versionCardOpen = (() => { try { return storage?.getItem(VERSION_CARD_OPEN_KEY) === 'true'; } catch (_) { return false; } })();
  const setVersionCardOpen = value => {
    versionCardOpen = Boolean(value);
    try { storage?.setItem(VERSION_CARD_OPEN_KEY, String(versionCardOpen)); } catch (_) {}
  };
  let versionSwitchBusy = false, versionSwitchNotice = null;
  let versionDraftTarget = '', versionDraftRepo = '';
  const washedPayloads = new WeakSet();
  const disabledPayloads = new WeakSet();
  let presetWashState = {
    enabled: config.runtimePresetWash !== false,
    eventBound: false,
    events: [],
    lastRunAt: null,
    lastEvent: null,
    dryRun: false,
    status: config.runtimePresetWash !== false ? 'idle' : 'disabled',
    modifiedCount: 0,
    droppedCount: 0,
    actions: [],
    legacyScripts: [],
  };
  const currentPresetWashDiagnostics = () => ({
    ...presetWashState,
    enabled: config.runtimePresetWash !== false,
  });
  function probeLegacyCombatScripts() {
    try {
      const getPreset = hostMethod(host, 'getPreset');
      if (typeof getPreset !== 'function') return [];
      const inUse = getPreset('in_use');
      return detectLegacyCombatScripts(inUse);
    } catch (_) {
      return [];
    }
  }
  function syncDiagnosticsDom() {
    diagnostics.presetWash = currentPresetWashDiagnostics();
    const node = pages.instances?.querySelector?.('[data-diagnostics]');
    if (node) node.textContent = JSON.stringify(diagnostics, null, 2);
  }
  function runRuntimePresetWash(eventName, payload, dryRun = false) {
    syncSettings();
    const enabled = config.runtimePresetWash !== false;
    const legacyScripts = probeLegacyCombatScripts();
    const arrayTarget = Array.isArray(payload?.chat) ? payload.chat : Array.isArray(payload?.prompt) ? payload.prompt : null;
    if (!enabled) {
      if (arrayTarget) {
        if (disabledPayloads.has(arrayTarget)) return;
        disabledPayloads.add(arrayTarget);
      }
      presetWashState = {
        ...presetWashState,
        enabled: false,
        lastRunAt: Date.now(),
        lastEvent: eventName,
        dryRun: Boolean(dryRun),
        status: 'disabled',
        modifiedCount: 0,
        droppedCount: 0,
        actions: [],
        legacyScripts,
      };
      syncDiagnosticsDom();
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    let result = null;
    if (arrayTarget) {
      if (washedPayloads.has(arrayTarget)) return;
      washedPayloads.add(arrayTarget);
      result = washChatMessages(arrayTarget);
    } else if (typeof payload.prompt === 'string') {
      const actions = [];
      const res = washPromptText(payload.prompt, {
        role: 'system',
        log: actions,
        requireFingerprint: true,
        preventDrop: true,
      });
      if (res.changed) payload.prompt = res.text;
      result = {
        matchedFated: res.matchedFated,
        changed: res.changed,
        modifiedCount: res.changed && !res.dropped ? 1 : 0,
        droppedCount: 0,
        actions,
      };
    }
    if (!result) return;
    presetWashState = {
      ...presetWashState,
      enabled: true,
      lastRunAt: Date.now(),
      lastEvent: eventName,
      dryRun: Boolean(dryRun),
      status: !result.matchedFated ? 'passthrough' : result.changed ? 'washed' : 'already_sandbox',
      modifiedCount: result.modifiedCount,
      droppedCount: result.droppedCount,
      actions: result.actions.slice(0, 30),
      legacyScripts,
    };
    syncDiagnosticsDom();
  }
  const listeners = [], controller = typeof AbortController === 'function' ? new AbortController() : null;
  const on = (node, event, fn, opts = {}) => { if (!node) return; const options2 = controller ? { ...opts, signal: controller.signal } : opts; node.addEventListener(event, fn, options2); if (!controller) listeners.push(() => node.removeEventListener(event, fn, opts)); };
  const root = el(doc, 'div', { 'data-fated-tavern-overlay': '', 'data-dlc-theme': initialTheme });
  const baselineCache = { key: null, state: null };
function hydrateBaseline(input, { seed, prepareOpening } = {}) {
  const custom = getGlobal(document?.defaultView ?? globalThis, 'FatedTactical')?.hydrateBattleState;
  const customElements = loadCustomElements(storage);
  const hydratedInput = { ...input, customElements };
  if (prepareOpening) return hydrateBattleState(hydratedInput, { seed, throwOnValidation: true, prepareOpening }).state;
  if (custom) return custom(hydratedInput, { seed, throwOnValidation: true }).state;
  const key = JSON.stringify([hydratedInput, seed ?? null]);
  if (baselineCache.key === key && baselineCache.state) return structuredClone(baselineCache.state);
  const state = hydrateBattleState(hydratedInput, { seed, throwOnValidation: true }).state;
  baselineCache.key = key;
  baselineCache.state = structuredClone(state);
  return structuredClone(state);
}

const launcher = el(doc, 'button', { class: 'fated-tavern-launcher', title: `打开命定战术控制台 · v${TAVERN_VERSION}`, 'aria-label': `打开命定战术控制台 · v${TAVERN_VERSION}`, type: 'button' }, '🪄');
  const panel = el(doc, 'section', { class: 'fated-tavern-panel', role: 'dialog', 'aria-label': '命定战术酒馆控制台', hidden: '' });
  const header = el(doc, 'header', { class: 'fated-tavern-header' });
  const headerBrand = el(doc, 'div', { class: 'fated-header-brand' });
  const brandMark = el(doc, 'span', { class: 'fated-brand-mark', 'aria-hidden': 'true' }, '◆');
  const title = el(doc, 'strong', {}, '命定战术沙盘');
  const versionBadge = el(doc, 'button', { type: 'button', class: 'fated-tavern-version', title: '版本与世界书维护', 'aria-label': '版本与世界书维护' }, `v${TAVERN_VERSION}`);
  headerBrand.append(brandMark, title, versionBadge);
  const themeButton = el(doc, 'button', { type: 'button', class: 'fated-tavern-theme', title: `切换主题（${THEMES[initialTheme]}）`, 'aria-label': '切换主题' });
  themeButton.append(el(doc, 'span', { class: 'fated-tool-icon', 'aria-hidden': 'true' }, '◐'), el(doc, 'span', { class: 'fated-tool-label' }, ` ${THEMES[initialTheme]}`));
  const settingsQuickBtn = el(doc, 'button', { type: 'button', class: 'fated-header-settings', 'data-open-api-drawer': '', title: '打开战斗选项与 API 设置', 'aria-label': '战斗选项' });
  settingsQuickBtn.append(el(doc, 'span', { class: 'fated-tool-icon', 'aria-hidden': 'true' }, '⚙'), el(doc, 'span', { class: 'fated-tool-label' }, ' 战斗选项'));
  const drawerMenu = el(doc, 'button', { type: 'button', class: 'fated-drawer-menu', 'data-drawer-menu': '', 'aria-expanded': 'false', title: '打开控制台抽屉', 'aria-label': '打开控制台抽屉' });
  drawerMenu.append(el(doc, 'span', { class: 'fated-tool-icon', 'aria-hidden': 'true' }, '☰'), el(doc, 'span', { class: 'fated-tool-label' }, ' 控制台'));
  const headerDivider = el(doc, 'span', { class: 'fated-header-divider', 'aria-hidden': 'true' });
  const fullscreen = el(doc, 'button', { type: 'button', class: 'fated-tavern-fullscreen', title: '全屏', 'aria-label': '全屏' }, '□');
  const minimize = el(doc, 'button', { type: 'button', class: 'fated-header-win', title: '最小化', 'aria-label': '最小化' }, '−');
  const close = el(doc, 'button', { type: 'button', class: 'fated-header-win fated-header-close', title: '关闭', 'aria-label': '关闭' }, '×');
  const resizeHandle = el(doc, 'span', { class: 'fated-tavern-resize', 'aria-hidden': 'true' });
  const headerTools = el(doc, 'div', { class: 'fated-tavern-header-tools' });
  headerTools.append(themeButton, settingsQuickBtn, drawerMenu, headerDivider, fullscreen, minimize, close);
  header.append(headerBrand, headerTools);

  const panelBody = el(doc, 'div', { class: 'fated-panel-body' });
  const tabs = el(doc, 'nav', { class: 'fated-tavern-tabs', role: 'tablist', 'aria-label': '控制台子面板' });
  const drawerShell = el(doc, 'aside', { class: 'fated-drawer-shell', 'data-drawer': 'closed', 'aria-label': '控制台抽屉' });
  const drawerHead = el(doc, 'header', { class: 'fated-drawer-head' });
  const drawerHeadTitles = el(doc, 'div', { class: 'fated-drawer-head-titles' });
  const drawerTitle = el(doc, 'strong', {}, '控制台');
  const drawerSubtitle = el(doc, 'span', { class: 'fated-drawer-subtitle' }, '实例维护');
  drawerHeadTitles.append(drawerTitle, drawerSubtitle);
  const drawerClose = el(doc, 'button', { type: 'button', class: 'fated-drawer-close', 'data-close-drawer': '', 'aria-label': '收起控制台抽屉，返回沙盘' }, '← 返回沙盘');
  drawerHead.append(drawerHeadTitles, drawerClose);
  drawerShell.append(drawerHead, tabs);

  const content = el(doc, 'div', { class: 'fated-tavern-content', 'data-drawer': 'closed' });
  const scrim = el(doc, 'button', { class: 'fated-drawer-scrim', type: 'button', 'aria-label': '收起抽屉，返回沙盘', hidden: '' });
  const sandboxPage = el(doc, 'div', { class: 'fated-sandbox-home active', 'data-page': 'sandbox' });
  content.append(sandboxPage);

  const drawerSubtitles = {
    instances: '实例与战场维护',
    prompt: '提示词槽位组装',
    api: '战斗选项与 AI 接口',
    ai: '辅助 AI 对话与补丁',
  };
  const pages = { sandbox: sandboxPage };
  let drawerOpen = false;
  let activeDrawerTab = 'instances';
  function setDrawerState(open, tab) {
    if (!open || tab === 'sandbox') {
      drawerOpen = false;
      content.dataset.drawer = 'closed';
      drawerShell.dataset.drawer = 'closed';
      scrim.hidden = true;
      drawerMenu.setAttribute('aria-expanded', 'false');
      drawerMenu.classList.remove('is-open');
      settingsQuickBtn.classList.remove('is-open');
      pages.sandbox.classList.add('active');
      return;
    }
    const targetTab = ['instances', 'prompt', 'api', 'ai'].includes(tab) ? tab : activeDrawerTab;
    drawerOpen = true;
    activeDrawerTab = targetTab;
    content.dataset.drawer = 'open';
    drawerShell.dataset.drawer = 'open';
    scrim.hidden = false;
    drawerMenu.setAttribute('aria-expanded', 'true');
    drawerMenu.classList.add('is-open');
    settingsQuickBtn.classList.toggle('is-open', targetTab === 'api');
    drawerSubtitle.textContent = drawerSubtitles[targetTab] || '控制台';
    pages.sandbox.classList.add('active');
    for (const key of ['instances', 'prompt', 'api', 'ai']) {
      pages[key].classList.toggle('active', key === targetTab);
    }
    for (const btn of tabs.children) {
      btn.setAttribute('aria-selected', String(btn.dataset.tab === targetTab));
    }
    if (targetTab === 'prompt' || targetTab === 'api') renderSettings(pages[targetTab], targetTab, settingsContext());
    if (targetTab === 'ai') aiPage?.show();
  }

  for (const [key, label] of [['instances', '实例维护'], ['prompt', '提示词'], ['api', '战斗与 API'], ['ai', '辅助 AI']]) {
    const button = el(doc, 'button', { type: 'button', role: 'tab', 'aria-selected': key === 'instances' ? 'true' : 'false', 'data-tab': key }, label);
    const page = el(doc, 'div', { class: `fated-tab fated-drawer-page${key === 'instances' ? ' active' : ''}`, 'data-page': key });
    tabs.append(button);
    drawerShell.append(page);
    pages[key] = page;
    on(button, 'click', () => setDrawerState(true, key));
  }
  const toast = el(doc, 'aside', { class: 'fated-toast', hidden: '', role: 'status', 'aria-live': 'polite' });
  const noticeTitle = el(doc, 'strong'), noticeBody = el(doc, 'p');
  const stopNorm = el(doc, 'button', { type: 'button', 'data-toast-stop': '', 'data-tone': 'danger', hidden: '' }, '停止标准化');
  const retry = el(doc, 'button', { type: 'button' }, '重试');
  const dismiss = el(doc, 'button', { type: 'button' }, '关闭');
  const icon = el(doc, 'span', { 'aria-hidden': 'true' });
  const heading = el(doc, 'header'); heading.append(icon, noticeTitle);
  const issues = el(doc, 'section', { class: 'fated-toast-issues' });
  const summary = el(doc, 'p', { class: 'fated-toast-summary' });
  const actions = el(doc, 'footer'); actions.append(retry, dismiss);
  toast.append(heading, noticeBody, summary, actions);
  on(stopNorm, 'click', () => {
    if (!stopAI || stopNorm.disabled) return;
    stopNorm.disabled = true;
    stopNorm.textContent = '正在停止…';
    stopAI();
  });
  on(retry, 'click', () => retryAI?.());
  on(dismiss, 'click', () => { toast.hidden = true; });
  const warningDisplay = warning => warning.userSummary || diagnosticText(warning.message);
  function exemptionRecords(key, warnings = []) {
    const local = config.narrativeExemptions[key] ?? [];
    if (!key || !warnings.some(isSceneZoneWarning)) return local;
    const prefix = `${safeKey(chatId(host))}__`;
    return [...local, ...Object.entries(config.narrativeExemptions)
      .filter(([other]) => other !== key && other.startsWith(prefix))
      .flatMap(([, receipts]) => receipts.filter(isSceneZoneWarning))];
  }
  function warningGroups(warnings = sources.warnings ?? []) {
    const live = liveState();
    const normalizedWarnings = (warnings ?? []).map(w =>
      isAutoAdjustedDiagnostic(w) && w.kind !== 'auto_adjusted' ? { ...w, kind: 'auto_adjusted' } : w);
    return normalizeDiagnosticsBuckets(classifyWarnings(normalizedWarnings, {
      notes: config.unresolvedNotes[activeBattleKey], exemptions: exemptionRecords(activeBattleKey, normalizedWarnings),
      sourceFor: narrativeSourceFor(characters), fingerprint: path => fingerprintAt(live, path),
    }));
  }
  function updateWarningExemption(warning, ignore) {
    if (!activeBattleKey || aiController) return;
    syncSettings();
    const battle = activeBattleKey;
    const key = warningKey(warning), { unitId } = warning;
    const scene = isSceneZoneWarning(warning);
    if (unitId === null && !scene) return;
    const semanticKey = scene ? semanticExemptionKey(warning) : undefined;
    const receipts = (config.narrativeExemptions[battle] ?? []).filter(entry =>
      (entry.key !== key || entry.unitId !== unitId) && (!scene || entry.semanticKey !== semanticKey));
    const notes = { ...config.unresolvedNotes[battle] };
    const bucket = unitId ?? '';
    notes[bucket] = { ...notes[bucket] };
    delete notes[bucket][key];
    if (!Object.keys(notes[bucket]).length) delete notes[bucket];
    if (ignore || scene) {
      const source = narrativeSourceFor(characters)(unitId, warningEntryKey(warning));
      if (!source) return;
      const reason = ignore ? '玩家已设为非战斗忽略' : '玩家已恢复为待编译';
      receipts.push(scene ? { unitId, key, source, reason, semanticKey, originPath: warning.originPath,
        origin: 'manual', status: ignore ? 'active' : 'revoked', updatedAt: Date.now() }
        : { unitId, key, source, reason, dismissed: true });
    }
    persistSettings({ narrativeExemptions: { ...config.narrativeExemptions, [battle]: receipts },
      unresolvedNotes: { ...config.unresolvedNotes, [battle]: notes } });
    filterResolved(config.charSnapshots[battle] ?? {}, characters);
    toast.hidden = true;
    renderInstances();
  }
  function openWarningComposer(warning, reason) {
    const name = liveState()?.units?.[warning.unitId]?.name ?? characters[warning.unitId]?.raw?.name ?? '本场战斗';
    tabs.querySelector('[data-tab="ai"]').click();
    toast.hidden = true;
    const original = warning.rawExcerpt ? `\n原文：${warning.rawExcerpt}` : '';
    aiPage?.prefill(`请协助补充 ${name} 的战斗词条。\n词条：${warningDisplay(warning)}${original}\n当前缺口：${reason}\n我的补充：`);
  }
  function appendWarningGroups(container, groups, expandable = false) {
    for (const [kind, label] of [['autoAdjusted', '🧭 战场自动适配'], ['pending', '⏳ 待编译词条'],
      ['approximated', '✨ 已近似实装'], ['needsAttention', 'ⓘ 未能自动转换'], ['nonCombat', '📖 非战斗词条 · 本场跳过']]) {
      const rows = groups[kind];
      if (!rows.length) continue;
      const group = el(doc, expandable ? 'details' : 'div', { class: 'fated-char-diagnostics', 'data-normalization-diagnostics': kind });
      const list = el(doc, 'ul');
      for (const row of rows) {
        const warning = row.warning ?? row;
        const category = row.kind === 'missing_info' ? '原文缺参 · ' : row.kind === 'engine_limit' ? '机制暂不支持 · ' : '';
        const item = el(doc, 'li', {
          title: warning.rawExcerpt || warningDisplay(warning),
          ...(warning?.subkind ? { 'data-warning-subkind': String(warning.subkind) } : {}),
        }, `${warningDisplay(warning)}${row.reason ? ` — ${category}${row.reason}` : ''}`);
        const action = (name, label, handler) => {
          const button = el(doc, 'button', { type: 'button', 'data-warning-action': name }, label);
          button.disabled = Boolean(aiController) && expandable;
          on(button, 'click', handler);
          item.append(' ', button);
        };
        if (kind === 'needsAttention' || kind === 'pending' && isSceneZoneWarning(warning)) action('ignore', '设为非战斗忽略', () => updateWarningExemption(warning, true));
        if (kind === 'needsAttention' || kind === 'approximated') action('supplement', '去辅助 AI 补充', () => openWarningComposer(warning, row.reason));
        if (kind === 'nonCombat') action('restore', '恢复为待编译', () => updateWarningExemption(warning, false));
        list.append(item);
      }
      group.append(el(doc, expandable ? 'summary' : 'h4', {}, `${label}（${rows.length} 项）`), list);
      container.append(group);
    }
  }
  let rawDetails;
  function notify(title, detail = '', onRetry = null, busy = false, { tone = 'neutral', applied, unresolved = [], warningGroups: groups, raw = '', onStop = null, retryLabel = '重试' } = {}) {
    retryAI = onRetry;
    stopAI = busy && typeof onStop === 'function' ? onStop : null;
    toast.dataset.tone = tone;
    icon.textContent = busy ? '…' : tone === 'success' ? '✓' : tone === 'warning' ? '⚠' : tone === 'error' ? '!' : 'ⓘ';
    summary.hidden = applied == null;
    summary.textContent = applied == null ? '' : `已应用 ${applied} 项补丁${groups ? '' : ` · 剩余 ${unresolved.length} 项未解决`}`;
    rawDetails?.remove();
    rawDetails = null;
    issues.remove();
    issues.replaceChildren();
    if (groups) appendWarningGroups(issues, groups);
    if (unresolved.length) {
      const list = el(doc, 'ul');
      for (const issue of unresolved) list.append(el(doc, 'li', {}, issue));
      issues.append(el(doc, 'h4', {}, `未解决（${unresolved.length} 项）`), list);
    }
    if (issues.childElementCount) toast.insertBefore(issues, actions);
    if (raw) {
      rawDetails = el(doc, 'details', { class: 'fated-toast-raw' });
      rawDetails.append(el(doc, 'summary', {}, `模型返回结果（已应用 ${applied ?? 0} 项）`), el(doc, 'pre', {}, raw));
      toast.insertBefore(rawDetails, actions);
    }
    noticeTitle.textContent = title;
    noticeBody.textContent = detail;
    noticeBody.hidden = !detail;
    stopNorm.hidden = !stopAI;
    if (stopAI) {
      if (!stopNorm.parentElement) actions.append(stopNorm);
    } else {
      stopNorm.remove();
      stopNorm.disabled = false;
      stopNorm.textContent = '停止标准化';
    }
    retry.textContent = retryLabel;
    retry.hidden = !onRetry;
    dismiss.hidden = busy;
    toast.hidden = false;
  }
  panelBody.append(content, scrim, drawerShell);
  panel.append(header, panelBody, resizeHandle); root.append(launcher, panel, toast); (doc.body || doc.documentElement)?.append(root);
  on(drawerMenu, 'click', () => {
    if (drawerOpen) setDrawerState(false);
    else setDrawerState(true, activeDrawerTab || 'instances');
  });
  on(settingsQuickBtn, 'click', () => {
    if (drawerOpen && activeDrawerTab === 'api') setDrawerState(false);
    else setDrawerState(true, 'api');
  });
  on(drawerClose, 'click', () => setDrawerState(false));
  on(scrim, 'click', () => setDrawerState(false));
  on(doc, 'keydown', event => {
    if (event.key !== 'Escape' || panel.hidden) return;
    if (!versionPanel.hidden) {
      versionPanel.hidden = true;
      event.preventDefault();
      event.stopPropagation();
    } else if (drawerOpen) {
      setDrawerState(false);
      event.preventDefault();
      event.stopPropagation();
    }
  });
  const applyTheme = theme => {
    if (!['amethyst', 'night-gold', 'frost-silver'].includes(theme)) return;
    root.dataset.dlcTheme = theme;
    themeButton.title = `切换主题（${THEMES[theme]}）`;
    themeButton.replaceChildren(el(doc, 'span', { class: 'fated-tool-icon', 'aria-hidden': 'true' }, '◐'), el(doc, 'span', { class: 'fated-tool-label' }, ` ${THEMES[theme]}`));
    for (const select of root.querySelectorAll('[data-fated-theme-select]')) select.value = theme;
    for (const swatch of root.querySelectorAll('.settings-theme-previews [data-theme]')) {
      const active = swatch.dataset.theme === theme;
      swatch.classList.toggle('is-active', active);
      swatch.setAttribute('aria-pressed', String(active));
    }
    const dockTheme = gameMount?.root?.querySelector('#theme-select');
    if (dockTheme) dockTheme.value = theme;
    try { storage?.setItem('fated-tactical/theme', theme); } catch (_) {}
    if (gameMount?.root) gameMount.root.dataset.dlcTheme = theme;
    for (const entry of doc.querySelectorAll('.fated-battle-entry')) entry.dataset.dlcTheme = theme;
  };
  on(doc, 'fated-tactical:theme-change', event => applyTheme(event.detail?.theme));
  on(doc, 'fated-tactical:animation-change', event => {
    const value = String(event.detail?.value ?? '1');
    for (const select of pages.api.querySelectorAll('[data-fated-anim-select]')) select.value = value;
  });
  on(doc, 'fated-tactical:prefs-change', event => {
    const { key, value, source } = event.detail || {};
    if (key === 'llm-enemy-ai') {
      const enabled = Boolean(value);
      if (config.battleAiEnabled !== enabled) persistSettings({ battleAiEnabled: enabled });
      if (source !== 'overlay') {
        for (const input of pages.api.querySelectorAll('input[name="battleAiEnabled"], input[data-sandbox-pref="llm-enemy-ai"]')) input.checked = enabled;
      }
    } else if (key === 'auto-ai') {
      if (source !== 'overlay') {
        for (const input of pages.api.querySelectorAll('input[data-sandbox-pref="auto-ai"]')) input.checked = Boolean(value);
      }
    } else if (key === 'ai-speed') {
      if (source !== 'overlay') {
        for (const select of pages.api.querySelectorAll('select[data-sandbox-pref="ai-speed"]')) select.value = String(value);
      }
    } else if (key === 'autoDeliverBattleReport') {
      const cb = pages.sandbox.querySelector('[data-auto-deliver-report]');
      if (cb) cb.checked = Boolean(value);
      for (const input of pages.api.querySelectorAll('input[name="autoDeliverBattleReport"]')) input.checked = Boolean(value);
    } else if (key === 'hideLauncher') {
      const cb = pages.sandbox.querySelector('[data-hide-launcher]');
      if (cb) cb.checked = Boolean(value);
      for (const input of pages.api.querySelectorAll('input[name="hideLauncher"]')) input.checked = Boolean(value);
      updateMagic();
    }
  });
  on(doc, 'fated-tactical:open-console-drawer', event => {
    const tab = event.detail?.tab;
    if (!['instances', 'prompt', 'api', 'ai', 'sandbox'].includes(tab)) return;
    switchTab(tab);
    const anchor = event.detail?.anchor;
    if (anchor) queueMicrotask(() => pages[tab]?.querySelector(`#${anchor}`)?.scrollIntoView({ block: 'start' }));
  });
  on(themeButton, 'click', () => {
    const current = root.dataset.dlcTheme || 'amethyst';
    const theme = current === 'amethyst' ? 'night-gold' : current === 'night-gold' ? 'frost-silver' : 'amethyst';
    doc.dispatchEvent(new CustomEvent('fated-tactical:theme-change', { detail: { theme } }));
  });
  const versionPanel = el(doc, 'aside', { class: 'fated-version-popover', hidden: '', role: 'dialog', 'aria-label': '版本与世界书维护' });
  const versionPanelHead = el(doc, 'header', { class: 'fated-version-popover-head' });
  const versionPanelStatus = el(doc, 'span', { class: 'fated-version-status' }, '检查中');
  const versionPanelClose = el(doc, 'button', { type: 'button', class: 'fated-drawer-close', 'aria-label': '关闭版本维护面板' }, '×');
  versionPanelHead.append(el(doc, 'strong', {}, '版本与世界书检测'), versionPanelStatus, versionPanelClose);
  const versionPanelBody = el(doc, 'div', { class: 'fated-version-popover-body' });
  versionPanel.append(versionPanelHead, versionPanelBody);
  panel.append(versionPanel);
  const refreshVersionPanel = () => {
    versionPanelStatus.textContent = versionStatusLabel(versionState);
    if (versionState.attention || currentSourceSummary().attention) versionPanelStatus.dataset.attention = 'true';
    else delete versionPanelStatus.dataset.attention;
    versionPanelBody.replaceChildren(renderVersionCard(versionPanelBody, { embedded: true }));
  };
  on(versionPanelClose, 'click', () => { versionPanel.hidden = true; });
  on(versionBadge, 'click', () => { refreshVersionPanel(); versionPanel.hidden = false; });
  on(versionPanelBody, 'click', event => {
    if (!event.target.closest('.fated-version-link')) return;
    event.preventDefault();
    versionPanel.hidden = true;
    setVersionCardOpen(true);
    switchTab('instances');
    renderInstances();
    queueMicrotask(() => pages.instances?.querySelector('[data-version-target]')?.focus?.());
  });
  const instances = (() => { try { return parseJSON(storage?.getItem(stateKey)); } catch { return null; } })();
  config.instances = isObject(instances) ? instances : {};

  function pruneBattleStorageExcept(key) {
    for (const cachedKey of openingSources.keys()) if (cachedKey !== key) openingSources.delete(cachedKey);
    return pruneStoredBattles(storage, key);
  }
  function writeWithEvictionRetry(key, value) {
    let quotaExceeded = false;
    if (putConfig(storage, key, value, error => { quotaExceeded = isQuotaExceededError(error); })) return true;
    return quotaExceeded && !!activeBattleKey && pruneBattleStorageExcept(activeBattleKey).removedKeys > 0 && putConfig(storage, key, value);
  }
  function retainedUnresolvedNotes(key, notes) {
    const nextMap = { ...config.unresolvedNotes };
    if (notes && Object.keys(notes).length) nextMap[key] = notes;
    else delete nextMap[key];
    return pruneBattleScopedMap(nextMap, key);
  }
  const notifyStorageFailure = () => notify('数据仅在本窗口生效', '无法写入浏览器存储。请先下载战局备份；如需彻底初始化，可在实例维护点「清理脚本缓存」。');
  function save() { if (!writeWithEvictionRetry(stateKey, config.instances)) notifyStorageFailure(); }
  function persistCustomElements(state) {
    if (!state?.customElements) return;
    mergeCustomElements(storage, state.customElements, (key, value) => {
      if (!writeWithEvictionRetry(key, value)) notifyStorageFailure();
    });
  }

  // Don't overwrite a failed local write on the next sync, or rewrite it during unrelated edits.
  const unsavedSettings = new Set();
  const separateSettings = new Set(['aiSessions', ...LARGE_CONFIG_KEYS]);
  function syncSettings() {
    if (!storage) return;
    const { aiSessions: _savedSessions, ...latest } = configFor(storage, configKey, { loadAiSessions: false });
    for (const [field, value] of Object.entries(latest)) {
      if (!unsavedSettings.has(separateSettings.has(field) ? field : configKey)) config[field] = value;
    }
  }
  function persistSettings(patch, previousSlots = config.slots) {
    syncSettings();
    if (patch.slots && JSON.stringify(previousSlots) !== JSON.stringify(config.slots)) {
      renderSettings(pages.prompt, 'prompt', settingsContext());
      notify('槽位已在其他窗口更新', '已载入最新列表，请重新执行刚才的编辑。');
      return;
    }
    Object.assign(config, patch);
    const { instances: _instances, aiSessions, ...settingsWithLarge } = config;
    const settings = Object.fromEntries(Object.entries(settingsWithLarge).filter(([key]) => !LARGE_CONFIG_KEYS.includes(key)));
    const fields = [['aiSessions', `${configKey}/ai-sessions`, aiSessions],
      ...LARGE_CONFIG_KEYS.map(field => [field, separateConfigKey(configKey, field), config[field]])];
    let failed = false;
    const write = (field, key, value) => {
      if (writeWithEvictionRetry(key, value)) unsavedSettings.delete(field);
      else { unsavedSettings.add(field); failed = true; }
    };
    for (const [field, key, value] of fields) {
      if (Object.hasOwn(patch, field)) write(field, key, value);
    }
    const hasMainSettings = (() => { try { return storage?.getItem(configKey) != null; } catch { return false; } })();
    if (!hasMainSettings || Object.keys(patch).some(field => field !== 'instances' && !separateSettings.has(field))) {
      write(configKey, configKey, settings);
    }
    if (failed) notifyStorageFailure();
  }
  if (!config.aiSessions?.sessions?.length || config.aiSessions.activeId !== aiSessions.data.activeId) {
    persistSettings({ aiSessions: aiSessions.data });
  } else config.aiSessions = aiSessions.data;
  async function open() {
    if (disposed) return;
    panel.hidden = false;
    launcher.hidden = true;
    void checkVersionState().then(result => {
      versionState = result;
      if (disposed) return;
      syncVersionIndicators();
      if (!versionPanel.hidden) refreshVersionPanel();
      renderInstances();
    });
    if (config.autoScan !== false) { selectedMessageId = null; selectedBattleText = ''; await scan(); }
  }
  async function openBattleEntry(messageId, battleText = '') {
    if (messageId == null && !battleText) return open();
    selectedMessageId = messageId == null ? null : String(messageId);
    selectedBattleText = battleText;
    panel.hidden = false;
    launcher.hidden = true;
    switchTab('sandbox');
    await scan({ refreshSource: true });
  }
  let panelFullscreen = false;
  let panelRestore = null;
  function setFullscreen(value) {
    panelFullscreen = Boolean(value);
    if (panelFullscreen) {
      const rect = panel.getBoundingClientRect();
      panelRestore = { left: rect.left, top: rect.top, width: rect.width, height: rect.height, right: panel.style.right, bottom: panel.style.bottom };
      panel.classList.add('is-fullscreen');
      panel.style.left = '0px'; panel.style.top = '0px'; panel.style.right = 'auto'; panel.style.bottom = 'auto';
      panel.style.width = '100vw'; panel.style.height = '100dvh';
      fullscreen.textContent = '❐'; fullscreen.title = '还原'; fullscreen.setAttribute('aria-label', '还原');
    } else {
      panel.classList.remove('is-fullscreen');
      const restore = panelRestore;
      panelRestore = null;
      panel.style.right = restore?.right || '16px'; panel.style.bottom = restore?.bottom || '16px';
      panel.style.left = restore ? `${restore.left}px` : '';
      panel.style.top = restore ? `${restore.top}px` : '';
      panel.style.width = restore ? `${restore.width}px` : '';
      panel.style.height = restore ? `${restore.height}px` : '';
      fullscreen.textContent = '□'; fullscreen.title = '全屏'; fullscreen.setAttribute('aria-label', '全屏');
    }
  }
  function hide() { panel.hidden = true; launcher.hidden = Boolean(config.hideLauncher); }
  function bindEventBus() {
    const eventOn = hostMethod(host, 'eventOn');
    const eventMakeFirst = hostMethod(host, 'eventMakeFirst');
    const nativeSource = (() => {
      try { return getGlobal(host, 'SillyTavern')?.getContext?.()?.eventSource ?? null; } catch (_) { return null; }
    })();
    const bind = (name, handler, { first = false } = {}) => {
      const candidates = [];
      if (first && typeof eventMakeFirst === 'function') candidates.push(eventMakeFirst);
      if (typeof eventOn === 'function') candidates.push(eventOn);
      for (const register of candidates) {
        try {
          const result = register(name, handler);
          listeners.push(() => {
            try {
              if (typeof result === 'function') result();
              else if (typeof result?.stop === 'function') result.stop();
              else if (typeof result?.off === 'function') result.off();
            } catch (_) {}
            // Also invoke eventRemoveListener(name, handler) directly: JS-Slash-Runner's
            // `_eventMakeFirst` passes the internal wrapper instead of `handler` into `{ stop }`,
            // making `result.stop()` a no-op unless `eventRemoveListener` is called with `handler`.
            try { hostMethod(host, 'eventRemoveListener')?.(name, handler); } catch (_) {}
          });
          return true;
        } catch (_) { /* try next fallback */ }
      }
      const nativeCandidates = [];
      if (first && typeof nativeSource?.makeFirst === 'function') nativeCandidates.push(nativeSource.makeFirst.bind(nativeSource));
      if (typeof nativeSource?.on === 'function') nativeCandidates.push(nativeSource.on.bind(nativeSource));
      for (const nativeRegister of nativeCandidates) {
        try {
          nativeRegister(name, handler);
          listeners.push(() => {
            try {
              if (typeof nativeSource?.removeListener === 'function') nativeSource.removeListener(name, handler);
              else if (typeof nativeSource?.off === 'function') nativeSource.off(name, handler);
            } catch (_) {}
          });
          return true;
        } catch (_) { /* event bus is optional outside SillyTavern */ }
      }
      return false;
    };
    bind('fated_tactical:open_ui', entry => { openBattleEntry(entry?.messageId, text(entry?.battleText)).catch(showError); });
    for (const event of ['chat_changed', 'message_deleted', 'message_swiped', 'message_edited', 'message_updated']) {
      bind(event, () => invalidateBattleVariableReads(host));
    }
    const boundEvents = [];
    const onPromptReady = eventData => {
      if (disposed) return;
      runRuntimePresetWash('chat_completion_prompt_ready', eventData, Boolean(eventData?.dryRun));
    };
    const onAfterData = (generateData, dryRun) => {
      if (disposed) return;
      runRuntimePresetWash('generate_after_data', generateData, Boolean(dryRun));
    };
    if (bind('chat_completion_prompt_ready', onPromptReady, { first: true })) boundEvents.push('chat_completion_prompt_ready');
    if (bind('generate_after_data', onAfterData, { first: true })) boundEvents.push('generate_after_data');
    presetWashState = {
      ...presetWashState,
      eventBound: boundEvents.length > 0,
      events: boundEvents,
      legacyScripts: probeLegacyCombatScripts(),
    };
    diagnostics.presetWash = currentPresetWashDiagnostics();
  }
  function closePanel() { hide(); }
  on(launcher, 'click', event => { if (launcher.dataset.dragged === 'true') { delete launcher.dataset.dragged; event.preventDefault(); return; } open(); });
  on(fullscreen, 'click', () => setFullscreen(!panelFullscreen));
  on(close, 'click', closePanel); on(minimize, 'click', hide);
  // The Tavern regex processor may inject the entry after this overlay mounts,
  // so bind the generated button through delegation instead of only binding
  // buttons created by our own DOM renderer.
  on(doc, 'click', event => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    const trigger = path.find(node => node?.matches?.('[data-fated-battle-open], .fated-battle-enter'));
    if (trigger) {
      event.preventDefault(); event.stopPropagation();
      const floor = trigger.closest('[mesid], [data-message-id], [data-mesid]');
      const battleText = trigger.previousElementSibling?.matches('.fated-battle-source')
        ? trigger.previousElementSibling.textContent : '';
      void openBattleEntry(floor?.getAttribute('mesid') ?? floor?.dataset.messageId ?? floor?.dataset.mesid, battleText);
    }
  }, { capture: true });

  // Dragging works for both the launcher and the large window. Coordinates are
  // clamped only by CSS; no browser-specific pointer API is required.
  function draggable(node, handle) {
    const surface = handle || node;
    let drag = null;
    on(surface, 'pointerdown', event => {
      if (event.button !== 0 || event.target.closest('button')) return;
      const rect = node.getBoundingClientRect();
      drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false };
    });
    on(surface, 'pointermove', event => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        node.style.right = 'auto'; node.style.bottom = 'auto';
        node.style.left = `${drag.left}px`; node.style.top = `${drag.top}px`;
        try { surface.setPointerCapture?.(event.pointerId); } catch (_) {}
      }
      node.style.left = `${Math.max(0, drag.left + dx)}px`;
      node.style.top = `${Math.max(0, drag.top + dy)}px`;
      event.preventDefault();
    });
    const stop = event => { if (drag?.pointerId === event.pointerId) drag = null; };
    on(surface, 'pointerup', stop); on(surface, 'pointercancel', stop); on(surface, 'lostpointercapture', stop);
  }
  function draggableLauncher() {
    let drag = null;
    const start = event => {
      if (event.button !== 0) return;
      const rect = launcher.getBoundingClientRect();
      drag = { pointerId: event.pointerId ?? null, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false };
    };
    on(launcher, 'pointerdown', start);
    on(launcher, 'mousedown', event => { if (!drag) start(event); });
    const move = event => {
      if (!drag || (drag.pointerId != null && event.pointerId != null && event.pointerId !== drag.pointerId)) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) <= 5) return;
      if (!drag.moved) {
        drag.moved = true; launcher.dataset.dragged = 'true';
        launcher.style.right = 'auto'; launcher.style.bottom = 'auto';
        launcher.style.left = `${drag.left}px`; launcher.style.top = `${drag.top}px`;
        try { launcher.setPointerCapture?.(event.pointerId); } catch (_) {}
      }
      const maxX = Math.max(0, (host.innerWidth || doc.documentElement.clientWidth || 0) - launcher.offsetWidth);
      const maxY = Math.max(0, (host.innerHeight || doc.documentElement.clientHeight || 0) - launcher.offsetHeight);
      launcher.style.left = `${Math.min(maxX, Math.max(0, drag.left + dx))}px`;
      launcher.style.top = `${Math.min(maxY, Math.max(0, drag.top + dy))}px`;
      event.preventDefault();
    };
    on(doc, 'pointermove', move); on(launcher, 'pointermove', move);
    on(doc, 'mousemove', event => {
      if (!drag) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) <= 5) return;
      drag.moved = true; launcher.dataset.dragged = 'true'; launcher.style.right = 'auto'; launcher.style.bottom = 'auto';
      const maxX = Math.max(0, (host.innerWidth || doc.documentElement.clientWidth || 0) - launcher.offsetWidth);
      const maxY = Math.max(0, (host.innerHeight || doc.documentElement.clientHeight || 0) - launcher.offsetHeight);
      launcher.style.left = `${Math.min(maxX, Math.max(0, drag.left + dx))}px`; launcher.style.top = `${Math.min(maxY, Math.max(0, drag.top + dy))}px`;
      event.preventDefault();
    });
    const stop = event => { if (drag && (drag.pointerId == null || event.pointerId == null || drag.pointerId === event.pointerId)) drag = null; };
    on(doc, 'pointerup', stop); on(doc, 'pointercancel', stop); on(doc, 'mouseup', stop); on(launcher, 'lostpointercapture', stop);
  }
  draggableLauncher();
  draggable(panel, header);
  function resizable() {
    let resize = null;
    on(resizeHandle, 'pointerdown', event => {
      if (panelFullscreen || event.button !== 0) return;
      const rect = panel.getBoundingClientRect();
      resize = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      try { resizeHandle.setPointerCapture?.(event.pointerId); } catch (_) {} event.preventDefault();
    });
    on(resizeHandle, 'pointermove', event => {
      if (!resize || event.pointerId !== resize.pointerId) return;
      const vw = host.innerWidth || doc.documentElement.clientWidth || resize.width;
      const vh = host.innerHeight || doc.documentElement.clientHeight || resize.height;
      const width = Math.min(vw - 16, Math.max(480, resize.width + event.clientX - resize.x));
      const height = Math.min(vh - 16, Math.max(360, resize.height + event.clientY - resize.y));
      const left = Math.max(16, Math.min(resize.left, vw - width - 16));
      const top = Math.max(16, Math.min(resize.top, vh - height - 16));
      panel.style.right = 'auto'; panel.style.bottom = 'auto';
      panel.style.left = `${left}px`; panel.style.top = `${top}px`;
      panel.style.width = `${width}px`; panel.style.height = `${height}px`; event.preventDefault();
    });
    const stop = event => { if (resize?.pointerId === event.pointerId) resize = null; };
    on(resizeHandle, 'pointerup', stop); on(resizeHandle, 'pointercancel', stop); on(resizeHandle, 'lostpointercapture', stop);
  }
  resizable();

  function battleEntry(raw) {
    const details = el(doc, 'details', { class: 'fated-battle-entry', 'data-dlc-theme': root.dataset.dlcTheme });
    const summary = el(doc, 'summary', {}, '⚔ 进入战场 · 点击展开入口');
    const meta = el(doc, 'div', { class: 'fated-battle-meta' }, '已识别 battle_init · 可在控制台加载战局');
    const pre = el(doc, 'pre', { class: 'fated-battle-source' }, raw);
    const enter = el(doc, 'button', { type: 'button', class: 'fated-battle-enter' }, '打开战场控制台');
    details.append(summary, meta, pre, enter);
    return details;
  }
  function foldBattleEntries() {
    const candidates = [...doc.querySelectorAll('.mes_text, .mes_text_wrap, .mes, .chat-msg, .message, [data-content], [data-message-id], [data-mesid]')];
    const seen = new Set();
    for (const content of candidates) {
      const rootNode = content.matches?.('.mes, .chat-msg, [data-message-id], [data-mesid]') ? content.querySelector('.mes_text, .mes_text_wrap, .message, [data-content]') || content : content;
      if (!rootNode || seen.has(rootNode) || rootNode.closest('[data-fated-tavern-overlay]') || rootNode.dataset.fatedBattleFolded === 'true') continue;
      seen.add(rootNode);
      const tag = rootNode.querySelector?.('battle_init');
      if (tag) {
        tag.replaceWith(battleEntry(`<battle_init>\n${tag.textContent || ''}\n</battle_init>`));
        rootNode.dataset.fatedBattleFolded = 'true';
        continue;
      }
      const walker = doc.createTreeWalker?.(rootNode, 4);
      if (!walker) continue;
      const textNodes = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode);
      for (const node of textNodes) {
        const raw = node.nodeValue || '';
        const match = raw.match(/(?:<|&lt;)battle_init(?:\s[^>]*?)?(?:>|&gt;)[\s\S]*?(?:<|&lt;)\/battle_init(?:>|&gt;)/i);
        if (!match) continue;
        const replacement = doc.createDocumentFragment();
        if (match.index) replacement.append(doc.createTextNode(raw.slice(0, match.index)));
        replacement.append(battleEntry(match[0].replaceAll('&lt;', '<').replaceAll('&gt;', '>')));
        if (match.index + match[0].length < raw.length) replacement.append(doc.createTextNode(raw.slice(match.index + match[0].length)));
        node.parentNode?.replaceChild(replacement, node);
        rootNode.dataset.fatedBattleFolded = 'true';
        break;
      }
    }
  }

  function appendBattleZones(card, groups, zones) {
    const entries = Object.values(sources.zoneEntries ?? {});
    if (!entries.length) return;
    const list = el(doc, 'ul', { class: 'fated-battle-zones' });
    for (const entry of entries) {
      const { id, name, area, description, targetTeam } = entry;
      const zone = zones[id];
      const team = targetTeam === 'red' ? '仅红方' : targetTeam === 'blue' ? '仅蓝方' : '全体';
      const { rect, z1, z2 } = area;
      const horizontal = area.shape === 'board' ? '全场' : `(${rect.x1}-${rect.x2})(${rect.y1}-${rect.y2})`;
      const range = `${horizontal}${z1 !== undefined || z2 !== undefined ? `(${z1 ?? -4}-${z2 ?? 20})` : ''}`;
      const row = el(doc, 'li', { class: 'fated-battle-zone-item', 'data-zone-id': id });
      row.append(`[${team}] `, el(doc, 'strong', {}, name), ` · ${range} · `);
      const rules = zone?.rules?.length ?? 0, mods = zone?.mods?.length ?? 0;
      const path = `/zones/${id}`;
      const has = kind => groups[kind].some(({ warning }) => pathUnder(warning.originPath, path));
      const status = has('needsAttention') || has('approximated') ? '部分实现 / 待关注'
        : rules || mods ? `已编译（${rules}规则/${mods}修饰）`
          : has('nonCombat') ? '已豁免（非战斗环境）' : !zone ? '已离场' : '待标准化';
      row.append(status);
      if (rules || mods) {
        const reset = el(doc, 'button', { type: 'button', class: 'fated-entry-discard', 'data-zone-discard': id }, '重置并重roll');
        reset.disabled = Boolean(aiController);
        on(reset, 'click', () => discardStandardizedEntry(activeBattleKey, { unitId: null, path, name }));
        row.append(' ', reset);
      }
      row.append(el(doc, 'p', { class: 'fated-mini' }, description));
      list.append(row);
    }
    card.append(list);
  }
  let normalizationProgress = null;
  function updateOpeningPreparation() {
    if (!activeBattleKey || !gameMount?.setOpeningPreparation) return;
    if (normalizationProgress) {
      const { completed, total } = normalizationProgress;
      gameMount.setOpeningPreparation(`正在标准化 · 已完成 ${completed} / ${total} 批`);
      return;
    }
    if (manualStopBattles.has(activeBattleKey)) {
      gameMount.setOpeningPreparation('');
      return;
    }
    const enemies = new Set(Object.values(liveState()?.units ?? {})
      .filter(unit => unit.team === 'red').map(unit => groupId(unit.id)));
    const remaining = warningGroups().pending.filter(warning => enemies.has(warning.unitId) || isSceneZoneWarning(warning)).length;
    gameMount.setOpeningPreparation(remaining ? `还有 ${remaining} 项待标准化，请在「实例」页完成处理。` : '');
  }
  function versionStatusLabel(state) {
    return state.status === 'worldbook-unmarked' ? '旧版未标注' : state.status === 'worldbook-old' ? '世界书过旧' : state.status === 'script-low' ? '脚本偏低' : state.status === 'abnormal' ? '启用异常' : state.status === 'unavailable' ? '未接入酒馆' : state.update ? '有可用更新' : '匹配';
  }
  function currentCdnRuntime() {
    const rt = host?.[CDN_RUNTIME_STATE_PROP];
    return rt && typeof rt === 'object' ? rt : null;
  }
  function currentSourceSummary() {
    const cdnCfg = loadCdnOverride(storage, { builtinVersion: TAVERN_VERSION });
    const rt = currentCdnRuntime();
    if (rt?.pendingReloadToBuiltin) {
      return {
        mode: 'pending-builtin',
        shortLabel: '待刷新回内置',
        detailText: `已切回内置脚本模式；刷新页面后卸载远端 @${rt.resolvedRef || rt.targetVersion || ''} 并恢复内置版本`,
        attention: false,
        hasOverride: false,
        cdnCfg,
        rt,
      };
    }
    if (rt?.active) {
      const refLabel = rt.resolvedRef || rt.targetVersion || TAVERN_VERSION;
      const repoNote = rt.repo && rt.repo !== DEFAULT_CDN_REPO ? ` · ${rt.repo}` : '';
      return {
        mode: 'remote',
        shortLabel: `云端 @${refLabel}`,
        detailText: `运行来源：云端热更 v${TAVERN_VERSION} ← @${refLabel}（${rt.mirror || 'jsDelivr'}${repoNote}）`,
        attention: false,
        hasOverride: true,
        cdnCfg,
        rt,
      };
    }
    if (rt?.mode === 'fallback' || rt?.mode === 'exec_failed') {
      const refLabel = rt.targetVersion || cdnCfg.targetVersion || '未知';
      return {
        mode: 'fallback',
        shortLabel: '回退内置',
        detailText: `运行来源：远端 @${refLabel} 加载失败，已自动回退内置 v${TAVERN_VERSION}${rt.error ? `（${rt.error}）` : ''}`,
        attention: true,
        hasOverride: Boolean(cdnCfg.enabled || rt),
        cdnCfg,
        rt,
      };
    }
    if (cdnCfg.enabled && cdnCfg.targetVersion) {
      return {
        mode: 'configured',
        shortLabel: `覆盖 @${cdnCfg.targetVersion}`,
        detailText: `运行来源：内置脚本 v${TAVERN_VERSION}（已设远端覆盖 @${cdnCfg.targetVersion} · ${cdnCfg.repo}）`,
        attention: false,
        hasOverride: true,
        cdnCfg,
        rt,
      };
    }
    return {
      mode: 'builtin',
      shortLabel: '内置',
      detailText: `运行来源：内置脚本 v${TAVERN_VERSION}（默认源 ${cdnCfg.repo || DEFAULT_CDN_REPO}）`,
      attention: false,
      hasOverride: false,
      cdnCfg,
      rt,
    };
  }
  function syncVersionIndicators() {
    const src = currentSourceSummary();
    const attention = Boolean(versionState.attention || src.attention);
    versionBadge.dataset.attention = String(attention);
    if (src.mode === 'remote') versionBadge.dataset.cdnMode = 'remote';
    else delete versionBadge.dataset.cdnMode;
    versionBadge.title = `${versionStatusLabel(versionState)} · ${src.shortLabel} · 点击查看版本与世界书维护`;
    drawerMenu.dataset.attention = String(Boolean(attention || warningGroups().pending.length));
  }
  function renderVersionCard(page, { embedded = false } = {}) {
    const sourceInfo = currentSourceSummary();
    const { cdnCfg } = sourceInfo;
    const cardAttention = Boolean(versionState.attention || sourceInfo.attention);
    const card = el(doc, 'article', {
      class: embedded ? 'fated-version-card is-embedded' : 'fated-version-card is-collapsible',
      'data-version-card': '',
    });
    if (!embedded) {
      card.dataset.collapsed = String(!versionCardOpen);
      if (cardAttention) card.dataset.attention = 'true';
    }
    const check = el(doc, 'button', { type: 'button', class: 'pill-btn', 'data-version-check': '' }, '立即检查');
    const lines = el(doc, 'div', { class: 'fated-version-lines' });
    const worldbook = versionState.current?.text ?? '未识别';
    const latestWorldbook = versionState.latestWorldbook?.text ?? '未识别';
    const latest = versionState.latestFrontend?.text ?? '未检查';
    const { matchedBooks = [], scannedBooks = [] } = versionState.worldbookState ?? {};
    const bookNames = matchedBooks.length ? `（${matchedBooks.join('、')}）` : '';
    const bookVersionLabel = versionState.manifestSource === 'builtin' ? '内置参考（清单不可用）' : '远端最新';
    lines.append(el(doc, 'p', {}, `当前世界书 ${worldbook}${bookNames} · ${bookVersionLabel} ${latestWorldbook}`));
    if (versionState.status !== 'matched' && scannedBooks.length) {
      lines.append(el(doc, 'p', { class: 'fated-version-meta' }, `已扫描：${scannedBooks.join('、')}`));
    }
    lines.append(el(doc, 'p', {}, `当前脚本 v${TAVERN_VERSION} · 远端最新前端 ${latest}`));
    if (versionState.reasons?.length) lines.append(el(doc, 'p', { class: 'fated-version-reason' }, versionState.reasons.join('；')));
    if (versionState.error) lines.append(el(doc, 'p', { class: 'fated-version-reason' }, `检查失败：${versionState.error}`));
    on(check, 'click', async event => {
      event.stopPropagation();
      check.disabled = true;
      versionState = await checkVersionState();
      syncVersionIndicators();
      refreshVersionPanel();
      renderInstances();
    });
    if (embedded) {
      const srcLine = el(doc, 'p', { class: 'fated-version-source-line', 'data-version-source-status': '' }, sourceInfo.detailText);
      if (sourceInfo.attention) srcLine.dataset.tone = 'warning';
      lines.append(srcLine);
      const foot = el(doc, 'div', { class: 'fated-version-popover-foot' });
      foot.append(check, el(doc, 'a', { href: '#', class: 'fated-version-link' }, '去实例页切换版本 →'));
      card.append(lines, foot);
      return card;
    }

    const head = el(doc, 'div', {
      class: 'fated-version-card-head',
      'data-version-toggle': '',
      role: 'button',
      tabindex: '0',
      'aria-expanded': String(versionCardOpen),
    });
    const titleEl = el(doc, 'strong', { class: 'fated-version-title' }, '版本与世界书维护');
    const badge = el(doc, 'span', { class: 'fated-version-status' }, versionStatusLabel(versionState));
    if (cardAttention) badge.dataset.attention = 'true';
    const brief = el(doc, 'span', { class: 'fated-version-brief' }, `v${TAVERN_VERSION}（${sourceInfo.shortLabel}）· 世界书 ${worldbook}`);
    const chevron = el(doc, 'span', { class: 'fated-version-chevron', 'aria-hidden': 'true' }, '▾');
    head.append(titleEl, badge, brief, chevron);

    const body = el(doc, 'div', { class: 'fated-version-card-body' });
    body.hidden = !versionCardOpen;
    on(body, 'click', event => event.stopPropagation());

    const toggleCard = event => {
      if (event.target.closest('button, input, a, select, textarea, summary')) return;
      setVersionCardOpen(!versionCardOpen);
      card.dataset.collapsed = String(!versionCardOpen);
      head.setAttribute('aria-expanded', String(versionCardOpen));
      body.hidden = !versionCardOpen;
    };
    on(head, 'click', toggleCard);
    on(head, 'keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      toggleCard(event);
    });

    const inspectSec = el(doc, 'div', { class: 'fated-version-section' });
    const inspectHead = el(doc, 'div', { class: 'fated-version-sec-head' });
    inspectHead.append(el(doc, 'span', { class: 'fated-version-sec-title' }, '状态检测'), check);
    inspectSec.append(inspectHead, lines);

    const suggestedVer = (versionState.latestFrontend?.text || `v${TAVERN_VERSION}`).replace(/^[vV]/, '');
    const effectiveRepo = versionDraftRepo || cdnCfg.repo || DEFAULT_CDN_REPO;

    const scriptSec = el(doc, 'div', { class: 'fated-version-section' });
    const scriptHead = el(doc, 'div', { class: 'fated-version-sec-head' });
    const scriptChip = el(doc, 'span', {
      class: 'fated-version-chip',
      'data-cdn-active': String(sourceInfo.mode === 'remote'),
    }, sourceInfo.shortLabel);
    scriptHead.append(el(doc, 'span', { class: 'fated-version-sec-title' }, '脚本版本切换'), scriptChip);

    const scriptControls = el(doc, 'div', { class: 'fated-version-controls' });
    const verInput = el(doc, 'input', {
      type: 'text',
      class: 'fated-version-input',
      'data-version-target': '',
      placeholder: `输入版本号，如 ${suggestedVer} / master`,
      'aria-label': '目标脚本版本号',
    });
    verInput.value = versionDraftTarget || (cdnCfg.enabled ? cdnCfg.targetVersion : '');
    verInput.disabled = versionSwitchBusy;
    on(verInput, 'input', () => { versionDraftTarget = verInput.value; });

    const applyBtn = el(doc, 'button', {
      type: 'button',
      'data-version-apply': '',
      'data-tone': 'primary',
    }, versionSwitchBusy ? '拉取中…' : '切换版本');
    applyBtn.disabled = versionSwitchBusy;

    const resetBtn = el(doc, 'button', {
      type: 'button',
      'data-version-reset-builtin': '',
      title: sourceInfo.hasOverride ? '清除远端覆盖配置并切回内置脚本' : '当前已处于内置脚本模式',
    }, '切回内置');
    resetBtn.disabled = versionSwitchBusy || !sourceInfo.hasOverride;

    scriptControls.append(verInput, applyBtn, resetBtn);
    const sourceStatusEl = el(doc, 'p', { class: 'fated-version-meta', 'data-version-source-status': '' }, sourceInfo.detailText);
    if (sourceInfo.attention) sourceStatusEl.dataset.tone = 'warning';
    scriptSec.append(scriptHead, scriptControls, sourceStatusEl);
    if (versionSwitchNotice?.text) {
      const msgEl = el(doc, 'p', {
        class: 'fated-version-feedback',
        'data-version-switch-status': '',
        'data-tone': versionSwitchNotice.tone || 'neutral',
      }, versionSwitchNotice.text);
      scriptSec.append(msgEl);
    }

    const repoBox = el(doc, 'details', { class: 'fated-version-repo-box', 'data-version-repo-details': '' });
    if (cdnCfg.customRepo) repoBox.open = true;
    const repoSummary = el(doc, 'summary', {}, `高级源设置 · 仓库 ${effectiveRepo}`);
    const repoRow = el(doc, 'div', { class: 'fated-version-controls' });
    const repoInput = el(doc, 'input', {
      type: 'text',
      class: 'fated-version-input',
      'data-version-repo': '',
      placeholder: DEFAULT_CDN_REPO,
      'aria-label': '自定义 GitHub 仓库 owner/repo',
    });
    repoInput.value = effectiveRepo;
    on(repoInput, 'input', () => {
      versionDraftRepo = repoInput.value;
      repoSummary.textContent = `高级源设置 · 仓库 ${repoInput.value.trim() || DEFAULT_CDN_REPO}`;
    });
    const repoResetBtn = el(doc, 'button', { type: 'button', 'data-version-repo-reset': '' }, '恢复默认源');
    on(repoResetBtn, 'click', event => {
      event.stopPropagation();
      versionDraftRepo = '';
      saveCdnOverride(storage, { repo: DEFAULT_CDN_REPO }, { builtinVersion: TAVERN_VERSION });
      versionSwitchNotice = { text: `已恢复默认仓库源：${DEFAULT_CDN_REPO}`, tone: 'neutral' };
      renderInstances();
    });
    repoRow.append(repoInput, repoResetBtn);
    repoBox.append(repoSummary, repoRow);


    const runScriptSwitch = async () => {
      if (versionSwitchBusy) return;
      const targetVal = verInput.value.trim();
      const repoVal = repoInput.value.trim() || DEFAULT_CDN_REPO;
      versionDraftTarget = targetVal;
      versionDraftRepo = repoVal === DEFAULT_CDN_REPO ? '' : repoVal;
      if (!targetVal) {
        versionSwitchNotice = { text: '请先输入目标脚本版本号或分支名（如 0.5.7、0.5.5beta 或 master）', tone: 'error' };
        renderInstances();
        pages.instances?.querySelector('[data-version-target]')?.focus?.();
        return;
      }
      versionSwitchBusy = true;
      versionSwitchNotice = { text: `正在从 jsDelivr 多镜像拉取脚本 @${targetVal}…`, tone: 'neutral' };
      renderInstances();
      const res = await switchCdnVersion({
        host,
        storage,
        targetVersion: targetVal,
        repo: repoVal,
        builtinVersion: TAVERN_VERSION,
        fetch: options.fetch || host.fetch?.bind(host),
        executor: options.scriptExecutor || null,
        remoteTags: versionState.rawTags || [],
        handover: {
          wasOpen: !panel.hidden,
          activeTab: drawerOpen ? activeDrawerTab : null,
          expandVersionCard: true,
        },
      });
      if (disposed) return;
      versionSwitchBusy = false;
      versionSwitchNotice = { text: res.message, tone: res.ok ? 'success' : 'error' };
      syncVersionIndicators();
      refreshVersionPanel();
      renderInstances();
    };

    on(applyBtn, 'click', event => { event.stopPropagation(); void runScriptSwitch(); });
    on(verInput, 'keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      event.stopPropagation();
      void runScriptSwitch();
    });
    on(resetBtn, 'click', event => {
      event.stopPropagation();
      const res = resetCdnToBuiltin({ host, storage, builtinVersion: TAVERN_VERSION });
      versionDraftTarget = '';
      versionSwitchNotice = { text: res.message, tone: 'success' };
      syncVersionIndicators();
      refreshVersionPanel();
      renderInstances();
    });

    scriptSec.append(repoBox);
    body.append(inspectSec, scriptSec);
    card.append(head, body);
    return card;
  }
  async function checkVersionState() {
    try {
      const cdnCfg = loadCdnOverride(storage, { builtinVersion: TAVERN_VERSION });
      const result = await checkVersions({
        fetch: options.fetch || host.fetch?.bind(host),
        storage,
        scriptVersion: `v${TAVERN_VERSION}`,
        repo: cdnCfg.repo,
        host,
      });
      versionState = result;
      syncVersionIndicators();
      return result;
    } catch (error) {
      const result = { status: 'unavailable', attention: false, update: false, error: error.message };
      versionState = result;
      syncVersionIndicators();
      return result;
    }
  }
  function renderInstances() {
    syncVersionIndicators();
    updateOpeningPreparation();
    diagnostics.storage = computeStorageDiagnostics(storage, activeBattleKey);
    diagnostics.presetWash = currentPresetWashDiagnostics();
    const page = pages.instances; page.replaceChildren(el(doc, 'h3', {}, '战场入口'), renderVersionCard(page));
    const battleCard = el(doc, 'article', { class: 'fated-battle-card' });
    const battle = sources.battleInit;
    battleCard.append(el(doc, 'div', { class: 'fated-card-kicker' }, `命定战术控制台 v${TAVERN_VERSION} · ${battle ? 'BATTLE INIT · 已识别' : 'BATTLE INIT · 等待扫描'}`));
    battleCard.append(el(doc, 'h4', {}, battle?.sceneTitle || battle?.title || '尚未发现正文战场'));
    const zones = liveState()?.zones ?? {};
    const zoneCount = Object.keys(zones).length;
    battleCard.append(el(doc, 'p', { class: 'fated-mini' }, battle ? `${battle.battleType || '标准战斗'} · ${battle.units?.length || battle.participants?.length || 0} 名参与者 · ${battle.covers?.length || 0} 个掩体${zoneCount ? ` · ${zoneCount} 项战场效果` : ''}` : '点击扫描当前聊天，读取最新正文中的 battle_init。'));
    const globalGroups = warningGroups((sources.warnings ?? []).filter(w => w.unitId === null));
    appendBattleZones(battleCard, globalGroups, zones);
    const battleActions = el(doc, 'div', { class: 'fated-actions' });
    const loadBattle = el(doc, 'button', { type: 'button', class: 'fated-primary', 'data-tone': 'primary' }, battle ? '加载战场' : '扫描并加载');
    const showSource = el(doc, 'details', { class: 'fated-battle-source-box' });
    showSource.append(el(doc, 'summary', {}, '查看原始 battle_init'), el(doc, 'pre', { class: 'fated-battle-source' }, sources.battleRaw || '暂无原始数据'));
    const normalize = el(doc,'button',{type:'button','data-normalize':'','data-tone':'primary'},'标准化');
    const selected = selectedIds();
    const unitPending = selected.length ? warningGroups(warningsForUnit(sources.warnings, selected, false)).pending : [];
    const scenePending = globalGroups.pending.filter(isSceneZoneWarning);
    const canNormalize = unitPending.length > 0 || scenePending.length > 0;
    normalize.disabled = !canNormalize || !activeBattleKey || !!aiController;
    const hint = canNormalize ? scanStatus : !selected.length ? '请先勾选要标准化的角色' : '所选角色和战场均无待编译词条';
    normalize.title = hint;
    on(normalize, 'click', () => runNormalize(unitPending.length ? selected : [], { includeScene: scenePending.length > 0 }));
    appendWarningGroups(battleCard, globalGroups, true);
    battleActions.append(loadBattle, normalize);
    if (scenePending.length && unitPending.length) {
      const sceneOnly = el(doc, 'button', { type: 'button', 'data-normalize-scene': '' }, `仅标准化环境 (${scenePending.length})`);
      sceneOnly.disabled = normalize.disabled;
      on(sceneOnly, 'click', () => runNormalize([], { includeScene: true }));
      battleActions.append(sceneOnly);
    }
    battleCard.append(battleActions, el(doc,'p',{class:'fated-mini','data-normalize-status':''},hint), showSource); page.append(battleCard);
    const diag = el(doc, 'details', { class: 'fated-diagnostics' });
    diag.append(el(doc, 'summary', {}, '诊断日志（扫描来源 / 去重）'));
    diag.append(el(doc, 'pre', { class: 'fated-status', 'data-diagnostics': '' }, JSON.stringify(diagnostics, null, 2)));
    page.append(diag);
    on(loadBattle, 'click', async () => { switchTab('sandbox'); await scan(); });
    const toolbar = el(doc, 'div', { class: 'fated-actions' });
    const refresh = el(doc, 'button', { type: 'button' }, '从当前聊天重新水合'); toolbar.append(refresh); page.append(toolbar);
    const cleanup = el(doc,'button',{type:'button','data-script-reset':'','data-tone':'danger'},'清理脚本缓存'); toolbar.append(cleanup);
    on(cleanup,'click',()=>{
      if (!host.confirm('彻底初始化本浏览器当前站点的命定战术脚本？将删除所有聊天的沙盘战局（含当前进度）、实例、标准化结果、辅助 AI 会话与补丁、API 密钥和设置。不会删除酒馆聊天、MVU、世界书或其他脚本数据。此操作不可撤销，建议先下载快照。')) return;
      try {
        const keys = Array.from({length:storage.length},(_,i)=>storage.key(i)).filter(k=>k?.startsWith('fated-tactical/'));
        for (const key of keys) storage.removeItem(key);
      } catch { notify('未完成初始化','浏览器拒绝清理存储；未重新加载。'); return; }
      dispose(); host.location.reload();
    });
    const choose = ids => { persistSettings({rosterSelection:ids}); renderInstances(); };
    for (const [label,all] of [['全选',true],['取消全选',false]]) { const b=el(doc,'button',{type:'button'},label); on(b,'click',()=>choose(all?Object.keys(config.instances):[])); toolbar.append(b); }
    // 折叠状态按实例 ID 保存，人多时可以只展开正在看的那几张
    const collapsed = () => isObject(config.collapsedInstances) ? config.collapsedInstances : {};
    const setFolded = (ids, value) => { const next = { ...collapsed() }; for (const id of ids) { if (value) next[id] = true; else delete next[id]; } persistSettings({ collapsedInstances: next }); };
    for (const [label,value] of [['全部折叠',true],['全部展开',false]]) { const b=el(doc,'button',{type:'button','data-fold-all':String(value)},label); on(b,'click',()=>{ setFolded(Object.keys(config.instances),value); renderInstances(); }); toolbar.append(b); }
    const list = el(doc, 'div', { class: 'fated-card-grid' }); page.append(list);
    const entries = instanceGroups(config.instances);
    if (!entries.length) list.append(el(doc, 'p', { class: 'fated-mini' }, '暂无实例。打开沙盘会自动读取当前 MVU、char_info 和 battle_init。'));
    for (const members of entries) {
      const [key] = members;
      const instance = config.instances[key];
      const box = el(doc, 'article', { class: 'fated-instance' });
      box.dataset.unitId = key;
      const select = el(doc,'input',{type:'checkbox','aria-label':`选择 ${instance.name || key}`});
      select.checked = selectedIds().includes(key);
      on(select,'change',()=>choose(select.checked?[...new Set([...selectedIds(),key])]:selectedIds().filter(k=>k!==key)));
      const groups = warningGroups(warningsForUnit(sources.warnings, [key], false));
      const { body } = fillInstance(box,(tag,attrs,value)=>el(doc,tag,attrs,value),instance,liveState(),characters[key]?.raw,select,
        { collapsed: Boolean(collapsed()[key]), warnings: groups.pending.length, attention: groups.needsAttention.length, count: members.length,
          canDiscardEntry: path => operations(activeBattleKey).some(operation => operation.path === path || operation.path.startsWith(`${path}/`)) ||
            groups.approximated.some(({ warning }) => warning.originPath === path), onDiscardEntry: ref => discardStandardizedEntry(activeBattleKey, { ...ref, unitId: key }), onToggle: value => setFolded([key], value) });
      appendWarningGroups(body, groups, true);
      const actions = el(doc, 'div', { class: 'fated-actions' }); const edit = el(doc, 'button', { type: 'button' }, '编辑 JSON'); const remove = el(doc, 'button', { type: 'button', 'data-tone': 'danger' }, '删除');
      actions.append(edit, remove); body.append(actions); list.append(box);
      remove.title = '删除本场该角色及其标准化结果；重新水合时从源数据重读';
      on(remove, 'click', () => {
        const battle = activeBattleKey;
        if (!battle || aiController) { notify('暂不可删除','请先加载战局并等待当前 AI 请求结束。'); return; }
        const deleting = new Set(members);
        const omit = record => Object.fromEntries(Object.entries(record ?? {}).filter(([id])=>!deleting.has(id)));
        const retained = batches(battle).filter(batch => ![...(batch.entries ?? []).map(([id])=>id),
          ...(batch.receipts ?? []).map(r=>r.unitId), ...(batch.ownerIds ?? []), ...Object.keys(batch.hashes ?? {})].some(id=>deleting.has(id)));
        for (const id of members) delete config.instances[id];
        if (!Object.keys(config.instances).length) {
          for (const field of ['chat-opening-patches', 'fated-tactical/battle-v1']) {
            try { storage?.removeItem(battleStorageKey(battle, field)); } catch { notifyStorageFailure(); }
          }
        }
        save(); persistSettings({ rosterSelection:selectedIds(),
          normalizationBatches:pruneBattleScopedMap({...config.normalizationBatches,[battle]:retained}, battle),
          charSnapshots:{[battle]:omit(config.charSnapshots[battle])},
          narrativeExemptions:{...config.narrativeExemptions,[battle]:(config.narrativeExemptions[battle]??[]).filter(r=>!deleting.has(r.unitId))},
          unresolvedNotes:retainedUnresolvedNotes(battle, omit(config.unresolvedNotes[battle])),
          pendingInstanceResets:{[battle]:true} });
        renderInstances();
      });
      on(edit, 'click', () => { const value = prompt('编辑实例 JSON', JSON.stringify(instance, null, 2)); const parsed = parseJSON(value, null); if (isObject(parsed)) { config.instances[key] = { ...parsed, id:key, source:'AI 编辑' }; save(); renderInstances(); } });
    }
    on(refresh, 'click', () => {
      if (!host.confirm('从当前聊天重新读取本场参战者？来源和转换后的技能均无变化时保留战斗进度；有变化时重建开场，并保留未变化条目的标准化结果。不会请求 AI，也不影响其他战场。')) return;
      void scan({ rehydrate: true });
    });
  }
  function switchTab(key) {
    if (key === 'sandbox') {
      setDrawerState(false);
      return;
    }
    if (['instances', 'prompt', 'api', 'ai'].includes(key)) {
      setDrawerState(true, key);
    }
  }

  let previewSink, lastSent = null;
  const characterEntries = () => Object.fromEntries(Object.entries(characters).map(([id,c])=>[id,c.entryValues]));
  function assemblyContext(kind = 'validate', instruction = '', unitIds, batchWarnings) {
    const selectedUnitIds = selectedIds();
    const onlyUnitIds = kind === 'validate' ? unitIds ?? selectedUnitIds : undefined;
    const warnings = kind === 'chat' ? [] : batchWarnings;
    const promptSources = kind === 'validate' && !batchWarnings ? { ...sources, warnings: warningGroups().pending } : sources;
    return { kind, instruction, onlyUnitIds, selectedUnitIds, warnings, characterEntries:characterEntries(), rawCharacters:Object.fromEntries(Object.entries(characters).map(([id,c])=>[id,c.raw])), state: liveState(), sources: promptSources, roster: Object.values(config.instances), extraText: config.extraText };
  }
  function publishMessages(messages, kind) {
    previewSink?.(messages, kind);
    return messages;
  }
  function prepareMessages(kind = 'validate', instruction = '', sending = false, unitIds, warnings) {
    const slots = config.slots;
    const context = assemblyContext(kind, instruction, unitIds, warnings);
    const messages = assembleMessages(slots, context);
    if (config.debugPrompts) console.debug('[fated:prompts]', { kind, slots: slots.map(s => ({ id: s.id, enabled: s.enabled })),
      messages: messages.map(({ slotId, role, content }) => ({ slotId, role, chars: content.length })) });
    if (sending && messages.length) lastSent = messages;
    return publishMessages(messages, kind);
  }
  function settingsContext() {
    syncSettings();
    const readPref = (key, fallback) => { try { return storage?.getItem(key) ?? fallback; } catch (_) { return fallback; } };
    return { host, settings: config, slots: config.slots, assemblyContext, prepareMessages, lastSent: () => lastSent,
      presetWash: () => clone({ ...presetWashState, enabled: config.runtimePresetWash !== false }),
      onPreview(fn) { previewSink = fn; }, fetchImpl: options.fetch, save: persistSettings,
      theme: (() => { try { return storage?.getItem('fated-tactical/theme') || root.dataset.dlcTheme; } catch (_) { return root.dataset.dlcTheme; } })(),
      animation: (() => { try { return storage?.getItem('fated-tactical/anim') || '1'; } catch (_) { return '1'; } })(),
      autoAi: readPref('fated-tactical/auto', 'true') !== 'false',
      aiSpeed: readPref('fated-tactical/ai-speed', '350'),
      llmEnemyAi: (() => {
        const stored = readPref('fated-tactical/llm-enemy-ai', null);
        return stored !== null ? (stored === 'true' || stored === '1') : Boolean(config.battleAiEnabled);
      })(),
      setTheme: theme => setTheme(doc, storage, theme),
      setAnimation: value => {
        const animation = ['0', '0.5', '1', '1.6'].includes(String(value)) ? String(value) : '1';
        try { storage?.setItem('fated-tactical/anim', animation); } catch (_) {}
        doc.dispatchEvent(new CustomEvent('fated-tactical:animation-change', { detail: { value: animation } }));
      },
      setSandboxPref: (key, value) => {
        if (key === 'auto-ai') {
          try { storage?.setItem('fated-tactical/auto', String(Boolean(value))); } catch (_) {}
        } else if (key === 'ai-speed') {
          try { storage?.setItem('fated-tactical/ai-speed', String(value)); } catch (_) {}
        } else if (key === 'llm-enemy-ai') {
          const enabled = Boolean(value);
          try { storage?.setItem('fated-tactical/llm-enemy-ai', String(enabled)); } catch (_) {}
          persistSettings({ battleAiEnabled: enabled });
        }
        doc.dispatchEvent(new CustomEvent('fated-tactical:prefs-change', { detail: { key, value, source: 'overlay' } }));
      },
      setOverlayToggle: (key, value) => {
        const enabled = Boolean(value);
        persistSettings({ [key]: enabled });
        doc.dispatchEvent(new CustomEvent('fated-tactical:prefs-change', { detail: { key, value: enabled, source: 'overlay' } }));
      },
      openSandboxSettings: () => {
        setDrawerState(false);
        doc.dispatchEvent(new CustomEvent('fated-tactical:open-sandbox-drawer', { detail: { drawer: 'settings' } }));
      } };
  }
  async function runNormalize(unitIds = Object.keys(characters), { includeScene = true } = {}) {
    if (aiController || !activeBattleKey || !liveState()) return;
    syncSettings();
    const key = activeBattleKey;
    manualStopBattles.delete(key);
    const requestConfig = normalizationApiConfig(config);
    const pending = warningGroups().pending;
    const ids = [...new Set(unitIds.map(groupId))].filter(id => own(characters, id));
    const queue = planNormalizationBatches(ids, pending, liveState(), {
      includeScene, maxWarnings: normalizationLimit(requestConfig, 'normalizationWarningsPerBatch'), rawSources: characterEntries(),
    });
    if (!queue.length) return;
    const controller = new AbortController();
    const mount = gameMount;
    aiController = controller;
    normalizationProgress = { completed: 0, total: queue.length };
    let finish;
    aiFinished = new Promise(resolve => { finish = resolve; });
    aiPage?.setBusy(true);
    renderInstances();
    let applied = 0, completed = 0, failure, manualStopped = false;
    const replies = [], unmatchedNotes = [], rejectedItems = [];
    const createdTemplates = new Map();
    const stopNormalization = () => {
      if (controller.signal.aborted) return;
      manualStopped = true;
      manualStopBattles.add(key);
      controller.abort(new DOMException('玩家已手动停止标准化', 'AbortError'));
    };
    const progress = detail => {
      if (disposed || key !== activeBattleKey || mount !== gameMount) return;
      normalizationProgress.completed = completed;
      updateOpeningPreparation();
      notify('正在标准化中…', detail ?? `已完成 ${completed} / ${queue.length} 批`, null, true, { onStop: stopNormalization });
    };
    const request = async (batch, index, correction) => {
      const snapshot = clone(liveState());
      const warnings = batch.warnings.filter(warning => sources.warnings.includes(warning));
      let prompts = prepareMessages('validate', '', true, batch.unitIds, warnings);
      const sent = warnings.filter(warning => prompts.some(message => message.content.includes(JSON.stringify(warning.message))));
      if (!prompts.length) throw new Error('没有可发送的提示词，请在提示词组装页启用有内容的槽位');
      if (correction) {
        if (sent.length !== batch.warnings.length) throw new Error('返修提示未包含全部待修警告，未发送不完整的返修请求');
        prompts = [...prompts, { role: 'user', content: `${correction.message}\n请按最新快照，仅针对这次列出的警告输出一个闭合 <std_audit> 块和一个 JSON 对象。` }];
        lastSent = prompts;
        publishMessages(prompts, 'validate');
      }
      const timeout = new AbortController();
      const signal = AbortSignal.any([controller.signal, timeout.signal]);
      signal.throwIfAborted();
      const timer = setTimeout(() => timeout.abort(new Error('请求超时，请检查酒馆主接口或独立 API')), requestConfig.timeoutMs ?? 240000);
      try {
        const reply = await requestTavernAI(host, requestConfig, prompts, options.fetch, signal, (text, done, info) => {
          if (!disposed && !signal.aborted) progress(`第 ${index + 1} 批${info?.isHeartbeat ? `已等待 ${info.elapsedSec} 秒` : done ? '已收到响应，等待校验' : `已收到 ${text.length} 字符`}`);
        });
        signal.throwIfAborted();
        return { snapshot, sent, reply };
      } finally { clearTimeout(timer); }
    };
    progress();
    try {
      await runOrderedBatches(queue, normalizationLimit(requestConfig, 'normalizationConcurrency'), request, async (result, batch, index) => {
        controller.signal.throwIfAborted();
        try {
          if (result.error) throw result.error;
          const repairResult = await runNormalizationRepair({
            batch, index, result: result.value,
            commit: (repairBatch, payload) => {
              controller.signal.throwIfAborted();
              if (key !== activeBattleKey || mount !== gameMount) throw new Error('战场已切换，不应用旧战场补丁');
              return commitNormalization(key, repairBatch, payload, createdTemplates);
            },
            request,
            onRepair: ({ kind }) => progress(`第 ${index + 1} 批正在${kind === 'initial' ? '修正输出' : '修复拒收项'}`),
          });
          controller.signal.throwIfAborted();
          const { accepted, repaired, failure: repairFailure } = repairResult;
          failure ??= repairFailure;
          if (repaired) {
            applied += repaired.applied;
            replies.push(repaired.data);
            unmatchedNotes.push(...repaired.unmatchedNotes);
            rejectedItems.push(...repaired.rejected);
            const outstanding = new Set(repaired.missing);
            const repairedWarnings = repairWarnings(accepted);
            accepted.rejected = accepted.rejected.filter(item => {
              const related = repairedWarnings.filter(warning => rejectedWarning(item, warning));
              return !related.length || related.some(warning => outstanding.has(warning));
            });
          }
          applied += accepted.applied;
          replies.push(accepted.data);
          if (!repaired || repairFailure) unmatchedNotes.push(...accepted.unmatchedNotes);
          rejectedItems.push(...accepted.rejected);
          completed++;
          progress(repairFailure ? `第 ${index + 1} 批未全部完成；已保留通过校验的结果` : undefined);
        } catch (error) {
          failure ??= error;
          if (controller.signal.aborted) throw error;
          completed++;
          progress(`第 ${index + 1} 批失败；继续处理其余批次`);
        }
      }, controller.signal);
    } catch (error) { failure ??= error; }
    finally {
      const selected = new Set(ids);
      const groups = warningGroups(sources.warnings.filter(warning => isSceneZoneWarning(warning)
        ? includeScene : selected.has(warning.unitId) || ids.length > 0 && warning.unitId === null));
      const unresolved = [...rejectedItems.map(item => formatRejectedItem(item, liveState())), ...new Set(unmatchedNotes)];
      const followUp = groups.needsAttention.length + groups.nonCombat.length;
      const raw = replies.length ? JSON.stringify(replies.length === 1 ? replies[0] : replies, null, 2) : failure?.raw ?? '';
      const aborted = failure?.name === 'AbortError' && completed < queue.length;
      if (!aborted || !manualStopped) manualStopBattles.delete(key);
      const partial = !aborted && applied > 0 && (rejectedItems.length || failure || groups.pending.length);
      const title = aborted ? '标准化已停止' : partial && rejectedItems.length
        ? `标准化部分完成（已生效 ${applied} 项，${rejectedItems.length} 项报错未应用）`
        : partial || (!failure && groups.pending.length) ? '标准化部分完成' : failure ? '标准化失败'
          : followUp ? `标准化已完成（${followUp} 项需确认或已跳过）` : '标准化完成';
      const detail = aborted
        ? `已完成 ${completed} / ${queue.length} 批${groups.pending.length ? `，剩余 ${groups.pending.length} 项待编译词条可继续标准化或直接开始战斗` : ''}`
        : failure ? diagnosticText(failure.message ?? failure, '请求或补丁校验失败，未返回可读的错误说明') : '';
      aiController = null;
      normalizationProgress = null;
      if (!disposed && key === activeBattleKey) {
        updateOpeningPreparation();
        const retry = () => key === activeBattleKey && runNormalize(ids, { includeScene });
        notify(title, detail, groups.pending.length ? retry : null,
          false, {
            tone: aborted ? 'neutral' : partial || groups.pending.length && !failure ? 'warning' : failure ? 'error' : 'success',
            applied,
            unresolved,
            warningGroups: groups,
            raw,
            retryLabel: aborted ? '继续标准化' : '重试',
          });
      }
      if (!disposed) { aiPage?.setBusy(false); renderInstances(); }
      finish();
    }
  }

  const battleStorageKey = (key, field) => `fated-tactical/${key}/${field}`;
  function readBattleStorage(key, field) {
    try { return parseJSON(storage?.getItem(battleStorageKey(key, field))); }
    catch { return null; }
  }
  function battleHasProgress(snapshot) {
    return snapshot?.kind === 'battle' && (snapshot.journal?.length > 0 || snapshot.state?.logs?.length > 0);
  }
  async function hydrate(epoch, candidate, rehydrate, refreshSource = false, snapshot = null) {
    const key = candidate.battleKey;
    const preserveOpening = battleHasProgress(snapshot) || battleHasProgress(readBattleStorage(key, 'fated-tactical/battle-v1'));
    const protectedOpening = key && readBattleStorage(key, 'mvu-pre-writeback');
    const opening = (protectedOpening || (!rehydrate && (!refreshSource || preserveOpening))) && key && (openingSources.get(key) ?? readBattleStorage(key, 'opening-source'));
    const nextSources = opening ? clone(opening) : candidate;
    if (key && !opening) {
      const mvuData = await readBattleVariables(host, candidate.source?.messageId, candidate.source);
      if (mvuData === null) return null;
      nextSources.mvuData = clone(mvuData);
      nextSources.protagonistName = tavernIdentity(host);
    }
    if (epoch !== scanEpoch || disposed) return null;
    const openingSource = !opening && key ? toPersistedOpeningSource(nextSources) : null;
    if (openingSource) nextSources.charInfo = openingSource.charInfo;
    if (!nextSources.battleInit) {
      sources = nextSources;
      diagnostics = { phase: 'no-battle' };
      config.instances = {};
      return null;
    }
    const converter = options.converter || getGlobal(host, 'FatedTactical')?.hydrateBattleState || getGlobal(host, 'hydrateBattleState') || hydrateBattleState;
    let hydrated = null;
    let conversionError = null;
    if (typeof converter === 'function') {
      const input = { ...openingConverterInput(nextSources), customElements: loadCustomElements(storage) };
      try { hydrated = await converter(input, { throwOnValidation: true }); }
      catch (error) { conversionError = error; }
    }
    if (epoch !== scanEpoch || disposed) return null;
    if (conversionError) {
      diagnostics = { phase: 'conversion-error', error: conversionError?.stack || conversionError?.message || String(conversionError), mvuKeys: Object.keys(nextSources.mvuData || {}), charCount: nextSources.charInfo?.length || 0, participantCount: nextSources.battleInit?.units?.length || nextSources.battleInit?.participants?.length || 0 };
      try { console.error('[fated-tactical] hydrate failed', diagnostics); } catch (_) {}
      const diagnosticNode = pages.instances.querySelector('[data-diagnostics]');
      if (diagnosticNode) diagnosticNode.textContent = JSON.stringify(diagnostics, null, 2);
      throw conversionError;
    }
    sources = nextSources;
    sources.warnings = hydrated?.warnings ?? [];
    sources.sourceMap = hydrated?.sourceMap ?? {};
    sources.zoneEntries = hydrated?.zoneEntries ?? {};
    duplicatePaths = hydrated?.roster && hydrated.state ? duplicateMappings(hydrated.roster, hydrated.state) : new Map();
    sources.seed = hydrated?.seed ?? hydrated?.state?.rng;
    sources.input = openingConverterInput(sources);
    if (hydrated?.roster) sources.roster = JSON.stringify(hydrated.roster, null, 2);
    const roster = hydrated?.roster || hydrated?.instances || hydrated?.units || (sources.charInfo ? [sources.charInfo] : []);
    // Instances are a projection of the latest scan, not an append-only log.
    // Keeping old entries here made a previous narrative_char_info enemy appear
    // twice and could hide the current MVU protagonist in the maintenance page.
    const nextInstances = {};
    for (const item of Array.isArray(roster) ? roster : Object.values(roster || {})) {
      const key = item.id || item.uid || item.name || `unit-${Object.keys(nextInstances).length + 1}`;
      nextInstances[key] = { ...clone(item), source: item.source || (sources.mvuData && Object.keys(sources.mvuData).length ? 'MVU 主角' : '正文 <char_info>') };
    }
    config.instances = nextInstances;
    diagnostics = {
      phase: 'hydrated',
      scale: hydrated?.state?.scale ?? null,
      version: TAVERN_VERSION,
      mvuKeys: Object.keys(sources.mvuData || {}),
      protagonistName: sources.protagonistName || '',
      charCount: sources.charInfo?.length || 0,
      participantCount: sources.battleInit?.units?.length || sources.battleInit?.participants?.length || 0,
      rosterCount: Array.isArray(roster) ? roster.length : Object.keys(roster || {}).length,
      rosterIds: (Array.isArray(roster) ? roster : Object.values(roster || {})).map(item => `${item.id || item.name}:${item.source || 'unknown'}`),
      fieldSources: (Array.isArray(roster) ? roster : Object.values(roster || {})).map(item => ({ id: item.id, name: item.name, source: item.source, fieldSources: item.fieldSources })),
      instanceCount: Object.keys(config.instances).length,
      unitIds: Object.values(hydrated?.state?.units || {}).map(unit => `${unit.id}:${unit.name}:${unit.team}`),
      warnings: hydrated?.warnings || [],
    };
    return { hydrated, openingSource };
  }
  let stopTerrainNotices;
  function refreshPortraits(state, epoch) {
    const mount = gameMount;
    if (!mount?.setPortraits || !state) return;
    const isCurrent = () => !disposed && gameMount === mount && scanEpoch === epoch;
    void readBattlePortraits(host, state.units, sources.sourceMap ?? {}, isCurrent).then(portraits => {
      if (isCurrent()) mount.setPortraits(portraits);
    }).catch(() => { /* Portraits are optional. */ });
  }

  function mountState(state, restoreSaved = false) {
    stopTerrainNotices?.();
    stopTerrainNotices = undefined;
    gameMount?.unmount?.();
    gameMount = null;
    if (!state) return;
    const battleInstanceId = sources.battleKey || id;
    const battleInput = sources.input;
    const battleCharacters = characters;
    const battleRawWarnings = [...(diagnostics.inputWarnings ?? sources.warnings ?? [])];
    const target = pages.sandbox.querySelector('[data-sandbox-mount]');
    if (target) target.dataset.tavernMode = 'true';
    const rebuild = ({ seed }) => {
      const ownBatches = batches(battleInstanceId);
      let kept = [];
      const next = buildChatOpening(battleInput, seed, chatOpeningPatches(battleInstanceId), state => {
        const result = replayNormalization(state, ownBatches, battleCharacters, battleRawWarnings, {
          apply: applyOpeningNormalization, validate: () => {}, fingerprint: fingerprintAt,
        });
        kept = result.kept;
        return result.state;
      });
      if (kept.length !== ownBatches.length) {
        persistSettings({ normalizationBatches: pruneBattleScopedMap({ ...config.normalizationBatches, [battleInstanceId]: kept }, battleInstanceId) });
      }
      if (chatLivePatches(battleInstanceId).length && !writeWithEvictionRetry(battleStorageKey(battleInstanceId, 'chat-live-patches'), [])) {
        throw new Error('无法清理本局聊天调整，未重开');
      }
      updateChatInstances(next, liveState());
      return next;
    };
    const restart = opts => {
      if (normalizationProgress) throw new Error('请等待当前标准化完成后再重开');
      const bar = pages.sandbox.querySelector('[data-mvu-settlement]');
      if (bar) bar.hidden = true;
      if (!readBattleStorage(battleInstanceId, 'mvu-pre-writeback')) return rebuild(opts);
      return currentFloor().then(last => rollbackBattleOutcome({ host, storage, key: battleInstanceId, lastMessageId: last.messageId,
        assertContext: () => checkWriteContext(battleInstanceId) })).then(() => rebuild(opts));
    };
    const bar = pages.sandbox.querySelector('[data-mvu-settlement]');
    if (bar) bar.hidden = true;
    gameMount = (options.mount || defaultMount)(target, {
      instanceId: battleInstanceId, storage, theme: root.dataset.dlcTheme, state, openingPreparation: '正在检查标准化状态…', customBattle: { seed: sources.seed, restart, restoreSaved },
      onQuotaExceeded: () => pruneBattleStorageExcept(battleInstanceId).removedKeys > 0,
      battleAiRequest: async (messages, signal) => {
        syncSettings();
        const battleConfig = config.battleAiMode === 'custom'
          ? { ...config, apiMode: 'custom', baseUrl: config.battleAiBaseUrl, apiKey: config.battleAiApiKey, model: config.battleAiModel,
              apiTransport: config.battleAiApiTransport, apiSource: config.battleAiApiSource, stream: false, max_tokens: 32000 }
          : { ...config, stream: false, max_tokens: 32000 };
        return requestTavernAI(host, battleConfig, messages, options.fetch, signal);
      },
      onVictory() {
        syncSettings();
        queueMicrotask(() => { if (!disposed && activeBattleKey === battleInstanceId) void prepareDelivery(true).catch(showError); });
      },
    });
    const game = gameMount?.api;
    if (game?.subscribe) {
      let seen = game.getBattleState().logs.length;
      stopTerrainNotices = game.subscribe(() => {
        const logs = game.getBattleState().logs;
        const unresolved = logs.slice(seen).filter(log => log.type === 'terrain_unresolved').map(log => log.text);
        seen = logs.length;
        if (unresolved.length) notify('地形效果', '', null, false, { tone: 'error', unresolved });
      });
    }
  }
  function setSandboxStatus(message) {
    const node = pages.sandbox.querySelector('[data-status]');
    if (!node) return;
    const value = text(message);
    node.textContent = value;
    node.title = value;
  }
  function showError(error) { setSandboxStatus(`错误：${error?.message || error}`); }
  function narrativeSourceFor(records) {
    return (id, entryKey) => {
      if (id !== null) return records[id]?.entryHashes?.[entryKey] ?? records[id]?.hash;
      if (entryKey?.startsWith('zones:')) return JSON.stringify(sources.zoneEntries?.[entryKey.slice(6)] ?? '');
      return JSON.stringify([sources.battleRaw, sources.mvuData, sources.charInfo]);
    };
  }
  function filterResolved(stored, records, retained = batches(activeBattleKey)) {
    const warnings = sources.warnings ??= [];
    const raw = diagnostics.inputWarnings ?? warnings;
    const exempt = activeNarrativeExemptions(raw,
      exemptionRecords(activeBattleKey, raw), narrativeSourceFor(records));
    const remaining = remainingDiagnostics(raw, stored, records, retained);
    warnings.splice(0, warnings.length, ...remaining);
    diagnostics.warnings = warnings;
    diagnostics.narrativeExemptions = exempt.map(({ warning, receipt }) => ({ ...warningReference(warning), reason: receipt.reason }));
  }
  function reconcileUnresolvedNotes(key, records, warnings, additions = [], { reset = false } = {}) {
    const previous = config.unresolvedNotes[key] ?? {};
    const next = {};
    const sourceFor = narrativeSourceFor(records);
    for (const warning of warnings) {
      const unitId = warning.unitId ?? '';
      const id = warningKey(warning);
      const source = sourceFor(warning.unitId, warningEntryKey(warning));
      if (!source) continue;
      const matching = additions.filter(note => note.warning === warning);
      const details = [...new Set(matching.map(note => note.detail).filter(Boolean))];
      const old = reset || previous[unitId]?.[id]?.source !== source ? undefined : previous[unitId][id];
      const evidence = [...(old?.evidence ?? []), ...matching.flatMap(note => note.evidence ?? [])];
      const note = details.length ? {
        source,
        effectName: diagnosticTitle(warning),
        reason: details.join('；'),
        kind: matching.find(note => note.kind)?.kind,
        ...(evidence.length ? { evidence: [...new Map(evidence)] } : {}),
      } : old;
      if (note) (next[unitId] ??= {})[id] = note;
    }
    if (JSON.stringify(previous) === JSON.stringify(next)) return;
    persistSettings({ unresolvedNotes: retainedUnresolvedNotes(key, next) });
  }
  function liveState() { return gameMount?.getState?.() ?? currentState; }
  function pathUnder(path, root) { return path === root || path?.startsWith(`${root}/`); }
  function discardStandardizedEntry(key, ref) {
    const source = ref.path;
    if (!source || !/^\/(?:equipment|skills|items|statusTemplates|zones)\/[^/]+$/.test(source)) return;
    const [, table, id] = source.split('/');
    const baseline = hydrateBaseline(sources.input);
    const current = liveState();
    if (!current?.[table] || !Object.hasOwn(current[table], id)) return;
    if (aiController) { notify('标准化进行中', '请等待当前批次完成后再重置大词条。'); return; }
    const rawWarnings = diagnostics.inputWarnings ?? [];
    const targets = [source, ...(duplicatePaths.get(source) ?? []).map(copy => copy.path)];
    const matchesTarget = path => targets.some(target => pathUnder(path, target));
    const matchedKeys = new Set(rawWarnings.filter(warning => matchesTarget(warning.originPath)).map(warningKey));
    const retained = [];
    for (const batch of batches(key)) {
      const patch = (batch.patch ?? []).filter(operation => !matchesTarget(operation.path));
      const guards = (batch.guards ?? []).filter(([path]) => !matchesTarget(path));
      const receipts = (batch.receipts ?? []).filter(receipt => !matchedKeys.has(receipt.key));
      if (patch.length || receipts.length || guards.length) retained.push({ ...batch, patch, guards, receipts });
    }
    // Restore exactly this named entry from the immutable hydrated snapshot. The
    // live state supplies combat progress and every unrelated entry, so this is
    // additive rollback rather than a battle rewind.
    const next = clone(current);
    next[table] = { ...next[table] };
    for (const target of targets) {
      const targetId = target.split('/')[2];
      if (baseline[table][targetId] === undefined) delete next[table][targetId];
      else next[table][targetId] = clone(baseline[table][targetId]);
    }
    try { (options.validateState || defaultValidateState)(next); } catch (error) { showError(error); return; }
    gameMount?.loadState?.(next, { preserveStart: true });
    currentState = next;
    const sceneResets = rawWarnings.filter(warning => isSceneZoneWarning(warning) && matchedKeys.has(warningKey(warning)))
      .map(warning => ({ unitId: null, originPath: warning.originPath, key: warningKey(warning), semanticKey: semanticExemptionKey(warning),
        origin: 'manual', status: 'revoked', updatedAt: Date.now() }));
    const exemptions = [...(config.narrativeExemptions[key] ?? []).filter(receipt => !matchedKeys.has(receipt.key) &&
      !sceneResets.some(reset => reset.semanticKey === receipt.semanticKey)), ...sceneResets];
    const notes = clone(config.unresolvedNotes[key] ?? {});
    for (const [unitId, entries] of Object.entries(notes)) {
      for (const warningId of Object.keys(entries)) if (matchedKeys.has(warningId)) delete entries[warningId];
      if (!Object.keys(entries).length) delete notes[unitId];
    }
    const snapshots = clone(config.charSnapshots);
    for (const snapshot of Object.values(snapshots[key] ?? {})) {
      if (snapshot.resolvedWarnings) snapshot.resolvedWarnings = snapshot.resolvedWarnings.filter(item => !matchedKeys.has(item.key ?? item));
    }
    const nextWarnings = [...rawWarnings];
    sources.warnings = nextWarnings;
    diagnostics.warnings = nextWarnings;
    persistSettings({
      normalizationBatches: pruneBattleScopedMap({ ...config.normalizationBatches, [key]: retained }, key),
      narrativeExemptions: { ...config.narrativeExemptions, [key]: exemptions },
      unresolvedNotes: retainedUnresolvedNotes(key, notes),
      charSnapshots: snapshots,
    });
    filterResolved(snapshots[key] ?? {}, characters, retained);
    reconcileUnresolvedNotes(key, characters, sources.warnings, [], { reset: false });
    renderInstances();
  }
  function applyNormalization(state, patch) {
    if (!patch?.length) return state;
    const next = applyPatch(state, patch, true);
    (options.validateState || defaultValidateState)(next);
    refreshOpeningInitiative(next);
    syncEquipmentEffects(next);
    refreshOutcome(next);
    return next;
  }
  function calibrateOpeningPools(state, sourceMap) {
    for (const binding of Object.values(sourceMap ?? {}).flatMap(mapping => mapping.counterBindings ?? [])) {
      if (binding.ownerKind !== 'unit' || binding.poolKey == null || binding.current == null) continue;
      const pool = getPool(state, binding.unitId, binding.poolKey, 'unit');
      if (pool) pool.current = Math.max(0, Math.min(pool.max, Number(binding.current)));
    }
    return state;
  }
  function chatOpeningPatches(key) {
    const stored = readBattleStorage(key, 'chat-opening-patches');
    return Array.isArray(stored) ? stored : [];
  }
  function applyOpeningNormalization(state, patch) {
    if (!patch?.length) return state;
    const next = applyPatch(state, patch, true);
    syncEquipmentEffects(next);
    (options.validateState || defaultValidateState)(next);
    return next;
  }
  function chatLivePatches(key) {
    const stored = readBattleStorage(key, 'chat-live-patches');
    return Array.isArray(stored) ? stored : [];
  }
  function replayChatPatches(state, entries, onConflict) {
    for (const { patch } of entries) {
      try {
        if (Array.isArray(patch)) state = trialChatPatch(state, patch, options.validateState || defaultValidateState);
        else {
          // The user's existing stored semantic records remain readable.
          const next = applyPatch(state, patch);
          syncEquipmentEffects(next);
          (options.validateState || defaultValidateState)(next);
          state = next;
        }
      } catch (error) {
        if (!onConflict) throw error;
        onConflict(error);
      }
    }
    return state;
  }
  function buildChatOpening(input, seed, entries, normalize, { onConflict, inspect } = {}) {
    return hydrateBaseline(input, { seed, prepareOpening: raw => {
      const state = replayChatPatches(normalize(raw), entries, onConflict);
      return inspect ? inspect(state) ?? state : state;
    } });
  }
  function chatOpeningSeed(key) {
    const saved = storage?.getItem(battleStorageKey(key, 'fated-tactical/battle-v1/seed'));
    return saved != null && /^\d+$/u.test(saved) ? Number(saved) : sources.seed;
  }
  async function scan({ rehydrate = false, refreshSource = false } = {}) {
    const epoch = ++scanEpoch;
    setSandboxStatus('正在读取 MVU、最新楼层并转换…');
    try {
      const chat = chatId(host);
      const messages = await tavernMessages(host);
      if (epoch !== scanEpoch || disposed || chat !== chatId(host)) return;
      let entryId = selectedMessageId;
      if (entryId == null && selectedBattleText) {
        const entryIndex = battleEntryIndex(messages, selectedBattleText);
        if (entryIndex >= 0) entryId = messageMeta(messages[entryIndex], entryIndex).messageId;
      }
      const candidate = sourceBundle({}, messages, chat, entryId, { document: doc });
      const key = candidate.battleKey;
      foldBattleEntries();
      if (!rehydrate && !refreshSource && key && activeBattleKey === key && gameMount) {
        refreshPortraits(currentState, epoch);
        diagnostics.storage = computeStorageDiagnostics(storage, activeBattleKey);
        const diagnosticNode = pages.instances.querySelector('[data-diagnostics]');
        if (diagnosticNode) diagnosticNode.textContent = JSON.stringify(diagnostics, null, 2);
        setSandboxStatus(`已续接当前战局 · ${scanStatus}`);
        return;
      }
      if (rehydrate && key) manualStopBattles.delete(key);
      if ((rehydrate || activeBattleKey !== key) && aiController) {
        const finished = aiFinished;
        aiController.abort();
        await finished;
        if (epoch !== scanEpoch || disposed) return;
      }
      const snapshot = key && readBattleStorage(key, 'fated-tactical/battle-v1');
      const savedBattle = snapshot?.kind === 'battle';
      const previousOpening = rehydrate && key && (openingSources.get(key) ?? readBattleStorage(key, 'opening-source'));
      const result = await hydrate(epoch, candidate, rehydrate, refreshSource, snapshot);
      if (key && !result) return;
      const { hydrated, openingSource } = result ?? {};
      const latestOpening = openingSource ?? (key && openingSources.get(key));
      const openingInput = opening => [opening.battleInit, opening.mvuData, opening.charInfo, opening.protagonistName, opening.latestFloor];
      const unchangedOpening = previousOpening && latestOpening && stableSourceJson(openingInput(previousOpening)) === stableSourceJson(openingInput(latestOpening));
      if (epoch !== scanEpoch || disposed || chat !== chatId(host)) return;
      const nextState = hydrated?.state ?? null;
      const fresh=key ? await characterRecords(sources,hydrated) : {};
      if (epoch !== scanEpoch || disposed || chat !== chatId(host)) return;
      syncSettings();
      const ids=Object.keys(fresh), stored={...(config.charSnapshots[key]??{})};
      const removed=Object.keys(stored).filter(id=>!fresh[id]);
      diagnostics.removedCharacters=removed;
      for(const id of removed) delete stored[id];
      const rawWarnings = sources.warnings ?? [];
      diagnostics.inputWarnings = [...rawWarnings];
      // Reuse only source-bound transactions from this chat. Existing battles
      // keep their own history, including deliberate entry resets.
      const resetDeleted = Boolean(config.pendingInstanceResets?.[key]);
      const firstEntry = !resetDeleted && !rehydrate && nextState && key && !savedBattle && !own(config.normalizationBatches, key);
      const chatPrefix = `${safeKey(chat)}__`;
      const ownBatches = batches(key);
      const candidates = firstEntry && !ownBatches.length ? Object.entries(config.normalizationBatches)
        .filter(([other]) => other !== key && other.startsWith(chatPrefix))
        .reverse().flatMap(([, transactions]) => transactions.filter(batch => batch.entries?.length && !batch.receipts?.some(receipt => receipt.unitId === null) &&
          !batch.patch?.some(operation => pathUnder(operation.path, '/zones')))) : ownBatches;
      const { kept } = nextState ? replayNormalization(nextState, candidates, fresh, rawWarnings, {
        apply: applyPatch, validate: options.validateState || defaultValidateState, fingerprint: fingerprintAt,
      }) : { kept: [] };
      const imported = candidates !== ownBatches;
      const invalid = ownBatches.length !== kept.length || imported || kept.some((batch, i) => batch !== ownBatches[i]);
      const ownExemptions = config.narrativeExemptions[key] ?? [];
      const exemptionCandidates = imported ? [...ownExemptions, ...Object.entries(config.narrativeExemptions)
        .filter(([other]) => other !== key && other.startsWith(chatPrefix)).reverse()
        .flatMap(([, receipts]) => receipts.filter(receipt => receipt.unitId != null && !receipt.dismissed))] : ownExemptions;
      const activeExemptions = activeNarrativeExemptions(rawWarnings, exemptionCandidates, narrativeSourceFor(fresh));
      if (imported && activeExemptions.length) persistSettings({ narrativeExemptions: {
        ...config.narrativeExemptions, [key]: [...ownExemptions, ...activeExemptions.map(({ receipt }) => receipt)
          .filter(receipt => !ownExemptions.some(local => local.unitId === receipt.unitId && local.key === receipt.key))],
      } });
      const remaining = remainingDiagnostics(rawWarnings, stored, fresh, kept);
      toast.hidden = true;
      currentState = nextState ? applyNormalization(nextState, kept.flatMap(batch => batch.patch)) : null;
      if (currentState && (resetDeleted || rehydrate || !savedBattle)) {
        const conflicts = [];
        currentState = buildChatOpening(sources.input, chatOpeningSeed(key), chatOpeningPatches(key),
          raw => applyOpeningNormalization(raw, kept.flatMap(batch => batch.patch)), { onConflict: error => conflicts.push(error.message) });
        if (conflicts.length) notify('部分辅助 AI 补丁未能重放', '', null, false, { tone: 'warning', unresolved: conflicts });
      } else if (currentState && hydrated?.sourceMap) currentState = calibrateOpeningPools(currentState, hydrated.sourceMap);
      // Identical raw text can produce different skill mechanics after a converter fix.
      // Compare effective opening templates, not the board after turns have been played.
      const restoreSaved = !resetDeleted && (snapshot?.started === true || battleHasProgress(snapshot)) && (!rehydrate || (unchangedOpening && !invalid &&
        stableSourceJson(snapshot.origin?.skills) === stableSourceJson(currentState?.skills)));
      characters = fresh;
      mountState(currentState, restoreSaved);
      activeBattleKey = currentState ? key : null;
      persistCustomElements(liveState());
      refreshPortraits(currentState, epoch);
      if (activeBattleKey) {
        pruneBattleStorageExcept(key);
        if (openingSource) {
          openingSources.set(key, openingSource);
          if (!writeWithEvictionRetry(battleStorageKey(key, 'opening-source'), openingSource)) notifyStorageFailure();
        }
        const nextSettings = {
          normalizationBatches: pruneBattleScopedMap({ ...config.normalizationBatches, [key]: kept }, key),
          unresolvedNotes: retainedUnresolvedNotes(key, config.unresolvedNotes[key]),
          pendingInstanceResets: {},
        };
        for (const id of ids) {
          const previous = stored[id];
          stored[id] = toStoredCharSnapshot(fresh[id], rawWarnings.filter(w => w.unitId === id &&
            previous?.resolvedWarnings?.includes(warningKey(w)) && !remainingDiagnostics([w], { [id]: previous }, fresh).length).map(warningKey));
        }
        nextSettings.charSnapshots = { [key]: stored };
        const patch = Object.fromEntries(Object.entries(nextSettings).filter(([field, value]) =>
          JSON.stringify(value) !== JSON.stringify(config[field] ?? {})));
        if (Object.keys(patch).length) persistSettings(patch);
      }
      const pending = warningGroups(remaining).pending;
      const changed = normalizationCandidates(fresh, stored, pending).filter(id => groupId(id) === id);
      const sceneNeedsNorm = hasPendingSceneWarnings(pending);
      if((rehydrate || config.rosterSelection===null) && ids.length) persistSettings({rosterSelection:ids});
      filterResolved(stored, fresh, kept);
      if (key) reconcileUnresolvedNotes(key, fresh, sources.warnings, [], { reset: false });
      const live = liveState();
      if (live) updateChatInstances(live, nextState);
      scanStatus = firstEntry && (changed.length || sceneNeedsNorm) ? `待标准化 ${changed.length} 个角色${sceneNeedsNorm ? '及战场效果' : ''}` : '可手动标准化待编译词条';
      renderInstances();
      if (firstEntry && (changed.length || sceneNeedsNorm)) void runNormalize(changed, { includeScene: sceneNeedsNorm });
      setSandboxStatus(currentState
        ? `扫描完成：${Object.values(currentState.units || {}).map(unit => `${unit.name}(${unit.id})`).join('、')} · ${scanStatus}`
        : '扫描完成（未找到可挂载的战局）。');
    } catch (e) {
      diagnostics = { ...diagnostics, phase: 'scan-error', error: e?.stack || e?.message || String(e),
        storage: computeStorageDiagnostics(storage, activeBattleKey) };
      try { console.error('[fated-tactical] scan failed', diagnostics); } catch (_) {}
      const diagnosticNode = pages.instances.querySelector('[data-diagnostics]');
      if (diagnosticNode) diagnosticNode.textContent = JSON.stringify(diagnostics, null, 2);
      showError(e);
      notify('战局加载失败', e.message, () => scan({ rehydrate }));
    }
  }
  function checkWriteContext(key) {
    if (disposed || key !== activeBattleKey || chatId(host) !== sources.source?.chatId) throw new Error('战场或聊天已切换，未写入');
  }
  async function currentFloor() {
    const rows = await tavernMessages(host);
    if (!rows.length) throw new Error('无法定位最新楼层');
    const meta = messageMeta(rows.at(-1), rows.length - 1);
    if (!Number.isSafeInteger(Number(meta.messageId))) throw new Error('无法定位最新楼层');
    return { messageId: Number(meta.messageId), swipeId: meta.swipeId };
  }
  async function prepareDelivery(automatic = false) {
    syncSettings();
    const page = pages.sandbox, bar = page.querySelector('[data-mvu-settlement]');
    bar.hidden = true;
    const state = liveState();
    const capability = probeMvuWriteCapability(host);
    if (!state?.outcome || config.mvuWritebackMode === 'off' || capability.driver === 'none') {
      if (!automatic || config.autoDeliverBattleReport !== false) await deliverBattleReport();
      return;
    }
    const key = activeBattleKey, source = sources.source;
    const patch = battleReportToMvuPatch(state, sources.sourceMap);
    if (!patch.length && !readBattleStorage(key, 'mvu-pre-writeback')) { if (!automatic || config.autoDeliverBattleReport !== false) await deliverBattleReport(); return; }
    const last = await currentFloor(), digest = await outcomeDigest(patch);
    checkWriteContext(key);
    const historical = last.messageId > Number(source.messageId);
    const selector = bar.querySelector('[data-mvu-target]'); selector.replaceChildren();
    if (historical) selector.append(el(doc, 'option', { value: 'latestFloor' }, `按战损差量写至最新楼层 #${last.messageId}`));
    selector.append(el(doc, 'option', { value: 'battleFloor' }, `仅写战斗楼层 #${source.messageId}`));
    selector.hidden = !historical;
    const button = bar.querySelector('[data-mvu-writeback]');
    const target = () => selector.value === 'latestFloor' ? last : { messageId: Number(source.messageId), swipeId: source.swipeId };
    const force = bar.querySelector('[data-mvu-refresh]');
    const update = () => {
      const receipt = writebackReceipt(storage, key), t = target();
      button.disabled = receipt?.outcomeDigest === digest && receipt.targetMessageId === t.messageId && String(receipt.targetSwipeId) === String(t.swipeId);
      force.hidden = !button.disabled;
      button.textContent = button.disabled ? '已写回 MVU ✓' : '同步至 MVU 并交付战报';
    };
    selector.onchange = update; update();
    bar.querySelector('[data-mvu-summary]').textContent = patch.map(op => {
      const labels = op.path.slice('/stat_data/'.length).split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
      const before = labels.reduce((obj, k) => obj?.[k], sources.mvuData);
      const isRemove = op.op === 'remove';
      const beforeText = before === undefined ? '无'
        : isRemove && before && typeof before === 'object' && !Array.isArray(before)
          ? (typeof (before['数量'] ?? before.count) === 'number' ? `数量 ${before['数量'] ?? before.count}` : '原条目')
          : JSON.stringify(before);
      const afterText = isRemove
        ? (before && typeof before === 'object' && !Array.isArray(before) && typeof (before['数量'] ?? before.count) === 'number' ? '移除（已耗尽）' : '移除')
        : (JSON.stringify(op.value) ?? '移除');
      return `${labels.join('/')}：${beforeText} → ${afterText}`;
    }).join(' ｜ ') || '本次无战损；将按写回前基线撤销上次战果。';
    const confirm = async (forceRefresh = false) => {
      if ((button.disabled && !forceRefresh) || force.disabled) return;
      button.disabled = force.disabled = true;
      try {
        checkWriteContext(key);
        if (!liveState()?.outcome || await outcomeDigest(battleReportToMvuPatch(liveState(), sources.sourceMap)) !== digest) throw new Error('战果已变更，请重新确认');
        const t = target(), latest = await currentFloor();
        if (latest.messageId !== last.messageId) throw new Error('最新楼层已变更，请重新确认写回目标');
        await writeBattleOutcome({ storage, host, key, battleId: state.battleId ?? key, source, opening: sources.mvuData, patch,
          targetMessageId: t.messageId, targetSwipeId: t.swipeId, force: forceRefresh, assertContext: () => checkWriteContext(key) });
        checkWriteContext(key); update(); await deliverBattleReport();
      } catch (error) { update(); showError(error); }
      finally { force.disabled = false; }
    };
    force.onclick = () => confirm(true);
    button.onclick = () => confirm(); bar.hidden = false;
    if (automatic && config.autoDeliverBattleReport !== false && config.mvuWritebackMode === 'auto' && !historical) await confirm();
  }
  async function deliverBattleReport() {
    const mount = gameMount;
    try {
      let result = mount?.exportBattleReportText?.() || options.game?.exportBattleReportText?.();
      if (!result?.trim()) throw new Error('当前没有可交付的战报。');
      if (mount?.exportBattleReport?.()?.summons?.length || /在场召唤物（以沙盘实测结算为准）/.test(result)) {
        result += '\n续写请以沙盘结算记录中的召唤物存续、在场位置和资源为准。';
      }
      const receipt = activeBattleKey && writebackReceipt(storage, activeBattleKey);
      if (receipt && receipt.outcomeDigest === await outcomeDigest(battleReportToMvuPatch(liveState(), sources.sourceMap))) {
        result += `\n（注：本场战斗结算后的生命/法力/体力、装备计数与消耗品变动已同步写入楼层 #${receipt.targetMessageId} 状态变量，请基于最新变量面板续写剧情，无需在 <UpdateVariable> 中重复扣减本场已结算战损。）`;
      }
      if (disposed || gameMount !== mount) return;
      const textarea = doc.querySelector('#send_textarea');
      const clipboard = doc.defaultView?.navigator?.clipboard;
      if (textarea) {
        textarea.value = result;
        textarea.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
        clipboard?.writeText(result).catch(() => {});
      } else {
        if (!clipboard) throw new Error('找不到聊天输入框，也无法写入剪贴板。');
        await clipboard.writeText(result);
      }
      if (disposed || gameMount !== mount) return;
      setSandboxStatus(result);
      closePanel();
    } catch (error) {
      showError(error);
    }
  }
  function renderSandbox() {
    const page = pages.sandbox; page.replaceChildren();
    const initialStatus = '打开此页会自动侦测当前聊天。';
    const status = el(doc, 'div', { class: 'fated-status', 'data-status': '', title: initialStatus }, initialStatus); page.append(status);
    const mountTarget = el(doc, 'div', { 'data-sandbox-mount': '' }); page.append(mountTarget);
    const actions = el(doc, 'div', { class: 'fated-actions' }); const report = el(doc, 'button', { type: 'button', 'data-tone': 'primary' }, '战报交付'); const refresh = el(doc, 'button', { type: 'button' }, '重新扫描');
    const barMore = el(doc, 'span', { role: 'button', tabindex: '0', class: 'fated-bar-more', 'data-fated-bar-more': '', 'aria-expanded': 'false', title: '展开或收起底部辅助开关' }, '选项 ▾');
    const toggleBarMore = () => {
      const next = page.dataset.barExpanded !== 'true';
      page.dataset.barExpanded = String(next);
      barMore.setAttribute('aria-expanded', String(next));
      barMore.textContent = next ? '选项 ▴' : '选项 ▾';
    };
    on(barMore, 'click', toggleBarMore);
    on(barMore, 'keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleBarMore(); } });
    actions.append(report, refresh, barMore); page.append(actions);
    const autoDeliver = el(doc, 'input', { type: 'checkbox', 'data-auto-deliver-report': '' });
    autoDeliver.checked = config.autoDeliverBattleReport !== false;
    const deliveryLabel = el(doc, 'label', { class: 'fated-bar-toggle' });
    deliveryLabel.append(autoDeliver, el(doc, 'span', { class: 'fated-bar-pill', 'aria-hidden': 'true' }), el(doc, 'span', {}, '胜负已定时自动交付战报'));
    actions.append(deliveryLabel);
    on(autoDeliver, 'change', () => {
      persistSettings({ autoDeliverBattleReport: autoDeliver.checked });
      doc.dispatchEvent(new CustomEvent('fated-tactical:prefs-change', { detail: { key: 'autoDeliverBattleReport', value: autoDeliver.checked, source: 'sandbox-bar' } }));
    });
    const hideLauncher = el(doc, 'input', { type: 'checkbox', 'data-hide-launcher': '' });
    hideLauncher.checked = Boolean(config.hideLauncher);
    const hideLabel = el(doc, 'label', { class: 'fated-bar-toggle' });
    hideLabel.append(hideLauncher, el(doc, 'span', { class: 'fated-bar-pill', 'aria-hidden': 'true' }), el(doc, 'span', {}, '隐藏悬浮球'));
    actions.append(hideLabel);
    on(hideLauncher, 'change', () => {
      persistSettings({ hideLauncher: hideLauncher.checked });
      updateMagic();
      doc.dispatchEvent(new CustomEvent('fated-tactical:prefs-change', { detail: { key: 'hideLauncher', value: hideLauncher.checked, source: 'sandbox-bar' } }));
    });
    on(refresh, 'click', () => scan().catch(showError));
    const settlement = el(doc, 'section', { 'data-mvu-settlement': '', hidden: '' });
    const plain = el(doc, 'button', { type: 'button', 'data-mvu-deliver-only': '' }, '仅交付战报');
    settlement.append(el(doc, 'p', { 'data-mvu-summary': '' }), el(doc, 'select', { 'aria-label': '写回目标楼层', 'data-mvu-target': '' }),
      el(doc, 'button', { type: 'button', 'data-mvu-writeback': '' }, '同步至 MVU 并交付战报'), plain,
      el(doc, 'button', { type: 'button', 'data-mvu-refresh': '', hidden: '' }, '按基线重刷本次战果'));
    page.append(settlement);
    on(plain, 'click', deliverBattleReport);
    on(report, 'click', () => prepareDelivery().catch(showError));
  }
  function commitNormalization(key, { unitIds, sceneZoneIds = [] }, { snapshot, sent, reply }, createdTemplates) {
    const current = liveState();
    const records = Object.fromEntries(unitIds.map(id => [id, characters[id]]));
    const accepted = acceptNormalizationResponse({
      reply, snapshot, sent, unitIds, current,
      baseline: hydrateBaseline(sources.input),
      existingOps: operations(key),
      createdTemplates,
      records,
      sourceFor: narrativeSourceFor(records),
      duplicateOperations: operation => duplicateOperations(operation, duplicatePaths),
      apply: options.applyPatch ?? applyPatch,
      validate: options.validateState || defaultValidateState,
      normalize: state => { refreshOpeningInitiative(state); syncEquipmentEffects(state); refreshOutcome(state); },
      strictNormalization: true,
    });
    const { data, notes, unmatchedNotes, noOps, rejected, missing, repairWarnings: rejectedWarnings,
      repairError, baseline, before, next, effective, patch, solved, verified, narrative } = accepted;
    const additions = [];
    if (patch.length || verified.length) {
      const validate = options.validateState || defaultValidateState;
      validate(next);
      validate(applyNormalization(baseline, [...operations(key), ...patch]));
      additions.push(...normalizationTransactions({ patch, solved, verified, records: characters, before, fingerprint: fingerprintAt,
        linkedRoots: effective.map(operation => [operation.path, ...duplicateOperations(operation, duplicatePaths).map(copy => copy.path)]) }).map(batch =>
        batch.entries.length || batch.receipts.length ? batch : { ...batch, ownerIds: [...unitIds] }));
      if (patch.length) {
        replayOpeningBattle(next);
        syncEquipmentEffects(next);
        refreshOutcome(next);
        validate(next);
        if (typeof gameMount?.loadState !== 'function') throw new Error('沙盘未就绪，无法注入补丁');
        gameMount.loadState(next, { preserveStart: true });
        currentState = next;
        persistCustomElements(next);
        for (const unit of Object.values(next.units)) config.instances[unit.id] = { ...config.instances[unit.id], ...unit };
        save();
      }
    }
    const stored = { ...config.charSnapshots[key] };
    for (const [id, record] of Object.entries(records)) {
      const previous = stored[id]?.hash === record.hash ? stored[id].resolvedWarnings : undefined;
      stored[id] = toStoredCharSnapshot(record, previous);
    }
    syncSettings();
    const receipts = narrative.map(({ warning, receipt }) => isSceneZoneWarning(warning)
      ? { ...receipt, originPath: warning.originPath, updatedAt: Date.now() } : receipt);
    const previousExemptions = config.narrativeExemptions[key] ?? [];
    persistSettings({
      charSnapshots: { [key]: stored },
      normalizationBatches: pruneBattleScopedMap({ ...config.normalizationBatches, [key]: [...batches(key), ...additions] }, key),
      narrativeExemptions: { ...config.narrativeExemptions, [key]: [...previousExemptions.filter(previous => !receipts.some(receipt => receipt.unitId === previous.unitId && receipt.key === previous.key)), ...receipts] },
    });
    for (const operation of effective) {
      if (operation.op === 'add' && /^\/(?:customElements|statusTemplates|skills)\/[^/]+$/.test(operation.path) && fingerprintAt(current, operation.path) === undefined) {
        const fingerprint = fingerprintAt(next, operation.path);
        if (fingerprint !== undefined) createdTemplates.set(operation.path, fingerprint);
      }
    }
    filterResolved(stored, characters);
    reconcileUnresolvedNotes(key, characters, sources.warnings, notes);
    scanStatus = `已标准化 ${unitIds.length} 个角色${sceneZoneIds.length ? `、${sceneZoneIds.length} 项战场效果` : ''}`;
    renderInstances();
    return { applied: effective.length, data, unmatchedNotes, noOps, rejected, missing, repairWarnings: rejectedWarnings, repairError };
  }
  function updateChatInstances(next, previous) {
    for (const id of Object.keys(previous?.units ?? {})) if (!own(next.units, id)) delete config.instances[id];
    for (const unit of Object.values(next.units)) {
      const metadata = { ...config.instances[unit.id] };
      for (const key of Object.keys(previous?.units?.[unit.id] ?? {})) delete metadata[key];
      config.instances[unit.id] = { ...metadata, ...clone(unit) };
    }
    save();
  }

  function changeChatPatch(message, payload, undo = false) {
    if (aiController) return;
    const sessionId = aiSessions.active().id;
    if (!aiSessions.active().messages.includes(message) || message.status !== 'ok' || Boolean(message.undoReceipt) !== undo) return;
    try {
      const current = liveState();
      if (!activeBattleKey || !current || typeof gameMount?.loadState !== 'function') throw new Error('当前没有已加载的沙盘战局，请先扫描或进入战局');
      if (undo && message.undoReceipt.battleKey !== activeBattleKey) throw new Error('请返回应用补丁时的战局');
      const key = activeBattleKey, validate = options.validateState || defaultValidateState;
      const entries = chatOpeningPatches(key), liveEntries = chatLivePatches(key);
      const seed = chatOpeningSeed(key);
      const build = (records, inspect) => buildChatOpening(sources.input, seed, records,
        raw => applyOpeningNormalization(raw, operations(key)), { inspect });
      const makeId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
      let nextEntries = entries, nextLiveEntries = liveEntries, openingId = null, liveId = null;
      let next, report, permanentPatch = [];
      if (undo) {
        next = applyPatch(current, chatInversePatch(current, message.undoReceipt.changes), true);
        validate(next);
        if (message.undoReceipt.openingId) {
          nextEntries = entries.filter(entry => entry.id !== message.undoReceipt.openingId);
          if (nextEntries.length === entries.length) throw new Error('未找到此补丁的开场记录');
          build(nextEntries);
        }
        if (message.chatLivePatchId) nextLiveEntries = liveEntries.filter(entry => entry.id !== message.chatLivePatchId);
        report = message.patchReport && { ...message.patchReport, undone: true };
      } else {
        let opening;
        build(entries, raw => { opening = structuredClone(raw); });
        const proposal = prepareChatPatch(current, opening, payload, validate);
        report = proposal.report;
        if (!report.acceptedLive.length) {
          aiSessions.update(sessionId, message, { patchReport: report, applyError: report.rejected[0]?.reason ?? '此补丁没有改变当前战局', applyNotice: null });
          aiPage.feed(sessionId, message);
          return;
        }
        next = proposal.live;
        permanentPatch = proposal.openingPatch;
        if (permanentPatch.length) {
          openingId = makeId();
          nextEntries = [...entries, { id: openingId, patch: permanentPatch }];
        }
        if (proposal.liveOnlyPatch.length) {
          liveId = makeId();
          nextLiveEntries = [...liveEntries, { id: liveId, patch: proposal.liveOnlyPatch }];
        }
        if (!current.tape?.length && !current.vm?.pendingAsk && permanentPatch.length) {
          // Reapply this battle's prior ephemeral edits too. Refuse a template edit
          // that would make an already accepted live adjustment disappear.
          next = replayChatPatches(build(nextEntries), nextLiveEntries);
          validate(next);
        }
      }
      const written = [];
      const rollback = () => {
        for (const { storageKey, previous } of written.reverse()) if (!writeWithEvictionRetry(storageKey, previous)) notifyStorageFailure();
        written.length = 0;
      };
      const write = (field, previous, value) => {
        if (value === previous) return true;
        const storageKey = battleStorageKey(key, field);
        if (!writeWithEvictionRetry(storageKey, value)) return false;
        written.push({ storageKey, previous });
        return true;
      };
      const persisted = write('chat-opening-patches', entries, nextEntries) && write('chat-live-patches', liveEntries, nextLiveEntries);
      if (!persisted) {
        rollback();
        if (undo) throw new Error('无法更新浏览器中的补丁记录，未撤销');
        const existing = new Set(report.liveOnly.map(row => row.key));
        for (const { key } of report.acceptedLive) if (!existing.has(key)) report.liveOnly.push({ key, reason: '浏览器存储失败' });
        report.acceptedOpening = [];
        openingId = null;
        liveId = null;
      }
      try { gameMount.loadState(next, { preserveStart: true }); }
      catch (error) { rollback(); throw error; }
      currentState = liveState();
      if (!undo) persistCustomElements(currentState);
      updateChatInstances(currentState, current);
      renderInstances(); prepareMessages();
      const changes = chatUndoChanges(current, currentState);
      const undoReceipt = undo || !changes.length ? null : { battleKey: key, changes, openingId };
      const applyNotice = undo ? '✓ 已撤销' : `✓ 已应用 ${report.acceptedLive.length} 组，拒绝 ${report.rejected.length} 组，仅本局 ${report.liveOnly.length} 组`;
      aiSessions.update(sessionId, message, { undoReceipt, chatLivePatchId: liveId, patchReport: report, applyError: null, applyNotice });
    } catch (error) {
      aiSessions.update(sessionId, message, { applyError: `${undo ? '撤销' : '应用'}失败：${error.message}` });
    }
    aiPage.feed(sessionId, message);
  }

  async function copyChatText(text) {
    try {
      await doc.defaultView.navigator.clipboard.writeText(text);
      return;
    } catch {
      // SillyTavern may be opened over plain HTTP on a LAN address.
    }
    const previousFocus = doc.activeElement;
    const field = el(doc, 'textarea', { readonly: '', tabindex: '-1' });
    field.value = text;
    field.style.cssText = 'position:fixed;inset:0 auto auto 0;width:1px;height:1px;opacity:0';
    doc.body.append(field);
    try {
      field.select();
      if (!doc.execCommand?.('copy')) throw new Error('无法访问剪贴板');
    } finally {
      field.remove();
      previousFocus?.focus?.({ preventScroll: true });
    }
  }

  function regenerateChat(prepare) {
    if (aiController) return;
    const id = aiSessions.active().id;
    const turn = prepare(id);
    if (!turn) return;
    aiPage.render();
    askChat(turn.userMessage.content, id, turn);
  }
  async function askChat(requestText, sessionId = aiSessions.active().id, rerollTurn) {
    const session = aiSessions.get(sessionId);
    if (aiController || !requestText || !session) return;
    syncSettings();
    const history = (rerollTurn?.historyBeforeUser ?? session.messages).filter(message =>
      ['user', 'assistant'].includes(message.role) && message.content?.trim() && !['error', 'aborted'].includes(message.status)
    ).map(({ role, content }) => ({ role, content }));
    const entries = rerollTurn ? [rerollTurn.userMessage, rerollTurn.assistantMessage] : aiSessions.append(session.id,
      { role: 'user', content: requestText, status: 'ok' }, { role: 'assistant', content: '' });
    const assistant = entries[1];
    const update = (fields, persist) => {
      if (persist) aiSessions.update(session.id, assistant, fields);
      else Object.assign(assistant, fields);
      aiPage?.feed(session.id, assistant);
    };
    aiPage?.feed(session.id, ...entries);
    const key = activeBattleKey;
    const controller = new AbortController();
    aiController = controller;
    let finish;
    aiFinished = new Promise(resolve => { finish = resolve; });
    aiPage?.setBusy(true);
    renderInstances();
    toast.hidden = true;
    const timeout = setTimeout(() => controller.abort(new Error('请求超时，请检查酒馆主接口或独立 API')), config.timeoutMs ?? 240000);
    try {
      const prompts = [...prepareMessages('chat', requestText, true), ...history, { role: 'user', content: requestText }];
      lastSent = prompts;
      publishMessages(prompts, 'chat');
      const cancelled = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
      const reply = await Promise.race([requestTavernAI(host, config, prompts, options.fetch, controller.signal, snapshot => {
        if (snapshot && !disposed && !controller.signal.aborted && activeBattleKey === key) update({ content: snapshot }, false);
      }), cancelled]);
      controller.signal.throwIfAborted();
      if (!disposed && activeBattleKey === key) update({ content: reply, status: 'ok' }, true);
    } catch (error) {
      const aborted = error?.name === 'AbortError';
      if (!disposed) update({ status: aborted ? 'aborted' : 'error', content: aborted ? assistant.content
        : [assistant.content, `错误：${diagnosticText(error?.message ?? error, '请求失败')}`].filter(Boolean).join('\n\n') }, true);
    } finally {
      clearTimeout(timeout);
      if (aiController === controller) aiController = null;
      if (!disposed) { aiPage?.setBusy(false); renderInstances(); }
      finish();
    }
  }
  function updateMagic() {
    launcher.hidden = Boolean(config.hideLauncher) || !panel.hidden;
    const wand = doc.querySelector('#extensionsMenu, #data_bank_wand_container'); if (!wand) return;
    let entry = wand.querySelector('[data-fated-tavern-entry]');
    if (config.hideLauncher) { if (!entry) { entry = el(doc, 'button', { type: 'button', 'data-fated-tavern-entry': '' }, '🪄 命定战术控制台'); wand.append(entry); on(entry, 'click', open); } }
    else entry?.remove();
    // Do not call replaceScriptButtons() without its required button array. The
    // native launcher is already mounted; the optional magic-wand entry above is
    // deliberately managed as a normal DOM button.
  }
  renderInstances(); renderSandbox();
  aiPage = mountAiPage(pages.ai, { make: (tag, attrs, content) => el(doc, tag, attrs, content), on, sessions: aiSessions,
    send: message => askChat(message),
    reroll: message => regenerateChat(id => aiSessions.prepareReroll(id, message)),
    editMessage: (message, content) => regenerateChat(id => aiSessions.prepareEdit(id, message, content)),
    applyJson: changeChatPatch,
    undoJson: message => changeChatPatch(message, undefined, true),
    copyText: copyChatText,
    rawSummary() {
      const slot = config.slots.find(s => s.id === 'raw' && !s.custom);
      if (!slot || slot.enabled === false) return '原始资料槽已停用';
      const selectedUnitIds = selectedIds();
      const rawCharacters = Object.fromEntries(selectedUnitIds.map(id => [id, characters[id]?.raw]));
      const chars = resolveSlotContent(slot, { kind: 'chat', selectedUnitIds, rawCharacters }).length;
      return `原始资料：已勾选 ${selectedUnitIds.length} 名角色 · 待发送 ${chars} 字符`;
    },
    extractJson: text => { const candidate = preferredJson(text); return candidate ? [candidate] : []; }, stop: () => aiController?.abort(new DOMException('已取消', 'AbortError')) });
  updateMagic();
  bindEventBus();
  foldBattleEntries();
  if (typeof MutationObserver === 'function' && doc.body) {
    battleObserver = new MutationObserver(createMutationBatch(() => foldBattleEntries()));
    battleObserver.observe(doc.body, { childList: true, subtree: true });
  }
  const api = { version: TAVERN_VERSION, open, close: closePanel, dispose, scan, getConfig: () => clone(config), getDiagnostics: () => clone({ ...diagnostics, presetWash: currentPresetWashDiagnostics() }), buildAIRequest, requestAI, parseAIResponse, parseJSONPatch, extractJsonBlocks, getSources: () => clone(sources), getState: () => { const state = clone(liveState()); if (state) Object.defineProperty(state,'warnings',{value:clone(sources.warnings ?? [])}); return state; } };
  function dispose() {
    if (disposed) return; disposed = true; stopTerrainNotices?.(); aiController?.abort(); battleObserver?.disconnect(); try { controller?.abort(); } catch (_) {} for (const remove of listeners.splice(0)) { try { remove(); } catch (_) {} } try { gameMount?.unmount?.(); } catch (_) {} root.remove(); try { if (host.__fatedTacticalTavern === api) delete host.__fatedTacticalTavern; } catch (_) {} }
  try { host.__fatedTacticalTavern = api; } catch (_) {}
  syncVersionIndicators();
  const handover = host?.[CDN_HANDOVER_PROP];
  if (handover && typeof handover === 'object') {
    try { delete host[CDN_HANDOVER_PROP]; } catch (_) {}
    if (handover.expandVersionCard) setVersionCardOpen(true);
    if (handover.wasOpen) {
      void open().then(() => {
        if (!disposed && handover.activeTab) {
          setDrawerState(true, handover.activeTab);
          renderInstances();
        }
      });
    }
  } else if (options.open) {
    open();
  }
  return api;
}
export const mount = mountTavernOverlay;
export { hydrateBattleState };
export default mountTavernOverlay;

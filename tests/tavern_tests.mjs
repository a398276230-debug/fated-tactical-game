// @tier L2 | module: tavern
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateState } from '../src/api/validation.js';
import { getPool, refreshPoolMax, updatePoolCurrent } from '../src/core/vm-pools.js';
import { applyAction, preview, switchableWeapons, unitStandingStats } from '../src/core/combat.js';
import { changedEntryKeys, diagnosticText, normalizationCandidates, pendingDiagnostics, readUnresolvedDiagnostics, resolvedDiagnostics, remainingDiagnostics, warningEntryKey, warningKey } from '../src/tavern/resolved-warnings.js';
import { characterRecords } from '../src/tavern/char-snapshots.js';
import { normalizationTransactions, replayNormalization } from '../src/tavern/normalization-replay.js';
import { applyPatch, TAVERN_VERSION } from '../src/tavern/overlay.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const packageVersion = require('../package.json').version;
import { duplicateMappings, duplicateOperations, instanceGroups } from '../src/tavern/instance-groups.js';
import { fillInstance, ruleSummary } from '../src/tavern/instance-card.js';
import { assembleMessages, DEFAULT_SLOTS, resolveSlotContent } from '../src/tavern/prompts.js';
import { hydrateFromSources, parseBattleInit, mapEffects, warningsForUnit } from '../src/tavern/converter.js';
import { battleReportToMvuPatch } from '../src/tavern/converter-patch.js';
import { renderBattleInitEntry } from '../src/tavern/regex.js';
import { battleEntryIndex, configFor, isQuotaExceededError, openingConverterInput, putConfig, sourceBundle, tavernMessages } from '../src/tavern/overlay-sources.js';

import { readBattleVariables, readWritebackTarget, writeBattleVariables } from '../src/tavern/host.js';

test('historical battle uses its own tp and shares its exact floor MVU read', async () => {
  const world = { 世界: { 时间: '复兴纪元488年-11月-15日-星期六-21:50' } };
  const messages = [
    { message_id: 0, mes: '<tp>08:00</tp><battle_init>{"id":"test","units":[]}</battle_init>' },
    { message_id: 1, mes: '<tp>17:55</tp>' },
  ];
  const calls = [];
  const host = { getVariables: options => { calls.push(options); return { stat_data: world }; } };
  for (const [tp, expected] of [['<tp>08:00</tp>', 'day'], ['<tp>24:00</tp>', 'night'], ['', 'night']]) {
    messages[0].mes = `${tp}<battle_init>{"id":"test","units":[]}</battle_init>`;
    const candidate = sourceBundle({}, messages, 'test', '0');
    const mvu = await readBattleVariables(host, candidate.source.messageId, candidate.source);
    assert.equal(mvu, world);
    const input = openingConverterInput({ ...candidate, mvuData: mvu });
    assert.equal(input.mvu, input.stat_data);
    assert.equal(hydrateFromSources(input).state.time.timeOfDay, expected);
  }
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ({ type: 'message', message_id: 0 })));
  assert.equal(await readBattleVariables(host, 0, {}, { stat_data: world }), world);
  assert.equal(calls.length, 3);
});

test('opening reads coalesce, invalidate by revision/swipe/floor/chat, and never feed writeback', async () => {
  let chatId = 'first', reads = 0, value = { 世界: { 时间: '08:00' } }, release;
  const chat = Array.from({ length: 65 }, () => ({ swipe_id: 0, variables_revision: 1 }));
  const host = {
    SillyTavern: { getContext: () => ({ chatId, chat }) },
    getVariables: ({ message_id: id }) => {
      reads++;
      const result = { stat_data: value, swipe_id: chat[id].swipe_id };
      return release === null ? new Promise(resolve => { release = () => resolve(result); }) : result;
    },
    updateVariablesWith: update => { value = update({ stat_data: value }).stat_data; },
  };
  release = null;
  const first = readBattleVariables(host, 0), concurrent = readBattleVariables(host, 0);
  assert.equal(reads, 1);
  release();
  assert.equal(await first, value);
  assert.equal(await concurrent, value);
  assert.equal(await readBattleVariables(host, 0), value);
  assert.equal(reads, 1);

  release = null;
  chat[0].variables_revision++;
  const stale = readBattleVariables(host, 0);
  const finishStale = release;
  value = { 世界: { 时间: '21:50' } };
  chat[0].variables_revision++;
  assert.equal(await readBattleVariables(host, 0), value);
  finishStale();
  assert.equal(await stale, null);
  assert.equal(await readBattleVariables(host, 0), value);
  assert.equal(reads, 3);
  for (const change of [() => chat[0].swipe_id++, () => { chat[0] = { ...chat[0] }; }, () => { chatId = 'second'; }]) {
    change();
    const count = reads;
    assert.equal(await readBattleVariables(host, 0), value);
    assert.equal(reads, count + 1);
  }
  const cached = value;
  value = { 世界: { 时间: '19:30' } };
  assert.equal(await readBattleVariables(host, 0), cached);
  assert.deepEqual((await readWritebackTarget(host, 0)).statData, value);
  assert.equal((await writeBattleVariables(host, { messageId: 0, patch: [{ op: 'replace', path: '/stat_data/世界/时间', value: '22:15' }] })).ok, true);
  assert.equal((await readBattleVariables(host, 0)).世界.时间, '22:15');
  for (let id = 1; id < 65; id++) await readBattleVariables(host, id);
  const count = reads;
  await readBattleVariables(host, 0);
  assert.equal(reads, count + 1);
  delete chat[0].variables_revision;
  await readBattleVariables(host, 0);
  await readBattleVariables(host, 0);
  assert.equal(reads, count + 3);
  chat[0].variables = [{ stat_data: cached }, { stat_data: value }];
  assert.equal(await readBattleVariables(host, 0), value);
  assert.equal(reads, count + 3);
});

test('Batch 3 自定义元素注册、静态修饰与空状态提示保持闭合', () => {
  const source = { charInfo: [{ name: '元素师', 装备: { 长剑: { 类型: '武器', 位置: '主手', 标签: ['[元素: 虚空]', '[虚空抗性: 20%]'] } }, 技能: [{ 名称: '虚空斩', 类型: '主动', 标签: ['威力: 20', '[伤害类型: 虚空]'] }] }], battleInit: { units: [{ id: 'u', name: '元素师', source: '元素师', faction: 'blue', x: 1, y: 1 }] } };
  const result = hydrateFromSources(source, { throwOnValidation: true });
  assert.deepEqual(result.state.customElements, { void: { id: 'void', name: '虚空', category: 'energy' } });
  const item = Object.values(result.state.equipment).find(entry => entry.name === '长剑');
  assert.equal(item.damage.type, 'void');
  assert.deepEqual(item.mods.find(mod => mod.damageType === 'void'), { stat: 'damageReduction', flat: 0.2, damageType: 'void' });
  assert.ok(item.tags.includes('void'));
  const [skillId] = result.state.units.u.skills;
  assert.equal(result.state.skills[skillId].damageType, 'void');
  assert.ok(result.state.skills[skillId].tags.includes('void'));
  const next = structuredClone(source);
  next.customElements = result.state.customElements;
  delete next.charInfo[0].装备;
  next.charInfo[0].技能[0].标签 = ['[突进]', '[控制属性免疫]', '[元素: 20%]'];
  next.charInfo[0].技能[0].效果 = { 余波: '造成 30 点虚空伤害' };
  const rehydrated = hydrateFromSources(next, { throwOnValidation: true }).state;
  assert.deepEqual(rehydrated.customElements, result.state.customElements);
  assert.deepEqual(rehydrated.skills[rehydrated.units.u.skills[0]].rules[0].program, [damageOp('void', 30)]);
  const message = resolveSlotContent({ id: 'roster' }, { state: { units: {}, items: {}, equipment: {}, skills: {}, statusTemplates: {} }, kind: 'chat' });
  assert.doesNotMatch(message, /customElements/);
});

test('Batch 3 自定义元素存储避开战局驱逐并支持合并移除', () => {
  const map = new Map([[CUSTOM_ELEMENTS_KEY, JSON.stringify({ void: { id: 'void', name: '虚空' } })], ['fated-tactical/old/battle-v1', 'x'], ['fated-tactical/new/battle-v1', 'y']]);
  const storage = { get length() { return map.size; }, key: index => [...map.keys()][index] ?? null, getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
  assert.deepEqual(loadCustomElements(storage), { void: { id: 'void', name: '虚空' } });
  mergeCustomElements(storage, { astral: { id: 'astral', name: '星界', category: 'energy' } });
  assert.ok(loadCustomElements(storage).astral);
  pruneBattleStorageExcept(storage, 'new');
  assert.ok(storage.getItem(CUSTOM_ELEMENTS_KEY));
  removeCustomElement(storage, 'void');
  assert.deepEqual(loadCustomElements(storage), { astral: { id: 'astral', name: '星界', category: 'energy' } });
});

test('sourceBundle 识别 battle_in 的 JSON 对象键与非引号对象键', () => {
  const battle = { battleId: 'legacy', participants: [{ name: '主角', faction: 'blue', source: 'mvu_protagonist', xyz: [1, 1, 0] }] };
  for (const content of [
    `{"battle_in": ${JSON.stringify(battle)}}`,
    `{battle_in: ${JSON.stringify(battle)}}`,
  ]) {
    const result = sourceBundle({}, [{ content }]);
    assert.deepEqual(result.battleInit, battle);
    assert.equal(result.battleRaw, JSON.stringify(battle));
  }
});

test('sourceBundle 跳过导演注释、思考与孤立开标签，只取最后闭合战场', () => {
  const battle = `battle|1|port|幻雾港|flat
unit|e3|red|char_info|幻雾海鸥|3,8
cover|c1|半|货箱|4,8,0`;
  const bundle = sourceBundle({}, [{ content: `<!-- endingSheet: 并输出<battle_init>块。 <char_info>{"name":"注释角色"}</char_info> -->
<think>讨论<battle_init>语法</think><thinking><char_info>{"name":"思考角色"}</char_info></thinking>
<battle_init>只是正文提及，未闭合。
<char_info>{"name":"幻雾海鸥"}</char_info>
<battle_init>${battle}</battle_init>
<battle_init>孤立开标签不能覆盖已闭合战场。` }]);
  assert.equal(bundle.battleRaw, battle);
  assert.deepEqual(bundle.charInfo, [{ name: '幻雾海鸥' }]);
  assert.equal(bundle.battleInit.units[0].id, 'e3');
  assert.equal(bundle.battleInit.covers[0].id, 'c1');
  assert.equal(sourceBundle({}, [{ content: '{battle_in}: {"units":[]}' }]).battleInit.units.length, 0);
  assert.equal(sourceBundle({}, [{ content: `&lt;battle_init&gt;${battle}<!-- 未闭合注释` }]).battleRaw, battle);
});
import { CUSTOM_ELEMENTS_KEY, computeStorageDiagnostics, loadCustomElements, mergeCustomElements, pruneBattleScopedMap, pruneBattleStorageExcept,
  removeCustomElement, toPersistedOpeningSource, toStoredCharSnapshot } from '../src/tavern/overlay-storage.js';
import { GLOBAL_UI_PREF_KEYS, storageAdapter } from '../src/ui/mount.js';

const openingDescriptor = 'battle|1|floor-test|海岸 &amp; 港口|flat\nunit|e1|red|char_info|沃特·达加|6,2';
const charTag = record => `<char_info>${JSON.stringify(record)}</char_info>`;
const battleTag = raw => `<battle_init>${raw}</battle_init>`;
const floor = (message_id, content) => ({ message_id, content });

test('濒死救援按双蓝方角色自动门控，显式关闭保留关闭状态', () => {
  const source = { charInfo: [{ name: '主角', stats: { str: 5 }, resources: { hp: 20 } }, { name: '队友', stats: { str: 5 }, resources: { hp: 20 } }], battleInit: {
    battle: 'battle|1|gate|门控|flat', units: [
      { id: 'p', name: '主角', faction: 'blue', source: 'char_info', x: 1, y: 1 },
      { id: 'a', name: '队友', faction: 'blue', source: 'char_info', x: 2, y: 1 },
      { id: 'e', name: '敌人', faction: 'red', source: 'char_info', x: 5, y: 1 },
    ], heroicDowned: false,
  } };
  const automatic = hydrateFromSources({ ...source, battleInit: { ...source.battleInit, heroicDowned: undefined } }, { throwOnValidation: true }).state;
  assert.equal(automatic.heroicDowned, true);
  const disabled = hydrateFromSources(source, { throwOnValidation: true }).state;
  assert.equal(disabled.heroicDowned, undefined);
});

test('char_info 追溯使用 DOM 楼层 ID 对齐 API 索引，缺失或晚于入口时从头追溯', async () => {
  const messages = [floor(2, charTag({name:'旧楼'})), floor(14, charTag({name:'窗口首楼'})),
    floor(30, battleTag(openingDescriptor)), floor(43, charTag({name:'战后'}))];
  const dom = (...ids) => ({ querySelectorAll: () => ids.map(id => ({getAttribute: key => key === 'data-mesid' ? id : null})) });
  const doc = dom('43', '999', '14');
  const rows = await tavernMessages({ getChatMessages: () => messages, document: doc });
  const names = options => sourceBundle({}, rows, 'chat', 30, options).charInfo.map(r => r.name);
  assert.deepEqual(names({ document:doc }), ['窗口首楼']);
  for (const document of [null, dom(), dom(null), dom('999'), dom('43')]) {
    assert.deepEqual(names({ document }), ['窗口首楼', '旧楼']);
  }
  assert.deepEqual(names(), ['窗口首楼', '旧楼']);
  assert.deepEqual(names({ document:doc, minFloorIndex:0 }), ['窗口首楼', '旧楼']);
  assert.deepEqual(names({ document:doc, minFloorIndex:2 }), []);
});

test('历史入口匹配对齐 pre 的空白和实体，显示正则只替换真正闭合的内层块', async () => {
  const prefix = '自然语言 <battle_init> 中间正文';
  const rendered = renderBattleInitEntry(`${prefix}\n${battleTag(openingDescriptor)}`);
  assert.ok(rendered.startsWith(`${prefix}\n<details`));
  assert.ok(rendered.includes(`<pre class="fated-battle-source">${openingDescriptor}</pre>`));
  const pre = '  battle | 1 | floor-test | 海岸 & 港口 | flat\r\nunit|e1|red|char_info|沃特·达加|6, 2  ';
  const messages = [floor(8, battleTag(openingDescriptor)), floor(15, battleTag(openingDescriptor.replace('floor-test', 'later')))];
  assert.equal(battleEntryIndex(messages, pre), 0);
  assert.equal(sourceBundle({}, messages, 'chat', messages[battleEntryIndex(messages, pre)].message_id).battleKey, 'chat__8__0__floor-test');
  const node = {getAttribute: key => key === 'mesid' ? '8' : null, textContent: `${prefix}\n${pre}`,
    querySelector: selector => selector === '.fated-battle-source' ? {textContent: pre} : null};
  const document = { querySelectorAll: () => [node] };
  const rows = await tavernMessages({document});
  assert.equal(sourceBundle({}, rows, 'dom', 8, {document}).battleKey, 'dom__8__0__floor-test');
});

test('畸形描述符可降级或恢复 JSON，截断块保留有效正文并丢弃 HTML 尾部', () => {
  const scan = content => sourceBundle({}, [floor(1, content)]);
  assert.equal(scan(battleTag(`${openingDescriptor}\n<summary>报告`)).battleKey, null);
  const json = {battleId:'recover', units:[]};
  assert.deepEqual(scan(battleTag(`${openingDescriptor}\n${JSON.stringify(json)}`)).battleInit, json);
  for (const raw of [openingDescriptor, JSON.stringify(json)]) {
    const result = scan(`<battle_init>${raw}\n</pre><script>trailing payload</script>`);
    assert.equal(result.battleRaw, raw);
    assert.ok(result.battleKey);
  }
  assert.deepEqual(scan(`<battle_init>{"broken":${JSON.stringify(json)}`).battleInit, json);
});

test('参战简表继承同名旧楼完整面板，存档保留合并来源及召唤物并可重建', async () => {
  const old = {姓名:'沃特·达加', 生命层级:'第二层级', 等级:8, 体长:1.76, 身份:'打捞队长',
    属性:{力量:8, 敏捷:6, 体质:7, 智力:2, 精神:4}, 资源:{HP:1427, MP:750, SP:1750},
    装备:{精铁破浪重弩:{类型:'武器', 位置:'主手', 标签:['弩','攻击: 10']}},
    技能:[{名称:'裂甲钩锁箭'}], 道具:[{名称:'狂躁嗅盐'}]};
  const brief = {name:'沃特·达加', 身份:'新身份', level:'', stats:{str:9}, resources:{mp:700}, equipment:{}, skills:[], 道具:[]};
  const summon = {姓名:'幼鸟', 归属:'沃特·达加', HP:20};
  const implicit = {姓名:'鸥影', 角色定位:'召唤物', 归属:'沃特·达加', HP:12};
  const stray = {姓名:'无关路人', 描述:'闲聊'.repeat(50000)};
  const descriptor = `${openingDescriptor}\nsummon|s1|e1|char_info|幼鸟`;
  const bundle = sourceBundle({}, [floor(1, [old, stray, summon, implicit].map(charTag).join('\n')), floor(2, charTag(brief)), floor(3, battleTag(descriptor))]);
  assert.equal(bundle.charInfo.length, 5);
  const persisted = toPersistedOpeningSource(bundle);
  assert.deepEqual(persisted.charInfo, [brief, implicit, summon, old]);
  assert.ok(JSON.stringify(persisted).length < 5000);
  const hydrate = ({battleInit, charInfo}) => hydrateFromSources({battleInit, charInfo}, {seed:123, throwOnValidation:true});
  const before = hydrate(bundle), after = hydrate(JSON.parse(JSON.stringify(persisted)));
  const unit = after.state.units.e1;
  assert.deepEqual(unit.stats, {str:9, agi:6, con:7, int:2, spi:4});
  assert.deepEqual([unit.hp, unit.maxHp, unit.mp, unit.sp, unit.tier, unit.level, unit.bodyLengthM], [1427, 1427, 700, 1750, 2, 8, 1.76]);
  assert.ok(unit.mainHand);
  assert.equal(unit.skills.length, 1);
  assert.deepEqual(Object.values(after.state.summonTemplates).map(r => r.name), ['幼鸟', '鸥影']);
  assert.deepEqual(after.state, before.state);
  const fingerprint = async (source, result) => (await characterRecords(source, result)).e1;
  const first = await fingerprint(bundle, before);
  assert.equal(first.hash, (await fingerprint(persisted, after)).hash);
  assert.equal(first.raw.char_info.身份, '新身份');
  assert.deepEqual(first.raw.char_info.道具, old.道具);
  const changed = {...persisted, charInfo:persisted.charInfo.map(r => r.生命层级 ? {...r, 体长:1.8} : r)};
  assert.notEqual((await fingerprint(changed, hydrate(changed))).entryHashes.unit, first.entryHashes.unit);
});

function memoryStorage(map = new Map()) {
  return {
    get length() { return map.size; }, key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key),
  };
}

test('只清理旧战局及双前缀偏好，保留当前回滚和其他聊天数据', () => {
  const prefix = 'fated-tactical/';
  const stale = ['old/fated-tactical/battle-v1', 'old/fated-tactical/battle-v1/seed', 'old/opening-source',
    'old/chat-opening-patches', 'old/mvu-pre-writeback', 'old/mvu-writeback-receipt', 'new/fated-tactical/zoom'];
  const keep = ['new/fated-tactical/battle-v1', 'new/opening-source', 'new/mvu-pre-writeback', 'new/mvu-writeback-receipt',
    'tavern/chat/charSnapshots', 'tavern/chat/ai-sessions', 'tavern/chat/normalizationBatches', 'tavern/chat/narrativeExemptions',
    'tavern/another-chat', 'instances/chat', 'zoom', 'battle-v1/seed', 'reset-probe'];
  const map = new Map([...stale, ...keep].map(key => [prefix + key, '测试']));
  map.set('other-script/old/opening-source', 'keep');
  const storage = memoryStorage(map);
  assert.deepEqual(pruneBattleStorageExcept(storage, 'new'), {
    removedKeys: stale.length, freedBytes: stale.reduce((n, key) => n + 2 * (prefix.length + key.length + 2), 0),
  });
  assert.deepEqual([...map.keys()], [...keep.map(key => prefix + key), 'other-script/old/opening-source']);
  const summary = computeStorageDiagnostics(storage, 'new');
  assert.equal(summary.activeBattleKey, 'new');
  assert.equal(summary.keyCount, keep.length);
  assert.equal(summary.totalBytes, keep.reduce((n, key) => n + 2 * (prefix.length + key.length + 2), 0));
  assert.deepEqual(Object.keys(summary.categories).filter(key => !summary.categories[key]), []);
  assert.equal(Object.values(summary.categories).reduce((n, bytes) => n + bytes, 0), summary.totalBytes);
});

test('批次窗口保留当前重置标记，单场只存恢复所需开场及角色字段', () => {
  const record = { early: [1], latest: [2], empty: [], active: [] };
  assert.deepEqual(pruneBattleScopedMap(record, 'active'), { latest: [2], active: [] });
  assert.deepEqual(pruneBattleScopedMap(record, 'early', 1), { early: [1] });
  assert.deepEqual(pruneBattleScopedMap(record, 'unknown'), { latest: [2] });
  assert.deepEqual(pruneBattleScopedMap(record, null), { early: [1], latest: [2] });
  assert.deepEqual(toStoredCharSnapshot({ hash: 'h', entryHashes: { unit: 'h' }, raw: 'text',
    sourceKind: 'mvu', entryValues: {}, at: 100, normalized: true }, ['warn']),
  { hash: 'h', entryHashes: { unit: 'h' }, resolvedWarnings: ['warn'] });
  const opening = { mvuData: { hp: 42 }, latestFloor: '', battleInit: {}, battleRaw: '', charInfo: [], protagonistName: '', battleKey: 'b', source: {} };
  const persisted = toPersistedOpeningSource({ ...opening, charRaw: 'raw', roster: '', input: {} });
  assert.deepEqual(persisted, opening);
  assert.notEqual(persisted.mvuData, opening.mvuData);
});

test('配置只从独立键读取大对象，不裁剪豁免表', () => {
  const key = 'fated-tactical/tavern/chat';
  const ledger = Object.fromEntries(['early', 'prior', 'active'].map(key => [key, [{ semanticKey: key }]]));
  const storage = memoryStorage(new Map([
    [key, JSON.stringify({ hideLauncher: true, instances: { inline: true }, charSnapshots: { inline: true },
      aiSessions: { activeId: 'inline' }, narrativeExemptions: { inline: [] }, nonCombatPersistenceScope: 'chat' })],
    [`${key}/narrativeExemptions`, JSON.stringify(ledger)],
    [`${key}/ai-sessions`, '{"sessions":[{"id":"s"}]}'],
  ]));
  const sessionKey = `${key}/ai-sessions`;
  let sessionReads = 0, sessionParses = 0;
  const countedStorage = { getItem(value) { if (value === sessionKey) sessionReads++; return storage.getItem(value); } };
  const savedParse = JSON.parse;
  JSON.parse = function (...args) { if (args[0] === '{"sessions":[{"id":"s"}]}') sessionParses++; return savedParse.apply(this, args); };
  try {
    configFor(countedStorage, key, { loadAiSessions: false });
    assert.equal(sessionReads, 0);
    assert.equal(sessionParses, 0);
    configFor(countedStorage, key);
    assert.equal(sessionReads, 1);
    assert.equal(sessionParses, 1);
  } finally { JSON.parse = savedParse; }
  const config = configFor(storage, key);
  assert.equal(config.hideLauncher, true);
  assert.equal(config.instances, undefined);
  assert.equal(config.nonCombatPersistenceScope, undefined);
  assert.equal(config.aiSessions.activeId, null);
  assert.equal(configFor(storage, key, { loadAiSessions: false }).aiSessions.activeId, null);
  assert.deepEqual(config.charSnapshots, {});
  assert.deepEqual(config.narrativeExemptions, ledger);
});

test('存储错误分类：只有配额错误允许进入驱逐重试路径', () => {
  const errors = [new Error('循环引用'), Object.assign(new Error('满'), { name: 'QuotaExceededError' })];
  for (const error of errors) {
    const storage = { setItem() { throw error; } };
    let observed;
    assert.equal(putConfig(storage, 'key', { value: 1 }, received => { observed = received; }), false);
    assert.equal(observed, error);
    assert.equal(isQuotaExceededError(error), error.name === 'QuotaExceededError');
  }
  assert.equal(isQuotaExceededError(Object.assign(new Error('quota'), { code: 22 })), true);
  assert.equal(isQuotaExceededError(new Error('普通写入失败')), false);
});

test('挂载偏好全局共享，战局写满时驱逐重试一次，重试失败向上抛出', () => {
  const map = new Map();
  const storage = memoryStorage(map);
  const quota = Object.assign(new Error('full'), { name: 'QuotaExceededError' });
  let blocked = false, attempts = 0, retries = 0;
  const underlying = { ...storage, setItem(key, value) { attempts += 1; if (blocked) throw quota; storage.setItem(key, value); } };
  const adapter = storageAdapter(underlying, 'fated-tactical/new', key => {
    retries += 1;
    if (key.endsWith('/battle-v1')) blocked = false;
    return true;
  });
  const other = storageAdapter(underlying, 'fated-tactical/other');
  for (const key of GLOBAL_UI_PREF_KEYS) {
    adapter.setItem(key, 'pref');
    assert.equal(other.getItem(key), 'pref');
    assert.ok(map.has(key));
  }
  blocked = true;
  adapter.setItem('fated-tactical/battle-v1', 'snapshot');
  assert.equal(adapter.getItem('fated-tactical/battle-v1'), 'snapshot');
  assert.equal(other.getItem('fated-tactical/battle-v1'), null);
  blocked = true;
  assert.throws(() => adapter.setItem('fated-tactical/carry-v1', 'carry'), error => error === quota);
  assert.equal(retries, 2);
  assert.equal(attempts, GLOBAL_UI_PREF_KEYS.size + 4);
});

const mvu = {
  主角: {
    等级: 1,
    生命层级: '第一层级/普通',
    属性: { 力量: 6, 敏捷: 6, 体质: 6, 智力: 5, 精神: 5 },
    生命值: { 当前: 628, 上限: { _基础: 628, 额外: 0 } },
    法力值: { 当前: 500, 上限: { _基础: 500, 额外: 0 } },
    体力值: { 当前: 600, 上限: { _基础: 600, 额外: 0 } },
    装备: { 冰霜之弓: { 品质: '稀有', 类型: '武器', 标签: ['弓', '攻击: 185'], 位置: '' } },
  },
};

import { rollbackBattleOutcome, writeBattleOutcome } from '../src/tavern/mvu-writeback.js';

test('历史楼层按净战损写入、重复确认幂等、重打替换旧结果且重开只回滚本场路径', async () => {
  const opening = { 主角: { 生命值: { 当前: 100, 上限: 150 }, 装备: { 黑灵: { 标签: ['灵魂计数：0'] } } } };
  const envelopes = [opening, structuredClone(opening)].map(stat_data => ({ stat_data, initialized_lorebooks: ['原卡'] }));
  envelopes[1].stat_data.主角.生命值.当前 = 125;
  envelopes[1].stat_data.主角.装备.黑灵.标签[0] = '灵魂计数：2';
  const chat = [{swipe_id: 0}, {swipe_id: 1}];
  let writes = 0;
  const host = { SillyTavern: { getContext: () => ({chat}) }, Mvu: {
    getMvuData: ({message_id}) => structuredClone(envelopes[message_id]),
    replaceMvuData: (next, {message_id}) => { writes++; envelopes[message_id] = next; },
  } };
  const map = new Map(), storage = { getItem: k => map.get(k) ?? null, setItem: (k,v) => map.set(k,v), removeItem: k => map.delete(k) };
  const path = '/stat_data/主角/装备/黑灵/标签/0', form = (hp, souls) => [
    { op: 'replace', path: '/stat_data/主角/生命值/当前', value: hp }, { op: 'replace', path, value: `灵魂计数：${souls}` },
  ];
  const params = { host, storage, key: 'test-one', source: { messageId: 0, swipeId: 0 }, opening, targetMessageId: 1, targetSwipeId: 1, patch: form(85,5) };
  await writeBattleOutcome(params); await writeBattleOutcome(params);
  assert.equal(writes, 1);
  assert.equal(envelopes[1].stat_data.主角.生命值.当前, 110);
  assert.deepEqual(envelopes[1].stat_data.主角.装备.黑灵.标签, ['灵魂计数：7']);
  assert.deepEqual(envelopes[1].initialized_lorebooks, ['原卡']);
  await writeBattleOutcome({ ...params, patch: form(95,3) });
  assert.equal(envelopes[1].stat_data.主角.生命值.当前, 120);
  assert.deepEqual(envelopes[1].stat_data.主角.装备.黑灵.标签, ['灵魂计数：5']);
  chat[0].swipe_id = 1;
  await assert.rejects(writeBattleOutcome(params), /SWIPE_MISMATCH/);
  assert.equal(writes, 2);
  envelopes[1].stat_data.主角.新剧情 = '保留';
  assert.equal(await rollbackBattleOutcome({ ...params, lastMessageId: 2 }), false);
  assert.equal(await rollbackBattleOutcome({ ...params, lastMessageId: 1 }), true);
  assert.equal(envelopes[1].stat_data.主角.生命值.当前, 125);
  assert.deepEqual(envelopes[1].stat_data.主角.装备.黑灵.标签, ['灵魂计数：2']);
  assert.equal(envelopes[1].stat_data.主角.新剧情, '保留');
  assert.equal(map.size, 0);
});

function staticTagSource() {
  return {
    mvu: { 主角: { ...mvu.主角, 装备: {
      风律弓: { 类型:'武器', 位置:'主手', 标签:['弓','攻击(弓身): 10','命中: 8','弹药: 20'] },
      猎人帽: { 类型:'防具', 标签:['头饰','防具：135'] },
      疾风之靴: { 类型:'防具', 标签:['靴子','防御(脚部): 160','闪避: 15','先手: 2'], 效果:{轻身:'穿戴时闪避+15，移动距离增加2格'} },
      鹰眼戒: { 类型:'饰品', 标签:['命中: 6'] },
    }, 技能: {
      风律: { 类型:'被动', 标签:['先手: 8','闪避: 10'] },
      瞄准: { 标签:['命中: 35','先手: 4','威力: 5'], damageType:'physical' },
    } } },
    charInfo: { name:'陪练', hp:9999, 装备:{木剑:{类型:'武器',位置:'主手',标签:['剑','攻击: 10']}} },
    battleInit: 'battle|1|tags|静态标签|flat|123\nunit|p|blue|mvu:主角|主角|1,1\nunit|e|red|char_info|陪练|2,1',
  };
}
const templateByName = (table, name) => {
  const entry = Object.entries(table).find(([, t]) => t.name === name);
  assert.ok(entry, `缺模板：${name}`);
  return entry;
};
const flatMod = (stat, flat, extra = {}) => ({stat, flat, ...extra});
const sortedMods = mods => [...mods].sort((a,b) => a.stat.localeCompare(b.stat) || (a.checkKind ?? '').localeCompare(b.checkKind ?? ''));

test('静态标签：MVU 面板与常驻修饰落盘，开场先攻、双向普攻无需标准化即生效', () => {
  const {state} = hydrateFromSources(staticTagSource(), {throwOnValidation:true});
  const {p,e} = state.units, template = name => templateByName(state.equipment, name)[1];
  assert.deepEqual([template('风律弓').attack, template('风律弓').accuracy, template('猎人帽').defense, template('疾风之靴').defense], [10,8,135,160]);
  assert.deepEqual(sortedMods(template('疾风之靴').mods), [flatMod('dodge',15), flatMod('initiativeFlat',2)]);
  assert.deepEqual(template('鹰眼戒').mods, [flatMod('checkBonus',6,{checkKind:'attack'})]);
  const passive = templateByName(state.skills,'风律')[1], aimed = templateByName(state.skills,'瞄准')[1];
  assert.deepEqual(sortedMods(passive.mods), [flatMod('dodge',10), flatMod('initiativeFlat',8)]);
  assert.equal(passive.initiativeBonus, undefined);
  assert.deepEqual([aimed.accuracy, aimed.initiativeBonus, aimed.power], [35,4,5]);
  assert.deepEqual(unitStandingStats(state,p), {armor:295,dodge:15});
  assert.equal(state.logs.find(l => l.type === 'initiative').detail.initiative.find(i => i.unitId === p.id).flatInit, 8);
  for (const [actor,target] of [[p,e],[e,p]]) {
    const fight = structuredClone(state);
    fight.turn = fight.order.indexOf(actor.id);
    Object.assign(fight.units[actor.id], {ap:2,used:{attack:0,action:0}});
    const action = {type:'attack',x:target.x,y:target.y}, plan = preview(fight,action);
    assert.ok(plan.ok,plan.error);
    const profile = plan.targets.find(t => t.id === target.id);
    if (actor === p) assert.deepEqual([profile.accuracySources.explicit,profile.accuracySources.checkBonus], [8,6]);
    const expectedDodge = target === p ? 15 : 0;
    assert.equal(profile.dodgeBonus,expectedDodge);
    applyAction(fight,action);
    const roll = fight.logs.findLast(l => l.type === 'roll').detail;
    assert.deepEqual([roll.targetId,roll.dodgeBonus,roll.accuracy], [target.id,expectedDodge,profile.accuracy]);
  }
});

test('静态闪避标签与带 when 的动态闪避修饰共存且不互相去重', () => {
  const input = staticTagSource();
  input.mvu.主角.装备.鹰眼戒.标签 = ['闪避: 10'];
  input.mvu.主角.装备.鹰眼戒.mods = [{ stat: 'dodge', flat: 5, when: 'self.hp < 10' }];
  const { state } = hydrateFromSources(input, { throwOnValidation: true });
  const ring = templateByName(state.equipment, '鹰眼戒')[1];
  assert.equal(ring.mods.length, 2);
  assert.ok(ring.mods.some(mod => mod.stat === 'dodge' && mod.flat === 10 && mod.when === undefined));
  assert.ok(ring.mods.some(mod => mod.stat === 'dodge' && mod.flat === 5 && mod.when === 'self.hp < 10'));
});

test('静态标签：同维修饰求和、抵消，显式修饰按检定类型判重，回灌模板不翻倍', () => {
  const input = staticTagSource(), boot = input.mvu.主角.装备.疾风之靴, passive = input.mvu.主角.技能.风律;
  boot.标签 = ['闪避(基础): 5','闪避(附魔): 10','先手: 4','先手: -4','命中: 6'];
  boot.mods = [flatMod('checkBonus',3,{checkKind:'save'})];
  passive.mods = [flatMod('initiativeFlat',1)];
  for (let pass = 0; pass < 2; pass++) {
    const {state} = hydrateFromSources(input,{throwOnValidation:true});
    const gearMods = templateByName(state.equipment,'疾风之靴')[1].mods;
    const skillMods = templateByName(state.skills,'风律')[1].mods;
    assert.deepEqual(sortedMods(gearMods), [flatMod('checkBonus',6,{checkKind:'attack'}),flatMod('checkBonus',3,{checkKind:'save'}),flatMod('dodge',15)]);
    assert.deepEqual(sortedMods(skillMods), [flatMod('dodge',10),flatMod('initiativeFlat',1)]);
    boot.mods = structuredClone(gearMods); passive.mods = structuredClone(skillMods);
  }
});

test('静态标签：武器与被动防御写 armor，穿戴防御留在面板，显式值优先', () => {
  const input = staticTagSource(), {装备,技能} = input.mvu.主角;
  装备.风律弓.标签.push('护甲: 9'); 装备.风律弓.attack = 12;
  装备.猎人帽.标签 = ['防御力: 77']; 装备.疾风之靴.defense = 3;
  技能.风律.标签.push('防御: 4','命中: -3','威力: 8');
  const {state,warnings} = hydrateFromSources(input,{throwOnValidation:true});
  const bow = templateByName(state.equipment,'风律弓')[1], [sid,passive] = templateByName(state.skills,'风律');
  assert.equal(bow.attack,12); assert.deepEqual(bow.mods,[flatMod('armor',9)]);
  assert.equal(templateByName(state.equipment,'猎人帽')[1].defense,77);
  assert.equal(templateByName(state.equipment,'疾风之靴')[1].defense,3);
  assert.deepEqual(sortedMods(passive.mods), [flatMod('armor',4),flatMod('checkBonus',-3,{checkKind:'attack'}),flatMod('dodge',10),flatMod('initiativeFlat',8)]);
  assert.equal(unitStandingStats(state,state.units.p).armor,93);
  assert.ok(warnings.some(w => w.scope === 'effect' && w.originPath === `/skills/${sid}` && w.message.includes('威力: 8')));
});

test('静态标签：未确定语义逐条送宿主 effect warning，不截取百分号、无视防御或生成计数器', () => {
  const input = staticTagSource();
  const gearTags = ['暴击: 15','闪避: 15%','命中: 7%','先手: 2%','攻击: 5','威力: 20'];
  const skillTags = ['闪避: 5','暴击: 15','防御: 30'];
  input.mvu.主角.装备.鹰眼戒.标签 = [...gearTags,'无视防御: 50'];
  input.mvu.主角.技能.瞄准.标签 = skillTags;
  const {state,warnings,sourceMap} = hydrateFromSources(input,{throwOnValidation:true});
  const forbidden = new Set(gearTags.map(tag => tag.split(':')[0]));
  assert.ok(sourceMap.p.counterBindings.every(b => b.itemName !== '鹰眼戒' || !forbidden.has(b.rawLabel)));
  for (const [table,name,tags] of [['equipment','鹰眼戒',gearTags],['skills','瞄准',skillTags]]) {
    const [id,t] = templateByName(state[table],name);
    const notes = warnings.filter(w => w.scope === 'effect' && w.unitId === 'p' && w.originPath === `/${table}/${id}`);
    for (const tag of tags) assert.ok(notes.some(w => w.message.includes(tag)), `缺 ${name} ${tag} 的定向诊断`);
    assert.deepEqual(t.mods,[]); assert.equal(t.defense ?? 0,0);
    assert.equal(t.accuracy ?? 0,0); assert.equal(t.initiativeBonus ?? 0,0);
  }
});

test('静态标签：叙事警告报告已解析的数值，并在辅助模型收到的角色快照保留修饰', () => {
  const result = hydrateFromSources(staticTagSource(),{throwOnValidation:true}), {state,warnings} = result;
  const [id] = templateByName(state.equipment,'疾风之靴');
  const note = warnings.find(w => w.originPath === `/equipment/${id}` && w.message.includes('轻身'));
  assert.ok(note); assert.match(note.message,/闪避\s*\+?15/); assert.match(note.message,/先手\s*\+?2/);
  for (const concept of [/保留/,/重复|双算/,/narrative/]) assert.match(note.message,concept);
  const ctx = {state,sources:result,onlyUnitIds:['p'],warnings:[note]};
  const roster = JSON.parse(resolveSlotContent({id:'roster'},ctx).split('<role_readonly_index')[0]);
  assert.deepEqual(sortedMods(roster.equipment[id].mods), [flatMod('dodge',15),flatMod('initiativeFlat',2)]);
});

test('静态标签：辅助模型协议保留预填项、防双算、允许纯复述退出，不宣传独立闪避检定', () => {
  for (const slot of ['protocol','task']) {
    const text = resolveSlotContent({id:slot});
    const guidance = text.split('\n').find(line => line.includes('initiativeBonus') && line.includes('/mods/-'));
    assert.ok(guidance, `${slot} 未说明如何追加预填项`);
    for (const concept of ['attack','defense','accuracy','保留','重复','narrative','existing']) assert.ok(guidance.includes(concept), `${slot} 缺 ${concept}`);
  }
  const protocol = resolveSlotContent({id:'protocol'});
  const kinds = protocol.match(/checkKind 可限定检定类别[（(]([^）)]+)/u)?.[1];
  assert.ok(kinds?.includes('attack')); assert.doesNotMatch(kinds,/\bdodge\b/);
  assert.match(protocol,/dodge 受击闪避[^\n]*省略 checkKind/);
});

test('静态标签：武器和技能命中整数面板 -100..100，显式值优先，越界或小数无法通过验证', () => {
  const input = staticTagSource(), bow = input.mvu.主角.装备.风律弓, aimed = input.mvu.主角.技能.瞄准;
  bow.命中 = -100; aimed.accuracy = 100;
  const {state} = hydrateFromSources(input,{throwOnValidation:true});
  for (const [t,expected] of [[templateByName(state.equipment,'风律弓')[1],-100],[templateByName(state.skills,'瞄准')[1],100]]) {
    assert.equal(t.accuracy,expected);
    for (const n of [-100,35,100]) { t.accuracy = n; validateState(state); }
    for (const n of [-101,101,1.5]) { t.accuracy = n; assert.throws(() => validateState(state),/accuracy/); }
    t.accuracy = expected;
  }
});

const damageOp = (damageType, amount) => ({ op: 'damage', target: 'target', damageType, amount });

test('MVU 资源别名保持同源并生成可写回的当前值路径', () => {
  const hydrated = hydrateFromSources({
    mvu: { 主角: { 属性: { 敏捷: 10 }, 生命值: { 当前: 90, 上限: 200 }, 法力值: { 当前: 12, 上限: 30 }, 体力值: { 当前: 8, 上限: 20 } } },
    battleInit: { units: [{ id: 'p', name: '主角', source: 'mvu:主角', team: 'blue', x: 1, y: 1, hp: 999, maxHp: 999 }] },
  });
  const unit = hydrated.state.units.p;
  assert.deepEqual({ hp: unit.hp, maxHp: unit.maxHp, mp: unit.mp, maxMp: unit.maxMp, sp: unit.sp, maxSp: unit.maxSp }, { hp: 90, maxHp: 200, mp: 12, maxMp: 30, sp: 8, maxSp: 20 });
  const patch = battleReportToMvuPatch({ units: { p: { hp: 70, mp: 5, sp: 3 } } }, hydrated.sourceMap);
  assert.deepEqual(patch.map(operation => [operation.path, operation.value]), [
    ['/stat_data/主角/生命值/当前', 70], ['/stat_data/主角/法力值/当前', 5], ['/stat_data/主角/体力值/当前', 3],
  ]);
});

test('facade exports remain loadable and Tavern version matches package metadata', async () => {
  assert.equal(TAVERN_VERSION, packageVersion);
  const [combat, converter, overlay] = await Promise.all([
    import('../src/core/combat.js'), import('../src/tavern/converter.js'), import('../src/tavern/overlay.js'),
  ]);
  for (const module of [combat, converter, overlay]) assert.ok(Object.keys(module).length > 0);
  assert.equal(typeof combat.applyAction, 'function');
  assert.equal(typeof converter.hydrateFromSources, 'function');
  assert.equal(typeof overlay.mountTavernOverlay, 'function');
});
const setResource = (state, unit, key, current) => updatePoolCurrent(state, getPool(state, unit.id, key).id, 'set', current);

function setMaxResource(state, unit, key, max, current = max) {
  const pool = getPool(state, unit.id, key);
  assert.equal(pool.contributors.length, 1);
  pool.contributors[0].maxBase = max;
  refreshPoolMax(state, pool.id);
  setResource(state, unit, key, current);
}

const guaranteeHit = {
  id: 'guarantee', hook: 'before_check', filter: "event.actorId == self.id && event.actionType == 'attack'",
  program: [{ op: 'mutate_event', patch: { forceOutcome: 'crit' } }],
};

test('char_info 数量与重复卡只产生一组标准化诊断，不合并战斗实例', () => {
  const grunt = { name:'卫兵', hp:100, 技能:[{名称:'突刺', 效果:'刺中后引发特殊效果'}], 装备:{弩:{类型:'武器',位置:'主手',标签:['弩','攻击: 10']}} };
  const player = { 主角:{name:'玩家', hp:500} };
  for (const charInfo of [[{...grunt, 数量:3}], [grunt, structuredClone(grunt), structuredClone(grunt)]]) {
    const { roster, state, warnings } = hydrateFromSources({mvu:player, charInfo}, {throwOnValidation:true});
    const [[hero], [first, ...copies]] = instanceGroups(Object.fromEntries(roster.map(unit => [unit.id, unit])));
    assert.ok(hero);
    assert.equal(copies.length, 2);
    assert.equal(new Set([first, ...copies].map(id => state.units[id].mainHand)).size, 3);
    assert.equal(warnings.filter(w => w.scope === 'effect').length, 1);
    const mappings = duplicateMappings(roster, state);
    const weapon = id => state.items[state.units[id].mainHand].templateId;
    const path = `/equipment/${weapon(first)}/rules`;
    const rule = { id:'probe', hook:'before_action', filter:`event.actorId == '${first}' && event.weaponTemplateId == '${weapon(first)}'`, program:[] };
    const ops = duplicateOperations({ op:'replace', path, value:[rule] }, mappings);
    assert.deepEqual(ops.map(op => [op.path, op.value[0].filter]), copies.map(id => [
      `/equipment/${weapon(id)}/rules`, `event.actorId == '${id}' && event.weaponTemplateId == '${weapon(id)}'`,
    ]));
  }
  const variant = {...grunt, hp:200};
  const { roster } = hydrateFromSources({mvu:player, charInfo:[grunt, variant]}, {throwOnValidation:true});
  assert.equal(new Set(roster.filter(unit => unit.source === 'char_info').map(unit => unit.archetypeId)).size, 2);
});

test('battle_init 下 char_info 数量>=3 与同格同源多行均展开为独立参战单位，不生成 unit.cluster 且拒绝 |集群= 描述符', () => {
  const player = { 主角: { name: '玩家', hp: 500 } };
  const squad = hydrateFromSources({
    mvu: player,
    charInfo: [{ name: '卫兵', hp: 120, 体长: '1.7m', 数量: 4, 技能: [{ 名称: '突刺', 效果: '刺中后引发特殊效果' }] }],
    battleInit: 'battle|1|b_multi|多单位独立参战|flat\nunit|p1|blue|mvu:主角|玩家|1,1\nunit|w1|red|char_info|卫兵|6,2',
  }, { throwOnValidation: true });
  const guards = ['w1', 'w1-2', 'w1-3', 'w1-4'].map(id => squad.state.units[id]);
  assert.equal(guards.every(Boolean), true, '数量=4 应展开为 w1..w1-4 四个独立单位');
  assert.equal(guards.every(u => u.cluster === undefined && u.maxHp === 120 && u.hp === 120), true);
  assert.equal(squad.warnings.filter(w => w.scope === 'effect').length, 1, '同源展开实例仅产出 1 组原型标准化诊断');

  const sameCell = hydrateFromSources({
    mvu: player,
    charInfo: [{ name: '小妖', hp: 60, 体长: '0.8m' }],
    battleInit: [
      'battle|1|b_same_cell|同格多单位|flat',
      'unit|p1|blue|mvu:主角|玩家|1,1',
      'unit|g1|red|char_info|小妖|5,2',
      'unit|g2|red|char_info|小妖|5,2',
      'unit|g3|red|char_info|小妖|5,2',
    ].join('\n'),
  }, { throwOnValidation: true });
  const imps = ['g1', 'g2', 'g3'].map(id => sameCell.state.units[id]);
  assert.equal(imps.every(u => u && u.x === 5 && u.y === 2 && u.cluster === undefined), true, '同格容量允许时 3 名同源小体型单位独立同格站位且不合并为集群');

  assert.throws(() => parseBattleInit('battle|1|b_err1|测试|flat\nunit|e1|red|char_info|灰狼|4,2|集群=6'), /不支持的参战参数|集群/);
  assert.throws(() => parseBattleInit('battle|1|b_err2|测试|flat\nunit|e1|red|char_info|亡灵师|4,2\nsummon|s1|e1|char_info|骷髅|集群=6'), /不支持的召唤字段|集群/);
  const linked = parseBattleInit('battle|1|b_sum|测试|flat\nunit|e1|red|char_info|亡灵师|4,2\nsummon|s1|e1|char_info|骷髅|模式=集群|上限=4');
  assert.equal(linked.summons[0].turnMode, 'linked_group', 'summon| 的 模式=集群 随动语义保持不变');
});

test('面积标签解析角度、环形和敌友，范围伤害允许友伤', () => {
  const damage = {count:1,sides:4,type:'physical',bonus:10};
  const {state}=hydrateFromSources({
    mvu:{主角:{...mvu.主角,技能:{
      扇击:{标签:['[范围: 中程(4)+扇(敌方)] [有效距离: 中程(4)] [角度:120°]'],rules:[{
        id:'fan-damage', hook:'active', program:[{op:'for_each', select:{from:'units',
          area:{shape:'fan',origin:'self',radius:4,angle:120}, where:'candidate.alive && candidate.id != self.id'},
          body:[damageOp('true',10)]}],
      }]},
      环击:{标签:['范围:近程(2)+环(所有)','有效距离:近程(2)'],damage},
      横扫:{标签:['范围:近程(2)+线(敌方)','有效距离:0'],damage},
      敌方圆击:{标签:['范围:近程(2)+圆(敌方)','有效距离:2','威力:50','伤害:物理'],rules:[
        {id:'no-attack-check',hook:'before_check',filter:"event.checkKind == 'attack' && event.skillId == skill.id",program:[{op:'mutate_event',patch:{forceOutcome:'miss'}}]},
        {id:'effect-save',hook:'after_hit',filter:'event.skillId == skill.id',program:[{op:'check',kind:'save',stat:'con',dc:12}]},
      ]},
      无差别:{shape:'circle',radius:2,range:2,damage},
      治疗:{标签:['单体','核心功能:治疗','有效距离:2'],heal:{count:1,sides:4}},
      环境:{标签:['范围:近程(2)+圆(环境)','有效距离:2'],damage},
    }}},
    charInfo:[{name:'木偶',hp:500},{name:'友军',hp:500}],
    battleInit:{terrain:'flat',units:[{id:'p',source:'mvu:主角',team:'blue',x:1,y:1},{id:'e',source:'char_info:木偶',team:'red',x:3,y:1},{id:'f',source:'char_info:友军',team:'blue',x:2,y:1}]},
  },{throwOnValidation:true});
  state.turn = state.order.indexOf('p');
  const actor = state.units.p;
  actor.ap = 2;
  actor.used = {attack:0,action:0};
  actor.facing = [1,0];
  const [fan, ring, line, enemyArea, defaultArea, heal, ground] = actor.skills;
  assert.deepEqual([state.skills[fan].shape,state.skills[fan].radius,state.skills[fan].angle], ['fan',4,120]);
  const aim = (skillId,x,y) => preview(state,{type:'skill',skillId,x,y});
  const fanPlan = aim(fan,3,1);
  assert.ok(fanPlan.ok && fanPlan.cells.length > 1);
  assert.ok(fanPlan.targets.some(target => target.id === 'e'));
  state.units.e.x = state.units.p.x;
  state.units.e.y = state.units.p.y;
  const closeFan = aim(fan,2,1);
  assert.ok(closeFan.ok, 'directed area skills remain aimable beside a same-cell enemy');
  assert.ok(closeFan.targets.some(target => target.id === 'e'), 'fan includes a hostile unit sharing the caster cell');
  state.units.e.x = 3;
  state.units.e.y = 1;
  const ringPlan = aim(ring,3,1);
  assert.ok(ringPlan.ok && ringPlan.cells.some(cell => cell.x === 2 && cell.y === 1));
  assert.ok(!ringPlan.cells.some(cell => cell.x === 3 && cell.y === 1));
  assert.ok(!ringPlan.targets.some(target => target.id === 'e'));
  assert.equal(state.skills[line].width, 0.5);
  assert.ok(aim(line,1,1).targets.some(target => target.id === 'e'));
  assert.deepEqual(aim(ring,2,1).targets.map(target => target.id), ['e','p']);
  for (const [skillId, targetIds] of [[enemyArea, ['e']], [defaultArea, ['f','e','p']]]) {
    const { targets } = aim(skillId,2,1);
    assert.deepEqual(targets.map(target => target.id), targetIds);
    assert.ok(targets.every(target => target.hitChance === 1 && target.expectedD20 === null));
    const native = structuredClone(state);
    applyAction(native,{type:'skill',skillId,x:2,y:1});
    const logs = native.logs.slice(state.logs.length);
    assert.ok(!logs.some(log => log.type === 'roll'));
    assert.deepEqual(logs.filter(log => log.type === 'hit_result').map(log => log.detail.targetId), targetIds);
    assert.deepEqual(logs.filter(log => log.type === 'damage').map(log => log.detail.targetId), targetIds);
    assert.deepEqual(logs.filter(log => log.type === 'save').map(log => log.detail.targetId), skillId === enemyArea ? ['e'] : []);
  }
  assert.ok(aim(heal,2,1).ok);
  assert.equal(aim(heal,3,1).ok, false);
  assert.deepEqual(aim(ground,3,1).targets, []);
  setMaxResource(state, state.units.f, 'hp', 100);
  setMaxResource(state, state.units.e, 'hp', 100);
  const { hp: allyHp } = state.units.f;
  const { hp: enemyHp } = state.units.e;
  validateState(state);
  applyAction(state,{type:'skill',skillId:fan,x:3,y:1});
  assert.equal(state.units.f.hp, allyHp - 10);
  assert.equal(state.units.e.hp, enemyHp - 10);
});

test('远程标签与弹药容器贯通 MVU 主角与 char_info', () => {
  const input = {
    mvu: { 主角: { ...mvu.主角, 装备: mvu.主角.装备, 背包:{箭筒:{类型:'弹药容器',标签:['弹药:20'],位置:'饰品'}} } },
    charInfo: `<char_info>
姓名: 发条木偶
生命层级: 第一层级
等级: 1
体长: 1.75
属性:
  力量: 1 + 0 + 0 = 1
  敏捷: 1 + 0 + 0 = 1
  体质: 6 + 0 + 0 = 6
  智力: 1 + 0 + 0 = 1
  精神: 1 + 0 + 0 = 1
资源:
  HP: 610
  MP: 100
  SP: 100
技能: []
装备:
  - 名称: 木弩臂
    类型: 武器
    标签:
      - 弩
      - "弹药: 5"
      - 主手
      - "攻击: 10"
      - "有效距离: 中程(5)"
    位置: 主手
  - 名称: 木矢筒
    类型: 弹药容器
    标签:
      - "弹药: 20"
    位置: 饰品
道具: []
</char_info>`,
    battleInit:'<battle_init>\nbattle|1|ammo-test|弹药测试|flat|123\nunit|p|blue|mvu:主角|主角|1,1\nunit|e|red|char_info|发条木偶|4,1\n</battle_init>'
  };
  const {state, sourceMap}=hydrateFromSources(input,{throwOnValidation:true});
  for (const [id, range, hp, stats] of [['p',4,628,[6,6,6,5,5]],['e',5,610,[1,1,6,1,1]]]) {
    const unit = state.units[id], item = state.items[unit.mainHand], template = state.equipment[item.templateId];
    assert.equal(template.weaponClass, 'ranged');
    assert.equal(template.weaponType, id === 'p' ? '弓' : '弩');
    const ammoRules = template.rules.filter(rule => rule.hook === 'before_action' &&
      rule.program.some(op => op.op === 'resource' && op.pool === 'ammo' && op.mode === 'sub' && op.local));
    assert.equal(ammoRules.length, 1);
    assert.equal(template.range, range);
    assert.deepEqual([unit.hp, unit.maxHp, unit.mp, unit.sp, unit.tier], [hp, hp, ...(id === 'p' ? [500,600,1] : [100,100,1])]);
    assert.equal(template.name, id === 'p' ? '冰霜之弓' : '木弩臂');
    assert.deepEqual(unit.skills, []);
    assert.deepEqual(Object.values(unit.stats), stats);
    assert.equal(getPool(state, item.id, 'ammo', 'item').current, id === 'p' ? 20 : 25);
  }
  assert.notEqual(state.units.p.mainHand,state.units.e.mainHand);
  state.turn = state.order.indexOf('p');
  const actor = state.units.p, item = state.items[actor.mainHand];
  state.equipment[item.templateId].attack = 1;
  actor.ap = 2;
  actor.used = {attack:0, action:0};
  const attack = {type:'attack', x:4, y:1};
  const shot = preview(state, attack);
  assert.ok(shot.ok, shot.error);
  assert.equal(shot.ammo, 20);
  applyAction(state, attack);
  const ammo = getPool(state, item.id, 'ammo', 'item');
  assert.equal(getPool(state, item.id, 'ammo', 'item').current, 19);
  for (let i = 0; i < 2; i++) {
    actor.ap = 2;
    actor.used = {attack:0, action:0};
    applyAction(state, attack);
  }
  assert.equal(getPool(state, item.id, 'ammo', 'item').current, 17);
  assert.deepEqual(battleReportToMvuPatch(state, sourceMap).filter(op => op.path.includes('/背包/')), [
    { op: 'replace', path: '/stat_data/主角/背包/箭筒/标签/0', value: '弹药:17/20' },
  ]);
  updatePoolCurrent(state, ammo.id, 'set', 1);
  actor.ap = 2;
  actor.used = {attack:0, action:0};
  applyAction(state, attack);
  assert.equal(getPool(state, item.id, 'ammo', 'item').current, 0);
  actor.ap = 2;
  actor.used = {attack:0, action:0};
  assert.equal(preview(state, attack).error, '弹药已耗尽');
  assert.equal(preview(state, {type:'reload'}).ok, false);
  assert.deepEqual(input.mvu.主角.背包.箭筒.标签,['弹药:20']);
});

test('主武器弹药池按互斥切片写回武器、装备饰品与背包', () => {
  const input = { mvu: { 主角: { ...mvu.主角,
    装备: {
      冰霜之弓: { 类型:'武器', 标签:['弓','双手','弹药: 5'] },
      '饰品/甲~': { 名称:'展示用箭筒名', 类型:'饰品', 位置:'饰品', 标签:['[弹药：4／4]'] },
    },
    背包: {
      箭筒乙: { 类型:'弹药容器', 数量:1, 当前弹药:3, 标签:['弹药: 3'] },
      空槽: { 类型:'弹药容器', 数量:0, 标签:['弹药: 15'] },
      备用弩: { 类型:'武器', 数量:1, 标签:['弩','弹药: 7'] },
    },
  } } };
  const original = structuredClone(input);
  const { state, sourceMap } = hydrateFromSources(input, { throwOnValidation:true });
  const unit = Object.values(state.units)[0];
  const pool = getPool(state, unit.mainHand, 'ammo', 'item');
  assert.deepEqual([pool.current, pool.max, pool.reloadable], [12, 12, false]);
  assert.equal(getPool(state, unit.bagWeapons[0], 'ammo', 'item').current, 7);
  const ammoOps = () => battleReportToMvuPatch(state, sourceMap).filter(op => /\/(装备|背包)\//u.test(op.path));
  assert.deepEqual(ammoOps(), []);
  updatePoolCurrent(state, pool.id, 'set', 10);
  assert.deepEqual(ammoOps(), [{ op:'replace', path:'/stat_data/主角/背包/箭筒乙/当前弹药', value:1 }]);
  updatePoolCurrent(state, pool.id, 'set', 7);
  assert.deepEqual(ammoOps(), [
    { op:'replace', path:'/stat_data/主角/装备/饰品~1甲~0/标签/0', value:'[弹药：2／4]' },
    { op:'replace', path:'/stat_data/主角/背包/箭筒乙/当前弹药', value:0 },
  ]);
  updatePoolCurrent(state, pool.id, 'set', 2);
  assert.deepEqual(ammoOps(), [
    { op:'replace', path:'/stat_data/主角/装备/冰霜之弓/标签/2', value:'弹药: 2/5' },
    { op:'replace', path:'/stat_data/主角/装备/饰品~1甲~0/标签/0', value:'[弹药：0／4]' },
    { op:'replace', path:'/stat_data/主角/背包/箭筒乙/当前弹药', value:0 },
  ]);
  assert.deepEqual(input, original);
});

test('无自带弹药的弓从装备饰品弹药切片水合并可再次水合写回结果', () => {
  const input = { mvu: { 主角: { ...mvu.主角,
    装备: { ...mvu.主角.装备, 箭筒:{ 类型:'饰品', 标签:['弹药: 20'] } },
  } } };
  const { state, sourceMap } = hydrateFromSources(input, { throwOnValidation:true });
  const unit = Object.values(state.units)[0];
  const pool = getPool(state, unit.mainHand, 'ammo', 'item');
  updatePoolCurrent(state, pool.id, 'sub', 3);
  const patch = battleReportToMvuPatch(state, sourceMap).filter(op => op.path.includes('/装备/'));
  assert.deepEqual(patch, [{ op:'replace', path:'/stat_data/主角/装备/箭筒/标签/0', value:'弹药: 17/20' }]);
  input.mvu.主角.装备.箭筒.标签[0] = patch[0].value;
  const next = hydrateFromSources(input, { throwOnValidation:true }).state;
  const nextPool = getPool(next, next.units[unit.id].mainHand, 'ammo', 'item');
  assert.deepEqual([nextPool.current, nextPool.max], [17, 20]);
});

test('远程贴身射击字段与标签透传，转换单位不再携带弹反空壳', () => {
  for (const [tags, fields, expected] of [
    [['火枪'], { closeQuarters:true }, true],
    [['火枪','[近战射击]'], {}, true],
    [['火枪','贴身射击'], {}, true],
    [['火枪'], {}, undefined],
  ]) {
    const { state } = hydrateFromSources({ mvu:{ 主角:{ ...mvu.主角,
      装备:{ 火枪:{ 类型:'武器', 标签:tags, ...fields } },
    } } }, { throwOnValidation:true });
    const unit = Object.values(state.units)[0];
    assert.equal(state.equipment[state.items[unit.mainHand].templateId].closeQuarters, expected);
    assert.equal(Object.hasOwn(unit, 'parryQuota'), false);
    assert.equal(Object.hasOwn(unit, 'parryRefunded'), false);
  }
});

test('箭袋命中附伤只强化指定子类，不等同远程或有弹药', () => {
  for (const subtype of ['弓','弩','火枪','投掷武器']) {
    const {state} = hydrateFromSources({mvu:{主角:{...mvu.主角,装备:{
      冰霜之弓:{类型:'武器',标签:[subtype,'双手','攻击: 185','有效距离: 中程(5)'],accuracy:30},
      箭筒:{类型:'弹药容器',位置:'饰品',标签:['弹药: 20']}
    }}},charInfo:{name:'木偶',hp:10000},battleInit:'battle|1|q|箭袋|flat|123\nunit|p|blue|mvu:主角|主角|1,1\nunit|e|red|char_info|木偶|4,1'}, {throwOnValidation:true});
    state.turn = state.order.indexOf('p');
    Object.assign(state.units.p,{ap:2,used:{attack:0,action:0}});
    state.rng = 123456789;
    const bow = Object.entries(state.equipment).find(([, item]) => item.weaponType === '弓')?.[0] ?? 'other-bow';
    const quiver = Object.values(state.equipment).find(item => item.name === '箭筒');
    quiver.rules.push({ id:'quiver-bonus', hook:'after_hit',
      filter:`event.actorId == self.id && event.actionType == 'attack' && event.weaponTemplateId == '${bow}'`,
      program:[damageOp('true',8)] });
    const plain = structuredClone(state);
    Object.values(plain.equipment).find(t => t.name === '箭筒').rules = [];
    validateState(state);
    for (const s of [state, plain]) applyAction(s,{type:'attack',x:4,y:1});
    assert.ok(plain.units.e.hp < 10000, JSON.stringify(plain.logs.slice(-4)));
    assert.equal(plain.units.e.hp-state.units.e.hp, subtype === '弓' ? 8 : 0, subtype);
  }
});

test('主角背包消耗品扣库存、未知用途进入标准化，装备优先双手', () => {
  const bag = {手榴弹:{类型:'消耗品',数量:3,标签:['攻击：100'],效果:{物理伤害:'造成100伤害'}},小红瓶:{类型:'消耗品',数量:1},藏刀:{类型:'武器',标签:['主手']}};
  const input={mvu:{主角:{...mvu.主角,装备:{刀:{类型:'武器',标签:['主手']},匕首:{类型:'武器',标签:['副手']},战杖:{类型:'武器',标签:['双手']}},背包:bag}},charInfo:{name:'木偶',hp:500,背包:bag},battleInit:{units:[{id:'p',source:'mvu:主角',name:'主角',team:'blue',x:1,y:1},{id:'e',source:'char_info',name:'木偶',team:'red',x:2,y:1}]}};
  const {state,warnings}=hydrateFromSources(input,{throwOnValidation:true});
  const {p,e}=state.units;assert.equal(state.equipment[state.items[p.mainHand].templateId].name,'战杖');assert.equal(p.offHand,null);
  assert.equal(e.inventory,undefined);assert.equal(e.bagWeapons,undefined);
  const [bagKnife]=p.bagWeapons;assert.equal(state.equipment[state.items[bagKnife].templateId].name,'藏刀');
  const swapped=structuredClone(state), wielder=swapped.units.p;
  swapped.turn=swapped.order.indexOf('p');wielder.ap=2;wielder.used={attack:0,action:0};
  const draw={type:'switch_weapon',itemId:bagKnife};assert.equal(preview(swapped,draw).ap,1);
  applyAction(swapped,draw);assert.equal(wielder.mainHand,bagKnife);assert.deepEqual(wielder.bagWeapons,[p.mainHand]);
  assert.deepEqual(wielder.used,{attack:0,action:1});assert.equal(preview(swapped,{...draw,itemId:p.mainHand}).ok,false);validateState(swapped);
  const [bomb,potion]=Object.keys(p.inventory);assert.equal(p.inventory[bomb],3);assert.deepEqual(p.skills,[]);
  assert.ok(warnings.some(w=>w.unitId==='p' && w.originPath===`/skills/${potion}` && w.message.includes('小红瓶')));
  assert.match(resolveSlotContent({id:'roster'},{state,onlyUnitIds:['p']}),/小红瓶/);
  assert.deepEqual(state.skills[bomb].rules.map(rule=>rule.program),[[damageOp('physical',100)]]);
  state.turn=state.order.indexOf('p');p.ap=2;p.used={attack:0,action:0};
  const use={type:'skill',skillId:bomb,x:e.x,y:e.y};assert.equal(preview(state,{...use,skillId:potion}).ok,false);
  assert.equal(preview(state,{...use,x:p.x,y:p.y}).ok,false);assert.equal(p.inventory[bomb],3);
  const before = e.hp;
  const logs = applyAction(state,use);
  assert.equal(e.hp,before-100);assert.equal(bag.手榴弹.数量,3);
  assert.deepEqual(p.used,{attack:0,action:1});validateState(state);
  assert.equal(p.inventory[bomb],2,'VM cast must consume one backpack item');
  assert.ok(logs.some(log=>log.text.includes('手榴弹（数量 3 → 2）')));
});

test('只有副手标记的小刀能追击；切刀主攻后主手弓不追击也不扣 SP', () => {
  const followups = [];
  for (const [dist, swap] of [[1,false],[4,false],[1,true]]) {
    const {state}=hydrateFromSources({mvu:{主角:{...mvu.主角,装备:{弓:{类型:'武器',标签:['弓'],位置:'主手',rules:[guaranteeHit]},小刀:{类型:'武器',位置:'副手',rules:[guaranteeHit]}}}},charInfo:{name:'木偶',hp:99999},battleInit:{terrainMode:'flat',units:[{id:'p',source:'mvu:主角',name:'主角',team:'blue',x:1,y:1},{id:'e',source:'char_info',name:'木偶',team:'red',x:1+dist,y:1}]}},{throwOnValidation:true});
    const {p,e}=state.units;state.turn=state.order.indexOf('p');p.used={attack:0,action:0};p.ap=2;const sp=p.sp, hp=e.hp;
    validateState(state);
    assert.equal(state.equipment[state.items[p.offHand].templateId].name,'小刀');
    assert.equal(p.stance,'dual_wield');
    const { mainHand, offHand } = p;
    if (swap) {
      applyAction(state, { type:'switch_weapon', itemId:offHand });
      assert.deepEqual([p.mainHand, p.offHand, p.stance], [offHand, mainHand, 'dual_wield']);
      assert.equal(preview(state, { type:'attack', x:e.x, y:e.y }).targets[0].weaponId, offHand);
    }
    const attack={type:'attack',x:e.x,y:e.y,intent:'core'};
    const offTemplate=state.equipment[state.items[p.offHand].templateId];
    state.statusTemplates.root = { id: 'root', name: '定身', mods: [{ locks: ['move', 'teleport'] }] };
    if (!swap) offTemplate.rules.push({ id: 'probe_followup', hook: 'after_hit',
      filter: "event.weaponTemplateId == item.templateId && event.intent == 'normal'",
      program: [{ op: 'apply_status', target: 'target', statusId: 'root', turns: 1 }] });
    const base=preview(state,attack).targets[0].protocolInitial;
    offTemplate.attack=(offTemplate.attack ?? 0)+100;
    assert.equal(preview(state,attack).targets[0].protocolInitial-base,dist===4 ? 0 : 50);
    const logs=applyAction(state,attack);
    assert.ok(e.hp<hp);
    followups.push([dist,logs.find(l=>l.type==='followup')?.detail.weaponId,sp-p.sp]);
    assert.equal(followups.at(-1)[1], dist === 4 || swap ? undefined : offHand);
    assert.equal(Boolean(e.statuses.root), dist === 1 && !swap, '副手命中携带自身的 normal，而不是主击声明的 core');
  }
  assert.deepEqual(followups.map(([dist, id, sp]) => [dist, Boolean(id), sp]), [[1,true,10],[4,false,0],[1,false,0]]);
});

test('MVU 和 char_info 可用装备标签声明初始主副手；剧情位置优先', () => {
  const equipment = (main, off, position) => ({
    黑灵: { 类型:'武器', 标签:off }, 风律弓: { 类型:'武器', 标签:main, 位置:position },
  });
  const input = { mvu:{主角:{...mvu.主角, 装备:equipment(['弓','位置：主手'], ['副手'], '')}},
    charInfo:{name:'怪物', 装备:equipment('[弓][主手]', '[匕首][位置: 副手]')},
    battleInit:{units:[{id:'p',source:'mvu:主角',name:'主角',team:'blue',x:1,y:1},{id:'e',source:'char_info',name:'怪物',team:'red',x:4,y:4}]}};
  function hands() {
    const { state } = hydrateFromSources(input, {throwOnValidation:true});
    const name = id => state.equipment[state.items[id]?.templateId]?.name;
    return Object.values(state.units).map(u => [name(u.mainHand), name(u.offHand), u.stance]);
  }
  assert.deepEqual(hands(), Array(2).fill(['风律弓','黑灵','dual_wield']));
  input.mvu.主角.装备.风律弓.位置 = '副手'; input.mvu.主角.装备.黑灵.位置 = '主手';
  assert.deepEqual(hands()[0], ['黑灵','风律弓','dual_wield']);
});

test('装备标签 [双手] 和 [盾牌] 决定持用槽位，不依赖装备名称', () => {
  const {state} = hydrateFromSources({mvu:{主角:{...mvu.主角,装备:{短刀:{类型:'武器'},长柄兵器:{类型:'武器',标签:'[双手]'}}}},
    charInfo:{name:'卫兵',装备:{短刀:{类型:'武器'},铁壁:{类型:'防具',标签:['[盾牌]']}}},
    battleInit:{units:[{id:'p',source:'mvu:主角',name:'主角',team:'blue',x:1,y:1},{id:'e',source:'char_info',name:'卫兵',team:'red',x:4,y:4}]}}, {throwOnValidation:true});
  const template = id => state.equipment[state.items[id].templateId];
  assert.equal(template(state.units.p.mainHand).name,'长柄兵器');
  assert.equal(template(state.units.p.mainHand).twoHanded,true);
  assert.equal(template(state.units.e.shield).name,'铁壁');
  assert.equal(state.units.e.stance,'sword_shield');
});

test('MVU 空位置的风律弓与黑灵可换主手，不自动双持', () => {
  const equipment = {
    风律弓:{类型:'武器',标签:['弓','攻击力：100','自进化'],效果:{精准:'远程攻击必命中或命中结果升一阶'},位置:''},
    猎人帽:{类型:'防具',标签:['头饰','防具：135'],位置:''},
    风行者套装:{类型:'防具',标签:['轻甲','防御：140'],位置:''},
    疾风之靴:{类型:'防具',标签:['靴子','防御(脚部): 160'],位置:''},
    黑灵:{类型:'武器',标签:['匕首','攻击：150','灵魂计数：0'],效果:{灵魂增幅:'每有1个灵魂，攻击力提高50%'},位置:''},
  };
  const {state, roster} = hydrateFromSources({mvu:{主角:{...mvu.主角,装备:equipment,技能:{}}},battleInit:{battleId:'switch', participants:[
    {name:'测试',faction:'blue',source:'mvu_protagonist',xyz:[2,2,0]}, {name:'木头人',faction:'red',source:'narrative_char_info',xyz:[7,7,0]}]}});
  const actor = Object.values(state.units).find(u=>u.team==='blue');
  const template = id=>state.equipment[state.items[id].templateId];
  assert.equal(Object.keys(state.units).length,2);
  assert.deepEqual(actor.stats,{str:6,agi:6,con:6,int:5,spi:5});
  assert.deepEqual([actor.hp,actor.maxHp,actor.mp,actor.sp,actor.tier,roster.find(r=>r.id===actor.id).level],[628,628,500,600,1,1]);
  assert.deepEqual(actor.skills,[]);
  const bow=actor.mainHand, knife=actor.gear.find(id=>template(id).name==='黑灵');
  assert.equal(template(bow).name,'风律弓');assert.equal(template(bow).attack,100);assert.equal(template(knife).attack,150);
  assert.deepEqual(actor.gear.map(id=>template(id).name),['猎人帽','风行者套装','疾风之靴','黑灵']);
  assert.equal(actor.offHand,null); assert.deepEqual(switchableWeapons(state,actor),[knife]);
  state.turn=state.order.indexOf(actor.id);actor.ap=2;actor.used={action:0,attack:0};
  const swap={type:'switch_weapon',itemId:knife};assert.ok(preview(state,swap).ok);
  applyAction(state,swap);assert.equal(actor.mainHand,knife);assert.equal(actor.weapon,knife);assert.equal(actor.offHand,null);
  assert.deepEqual(actor.used,{attack:0,action:0});assert.equal(actor.ap,2);assert.deepEqual(switchableWeapons(state,actor),[bow]);
  actor.used.action=1;actor.ap=1;assert.equal(preview(state,{...swap,itemId:bow}).ok,true);validateState(state);
});

test('酒馆 battle_init participant source 映射中文 MVU 主角并保留装备', () => {
  const result = hydrateFromSources({ mvu, battleInit: {
    battleId: 'test',
    participants: [
      { name: '瑞吉', faction: 'blue', source: 'mvu_protagonist', xyz: [2, 2, 0] },
      { name: '木头人', faction: 'red', source: 'narrative_char_info', xyz: [7, 7, 2] },
    ],
  } });
  const protagonist = Object.values(result.state.units).find(unit => unit.team === 'blue');
  assert.deepEqual(protagonist.stats, { str: 6, agi: 6, con: 6, int: 5, spi: 5 });
  assert.deepEqual([protagonist.hp, protagonist.maxHp, protagonist.mp, protagonist.maxMp, protagonist.sp, protagonist.maxSp], [628, 628, 500, 500, 600, 600]);
  assert.ok(protagonist.mainHand);
  const protagonistProfile = result.roster.find(item => item.team === 'blue');
  assert.equal(protagonistProfile.sourcePath.join('.'), '主角');
  assert.equal(protagonistProfile.sourceKind, 'MVU');
  assert.deepEqual(protagonistProfile.fieldSources, { numeric: 'MVU', equipment: 'MVU', placement: 'battle_init', faction: 'battle_init', name: 'battle_init' });
  assert.deepEqual([protagonist.x, protagonist.y], [2, 2]);
});

test('酒馆重复 participant source 只生成一个单位', () => {
  const result = hydrateFromSources({ mvu, battleInit: {
    participants: [
      { name: '瑞吉', faction: 'blue', source: 'mvu_protagonist', xyz: [2, 2, 0] },
      { name: '瑞吉', faction: 'blue', source: 'mvu_protagonist', xyz: [2, 2, 0] },
    ],
  } });
  assert.equal(Object.values(result.state.units).length, 1);
});

test('battle_init units 提供站位与战术快照，MVU 仍覆盖主角数值', () => {
  const result = hydrateFromSources({ mvu, battleInit: {
    units: [
      { id: 'unit_1', name: '瑞吉', team: 'blue', x: 2, y: 2, mainHand: 'bow_snapshot' },
      { id: 'unit_2', name: '木头人', team: 'red', x: 7, y: 7 },
    ],
    equipment: { bow_snapshot: { name: '快照弓', kind: 'weapon', weaponClass: 'ranged', rangeType: 'ranged', range: 6, attack: 10 } },
  } });
  const protagonist = Object.values(result.state.units).find(unit => unit.team === 'blue');
  assert.deepEqual([protagonist.x, protagonist.y], [2, 2]);
  assert.deepEqual(protagonist.stats, { str: 6, agi: 6, con: 6, int: 5, spi: 5 });
  assert.equal(protagonist.maxHp, 628);
  assert.ok(protagonist.mainHand);
});

test('battle 描述符解析精确 MVU 路径、terrain 与 seed', () => {
  const descriptor = `<battle_init>\nbattle|1|chapter-7|雾晶港演武场|terrain|123\nunit|p1|blue|mvu:主角|瑞吉|2,2\nunit|a1|blue|mvu:关系列表/队友A|队友A|3,2\nunit|e1|red|char_info|木头人|7,7\n</battle_init>`;
  const parsed = parseBattleInit(descriptor);
  assert.equal(parsed.terrainMode, 'terrain');
  assert.deepEqual(parsed.units[1], { id: 'a1', team: 'blue', source: 'mvu:关系列表/队友A', name: '队友A', x: 3, y: 2 });
  const result = hydrateFromSources({ mvu: { 主角: mvu.主角, 关系列表: { 队友A: { ...mvu.主角, 属性: { 力量: 3, 敏捷: 5, 体质: 3, 智力: 2, 精神: 2 } } } }, battleInit: descriptor, charInfo: { name: '木头人', 属性: mvu.主角.属性 } }, { seed: 456, throwOnValidation: true });
  assert.equal(result.seed, 456);
  assert.equal(result.state.scenarioId, 'chapter-7');
  assert.equal(result.state.units.p1.stats.str, 6);
  assert.equal(result.state.units.a1.stats.agi, 5);
  assert.equal(result.state.units.e1.team, 'red');
  assert.equal(result.state.logs.filter(log => log.type === 'initiative').length, 1);
  assert.equal(result.state.units[result.state.order[result.state.turn]].ap, 2);
  assert.notEqual(result.state.rng, result.seed);
  assert.ok(result.state.grid.flat().some(cell => cell.kind === 'slope'));
  assert.ok(result.state.grid.flat().some(cell => cell.z === 2));
  const restarted = hydrateFromSources({ battleInit: descriptor }, { seed: result.seed });
  assert.deepEqual(restarted.state.grid, result.state.grid);
  assert.ok(hydrateFromSources({ battleInit: descriptor.replace('|terrain|', '|flat|') }).state.grid.flat().every(cell => cell.kind === 'floor' && cell.z === 0));
});

test('explicit sources keep narrative names separate and never fall back to another MVU path', () => {
  const battleInit = `battle|1|exact|演武场|flat
unit|p1|blue|mvu:主角|同名|1,1
unit|a1|blue|mvu:不存在/队友A|队友A|2,2
unit|e1|red|char_info|同名|7,7
unit|e2|red|char_info|木偶|8,7`;
  const result = hydrateFromSources({ battleInit, protagonistName: '化名', mvu: {
    主角: mvu.主角,
    关系列表: { 队友A: { stats: { str: 9 } } },
  }, charInfo: [{ name: '同名', stats: { str: 4 } }, { name: '木偶', stats: { str: 5 } }] }, { throwOnValidation: true });
  assert.equal(result.state.units.p1.name, '同名');
  assert.equal(result.state.units.p1.stats.str, 6);
  assert.equal(result.state.units.a1.stats.str, 0);
  assert.equal(result.state.units.e1.stats.str, 4);
  assert.equal(result.state.units.e2.stats.str, 5);
  assert.ok(result.warnings.some(w => w.message.includes('mvu:不存在/队友A')));
});

test('battle_init 允许单位共用起点，拒绝超员与模糊 MVU 来源', () => {
  assert.throws(() => parseBattleInit('battle|1|x|场景|flat\nunit|p1|blue|mvu:主角|主角|1,1\nunit|e1|red|mvu|敌人|1,1'), /battle_init 描述符/);
  const header = 'battle|1|x|场景|flat';
  const units = Array.from({ length: 5 }, (_, index) => `unit|u${index}|blue|char_info|角色${index}|1,1`);
  assert.equal(parseBattleInit([header, ...units.slice(0, 4)].join('\n')).units.length, 4);
  assert.throws(() => parseBattleInit([header, ...units].join('\n')), /同格单位超过容量/);
  assert.throws(() => parseBattleInit('battle|1|x|场景|flat|4294967296'), /seed/);
});

test('legacy TT JSON imports grid rectangles, slopes and walls and falls back to MVU once', () => {
  const battle = {
    title: '雾晶港', mode: 'split', seed: 99,
    grid: { walls: [[6, 5], [-1, 5]], slopes: [[6, 7, 1]], elevation: [{ x1: 7, x2: 8, y1: 7, y2: 8, z: 2 }] },
    units: [
      { id: 'unit_1', name: '瑞吉', team: 'blue', x: 2, y: 2, stats: { str: 1 } },
      { id: 'unit_2', name: '同伴', team: 'blue', x: 3, y: 2, stats: { str: 2 } },
      { id: 'unit_3', name: '木头人', team: 'red', x: 7, y: 7, stats: { str: 3 } },
    ],
  };
  const battleInit = `<battle_init>\n\`\`\`json\n${JSON.stringify(battle)}\n\`\`\`\n</battle_init>`;
  assert.deepEqual(parseBattleInit(battleInit), battle);
  const input = { mvu, battleInit, protagonistName: '酒馆化名' };
  const { state, seed, warnings } = hydrateFromSources(input, { throwOnValidation: true });
  assert.equal(seed, 99);
  assert.deepEqual(hydrateFromSources(input, { seed }).state, state);
  assert.equal(state.mode, 'split');
  assert.equal(state.units.unit_1.name, '酒馆化名');
  assert.equal(state.units.unit_1.stats.str, 6);
  assert.equal(state.units.unit_2.name, '同伴');
  assert.equal(state.units.unit_2.stats.str, 2);
  assert.deepEqual(state.grid[5][6], { kind: 'wall', z: 0 });
  assert.deepEqual(state.grid[7][6], { kind: 'slope', z: 1 });
  assert.deepEqual(state.grid[8][8], { kind: 'floor', z: 2 });
  assert.ok(warnings.some(w => w.message.includes('grid.walls')));
});

test('Chinese slots, status durations and unsupported effect warnings', () => {
  const battleInit = 'battle|1|x|场景|flat\nunit|p1|blue|mvu:主角|主角|1,1\nunit|e1|red|char_info|敌人|7,7';
  const result = hydrateFromSources({ battleInit, charInfo: { name: '敌人' }, mvu: { 主角: {
    ...mvu.主角,
    状态效果: { root: { 层数: 1, 剩余时间: '3回合' }, 中毒: { 描述: '每回合受到能量伤害' }, 场地弹药补给: {} },
    装备: {
      匕首: { 类型: '武器', 位置: '主手' },
      木盾: { 类型: '防具', 位置: '副手' },
      皮甲: { 类型: '防具', 位置: '躯干', 标签: ['防御：6'], 效果: { 轻便: '描述文字' } },
    },
    技能: { 冰箭: { 效果: [{ kind: 'status', statusId: 'freeze' }, { kind: 'status', status: '冰冻' }, { kind: 'status', status: '不存在' }] } },
  } } }, { throwOnValidation: true });
  const { state, warnings } = result;
  const p = state.units.p1;
  assert.equal(p.offHand, null);
  assert.equal(state.equipment[state.items[p.mainHand].templateId].name, '匕首');
  assert.equal(state.equipment[state.items[p.shield].templateId].name, '木盾');
  assert.equal(state.equipment[state.items[p.gear[0]].templateId].defense, 6);
  assert.equal(state.equipment[state.items[p.gear[0]].templateId].armor, undefined);
  assert.deepEqual(state.skills[p.skills[0]].rules, []);
  const skillWarnings = warnings.filter(w => w.originPath === `/skills/${p.skills[0]}`);
  assert.ok(skillWarnings.some(w => /statusId.*freeze/.test(w.message)));
  assert.equal(p.statuses.poison, undefined);
  for (const label of ['场地弹药补给', '轻便', '不存在', '冰冻', '中毒：每回合受到能量伤害']) assert.ok(warnings.some(w => w.message.includes(label)));
  assert.equal(p.statuses.root, undefined);
  assert.ok(warnings.some(w => w.message.includes('状态待标准化：root') && w.message.includes('3回合')));
  assert.deepEqual(state.statusTemplates, {});
  assert.deepEqual(Object.values(state.equipment).map(item => item.name).sort(), ['匕首', '木盾', '皮甲']);
  assert.deepEqual(Object.keys(state.skills), p.skills);
});

const shooterYaml = `技能:
  - 名称: 制式轻矢点射
    品质: 普通
    类型: 主动
    消耗: 攻击: 20 SP
    标签: [敏捷][单体][有效距离: 中程(5)][伤害][威力: 50][伤害: 物理]
    效果: |
    描述: 艾瑟嘉德演武场最基础的机械靶偶动作模块，只会在固定间隔内朝前方校准发射木矢。`;
const hydrateDummy = charInfo => hydrateFromSources({ battle: { participants: [
  { id: 'e1', source: 'char_info', name: '靶偶', team: 'red' }, { id: 'p1', name: '玩家', team: 'blue', x: 2 },
] }, charInfo: typeof charInfo === 'string' ? `名称: 靶偶\n${charInfo}` : { 名称: '靶偶', ...charInfo } }, { throwOnValidation: true });

test('体长：显式单位、别名与外貌兜底均换算为米，再派生 size/MC', () => {
  for (const [fields, expected] of [
    [{体长:'1.75米'},[1.75,3,1]], [{体长:'约165厘米'},[1.65,3,1]], [{体长:'180cm'},[1.8,3,1]],
    [{身高:'大约 0.5 m（不计翼展）'},[.5,1,1]], [{BL:'～12m'},[12,5,2]],
    [{外貌特质:'高度约3.2米'},[3.2,4,1]], [{外貌:'身高168cm'},[1.68,3,1]],
    [{体长:'未知',描述:'四足，体长约 4.2 米。'},[4.2,4,1]], [{bl:1,外貌:'长约 6 米'},[1,2,1]],
  ]) {
    const {state,warnings}=hydrateDummy(fields), u=state.units.e1;
    assert.deepEqual([u.bodyLengthM,u.size,u.mc],expected); assert.deepEqual(warnings,[]);
  }
});
test('MVU 战术扩展体长优先，伙伴按关系键匹配，快照跟踪形态变化', async () => {
  const stat_data = {
    主角: { ...mvu.主角, bodyLengthM: 4.2 },
    关系列表: { 艾莉亚: { ...mvu.主角, 体长: '180cm' } },
    事件: { 战术扩展: { 体长: { 主角: 1.7, 伙伴: { 艾莉亚: 1.7 } } } },
  };
  const battleInit = `<battle_init>
battle|1|size-test|演武场|flat
unit|p1|blue|mvu:主角|瑞吉|2,2
unit|a1|blue|mvu:关系列表/艾莉亚|艾莉亚·化身|3,2
unit|e1|red|char_info|木偶|7,7
</battle_init>`;
  const charInfo = [{ name: '木偶', 体长: '2米', 属性: mvu.主角.属性 }];
  const read = () => hydrateFromSources({ mvu: { stat_data }, battleInit, charInfo }, { throwOnValidation: true });
  const snapshot = result => characterRecords({ mvuData: stat_data, battleInit: result.battleInit, charInfo }, result);
  const first = read();
  assert.deepEqual(['p1', 'a1', 'e1'].map(id => first.state.units[id].bodyLengthM), [1.7, 1.7, 2]);
  assert.equal(stat_data.主角.bodyLengthM, 4.2);
  assert.equal(stat_data.关系列表.艾莉亚.体长, '180cm');
  const firstSnapshot = await snapshot(first);
  stat_data.事件.战术扩展.体长.伙伴.艾莉亚 = 3.2;
  const changed = read();
  assert.equal(changed.state.units.a1.bodyLengthM, 3.2);
  assert.equal(changed.state.units.a1.size, 4);
  const changedSnapshot = await snapshot(changed);
  assert.notEqual(changedSnapshot.a1.hash, firstSnapshot.a1.hash);
  assert.equal(changedSnapshot.p1.hash, firstSnapshot.p1.hash);
  stat_data.事件.战术扩展.体长.伙伴.艾莉亚 = -1;
  assert.equal(read().state.units.a1.bodyLengthM, 1.8);
});

test('体长：非法值单独归属该单位；没有填写则静默默认，不把武器长度当身高', () => {
  for (const bad of ['未知','0米','-2m',null]) {
    const {state,warnings}=hydrateDummy({体长:bad}); assert.equal(state.units.e1.bodyLengthM,1.7);
    assert.equal(warnings.length,1); assert.equal(warnings[0].unitId,'e1'); assert.equal(warnings[0].source,'char_info'); assert.match(warnings[0].message,/体长.*1\.7/);
  }
  const {state,warnings}=hydrateDummy({描述:'携带一把2米重剑'}); assert.equal(state.units.e1.bodyLengthM,1.7);assert.deepEqual(warnings,[]);
});

test('G98/G99 empty YAML scalars and objects emit neither effects nor warnings', () => {
  for (const context of ['skill','equipment']) for (const value of ['|','>','|-','|+','>-','>+','|2','>2','  |  ','','{}',{},null,undefined]) {
    const warnings = [];
    assert.deepEqual(mapEffects([value], context, warnings), []);
    assert.deepEqual(warnings, [], `${context}: ${JSON.stringify(value)}`);
  }
});
test('G100 populated YAML blocks keep VM rules and diagnose unstandardized text', () => {
  const rule = { id:'straight-shot', hook:'active', program:[{op:'move',target:'target',mode:'push',distance:1}] };
  const vmLine = `平直射击: ${JSON.stringify(rule)}`;
  const warnings = [];
  assert.deepEqual(mapEffects(`| \n ${vmLine}`, 'skill', warnings), [rule]);
  for (const header of ['|','>-','|2']) {
    const {state, warnings: actual} = hydrateDummy(shooterYaml.replace('效果: |', `效果: ${header}\n      ${vmLine}`));
    assert.deepEqual(state.skills[state.units.e1.skills[0]].rules, [rule]);
    assert.deepEqual(actual, []);
  }
  assert.deepEqual(warnings, []);
  for (const narrative of ['knockback', '尚未定义的动作']) {
    const {state, warnings: actual} = hydrateDummy(shooterYaml.replace('效果: |', `效果: |\n      平直射击: ${narrative}`));
    const id = state.units.e1.skills[0];
    assert.deepEqual(state.skills[id].rules, []);
    assert.ok(actual.some(w => w.originPath === `/skills/${id}` && w.message.includes(narrative)));
  }
});
test('G101 ignores status placeholders and sends authored statuses to standardization', () => {
  const {state,warnings} = hydrateDummy({ 状态: ['|', '>-', {}, null, {id:'stun',modifiers:'|'}, {id:'bleed',modifiers:{badKey:2}}] });
  assert.deepEqual(state.units.e1.statuses, {});
  assert.equal(warnings.length, 2);
  assert.match(warnings[0].message, /状态待标准化：stun/);
  assert.match(warnings[1].message, /状态待标准化：bleed.*badKey/);
});
test('G102/G103 original YAML and rejected effects retain the referenced skill template', () => {
  const {state,warnings} = hydrateDummy(shooterYaml.replace('[伤害: 物理]',''));
  const [id] = state.units.e1.skills;
  assert.equal(hydrateDummy(shooterYaml).state.units.e1.skills[0], id);
  assert.deepEqual(warnings, []);
  const skill = state.skills[id];
  assert.deepEqual([skill.name,skill.rules,skill.power,skill.range,skill.target], ['制式轻矢点射',[],50,5,'enemy']);
  const rejected = hydrateDummy(shooterYaml.replace('效果: |','效果: 不认识的动作'));
  assert.deepEqual(rejected.state.skills[id], { ...skill, damage: { count: 1, sides: 4, stat: 'agi', type: 'physical' }, damageType:'physical', tags: ['physical'] });
  assert.ok(rejected.warnings.some(w => w.originPath === `/skills/${id}` && w.message.includes('不认识的动作')));
});

test('G124–G126/G129/G130 原文标签生成独立伤害节点，实际施放扣 SP', () => {
  for (const [label,type] of Object.entries({物理:'physical',能量:'energy',精神:'mental',真实:'true'})) {
    const {state,roster,warnings}=hydrateDummy(shooterYaml.replace('[伤害: 物理]',`[伤害: ${label}]`));
    const actor=state.units.e1, target=state.units.p1, id=actor.skills[0], s=state.skills[id];
    assert.deepEqual(warnings,[]);assert.equal(roster.find(u=>u.id==='e1').skillInfo[id].damageType,type);
    assert.deepEqual(s.rules.map(rule=>[rule.hook,rule.program]),[['active',[damageOp(type,'event.power')]]]);
    assert.equal(s.sp,20);assert.equal(s.slot,'attack');
    state.turn=state.order.indexOf(actor.id);actor.ap=2;actor.used={attack:0,action:0};actor.x=1;actor.y=1;target.x=2;target.y=1;
    setMaxResource(state,actor,'sp',40);
    const before=target.hp;
    const logs=applyAction(state,{type:'skill',skillId:id,x:2,y:1});
    assert.equal(actor.sp,20);assert.ok(target.hp<before);
    assert.equal(logs.find(log=>log.type==='damage').detail.damageType,type);
  }
});
test('只有威力标签也生成无 type 的协议主击，并保留效果类型兜底', () => {
  const result = hydrateDummy(shooterYaml.replace('[伤害: 物理]', ''));
  const id = result.state.units.e1.skills[0];
  assert.deepEqual(result.state.skills[id].damage, { count: 1, sides: 4, stat: 'agi' });
  assert.equal(result.state.skills[id].damageType, undefined);
  assert.deepEqual(result.warnings, []);
  const natural = hydrateDummy(shooterYaml.replace('[伤害: 物理]', '').replace('效果: |', '效果：挥出能量斩并造成额外效果'));
  const naturalId = natural.state.units.e1.skills[0];
  assert.deepEqual(natural.state.skills[naturalId].damage, { count: 1, sides: 4, stat: 'agi' });
  const path = `/skills/${naturalId}`;
  const diagnostic = natural.warnings.find(w => w.originPath === path && w.message.includes('主击伤害类型待标准化'));
  assert.ok(diagnostic);
  assert.ok(diagnostic.message.includes(`${path}/damage/type`));
  const operation = { op: 'add', path: `${path}/damage/type`, value: 'energy', resolves: [referenceFor(diagnostic)] };
  const patched = applyPatch(natural.state, [operation], true);
  validateState(patched);
  assert.deepEqual(resolvedDiagnostics(natural.warnings, { e1: {} }, [operation]), [diagnostic]);
  const actor = patched.units.e1, target = patched.units.p1;
  patched.turn = patched.order.indexOf(actor.id);
  Object.assign(actor, { ap: 2, used: { attack: 0, action: 0 }, x: 1, y: 1 });
  Object.assign(target, { x: 2, y: 1 });
  setMaxResource(patched, actor, 'sp', 40);
  const cast = { type: 'skill', skillId: naturalId, x: target.x, y: target.y, targetId: target.id };
  assert.equal(preview(patched, cast).targets[0].damageType, 'energy');
  assert.deepEqual(patched.skills[naturalId].rules, []);
  const typedEffect = hydrateDummy(shooterYaml.replace('[伤害: 物理]', '').replace('效果: |', '效果：100%能量伤害'));
  const typedId = typedEffect.state.units.e1.skills[0];
  assert.equal(typedEffect.state.skills[typedId].damage, undefined);
  assert.deepEqual(typedEffect.state.skills[typedId].rules[0].program, [damageOp('energy', 'event.power')]);
});

test('单一伤害标签与效果主击不会双倍结算，旧格式仍从效果生成伤害', () => {
  const tagged = hydrateDummy(shooterYaml.replace('效果: |', '效果：100%物理伤害'));
  const taggedId = tagged.state.units.e1.skills[0];
  assert.equal(tagged.state.skills[taggedId].damage, undefined, '效果已生成 active 主击时不再自动生成模板 damage');
  assert.equal(tagged.state.skills[taggedId].rules.filter(rule => rule.hook === 'active').length, 1);
  assert.deepEqual(tagged.state.skills[taggedId].rules[0].program, [damageOp('physical', 'event.power')]);
  const legacy = hydrateDummy(shooterYaml.replace('[伤害: 物理]', '').replace('效果: |', '效果：100%物理伤害'));
  const legacyId = legacy.state.units.e1.skills[0];
  assert.equal(legacy.state.skills[legacyId].damage, undefined);
  assert.deepEqual(legacy.state.skills[legacyId].rules[0].program, [damageOp('physical', 'event.power')]);
});

test('旧技能效果中的百分比伤害按威力结算一次，混合类型独立结算', () => {
  for (const [effect, expected] of [
    ['100%物理伤害', [['physical', 'event.power', 50]]],
    ['60％物理伤害/40%能量伤害', [['physical', 'event.power * (60 / 100)', 30], ['energy', 'event.power * (40 / 100)', 20]]],
  ]) {
    const {state, warnings} = hydrateDummy(shooterYaml.replace('[伤害: 物理]', '').replace('效果: |', `效果：${effect}`));
    const actor = state.units.e1, target = state.units.p1, skillId = actor.skills[0];
    const skill = state.skills[skillId];
    assert.deepEqual(warnings, []);
    assert.equal(skill.power, 50);
    assert.deepEqual(skill.rules.map(rule=>rule.program),[expected.map(([type,amount])=>damageOp(type,amount))]);
    state.turn = state.order.indexOf(actor.id);
    Object.assign(actor, { ap: 2, used: { attack: 0, action: 0 }, x: 1, y: 1 });
    Object.assign(target, { armor: 0, x: 2, y: 1 });
    setMaxResource(state, actor, 'sp', 40);
    setMaxResource(state, target, 'hp', 500);
    const logs = applyAction(state, { type: 'skill', skillId, x: 2, y: 1 });
    assert.deepEqual(logs.filter(e => e.type === 'damage').map(e => [e.detail.damageType,e.detail.amount]), expected.map(([type,,amount]) => [type,amount]));
    assert.equal(target.hp, 450);
  }
});
function castFixture(cost='攻击: 20 SP') {
  const {state,warnings}=hydrateDummy(shooterYaml.replace('攻击: 20 SP',cost));
  assert.deepEqual(warnings,[]);
  const actor=state.units.e1,target=state.units.p1,id=actor.skills[0],skill=state.skills[id];
  state.turn=state.order.indexOf(actor.id);actor.ap=2;actor.used={attack:0,action:0};actor.x=1;actor.y=1;target.x=2;target.y=1;
  setMaxResource(state,actor,'hp',21);
  setMaxResource(state,actor,'mp',20);
  setMaxResource(state,actor,'sp',40);
  setMaxResource(state,target,'hp',500);
  return {state,actor,skill,action:{type:'skill',skillId:id,x:2,y:1}};
}
test('G124-a/d 顶层伤害类型校验',()=>{
  const {state,skill}=castFixture();assert.equal(skill.damageType,'physical');validateState(state);skill.damageType='fire';validateState(state);
});
test('G124-b/c VM 伤害指令显式声明类型，结算日志使用该类型',()=>{
  for (const type of ['energy','mental']) {
    const {state,skill,action}=castFixture();
    skill.damageType='energy';
    const [op]=skill.rules[0].program;
    delete op.damageType;
    assert.throws(()=>validateState(state),/VM 规则/);
    op.damageType=type;
    validateState(state);
    const log=applyAction(state,action).find(l=>l.type==='damage');
    assert.equal(log.detail.damageType,type);
  }
});
test('G125-a HP 付费保留最后 1 HP，战报记录实际扣除量',()=>{
  const {state,actor,action,skill}=castFixture();
  skill.resourceCost={hp:20};
  validateState(state);
  const logs=applyAction(state,action);
  assert.equal(actor.hp,1);
  const cost=logs.find(log=>log.type==='resource' && log.detail.resource==='hp');
  assert.deepEqual(cost?.detail,{targetId:actor.id,resource:'hp',amount:20,before:21,after:1});
  assert.match(cost.text,/制式轻矢点射.*20点 HP/);
});
test('G125-b HP 不足时拒绝、保留行动状态并记录原因',()=>{
  for(const hp of [20,19]) {
    const {state,actor,action,skill}=castFixture();
    setResource(state,actor,'hp',hp);
    skill.resourceCost={hp:20};
    validateState(state);
    const before=structuredClone(state);
    assert.equal(preview(state,action).error,'HP 不足，无法施放');
    assert.deepEqual(state,before);
    const logs=applyAction(state,action);
    assert.deepEqual([actor.hp,actor.sp,actor.ap,actor.used],[hp,40,2,{attack:0,action:0}]);
    assert.deepEqual(logs.map(({type,text})=>[type,text]),[['skill_rejected','HP 不足，无法施放']]);
  }
});
test('G125-c/d 组合资源与双槽，以及原文 1 HP',()=>{
  const {state,actor,action,skill}=castFixture('1 HP');assert.deepEqual(skill.resourceCost,{hp:1});skill.resourceCost={mp:10,sp:5,hp:3};validateState(state);applyAction(state,action);assert.deepEqual([actor.mp,actor.sp,actor.hp],[10,35,18]);
  const b=castFixture('攻击: 1 动作: 1，20 SP，10 HP');b.state.mode='split';applyAction(b.state,b.action);assert.deepEqual([b.actor.hp,b.actor.sp,b.actor.ap,b.actor.used],[11,20,0,{attack:1,action:1}]);
  for(const bad of [{},{hp:-1},{hp:25001},{hp:1,foo:1},{hp:1.1}]){skill.resourceCost=bad;assert.throws(()=>validateState(state),/resourceCost/);}
});

test('刺壳寄居蟹：叙事附效不阻断标签主击，贴身起扇逐人结算能量45/真实30', () => {
  const crab = `姓名: 刺壳寄居蟹
生命层级: 第一层级
等级: 3
体长: 1.35
属性:
  力量: 5 + 0 + 1 = 6
  敏捷: 2 + 0 + 0 = 2
  体质: 6 + 0 + 1 = 7
  智力: 1 + 0 + 0 = 1
  精神: 3 + 0 + 0 = 3
资源:
  HP: 719
  MP: 200
  SP: 400
技能:
  - 名称: 重螯钳击
    品质: 普通
    类型: 主动
    消耗: [攻击: 45 SP]
    标签: [力量][单体][有效距离: 贴身(0)][伤害][威力: 85][伤害: 物理]
    效果: |
      碎骨锯齿: 额外造成18点穿刺与钝击物理伤害
  - 名称: 蚀壳酸沫
    品质: 普通
    类型: 主动
    消耗: [攻击: 60 MP]
    标签: [精神][范围: 近程(2)+扇(敌方)][有效距离: 贴身(0)][伤害][威力: 75][伤害: 能量45/真实30]
    效果: |
      缩壳蓄守: 施放后至下回合开始前自身受到的物理伤害固定减少10点`;
  const {state, roster, warnings}=hydrateFromSources({charInfo:crab,mvu:{主角:mvu.主角},battleInit:{terrainMode:'flat',units:[
    {id:'e',name:'刺壳寄居蟹',source:'char_info',team:'red',x:2,y:2},
    {id:'p',source:'mvu:主角',team:'blue',x:3,y:2}, {id:'q',source:'mvu:主角',team:'blue',x:4,y:2}]}},{throwOnValidation:true});
  const actor=state.units.e, [claw, acid]=actor.skills.map(id=>state.skills[id]);
  assert.deepEqual([actor.stats,actor.hp,actor.maxHp,actor.mp,actor.sp,actor.tier,actor.bodyLengthM,roster.find(r=>r.id==='e').level],
    [{str:6,agi:2,con:7,int:1,spi:3},719,719,200,400,1,1.35,3]);
  assert.deepEqual([claw.power,claw.damage.type,claw.range,claw.sp,acid.power,acid.range,acid.radius,acid.mp],[85,'physical',0,45,75,0,2,60]);
  assert.deepEqual(warnings.filter(w=>w.unitId==='e').map(w=>w.message.includes('碎骨锯齿')||w.message.includes('缩壳蓄守')),[true,true]);
  state.turn=state.order.indexOf(actor.id); Object.assign(actor,{ap:2,used:{attack:0,action:0},facing:[1,0]});
  const logs=applyAction(state,{type:'skill',skillId:actor.skills[1],x:actor.x,y:actor.y});
  assert.deepEqual(logs.filter(l=>l.type==='damage').map(l=>[l.detail.targetId,l.detail.damageType]),[['p','energy'],['p','true'],['q','energy'],['q','true']]);
  assert.deepEqual(acid.rules[0].program[0].body,[damageOp('energy',45),damageOp('true',30)]);
  assert.equal(actor.mp,134);
});

test('G127 混合伤害区分绝对值和百分比；动作、MP 和双槽消耗', () => {
  for(const [tag,amounts,cost,expected] of [['物理40/能量20',[40,20],'攻击: 1 动作: 1',{ap:2,slot:'attack'}],['物理40%/能量20%',['event.power * (40 / 100)','event.power * (20 / 100)'],'动作: 1',{ap:1,slot:'action'}],['物理40/能量20',[40,20],'20 MP',{mp:20}]]){
    const {state}=hydrateDummy(shooterYaml.replace('威力: 50','威力: 60').replace('伤害: 物理',`伤害: ${tag}`).replace('攻击: 20 SP',cost));const s=state.skills[state.units.e1.skills[0]];
    for(const [k,v] of Object.entries(expected))assert.equal(s[k],v);
    assert.deepEqual(s.rules.map(rule=>rule.program),[[damageOp('physical',amounts[0]),damageOp('energy',amounts[1])]]);
  }
});

test('G134/G137/G141 结构化诊断保留角色归属和全局地形',()=>{
  const input={mvu:{主角:{name:'主角',hp:100,skills:[{name:'例一',效果:'主角被动'}]}},charInfo:{name:'怪物',skills:[{name:'例二',效果:'低伤校准'}]},battleInit:{units:[{id:'p',source:'mvu:主角',name:'主角',team:'blue',x:1,y:1},{id:'monster-1',source:'char_info',name:'怪物',team:'red',x:4,y:4}],grid:{walls:[[-1,5]]}}};
  const result=hydrateFromSources(input,{throwOnValidation:true}),{warnings}=result.state;
  assert.deepEqual(warnings.map(({unitId,source,scope})=>({unitId,source,scope})),[{unitId:'p',source:'mvu',scope:'effect'},{unitId:'monster-1',source:'char_info',scope:'effect'},{unitId:null,source:'terrain',scope:'terrain'}]);
  assert.ok(warnings.every(w => typeof w.message === 'string'));
  assert.strictEqual(warnings, result.warnings);
  assert.strictEqual(warningsForUnit(warnings, []), warnings);
  assert.deepEqual(warningsForUnit(warnings, ['monster-1']), warnings.slice(1));
  assert.deepEqual(warningsForUnit(warnings, ['monster-1'], false), [warnings[1]]);
  for(const slot of [{id:'warnings'},{id:'custom',custom:true,content:'{{warnings}}'}]){const msg=resolveSlotContent(slot,{sources:result,onlyUnitIds:['monster-1']});assert.ok(msg.includes('低伤校准')&&msg.includes('grid.walls')&&!msg.includes('主角被动'));}
});

const effectWarning = (name, unitId = 'p', originPath = '/equipment/bow') => ({
  message: `装备效果待标准化「${name}」：原描述`, unitId, originPath, source: 'mvu', scope: 'effect',
});
const referenceFor = ({ unitId, originPath, message }) => ({ unitId, originPath, message });

test('快照按条目对比：新增技能效果不重置已标准化装备', () => {
  const before = { raw:{}, hash:'whole-old', entryHashes:{unit:'u', 'equipment:bow':'b', 'skills:old':'s'} };
  const after = { raw:{}, hash:'whole-new', entryHashes:{unit:'u', 'equipment:bow':'b', 'skills:old':'s', 'skills:new':'n'} };
  assert.deepEqual([...changedEntryKeys(before, after)], ['skills:new']);
  assert.equal(warningEntryKey(effectWarning('弩弦', 'p', '/equipment/bow')), 'equipment:bow');
  assert.deepEqual(normalizationCandidates({p:after}, {p:before}, []), []);
  const warnings = [effectWarning('弩弦', 'p', '/equipment/bow'), effectWarning('新技能', 'p', '/skills/new')];
  const snapshots = {p:{...after, resolvedWarnings:[warningKey(warnings[0])]}};
  assert.deepEqual(remainingDiagnostics(warnings, snapshots, {p:after}), [warnings[1]]);
});

test('水合回放：同批不同条目独立复用，回包保留武器，删除移除原条目和收据', async () => {
  const dagger = { 类型:'武器', 位置:'副手', 标签:['匕首','攻击: 14'], 效果:{ 断刃:'命中后折断自己的利刃' } };
  const spell = { 效果:{ 回响:'将这次施法回响至时间尽头' } };
  async function hydrate(moved, changed, removed) {
    const mvuData = { 主角:{ ...mvu.主角, 装备: moved ? {} : { 小刀:dagger },
      背包: moved && !removed ? { 小刀:{ ...dagger, 位置:'' } } : {},
      技能: removed ? {} : { 回响: changed ? { 效果:{ ...spell.效果, 扩展:'触发另一个法则' } } : spell } } };
    const hydrated = hydrateFromSources({ mvu:mvuData, battleInit:'battle|1|cache|测试|flat|42\nunit|p|blue|mvu:主角|玩家|1,1\nunit|e|red|char_info|守卫|2,1', charInfo:[{ 名称:'守卫', hp:100 }] }, { throwOnValidation:true });
    return { ...hydrated, records:await characterRecords({ mvuData, battleInit:hydrated.battleInit }, hydrated) };
  }
  const first = await hydrate(false, false, false);
  const unit = first.state.units.p;
  const itemId = unit.offHand, templateId = first.state.items[itemId].templateId, [skillId] = unit.skills;
  const bowPath = `/equipment/${templateId}`, skillPath = `/skills/${skillId}`;
  const solved = first.warnings.filter(w => [bowPath, skillPath].includes(w.originPath));
  assert.equal(solved.length, 2);
  const patch = [{ op:'add', path:`${bowPath}/attack`, value:28 }, { op:'add', path:`${skillPath}/power`, value:17 }];
  const fingerprint = (state, path) => JSON.stringify(path.split('/').slice(1).reduce((node, key) => node?.[key], state));
  const transactions = normalizationTransactions({ patch, solved, verified:[], before:first.state, records:first.records, fingerprint });
  assert.equal(transactions.length, 2);
  const replay = input => replayNormalization(input.state, transactions, input.records, input.warnings, { apply:applyPatch, validate:validateState, fingerprint });
  assert.equal(replay(await hydrate(false, false, false)).kept.length, 2);
  const changed = await hydrate(true, true, false);
  const after = replay(changed);
  assert.equal(after.kept.length, 1);
  assert.deepEqual(after.state.units.p.bagWeapons, [itemId]);
  assert.equal(after.state.units.p.offHand, null);
  assert.equal(after.state.equipment[templateId].attack, 28);
  assert.deepEqual(remainingDiagnostics(changed.warnings, {}, changed.records, after.kept).map(w => w.originPath), [skillPath, skillPath]);
  const removed = replay(await hydrate(true, false, true));
  assert.equal(removed.kept.length, 0);
  assert.equal(removed.state.items[itemId], undefined);
  assert.equal(removed.state.equipment[templateId], undefined);
  assert.equal(removed.state.skills[skillId], undefined);
});

test('诊断收据：只能核销唯一匹配已发送警告的结构化操作收据，不猜测最后一项', () => {
  const ice = effectWarning('冰冻箭'), fire = effectWarning('火矢'), enemy = effectWarning('冰冻箭', 'e');
  const warnings = [ice, fire, enemy];
  const records = { p: { hash:'h' }, e: { hash:'e' } };
  const op = { op:'replace', path:'/equipment/bow/rules', value:[{ id:'冰冻箭', hook:'after_hit', program:[] }] };
  const explicit = { ...op, resolves:[referenceFor(ice)] };
  assert.deepEqual(resolvedDiagnostics([ice], records, [op]), []);
  assert.deepEqual(resolvedDiagnostics(warnings, records, [op], readUnresolvedDiagnostics(['火矢'], warnings).matched), []);
  assert.deepEqual(resolvedDiagnostics(warnings, records, [{ ...op, resolves:['冰冻箭'] }]), []);
  assert.deepEqual(resolvedDiagnostics(warnings, records, [{ ...explicit, path:'/equipment/other/rules' }]), []);
  assert.deepEqual(resolvedDiagnostics(warnings, records, [explicit]), [ice]);
  const snapshots = { p:{ hash:'h', resolvedWarnings:[warningKey(ice)] } };
  assert.deepEqual(remainingDiagnostics(warnings, snapshots, records), [fire, enemy]);
  assert.deepEqual(remainingDiagnostics(warnings, snapshots, { p:{ hash:'changed' } }), warnings);
});

test('未解决诊断：结构化引用精确关联角色、路径与主题，阻止冲突的核销且不泄漏 JSON', () => {
  const title = '微弱法则[XXX]';
  const first = effectWarning(title), next = effectWarning(`${title}扩展`), otherTemplate = effectWarning(title, 'p', '/equipment/other');
  const otherUnit = effectWarning(title, 'e');
  const warnings = [first, next, otherTemplate, otherUnit];
  const unresolved = { unitId: 'p', originPath: '/equipment/bow', effectName: title, reason: '仍缺触发时机' };
  const { matched, invalid } = readUnresolvedDiagnostics([{ ...unresolved, kind: 'missing_info' },
    { ...referenceFor(otherUnit), reason: '对手的数值未确定' }, '{"bad":"raw model object"}',
    { ...referenceFor(next), reason: '{"nested":2}' }], warnings);
  assert.deepEqual(matched, [{ warning: first, detail: '仍缺触发时机', kind: 'missing_info' }, { warning: otherUnit, detail: '对手的数值未确定' }]);
  assert.equal(invalid.length, 2);
  assert.doesNotMatch(invalid.join(' '), /raw model object|nested|unitId|originPath/);
  assert.doesNotMatch(diagnosticText('HTTP 502：上游失败（{"error": "secret"}）'), /secret/);
  assert.deepEqual(pendingDiagnostics([first], readUnresolvedDiagnostics([`${title}：仍缺目标`], [first]).matched),
    [`${first.message}（模型说明：仍缺目标）`]);
  const records = { p:{hash:'h'}, e:{hash:'e'} };
  const op = { path:'/equipment/bow/rules', resolves:[referenceFor(first), referenceFor(otherUnit)] };
  assert.deepEqual(resolvedDiagnostics(warnings, records, [op], readUnresolvedDiagnostics([unresolved], warnings).matched), [otherUnit]);
  const malformed = readUnresolvedDiagnostics([{ ...unresolved, originPath:'/equipment/wrong' },
    { ...unresolved, message:next.message }, { ...unresolved, reason:{ bad:true } }], warnings);
  assert.deepEqual(malformed.matched, []);
  assert.equal(malformed.invalid.length, 3);
});

test('重开回放跳过失效批次并保留有效批次', () => {
  const state = { value: 0 };
  const batches = [
    { patch: [{ op: 'replace', path: '/value', value: 1 }], entries: [['p', 'unit', 'old']], receipts: [] },
    { patch: [{ op: 'replace', path: '/value', value: 2 }], entries: [['p', 'unit', 'new']], receipts: [] },
  ];
  const result = replayNormalization(state, batches, { p: { entryHashes: { unit: 'new' } } }, [], {
    apply: (current, patch) => {
      const next = structuredClone(current);
      next.value = patch[0].value;
      return next;
    },
    validate: current => { if (current.value > 2) throw new Error('invalid'); },
    fingerprint: () => null,
  });
  assert.equal(result.state.value, 2);
  assert.equal(result.kept.length, 1);
  assert.deepEqual(result.kept[0].patch, batches[1].patch);
});

test('char fingerprint merges raw sources without hashing placement or actor AP', async () => {
  const sources={mvuData:{主角:{name:'阿青',hp:20,skills:[{ap:1}]}},charInfo:[{name:'阿青',描述:'原始信息'}],battleInit:{units:[{id:'p',x:1,ap:2}]}};
  const h={roster:[{id:'p',name:'阿青',source:'MVU'}],sourceMap:{p:{path:['主角']}}};
  const read=async()=>(await characterRecords(sources,h)).p;
  const first=await read(); assert.equal(first.raw.char_info.描述,'原始信息');
  sources.battleInit.units[0].x=9;sources.battleInit.units[0].ap=0;
  sources.mvuData.主角={skills:[{ap:1}],hp:20,name:'阿青'}; assert.equal((await read()).hash,first.hash);
  sources.mvuData.主角.skills[0].ap=2; assert.notEqual((await read()).hash,first.hash);
  sources.mvuData.主角.skills[0].ap=1;sources.charInfo[0].描述='修改';assert.notEqual((await read()).hash,first.hash);
});
test('scoped roster omits other units and their item/skill templates', () => {
  const ctx={state:{units:{p:{weapon:'i',skills:['a']},q:{weapon:'j',skills:['b']}},items:{i:{templateId:'t'},j:{templateId:'u'}},equipment:{t:{},u:{}},skills:{a:{},b:{}}},rawCharacters:{p:{tag:'原始'},q:{}},onlyUnitIds:['p']};
  const row=JSON.parse(resolveSlotContent({id:'roster'},ctx)); for(const [key,id] of Object.entries({units:'p',items:'i',equipment:'t',skills:'a',raw:'p'}))assert.deepEqual(Object.keys(row[key]),[id]);
});

test('辅助聊天单独附上勾选角色原文，标准化沿用按批裁剪的 roster', () => {
  const rawCharacters = {
    p: { mvu: { note: '角色卡原句' }, char_info: { note: '角色描述原句' },
      battle_init: { note: '战场声明只发一次' }, equipment: { name: '武器原句' }, skills: { name: '技能原句' } },
    e: { char_info: { note: '未勾选敌方原文' } },
  };
  const state = { units: { p: { id: 'p' }, e: { id: 'e' } } };
  const slots = DEFAULT_SLOTS.filter(slot => ['roster', 'battle', 'raw', 'task'].includes(slot.id));
  const common = { state, rawCharacters, selectedUnitIds: ['p'], sources: { battleRaw: '战场声明只发一次' } };
  const [chat] = assembleMessages(slots, { ...common, kind: 'chat' });
  assert.equal(chat.slotId, 'roster+battle+raw+task');
  for (const phrase of ['角色卡原句', '角色描述原句', '武器原句', '技能原句']) assert.ok(chat.content.includes(phrase), phrase);
  assert.equal(chat.content.match(/战场声明只发一次/g).length, 1);
  assert.doesNotMatch(chat.content, /未勾选敌方原文/);
  assert.match(chat.content, /仅供只读参考，当前战局生效数据以 state 为准/);
  const raw = ctx => resolveSlotContent({ id: 'raw' }, { ...common, kind: 'chat', ...ctx });
  assert.equal(raw({ selectedUnitIds: [] }), '');
  assert.equal(raw({ rawCharacters: { p: { battle_init: '重复声明', equipment: {}, skills: {} } } }), '');
  assert.match(raw({ onlyUnitIds: ['e'] }), /未勾选敌方原文/);
  assert.match(raw({ selectedUnitIds: undefined }), /未勾选敌方原文/);

  const [validate] = assembleMessages(slots, { ...common, kind: 'validate', onlyUnitIds: ['p'],
    characterEntries: { p: { 'skills:a': { note: '本批技能原句' } } },
    warnings: [{ unitId: 'p', originPath: '/skills/a', message: '待编译' }] });
  assert.equal(validate.slotId, 'roster+battle+task');
  assert.equal(validate.content.match(/本批技能原句/g).length, 1);
  assert.doesNotMatch(validate.content, /角色卡原句|未勾选敌方原文/);
});

test('原始资料槽限制单角色与整槽字符数，超限有可见提示', () => {
  const entries = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`u${i}`, { mvu: { note: '甲'.repeat(10000) } }]));
  const raw = rawCharacters => resolveSlotContent({ id: 'raw' }, { kind: 'chat', rawCharacters });
  const first = raw({ u0: entries.u0 });
  assert.match(first, /该角色原始资料已截断/);
  assert.ok(first.split('角色 u0\n')[1].length <= 6000);
  const all = raw(entries);
  assert.ok(all.length <= 24000);
  assert.match(all, /原始资料总长度已达上限/);
  assert.doesNotMatch(all, /角色 u7/);
});

test('instance-card rule formatter displays the trigger and status duration', () => {
  const rule = { hook: 'after_hit', program: [{ op: 'apply_status', statusId: 'bleed', turns: 2 }] };
  assert.equal(ruleSummary(rule), '命中时 → 施加 bleed 2 回合');
  assert.equal(ruleSummary(rule, { statusTemplates: { bleed: { name: '裂伤' } } }), '命中时 → 施加 裂伤 2 回合');
});

function cardSections(state, unit, options = {}) {
  const make = (tag, attrs = {}, value = '') => ({
    tag, attrs, value, children: [], dataset: {},
    style: { setProperty() {} }, classList: { add() {} }, listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    dispatchEvent(event) { for (const fn of this.listeners[event.type ?? 'click'] ?? []) fn(event); },
    append(...nodes) { this.children.push(...nodes); },
    get textContent() { return [this.value, ...this.children.map(node => node.textContent)].join('\n'); },
  });
  const { body } = fillInstance(make('article'), make, unit, state, {}, make('input'), { ...options });
  return body.children.filter(node => node.tag === 'section').map(section => section.children.slice(1));
}

test('hunter hat card distinguishes a conditional intent bonus from a forced intent', () => {
  const unit = { id: 'a1', gear: ['hat'] };
  const state = { items: { hat: { templateId: 'hunter' } }, equipment: { hunter: { name: '猎人帽', mods: [
    { stat: 'intentBonus', flat: 5, when: "event.intent == 'core'" }, { controlPolicy: { intentLock: 'kill' } },
  ] } } };
  const [[hat]] = cardSections(state, unit);
  assert.match(hat.textContent, /意图加值 \+5 · 条件：event\.intent == 'core'/);
  assert.match(hat.textContent, /锁定意图：抹杀/);
});

test('instance card counts and describes equipment mods, rules and granted skills', () => {
  const unit = { id: 'a1', gear: ['mail', 'ring'], skills: ['guard'] };
  const state = {
    items: { mail: { id: 'mail', templateId: 'armor' }, ring: { id: 'ring', templateId: 'accessory' } },
    equipment: {
      armor: { name: '冥甲', mods: [
        { stat: 'damageReductionFlat', flat: 800 }, { stat: 'damageReduction', flat: 0.3 },
        { stat: 'damageMult', mult: 1.3 }, { stat: 'armorPiercePercent', flat: 0.2 },
        { stat: 'armor', flat: 'self.con', when: 'self.hp > 0' }, { locks: ['move', 'cast'] },
      ] },
      accessory: { name: '星弧裂空之戒', skills: ['deflect'], mods: [{ stat: 'checkBonus', flat: 2 }], rules: [
        { id: 'bleed', hook: 'after_hit', program: [{ op: 'apply_status', statusId: 'bleed', turns: 2 }] },
      ] },
    },
    skills: { guard: { name: '战帅本能', passive: true }, deflect: { name: '星光偏转' } },
    statusTemplates: { bleed: { id: 'bleed', name: '流血' } },
  };
  const [equipment, skills] = cardSections(state, unit);
  const [armor, ring] = equipment;
  assert.equal(armor.tag, 'details');
  assert.equal(armor.children[0].children.find(node => node.attrs.class === 'fated-char-fx').value, '6 个效果');
  for (const summary of ['受击固定减伤 +800', '受击伤害减免 +30%', '全伤害倍率 ×1.3', '百分比穿甲 +20%',
    '护甲 按公式 self.con · 条件：self.hp > 0', '禁止移动、施法']) assert.ok(armor.textContent.includes(summary), summary);
  assert.match(ring.textContent, /3 个效果/);
  assert.match(ring.textContent, /命中时 → 施加 流血 2 回合/);
  assert.match(ring.textContent, /附带技能 · 星光偏转/);
  assert.equal(skills.length, 2);
  assert.match(skills[0].textContent, /战帅本能\s+被动/);
  assert.match(skills[1].textContent, /星光偏转\s+装备附带/);
});

test('instance card offers one whole-entry reroll control, not one control per effect', () => {
  const unit = { id: 'a1', gear: ['ring'], skills: [] };
  const state = { items: { ring: { id: 'ring', templateId: 'accessory' } }, equipment: {
    accessory: { name: '星弧裂空之戒', rules: [{ id: 'step', hook: 'active', program: [] }], mods: [{ stat: 'dr', flat: 0.3 }] },
  }, skills: {} };
  const calls = [];
  const [equipment] = cardSections(state, unit, { onDiscardEntry: ref => calls.push(ref) });
  assert.match(equipment[0].textContent, /删除并重roll/);
  const buttons = equipment[0].children.filter(node => node.tag === 'summary')[0].children.filter(node => node.tag === 'button');
  assert.equal(buttons.length, 1);
  buttons[0].dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/equipment/accessory');
});

test('instance card lists virtual equipment actives once and excludes disabled rules', () => {
  const active = (id, label, enabled) => ({ id, label, hook: 'active', enabled, program: [{ op: 'move', kind: 'teleport', target: 'self', to: { x: 3, y: 2 } }] });
  const unit = { id: 'a1', mainHand: 'ring', gear: ['ring'], skills: [] };
  const state = {
    items: { ring: { id: 'ring', templateId: 'accessory', rules: [active('instance_step', '实例折跃', true)] } },
    equipment: { accessory: { name: '星弧裂空之戒', rules: [active('void_step', '虚空折跃', true), active('disabled', '已禁用法则', false)] } },
    skills: {},
  };
  const [equipment, skills] = cardSections(state, unit);
  assert.equal(equipment.length, 1);
  assert.equal(equipment[0].tag, 'details');
  assert.match(equipment[0].textContent, /3 个效果/);
  assert.match(equipment[0].textContent, /已禁用法则 · 已关闭：主动/);
  assert.deepEqual(skills.map(row => row.children[0].children[0].value).sort(), ['实例折跃', '虚空折跃'].sort());
  assert.ok(skills.every(row => row.textContent.includes('装备附带')));
});

test('battle_init 配套正则输出可点击入口', () => {
  const output = renderBattleInitEntry('<battle_init>{"battleId":"x"}</battle_init>');
  assert.match(output, /data-fated-battle-open="true"/);
  assert.match(output, /eventEmit/);
  assert.match(output, /<pre class="fated-battle-source">/);
  assert.doesNotMatch(output, /<battle_init>/);
});

test('含威力与单一伤害标签的技能由转换器确定性生成协议主击 damage', () => {
  const crabSkillYaml = `技能:\n  - 名称: 断铁巨螯夹击\n    消耗: 攻击: 80 SP\n    标签: [力量][单体][有效距离: 近程(1)][伤害][威力: 190][伤害: 物理]\n    效果:\n      重钳撕裂: 命中后额外造成 55 点物理伤害`;
  const { state, warnings } = hydrateDummy(crabSkillYaml);
  const sid = state.units.e1.skills[0];
  assert.equal(state.skills[sid].power, 190);
  assert.deepEqual(state.skills[sid].damage, { count: 1, sides: 4, stat: 'str', type: 'physical' });
  const diag = warnings.find(w => w.originPath === `/skills/${sid}`);
  assert.ok(diag, '附加效果仍应产生待标准化诊断');
  assert.match(diag.message, /效果待标准化「重钳撕裂」/);
  assert.doesNotMatch(diag.message, /缺少 damage 骰子对象/);
});


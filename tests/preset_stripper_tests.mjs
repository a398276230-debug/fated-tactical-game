import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  washChatMessages,
  washPromptText,
  washPresetData,
  checkResidueInText,
  detectLegacyCombatScripts,
} from '../src/tavern/preset-stripper.js';
import { mountTavernOverlay } from '../src/tavern/overlay.js';

const SAMPLE_MAIN_PROTOCOL_V118 = `<%_{
let isCombatActive = false;
try {
    let allText = "";
    let $messages = $('#chat .mes').slice(-4);
    let maxStart = allText.lastIndexOf('{战术动作}');
    let endIdx = allText.lastIndexOf('{战斗结算}');
    if (maxStart > endIdx && maxStart !== -1) isCombatActive = true;
} catch(e) {}
_%>
<gametxt_module_protocols target="recorder_body/gametxt">
---
core_contract:
  pipeline: PRE_ROLL_LOCK -> DICE_LEDGER -> LOCAL_SHEET -> INFO_PANEL -> NARRATIVE
  entry_gate:
    precombat: 即将进入明确敌对交锋的入口（按<战前资源推演>执行）
    combat: 已进入战斗时的入口（按<战斗协议>执行）
    craft: 明确生产动作的入口（按<生产制作协议>执行）
    boundary: 保留未完回合/阶段，普通新事件触发专用流程时也止于入口
  source_policy:
    allow: 角色卡、世界书、状态变量
  output:
    - 继承已确定的\`PRE_ROLL_LOCK\`/\`DICE_LEDGER\`，每面板前仅一个对应\`<!-- \${item/task/char/action/craft/evolve}Sheet:... -->\`
    - 顺序为局部数据单→面板→对应叙事；战斗与生产面板按<战斗协议>/<生产制作协议>模板完整输出一次，依数据单的决策、数值与骰值逐行代入，每行只写算式与结果，不重新决策、掷骰或重复结算；同式只展开一次，逐目标差异逐一写出；算出的结果即为定论
    - 战斗面板闭合后，先以一到两句叙事承接该槽[REFLECT]
---
<%_ if (!isCombatActive) { _%>
precombat_output:
  rule:
    - 遵循<战前资源推演>
  format: <战前资源推演>中的完整面板模板
<%_ } _%>
<%_ if (isCombatActive) { _%>
combat_output:
  rule:
    - 遵循<战斗协议><战斗&生产规则><combat_command_protocols>
  style: 叙事以面板对应内容为准，不写回合制、游戏化、数据化与面板术语{{getvar::难度战斗}}
  loadout:
    - 首参依<VOID_world>
<%_ } _%>
craft_output:
  rule:
    - 遵循<生产制作协议>
</gametxt_module_protocols>
<%_ } _%>`;

const SAMPLE_WORDCOUNT_RAW = `<VOID_body_protocols target="recorder_body">{{#setvar 字数}}
<%_{
let isCombatActive = false;
try { isCombatActive = true; } catch(e) {}
_%>
<language target="recorder_body">正文使用中文</language>
<length_control scene="non_combat">字数要求：2000字</length_control>
<combat_pacing max_rounds_per_response="2">
<%_ if (!isCombatActive) { _%>
本次输出不得推进战斗回合
<%_ } _%>
<%_ if (isCombatActive) { _%>
本次最多推进2回合。
<%_ } _%>
</combat_pacing>
<dice_integrity order="strict" commit_before_read="true">
按<gametxt_module_protocols>执行\`PRE_ROLL_LOCK -> DICE_LEDGER\`，已锁事项在看骰后保持不变。
</dice_integrity>
<%_ } _%>
{{/setvar}}{{trim}}`;

const SAMPLE_WORDCOUNT_POST_MACRO = `<VOID_body_protocols target="recorder_body">
VOID: 以下是 \`<gametxt>\` 的常驻要求，不可忽略

<language target="recorder_body">正文使用中文</language>
<length_control scene="non_combat">字数要求：2000字</length_control>
<combat_pacing max_rounds_per_response="2">
本次最多推进2回合。
</combat_pacing>
<dice_integrity order="strict" commit_before_read="true">
按<gametxt_module_protocols>执行\`PRE_ROLL_LOCK -> DICE_LEDGER\`，已锁事项在看骰后保持不变。
</dice_integrity>
<persona_style>保持第三人称</persona_style>`;

const SAMPLE_COT_GEMINI = `<%_{
let isCombatActive = false;
try { isCombatActive = false; } catch(e) {}
_%>
Boundary：不预写正文、角色姓名、局部数据单或面板计算；Step 2中的PRE_ROLL_LOCK只锁战前资源推演范围、战斗决策边界与生产范围，不预排战斗
- 1_Protocol Gate=[HANDOFF：PRECOMBAT|COMBAT|CRAFT|NONE]
- 2_action_info=[承接Protocol Gate或普通PLAN新触发的HANDOFF：PRECOMBAT|COMBAT|CRAFT|NONE｜入口ref]
  - protocol=[PRECOMBAT→<战前资源推演>｜COMBAT→<战斗协议>｜CRAFT→<生产制作协议>｜NONE]
    - PRE_ROLL_LOCK:
      - DICE_BLIND=[未读取<骰子池>]
<%_ if (!isCombatActive) { _%>
      - PRECOMBAT_BOUNDARY:
        - PRECOMBAT_LIMIT=[遵循<战前资源推演>]
<%_ } _%>
<%_ if (isCombatActive) { _%>
      - COMBAT_BOUNDARY:
        - JIT_LOCK=[由actionSheet锁定]
        - LOCK=COMBAT_BOUNDARY_LOCKED
        - TACTICAL_READ=[读<combat_command_protocols>]
<%_ } _%>
- 3_New Character Info=[NONE]
  - 5_Mode Style: [COMBAT/DAILY]
  - 6_Sheet: 填写actionSheet
<%_ } _%>`;

const SAMPLE_COMBAT_COMMAND = `<%_{
let isCombatActive = false;
try { isCombatActive = true; } catch(e) {}
_%>
<%_ if (isCombatActive) { _%>
<combat_command_protocols target="recorder_body/gametxt">
---
combat_command:
  core_principle:
    - 本模块是<战斗协议>的战术决策与心智羁绊执行层
</combat_command_protocols>
<%_ } } _%>`;

const SAMPLE_SANDBOX_WORLDBOOK_ENTRIES = [
  {
    role: 'system',
    content: '[沙盘战斗][战斗协议]\n当收到【战斗引擎结算交付】时按第二阶段结算，不得自行掷骰，最终可呈现{战斗结算}叙事摘要。',
  },
  {
    role: 'system',
    content: '[沙盘战斗][战前资源推演]\n触发交锋时输出 <battle_init> 块，交由外部沙盘引擎接管。',
  },
  {
    role: 'system',
    content: '[沙盘战斗][战斗生产规则]\n生产制作继续沿用 CRAFT 流程与 <craft_dice_integrity>。',
  },
];

function makeFakeDom() {
  const makeNode = (tag = 'div') => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      style: { cssText: '' },
      dataset: {},
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      children,
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, f) { if (f === undefined) return this._set.has(c) ? (this._set.delete(c), false) : (this._set.add(c), true); f ? this._set.add(c) : this._set.delete(c); return f; },
        contains(c) { return this._set.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      append(...items) { for (const x of items) if (x) children.push(x); },
      replaceChildren(...items) { children.length = 0; this.append(...items); },
      remove() {},
      addEventListener(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn); },
      removeEventListener(ev, fn) { const arr = listeners.get(ev); if (arr) { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); } },
      click() { for (const fn of [...(listeners.get('click') ?? [])]) fn({ preventDefault() {}, stopPropagation() {}, target: node }); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 40, height: 40 }; },
      focus() {},
      closest() { return null; },
      matches() { return false; },
    };
    node.ownerDocument = null;
    return node;
  };
  const doc = {
    head: makeNode('head'),
    body: makeNode('body'),
    documentElement: makeNode('html'),
    createElement(tag) { const n = makeNode(tag); n.ownerDocument = doc; return n; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };
  return doc;
}

function makeEventBusHost({ inUsePreset = null, useNativeOnly = false } = {}) {
  const bus = new Map();
  const presetWrites = [];
  const add = (ev, fn, first = false) => {
    const arr = bus.get(ev) ?? bus.set(ev, []).get(ev);
    if (first) arr.unshift(fn); else arr.push(fn);
  };
  const remove = (ev, fn) => {
    const arr = bus.get(ev);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  };
  const emit = (ev, ...args) => {
    const arr = [...(bus.get(ev) ?? [])];
    for (const fn of arr) fn(...args);
  };
  const listenerCount = ev => (bus.get(ev) ?? []).length;

  const store = new Map();
  const storage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };

  const doc = makeFakeDom();
  const host = {
    document: doc,
    localStorage: storage,
    location: { pathname: '/test-wash' },
    innerWidth: 1280,
    innerHeight: 800,
    TavernHelper: useNativeOnly ? {} : {
      eventOn(ev, fn) { add(ev, fn, false); return { stop: () => remove(ev, fn) }; },
      eventMakeFirst(ev, fn) { add(ev, fn, true); return { stop: () => remove(ev, fn) }; },
      eventRemoveListener(ev, fn) { remove(ev, fn); },
      getPreset(name) { return name === 'in_use' ? inUsePreset : null; },
      createOrReplacePreset(...a) { presetWrites.push(['createOrReplacePreset', a]); },
      replacePreset(...a) { presetWrites.push(['replacePreset', a]); },
      updatePresetWith(...a) { presetWrites.push(['updatePresetWith', a]); },
      setPreset(...a) { presetWrites.push(['setPreset', a]); },
    },
    SillyTavern: {
      getContext: () => ({
        chatId: 'wash-test-chat',
        eventSource: {
          on: (ev, fn) => add(ev, fn, false),
          makeFirst: (ev, fn) => add(ev, fn, true),
          removeListener: (ev, fn) => remove(ev, fn),
        },
      }),
    },
  };
  return { host, doc, storage, emit, listenerCount, presetWrites };
}

test('preset-stripper: washes full Fated-Poem v1.18 prompt array with zero combat residue', () => {
  const chat = [
    { role: 'system', content: SAMPLE_WORDCOUNT_RAW },
    { role: 'system', content: SAMPLE_COMBAT_COMMAND },
    { role: 'system', content: SAMPLE_MAIN_PROTOCOL_V118 },
    { role: 'system', content: SAMPLE_COT_GEMINI },
    { role: 'user', content: '主角拔剑迎敌。' },
  ];

  const report = washChatMessages(chat);
  assert.equal(report.matchedFated, true);
  assert.equal(report.changed, true);
  assert.equal(report.modifiedCount, 3);
  assert.equal(report.droppedCount, 1);
  assert.equal(chat.length, 4);

  const combined = chat.map(m => m.content).join('\n');
  assert.deepEqual(checkResidueInText(combined), {});
  assert.match(combined, /combat_sandbox_output:/);
  assert.match(combined, /<battle_init>/);
  assert.match(combined, /sandbox_init:/);
  assert.match(combined, /sandbox_report:/);
  assert.match(combined, /沙盘战报/);
  assert.match(combined, /<craft_dice_integrity/);
  assert.match(combined, /SANDBOX_INIT\|SANDBOX_REPORT\|CRAFT/);
  assert.match(combined, /SCOPE_LOCK/);
  assert.match(combined, /5_Mode Style: \[SANDBOX_INIT\/SANDBOX_REPORT\/DAILY\]/);
  assert.ok(!combined.includes('<%_ } _%>'), 'orphan EJS closing brace must be removed');
  assert.equal(chat.at(-1).content, '主角拔剑迎敌。');

  // Idempotent on second pass
  const snapshot = JSON.stringify(chat);
  const second = washChatMessages(chat);
  assert.equal(second.changed, false);
  assert.equal(JSON.stringify(chat), snapshot);
});

test('preset-stripper: handles post-macro ST runtime (expanded getvar::字数 & getvar::难度战斗)', () => {
  const expandedMain = SAMPLE_MAIN_PROTOCOL_V118.replace(
    '{{getvar::难度战斗}}',
    '\n    - 敌人与对手按VOID立场尽其所能：集火最脆弱的目标',
  );
  const chat = [
    { role: 'system', content: SAMPLE_WORDCOUNT_POST_MACRO },
    { role: 'system', content: expandedMain },
  ];

  const report = washChatMessages(chat);
  assert.equal(report.changed, true);
  assert.match(chat[0].content, /<craft_dice_integrity/);
  assert.ok(!chat[0].content.includes('<combat_pacing'));
  assert.ok(!chat[0].content.includes('<dice_integrity'));
  assert.match(chat[0].content, /<persona_style>保持第三人称<\/persona_style>/);

  assert.match(chat[1].content, /combat_sandbox_output:/);
  assert.match(chat[1].content, /敌人与对手按VOID立场尽其所能/);
  assert.ok(!chat[1].content.includes('{{getvar::难度战斗}}'), 'must not inject unexpanded macro into post-macro prompt');
  assert.deepEqual(checkResidueInText(chat[0].content + '\n' + chat[1].content), {});
});

test('preset-stripper: washes squashed system message containing all protocol blocks', () => {
  const squashed = [
    '非战斗前置设定：世界观概述。',
    SAMPLE_WORDCOUNT_POST_MACRO,
    SAMPLE_COMBAT_COMMAND,
    SAMPLE_MAIN_PROTOCOL_V118,
    SAMPLE_COT_GEMINI,
    '非战斗后置设定：文风提示。',
  ].join('\n');
  const chat = [{ role: 'system', content: squashed }];

  const report = washChatMessages(chat);
  assert.equal(report.changed, true);
  assert.equal(chat.length, 1);
  assert.match(chat[0].content, /非战斗前置设定：世界观概述。/);
  assert.match(chat[0].content, /非战斗后置设定：文风提示。/);
  assert.match(chat[0].content, /combat_sandbox_output:/);
  assert.match(chat[0].content, /<craft_dice_integrity/);
  assert.match(chat[0].content, /SANDBOX_INIT\|SANDBOX_REPORT/);
  assert.ok(!chat[0].content.includes('<combat_command_protocols'));
  assert.deepEqual(checkResidueInText(chat[0].content), {});

  // Idempotent on squashed message
  const snap = chat[0].content;
  const again = washChatMessages(chat);
  assert.equal(again.changed, false);
  assert.equal(chat[0].content, snap);
});

test('preset-stripper: protects sandbox worldbook entries standalone and mixed with Fated preset', () => {
  const standalone = structuredClone(SAMPLE_SANDBOX_WORLDBOOK_ENTRIES);
  const standaloneBefore = JSON.stringify(standalone);
  const r1 = washChatMessages(standalone);
  assert.equal(r1.matchedFated, false);
  assert.equal(r1.changed, false);
  assert.equal(JSON.stringify(standalone), standaloneBefore);

  const mixed = [
    { role: 'system', content: SAMPLE_MAIN_PROTOCOL_V118 },
    { role: 'system', content: SAMPLE_COMBAT_COMMAND },
    ...structuredClone(SAMPLE_SANDBOX_WORLDBOOK_ENTRIES),
  ];
  const r2 = washChatMessages(mixed);
  assert.equal(r2.changed, true);
  assert.equal(r2.droppedCount, 1);
  // All 3 sandbox worldbook entries remain byte-identical
  for (const expected of SAMPLE_SANDBOX_WORLDBOOK_ENTRIES) {
    assert.ok(mixed.some(m => m.content === expected.content), `sandbox entry must remain intact: ${expected.content.slice(0, 20)}`);
  }
});

test('preset-stripper: passes through non-Fated presets and assistant history untouched', () => {
  const normalChat = [
    { role: 'system', content: 'You are a helpful fantasy narrator.' },
    { role: 'user', content: 'Tell me about the tavern.' },
    { role: 'assistant', content: 'He mentions PRE_ROLL_LOCK and actionSheet in a meta joke.' },
  ];
  const before = JSON.stringify(normalChat);
  const report = washChatMessages(normalChat);
  assert.equal(report.matchedFated, false);
  assert.equal(report.changed, false);
  assert.equal(JSON.stringify(normalChat), before);
});

test('preset-stripper: handles multimodal content parts and washPresetData parity', () => {
  const chat = [
    {
      role: 'system',
      content: [
        { type: 'text', text: SAMPLE_WORDCOUNT_POST_MACRO },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ],
    },
  ];
  const report = washChatMessages(chat);
  assert.equal(report.changed, true);
  assert.match(chat[0].content[0].text, /<craft_dice_integrity/);
  assert.equal(chat[0].content[1].type, 'image_url');

  const preset = {
    prompts: [
      { identifier: 'main', name: '📚 正文协议', enabled: true, content: SAMPLE_MAIN_PROTOCOL_V118 },
      { identifier: 'wc', name: '⚙️ 语言与字数', enabled: true, content: SAMPLE_WORDCOUNT_RAW },
      { identifier: 'cot', name: '🧠 Gemini思维链', enabled: true, content: SAMPLE_COT_GEMINI },
      { identifier: 'cmd', name: '🧩 战斗指挥@Fiona', enabled: true, content: SAMPLE_COMBAT_COMMAND },
    ],
    extensions: {
      tavern_helper: {
        scripts: [
          { name: '战斗回合与阶段目录 v1.4.25', enabled: true },
          { name: '【命定之诗】预设助手', enabled: true },
        ],
      },
    },
  };
  assert.deepEqual(detectLegacyCombatScripts(preset), ['战斗回合与阶段目录 v1.4.25']);
  const washed = washPresetData(preset);
  assert.equal(washed.data.prompts[3].enabled, false);
  assert.equal(washed.data.extensions.tavern_helper.scripts[0].enabled, false);
  assert.equal(washed.data.extensions.tavern_helper.scripts[1].enabled, true);
  // Original preset object untouched
  assert.equal(preset.prompts[3].enabled, true);
  assert.equal(preset.extensions.tavern_helper.scripts[0].enabled, true);
});

test('overlay runtime wash: intercepts chat_completion_prompt_ready, respects toggle, deduplicates, and never mutates preset', () => {
  const inUsePreset = {
    extensions: {
      tavern_helper: {
        scripts: [
          { name: '战斗回合与阶段目录 v1.4.25', enabled: true },
          { name: '战斗行动选择器 v1.4.44', enabled: true },
          { name: '【命定之诗】消息后处理', enabled: true },
        ],
      },
    },
  };
  const { host, doc, storage, emit, listenerCount, presetWrites } = makeEventBusHost({ inUsePreset });
  const api = mountTavernOverlay({ host, document: doc, storage, instanceId: 'wash-1' });

  assert.equal(listenerCount('chat_completion_prompt_ready'), 1);
  assert.equal(listenerCount('generate_after_data'), 1);

  const eventData = {
    chat: [
      { role: 'system', content: SAMPLE_MAIN_PROTOCOL_V118 },
      { role: 'system', content: SAMPLE_COMBAT_COMMAND },
    ],
    dryRun: false,
  };
  emit('chat_completion_prompt_ready', eventData);
  assert.equal(eventData.chat.length, 1);
  assert.match(eventData.chat[0].content, /combat_sandbox_output:/);
  assert.equal(presetWrites.length, 0, 'must never write to preset storage');

  const diag = api.getDiagnostics().presetWash;
  assert.equal(diag.status, 'washed');
  assert.equal(diag.modifiedCount, 1);
  assert.equal(diag.droppedCount, 1);
  assert.deepEqual(diag.legacyScripts, ['战斗回合与阶段目录 v1.4.25', '战斗行动选择器 v1.4.44']);

  // Firing generate_after_data with the same chat array must be a no-op (WeakSet dedup)
  emit('generate_after_data', { prompt: eventData.chat }, false);
  assert.equal(api.getDiagnostics().presetWash.lastEvent, 'chat_completion_prompt_ready');

  // Remounting must cleanly dispose old listeners (no duplicate bindings)
  const api2 = mountTavernOverlay({ host, document: doc, storage, instanceId: 'wash-1' });
  assert.equal(listenerCount('chat_completion_prompt_ready'), 1);
  assert.equal(listenerCount('generate_after_data'), 1);

  // Turning off runtimePresetWash makes it passthrough completely
  storage.setItem('fated-tactical/tavern/wash-1', JSON.stringify({ runtimePresetWash: false }));
  const api3 = mountTavernOverlay({ host, document: doc, storage, instanceId: 'wash-1' });
  const disabledData = {
    chat: [{ role: 'system', content: SAMPLE_MAIN_PROTOCOL_V118 }],
    dryRun: false,
  };
  emit('chat_completion_prompt_ready', disabledData);
  assert.equal(disabledData.chat[0].content, SAMPLE_MAIN_PROTOCOL_V118);
  assert.equal(api3.getDiagnostics().presetWash.status, 'disabled');

  api3.dispose();
  assert.equal(listenerCount('chat_completion_prompt_ready'), 0);
  assert.equal(listenerCount('generate_after_data'), 0);
});

test('overlay runtime wash: falls back to native SillyTavern eventSource and supports text completion prompt string', () => {
  const { host, doc, storage, emit, listenerCount } = makeEventBusHost({ useNativeOnly: true });
  const api = mountTavernOverlay({ host, document: doc, storage, instanceId: 'wash-native' });
  assert.equal(listenerCount('chat_completion_prompt_ready'), 1);
  assert.equal(listenerCount('generate_after_data'), 1);

  const genData = { prompt: SAMPLE_MAIN_PROTOCOL_V118 };
  emit('generate_after_data', genData, false);
  assert.match(genData.prompt, /combat_sandbox_output:/);
  assert.equal(api.getDiagnostics().presetWash.status, 'washed');

  api.dispose();
  assert.equal(listenerCount('generate_after_data'), 0);
});

test('regression: squashed system message preserves sandbox/non-combat EJS, avoids greedy combat_command wipe, and anchors craft_dice_integrity locally', () => {
  const headerEntry = '🔌 Gemini头部\n{{#setvar schema}}</xs:schema>{{/setvar}}';
  const difficultyEntry = '⚖️ 普通难度\n敌人严格依<combat_command_protocols>的【心智档位】选择战术，不越界开全知视角。';
  const middleLoreEntry = '📜 中间设定条目\n北境群山终年积雪，贸易商道经由铁炉堡通行。';
  const outputProtocolEjs = '<%_ if (getvar("系统核心") != "null核心") { _%>\n系统核心在线。\n<%_ } _%>';
  const sandboxLooksEjs = '[沙盘战斗]角色生成\n<角色生成>\n<%_ { const looks = destinyAppearanceMode(); _%>\n<%_ if (looks.bodyPool) { _%>\n外貌池启用\n<%_ } _%>\n<%_ } _%>\n</角色生成>';
  const sandboxPoolEjs = '[沙盘战斗][随机池]\n<%_ { _%>\n<骰子池>\n<%_ for (const race of ["human", "elf"]) { _%>\n- <%= race %>\n<%_ } _%>\n</骰子池>\n<%_ } _%>';
  const dungeonEjs = '[无尽地城]\n<%_ if (a) { if (b) { _%>\n地城开启\n<%_ } } _%>';

  // Test both wb-first and preset-first squashed orderings
  for (const wbFirst of [true, false]) {
    const parts = wbFirst
      ? [
        sandboxLooksEjs,
        sandboxPoolEjs,
        dungeonEjs,
        headerEntry,
        difficultyEntry,
        middleLoreEntry,
        SAMPLE_WORDCOUNT_RAW,
        outputProtocolEjs,
        SAMPLE_COMBAT_COMMAND,
        SAMPLE_MAIN_PROTOCOL_V118,
        SAMPLE_COT_GEMINI,
      ]
      : [
        headerEntry,
        difficultyEntry,
        middleLoreEntry,
        SAMPLE_WORDCOUNT_RAW,
        outputProtocolEjs,
        SAMPLE_COMBAT_COMMAND,
        SAMPLE_MAIN_PROTOCOL_V118,
        SAMPLE_COT_GEMINI,
        sandboxLooksEjs,
        sandboxPoolEjs,
        dungeonEjs,
      ];

    const chat = [{ role: 'system', content: parts.join('\n') }];
    const report = washChatMessages(chat);
    assert.equal(report.changed, true);
    const out = chat[0].content;

    // 1) Sandbox & non-combat EJS blocks must remain 100% byte-identical
    assert.ok(out.includes(sandboxLooksEjs), `wbFirst=${wbFirst}: sandbox looks EJS must be byte-identical`);
    assert.ok(out.includes(sandboxPoolEjs), `wbFirst=${wbFirst}: sandbox for-loop EJS must be byte-identical`);
    assert.ok(out.includes(dungeonEjs), `wbFirst=${wbFirst}: nested non-combat <%_ } } _%> must be byte-identical`);
    assert.ok(out.includes(outputProtocolEjs), `wbFirst=${wbFirst}: non-combat <%_ if (...) { _%> must keep its <%_ } _%>`);

    // 2) Inline <combat_command_protocols> prose must NOT swallow intermediate entries
    assert.ok(out.includes(difficultyEntry), `wbFirst=${wbFirst}: difficulty entry must survive`);
    assert.ok(out.includes(middleLoreEntry), `wbFirst=${wbFirst}: intermediate lore entry must not be swallowed`);
    assert.ok(!out.includes('combat_command:\n  core_principle:'), `wbFirst=${wbFirst}: actual combat_command block must be stripped`);

    // 3) <craft_dice_integrity> must NOT jump into Gemini头部's {{/setvar}}
    assert.ok(out.includes(headerEntry), `wbFirst=${wbFirst}: header {{/setvar}} must not be hijacked by <craft_dice_integrity>`);
    assert.match(out, /<\/length_control>\n<craft_dice_integrity[\s\S]*?<\/craft_dice_integrity>\n\{\{\/setvar\}\}\{\{trim\}\}/);
  }
});

test('regression: squashed legacy <战斗协议>/<战斗协议概览>/<战前资源推演> stripped without harming lore or sandbox worldbook', () => {
  const lore = '📖 王国编年史：灰烬纪元第三百年，海雾笼罩白银港。';
  const sandboxCombat = '<战斗协议>\n核心原则:\n  1. 武装冲突与正式战斗由外部战术沙盘统一演算胜负。\n  2. 已提供【战斗引擎结算交付】时按战报描写。\n</战斗协议>';
  const sandboxPrecombat = '<战前资源推演>\n进入战斗时输出 `<battle_init>` 描述符块：\n<battle_init>\nbattle|1|docks|雾港|flat|1\n</battle_init>\n</战前资源推演>';
  const legacyCombat = `<%_{
let isCombatActive = false;
_%>
<%_ if (!isCombatActive) { _%>
<战斗协议未激活>
<%_ } _%>
<%_ if (isCombatActive) { _%>
<战斗协议>
# 第一阶段: 战况总览
  {战况总览}
  {战术动作}
  {攻击行动}
  {战斗结算}
</战斗协议>
<%_ } } _%>`;
  const legacyOverview = `<%_{
let isCombatActive = false;
_%>
<%_ if (!isCombatActive) { _%>
<战斗协议概览>
  包含 {战况总览} 与战意判定规则。
</战斗协议概览>
<%_ } } _%>`;
  const legacyPrecombat = `<%_{
let isCombatActive = false;
_%>
<%_ if (!isCombatActive) { _%>
<战前资源推演>
  <action_info>
    {战前资源推演}
    {站位与距离}
  </action_info>
</战前资源推演>
<%_ } } _%>`;

  // Case A: Lore + legacy combat squashed alone (must NOT drop lore!)
  const chatA = [{ role: 'system', content: [lore, legacyCombat, legacyOverview, legacyPrecombat].join('\n') }];
  const rA = washChatMessages(chatA);
  assert.equal(rA.changed, true);
  assert.equal(chatA.length, 1);
  assert.ok(chatA[0].content.includes(lore));
  assert.ok(!chatA[0].content.includes('{战况总览}'));
  assert.ok(!chatA[0].content.includes('{站位与距离}'));
  assert.ok(!chatA[0].content.includes('<战斗协议未激活>'));

  // Case B: Lore + Sandbox WB + Legacy combat + Fated preset all squashed into one message
  const chatB = [{
    role: 'system',
    content: [lore, sandboxCombat, sandboxPrecombat, legacyCombat, legacyOverview, legacyPrecombat, SAMPLE_MAIN_PROTOCOL_V118].join('\n'),
  }];
  const rB = washChatMessages(chatB);
  assert.equal(rB.changed, true);
  assert.ok(chatB[0].content.includes(lore));
  assert.ok(chatB[0].content.includes(sandboxCombat));
  assert.ok(chatB[0].content.includes(sandboxPrecombat));
  assert.ok(!chatB[0].content.includes('{战况总览}'));
  assert.ok(!chatB[0].content.includes('{站位与距离}'));
  assert.ok(!chatB[0].content.includes('<战斗协议未激活>'));
});

test('regression: already-sandboxed Fated preset logs zero spurious actions, and multimodal dropped text leaves no empty text block', () => {
  const firstPass = [
    { role: 'system', content: SAMPLE_MAIN_PROTOCOL_V118 },
    { role: 'system', content: SAMPLE_COT_GEMINI },
  ];
  washChatMessages(firstPass);
  const secondPass = washChatMessages(firstPass);
  assert.equal(secondPass.matchedFated, true);
  assert.equal(secondPass.changed, false);
  assert.deepEqual(secondPass.actions, []);

  // Multimodal with dropped combat-command text + image_url
  const mmMixed = [
    { role: 'system', content: SAMPLE_MAIN_PROTOCOL_V118 },
    {
      role: 'system',
      content: [
        { type: 'text', text: SAMPLE_COMBAT_COMMAND },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBB' } },
      ],
    },
    {
      role: 'system',
      content: [
        { type: 'text', text: SAMPLE_COMBAT_COMMAND },
      ],
    },
  ];
  const mmReport = washChatMessages(mmMixed);
  assert.equal(mmReport.droppedCount, 1);
  assert.equal(mmMixed.length, 2);
  assert.deepEqual(mmMixed[1].content, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBB' } }]);
});

test('regression: text-completion string prompt never wipes non-Fated chat, JS-Slash-Runner broken stop() still detaches, and live UI toggle updates cleanly', () => {
  // Simulate JS-Slash-Runner upstream bug where eventMakeFirst().stop() is a no-op,
  // plus XSS-like legacy script name.
  const bus = new Map();
  const add = (ev, fn) => { (bus.get(ev) ?? bus.set(ev, []).get(ev)).unshift(fn); };
  const remove = (ev, fn) => {
    const arr = bus.get(ev);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  };
  const emit = (ev, ...args) => { for (const fn of [...(bus.get(ev) ?? [])]) fn(...args); };
  const listenerCount = ev => (bus.get(ev) ?? []).length;

  const store = new Map();
  const storage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const doc = makeFakeDom();
  const xssScriptName = '战斗指挥 <img src=x onerror=alert(1)>';
  const host = {
    document: doc,
    localStorage: storage,
    location: { pathname: '/test-jsr' },
    innerWidth: 1280,
    innerHeight: 800,
    TavernHelper: {
      eventMakeFirst(ev, fn) {
        add(ev, fn);
        return { stop() { /* upstream JS-Slash-Runner bug: no-op! */ } };
      },
      eventOn(ev, fn) { add(ev, fn); return { stop() {} }; },
      eventRemoveListener(ev, fn) { remove(ev, fn); },
      getPreset() {
        return { extensions: { tavern_helper: { scripts: [{ name: xssScriptName, enabled: true }] } } };
      },
    },
  };

  const api = mountTavernOverlay({ host, document: doc, storage, instanceId: 'wash-reg' });
  assert.equal(listenerCount('chat_completion_prompt_ready'), 1);
  assert.equal(listenerCount('generate_after_data'), 1);

  // 1) Non-Fated text-completion string containing >=2 ENTRY_FINGERPRINTS in story prose must NOT be wiped!
  const nonFatedGen = { prompt: 'System: 普通奇幻跑团。\nUser: 这一战斗回合我发动{攻击行动}劈向巨龙！' };
  emit('generate_after_data', nonFatedGen, true);
  assert.equal(nonFatedGen.prompt, 'System: 普通奇幻跑团。\nUser: 这一战斗回合我发动{攻击行动}劈向巨龙！');
  assert.equal(api.getDiagnostics().presetWash.status, 'passthrough');
  assert.equal(api.getDiagnostics().presetWash.dryRun, true);

  // 2) Live toggle via storage sync -> disabled -> re-enabled, and verify API tab DOM rendering + XSS textContent safety
  storage.setItem('fated-tactical/tavern/wash-reg', JSON.stringify({ runtimePresetWash: false }));
  const rawChat = { chat: [{ role: 'system', content: SAMPLE_MAIN_PROTOCOL_V118 }], dryRun: false };
  emit('chat_completion_prompt_ready', rawChat);
  emit('generate_after_data', { prompt: rawChat.chat }, false);
  assert.equal(api.getDiagnostics().presetWash.status, 'disabled');
  assert.equal(api.getDiagnostics().presetWash.lastEvent, 'chat_completion_prompt_ready');

  // Open API tab and simulate toggling checkbox back ON live
  function findAll(node, pred, acc = []) {
    if (!node) return acc;
    if (pred(node)) acc.push(node);
    for (const ch of node.children ?? []) findAll(ch, pred, acc);
    return acc;
  }
  const apiTabBtn = findAll(doc.body, n => n.getAttribute?.('data-tab') === 'api')[0];
  assert.ok(apiTabBtn, 'api tab button exists');
  apiTabBtn.click();
  const washToggle = findAll(doc.body, n => n.name === 'runtimePresetWash')[0];
  assert.ok(washToggle, 'runtimePresetWash checkbox exists');
  assert.equal(washToggle.checked, false);
  washToggle.checked = true;
  washToggle.onchange();

  const statusBoxes = findAll(doc.body, n => typeof n.className === 'string' && n.className.includes('api-status') && n.textContent.includes('状态：'));
  assert.equal(statusBoxes.length, 1);
  assert.match(statusBoxes[0].textContent, /状态：已就绪（监听 chat_completion_prompt_ready \/ generate_after_data），等待下一次生成/);
  assert.ok(statusBoxes[0].textContent.includes(xssScriptName), 'XSS script name rendered safely as literal textContent');
  assert.equal(statusBoxes[0].children.length, 0, 'no HTML elements injected into statusBox');

  api.dispose();
  // Even with broken result.stop(), eventRemoveListener fallback must cleanly detach all listeners!
  assert.equal(listenerCount('chat_completion_prompt_ready'), 0);
  assert.equal(listenerCount('generate_after_data'), 0);
});


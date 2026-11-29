/**
 * Runtime Fated-Poem ("命定之诗") combat preset washer.
 *
 * Ports `strip_combat.py` into a pure, zero-persistence runtime transform that
 * intercepts outgoing prompt messages before generation (without modifying any
 * saved preset file or `getPreset('in_use')`).
 */

export const COMBAT_MARKERS = [
  'actionSheet', 'PRE_ROLL_LOCK', 'JIT_LOCK', 'TACTICAL_READ', 'COMBAT_BOUNDARY',
  'PRECOMBAT_BOUNDARY', 'PRECOMBAT_LIMIT', 'PRECOMBAT_STOP', 'COMBAT_BOUNDARY_LOCKED',
  '[FLOW]', '[END]', '<combat_pacing', '<dice_integrity', 'combat_output', 'precombat_output',
  '{战前资源推演}', '{战术动作}', '{攻击行动}', '{战况总览}', '{战斗结算}', 'isCombatActive',
];

export const ENTRY_FINGERPRINTS = [
  'actionSheet', 'PRE_ROLL_LOCK', 'JIT_LOCK', 'TACTICAL_READ',
  'combat_pacing', '{战术动作}', '{攻击行动}', '战斗回合',
];

export const ENTRY_NAME_RE = /战斗指挥|战斗协议@|行动选择器|战斗回合|战前资源推演@|战术动作/;
export const SCRIPT_NAME_RE = /战斗回合|战斗行动选择器|战斗指挥/;

const SANDBOX_PROTECT_MARKERS = [
  '[沙盘战斗]', '<battle_init>', 'combat_sandbox_output:', '战斗引擎结算交付',
  'SANDBOX_INIT|SANDBOX_REPORT', '外部战术沙盘',
];

const SANDBOX_OUTPUT_PREFIX = 'combat_sandbox_output:\n  format: `/* 对应叙事 */\\n<battle_init>{...}</battle_init>`\n  style: 叙事采用纯文学描写，剥离回合制与数据化面板术语';

const SANDBOX_ENTRY_GATE = [
  '    sandbox_init: 即将进入明确敌对交锋的入口（按<战斗协议>第一阶段执行）',
  '    sandbox_report: 已提供【战斗引擎结算交付】时的入口（按<战斗协议>第二阶段执行）',
].join('\n');

const SANDBOX_ACTION_INFO = [
  '- 2_action_info=[承接Protocol Gate或普通PLAN新触发的HANDOFF：SANDBOX_INIT|SANDBOX_REPORT|CRAFT|NONE｜入口ref]；非NONE时同名TRIGGER_COMMIT=REQUIRED，入口后停止普通规划',
  '  - protocol=[SANDBOX_INIT→<战前资源推演>｜SANDBOX_REPORT→<战斗协议>｜CRAFT→<生产制作协议>｜NONE]；非NONE时依次填写:',
  '    - SCOPE_LOCK（仅锁定沙盘初始化范围与生产范围；不预演战斗）:',
  '      - DICE_BLIND=[仅CRAFT分支：未读取、引用、比较或按值分配<骰子池>]',
  '      - CRAFT_SCOPE=[依<user>已通过Step 1的明确生产动作锁定`主体ref>目标ref;数量;目标品质`；缺失项记NONE，交<生产制作协议>在{生产准备}处理]',
  '      - CRAFT_LOCK=CRAFT_SCOPE_LOCKED',
  '      - LIMIT=[只写决策来源、权限与生产范围ref；任意替换骰值，以上内容不变；战斗由沙盘结算，不使用本次<骰子池>；生产阶段决策交由gametxt局部数据单，计算在对应面板中完成]',
  '    - DICE_LEDGER: [CRAFT时于SCOPE_LOCK闭合后完整展开本次<骰子池>；战斗由沙盘结算，不在此展开]',
  '    - BODY_CONTRACT: [从4_Entry Point起笔；入口前依序呈现，入口后只执行对应entry_gate协议；CRAFT:`<!-- craftSheet:... -->`→生产面板；每个`<action_info>`后紧跟对应叙事段落]',
  '',
].join('\n');

const SANDBOX_BOUNDARY = 'Boundary：不预写正文、角色姓名、局部数据单或面板计算；Step 2的SCOPE_LOCK只锁沙盘初始化范围与生产范围，不预排战斗；生产骰序列在SCOPE_LOCK闭合后才展开';

const CRAFT_DICE = [
  '<craft_dice_integrity order="strict" commit_before_read="true">',
  '生产按<gametxt_module_protocols>执行`SCOPE_LOCK -> DICE_LEDGER`，已锁定的生产范围、目标与目标品质在看骰后保持不变。',
  '本条只约束生产（含锻造/炼金/烹饪/裁缝制作）；战斗由沙盘引擎结算，不在本条约束范围内。',
  '</craft_dice_integrity>',
].join('\n');

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizePromptName(name) {
  return String(name ?? '').split(/[@＠]/)[0].trim();
}

function sectionSpan(text, key) {
  const startRe = new RegExp(`^${escapeRegExp(key)}:[ \\t]*$`, 'm');
  const match = startRe.exec(text);
  if (!match) return null;
  const afterStart = match.index + match[0].length;
  const rest = text.slice(afterStart);
  const nextSection = /^[A-Za-z_&][\w&]*:[ \t]*$/m.exec(rest);
  const closeMain = /^<\/gametxt_module_protocols>/m.exec(rest);
  let endOffset = rest.length;
  if (nextSection && nextSection.index < endOffset) endOffset = nextSection.index;
  if (closeMain && closeMain.index < endOffset) endOffset = closeMain.index;
  return [match.index, afterStart + endOffset];
}

function stripXmlBlock(text, openTag) {
  const re = new RegExp(`<${escapeRegExp(openTag)}\\b[^>]*>[\\s\\S]*?</${escapeRegExp(openTag)}>[ \\t]*\\r?\\n?\\s*`, 'g');
  let count = 0;
  let firstIndex = -1;
  const next = text.replace(re, (m, offset) => {
    if (firstIndex < 0) firstIndex = offset;
    count++;
    return '';
  });
  return { text: next, count, firstIndex };
}

function extractDifficultySuffix(combatBlock) {
  if (combatBlock.includes('{{getvar::难度战斗}}')) return '{{getvar::难度战斗}}';
  const styleMatch = /^  style:[^\n]*(\n(?:    [^\n]*\n?)*)/m.exec(combatBlock);
  if (!styleMatch) return '';
  const continuation = styleMatch[1].replace(/\n+$/, '');
  return continuation.trim() ? continuation : '';
}

const COMBAT_COMMAND_BLOCK_RE = /^[ \t]*(?:System:[ \t]*)?<combat_command_protocols(?:\s+[^>]*>|>[ \t]*\r?\n)(?:(?!<combat_command_protocols\b)[\s\S])*?<\/combat_command_protocols>[ \t]*\r?\n?/gm;

/**
 * Scan JavaScript `{` and `}` token positions in an EJS scriptlet body,
 * ignoring braces inside string/template literals and JS comments.
 */
function scanJsBracePositions(code) {
  const braces = [];
  const templateBraceDepths = [];
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i++;
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\') i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < len && code[i] !== '`') {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '$' && code[i + 1] === '{') {
          templateBraceDepths.push(0);
          i += 2;
          break;
        }
        i++;
      }
      if (i < len && code[i] === '`') i++;
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]++;
        i++;
        continue;
      }
      if (ch === '}') {
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          i++;
          while (i < len && code[i] !== '`') {
            if (code[i] === '\\') {
              i += 2;
              continue;
            }
            if (code[i] === '$' && code[i + 1] === '{') {
              templateBraceDepths.push(0);
              i += 2;
              break;
            }
            i++;
          }
          if (i < len && code[i] === '`') i++;
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1]--;
        i++;
        continue;
      }
    }
    if (ch === '{' || ch === '}') {
      braces.push({ char: ch, index: i });
    }
    i++;
  }
  return braces;
}

function expandEjsRemovalSpan(text, tagStart, tagEnd) {
  const prevNl = text.lastIndexOf('\n', tagStart - 1);
  const lineStart = prevNl < 0 ? 0 : prevNl + 1;
  const beforeOnLine = text.slice(lineStart, tagStart);
  const afterMatch = /^[ \t]*(\r?\n|$)/.exec(text.slice(tagEnd));
  if (afterMatch && /^[ \t]*$/.test(beforeOnLine)) {
    return [lineStart, tagEnd + afterMatch[0].length];
  }
  if (afterMatch && afterMatch[1] && /^[ \t]*System:[ \t]*$/.test(beforeOnLine)) {
    return [tagStart, tagEnd + afterMatch[0].length];
  }
  const inlineWs = /^[ \t]*\r?\n?/.exec(text.slice(tagEnd));
  return [tagStart, tagEnd + (inlineWs && beforeOnLine.trim() === '' ? inlineWs[0].length : 0)];
}

/**
 * Starting at `fromIndex`, walk subsequent EJS statement tags (`<%` / `<%_`),
 * respecting nested non-combat `{ ... }` scopes, and consume `openCount`
 * unmatched closing `}` braces that closed the just-removed combat opener.
 */
function consumeMatchingEjsClosers(text, fromIndex, openCount) {
  if (openCount <= 0) return { text, removedClosers: 0 };
  const tagRe = /<%([_%=-]?)([\s\S]*?)([-_]?)%>/g;
  tagRe.lastIndex = fromIndex;
  let localDepth = 0;
  let remaining = openCount;
  const tagEdits = [];
  let match;

  while (remaining > 0 && (match = tagRe.exec(text)) !== null) {
    const prefix = match[1];
    const code = match[2];
    const suffix = match[3];
    if (prefix === '=' || prefix === '-' || prefix === '#') continue;

    const braces = scanJsBracePositions(code);
    if (!braces.length) continue;

    const consumedRanges = [];
    for (let bIdx = 0; bIdx < braces.length; bIdx++) {
      const b = braces[bIdx];
      if (b.char === '{') {
        localDepth++;
      } else if (localDepth > 0) {
        localDepth--;
      } else if (remaining > 0) {
        // Check if this `}` is immediately followed by `else` in the same tag
        const tailAfterBrace = code.slice(b.index + 1);
        const elseIfMatch = /^(\s*)else(\s+if\b)/.exec(tailAfterBrace);
        const bareElseMatch = !elseIfMatch ? /^(\s*else\s*)\{/.exec(tailAfterBrace) : null;
        if (elseIfMatch) {
          // `} else if (...) {` -> `if (...) {` (consumes `}` + `else`, new `{` stays as normal `if`? Wait: unwrap or keep `if`)
          consumedRanges.push([b.index, b.index + 1 + elseIfMatch[1].length + 4]);
          remaining--;
        } else if (bareElseMatch && bIdx + 1 < braces.length && braces[bIdx + 1].char === '{') {
          // `} else {` -> unwrap `else` body too by consuming `} else {` and keeping `remaining` at 1 for its closing `}`
          consumedRanges.push([b.index, braces[bIdx + 1].index + 1]);
          bIdx++;
        } else {
          consumedRanges.push([b.index, b.index + 1]);
          remaining--;
        }
        if (remaining === 0 && localDepth === 0) break;
      }
    }

    if (consumedRanges.length > 0) {
      let nextCode = code;
      for (let k = consumedRanges.length - 1; k >= 0; k--) {
        const [rs, re] = consumedRanges[k];
        nextCode = nextCode.slice(0, rs) + nextCode.slice(re);
      }
      tagEdits.push({
        tagStart: match.index,
        tagEnd: match.index + match[0].length,
        prefix,
        suffix,
        nextCode,
        consumedCount: consumedRanges.length,
      });
    }
  }

  let out = text;
  let removedClosers = 0;
  for (let i = tagEdits.length - 1; i >= 0; i--) {
    const e = tagEdits[i];
    removedClosers += e.consumedCount;
    const trimmed = e.nextCode.trim();
    if (!trimmed) {
      const [ rmStart, rmEnd ] = expandEjsRemovalSpan(out, e.tagStart, e.tagEnd);
      out = out.slice(0, rmStart) + out.slice(rmEnd);
    } else if (/^\}(?:\s*\})*$/.test(trimmed)) {
      const count = (trimmed.match(/\}/g) || []).length;
      const rebuilt = `<%${e.prefix} ${Array(count).fill('}').join(' ')} ${e.suffix}%>`;
      out = out.slice(0, e.tagStart) + rebuilt + out.slice(e.tagEnd);
    } else {
      const rebuilt = `<%${e.prefix}${e.nextCode}${e.suffix}%>`;
      out = out.slice(0, e.tagStart) + rebuilt + out.slice(e.tagEnd);
    }
  }

  return { text: out, removedClosers };
}

export function stripCombatGates(text, log = [], where = '协议') {
  const orig = text;
  if (!text || !text.includes('isCombatActive')) {
    return { text: text ?? '', changed: false };
  }
  let out = text;
  let probeCount = 0;
  let condCount = 0;
  let removedClosers = 0;

  // Iteratively strip EJS statement tags referencing `isCombatActive` and
  // immediately consume ONLY their lexically paired closing `}` braces.
  let guard = 0;
  let searchFrom = 0;
  while (guard++ < 128) {
    const tagRe = /<%([_%=-]?)([\s\S]*?)([-_]?)%>/g;
    tagRe.lastIndex = searchFrom;
    let found = null;
    let m;
    while ((m = tagRe.exec(out)) !== null) {
      const prefix = m[1];
      const code = m[2];
      if (prefix === '=' || prefix === '-' || prefix === '#') continue;
      if (/\bisCombatActive\b/.test(code)) {
        found = m;
        break;
      }
    }
    if (!found) break;

    const code = found[2];
    const braces = scanJsBracePositions(code);
    const netOpen = braces.reduce((acc, b) => acc + (b.char === '{' ? 1 : -1), 0);
    const isMultiLineOrDecl = code.includes('\n') || /\b(?:let|var|const)\s+isCombatActive\b/.test(code);
    if (isMultiLineOrDecl) probeCount++;
    else condCount++;

    const [rmStart, rmEnd] = expandEjsRemovalSpan(out, found.index, found.index + found[0].length);
    out = out.slice(0, rmStart) + out.slice(rmEnd);

    if (netOpen > 0) {
      const closed = consumeMatchingEjsClosers(out, rmStart, netOpen);
      out = closed.text;
      removedClosers += closed.removedClosers;
    }
    searchFrom = rmStart;
  }

  if (probeCount > 0) {
    log.push(`${where}：删除 isCombatActive 战斗探测 EJS${probeCount > 1 ? ` ×${probeCount}` : ''}`);
  }
  if (condCount > 0) {
    log.push(`${where}：清掉 ${condCount} 行 isCombatActive 条件`);
  }
  if (removedClosers > 0) {
    log.push(`${where}：删除 ${removedClosers} 行孤立的 <%_ } _%> 闭合`);
  }

  return { text: out, changed: out !== orig };
}

export function stripMainProtocolText(text, log = []) {
  const orig = text;
  let c = text;
  const ejsLogs = [];

  // Strip combat EJS gates first while EJS `{ ... }` scopes are lexically intact.
  c = stripCombatGates(c, ejsLogs, '正文协议').text;

  // a) Remove precombat_output section.
  const preSpan = sectionSpan(c, 'precombat_output');
  if (preSpan) {
    c = c.slice(0, preSpan[0]) + c.slice(preSpan[1]);
    log.push('正文协议：删除 precombat_output 段');
  }

  // b) Replace combat_output -> combat_sandbox_output.
  const combatSpan = sectionSpan(c, 'combat_output');
  if (combatSpan) {
    const oldBlock = c.slice(combatSpan[0], combatSpan[1]);
    const suffix = extractDifficultySuffix(oldBlock);
    const tail = c.slice(combatSpan[1]);
    const sep = tail.trimStart().startsWith('---') ? '\n---\n' : '\n';
    c = c.slice(0, combatSpan[0]) + SANDBOX_OUTPUT_PREFIX + suffix + sep + tail.replace(/^\n+/, '');
    log.push('正文协议：combat_output → combat_sandbox_output（只出 <battle_init>）');
  }

  // c) pipeline: strip PRE_ROLL_LOCK -> DICE_LEDGER -> and note CRAFT branch.
  const pipeMatch = /^(  pipeline: )([^\n]*)$/m.exec(c);
  if (pipeMatch) {
    let pipe = pipeMatch[2].replace(/^PRE_ROLL_LOCK\s*->\s*DICE_LEDGER\s*->\s*/, 'ENTRY_GATE -> ');
    pipe = pipe.replace('ENTRY_GATE -> ENTRY_GATE ->', 'ENTRY_GATE ->');
    if (c.includes('CRAFT') && !pipe.includes('CRAFT分支')) {
      pipe += '；CRAFT分支在出面板前额外执行 SCOPE_LOCK -> DICE_LEDGER';
    }
    if (pipe !== pipeMatch[2]) {
      const valStart = pipeMatch.index + pipeMatch[1].length;
      c = c.slice(0, valStart) + pipe + c.slice(valStart + pipeMatch[2].length);
      log.push(`正文协议：pipeline → ${pipe.slice(0, 72)}`);
    }
  }

  // d) entry_gate: precombat/combat -> sandbox_init/sandbox_report.
  if (/^    (precombat|combat):/m.test(c)) {
    c = c.replace(/^    precombat:[^\n]*\n/gm, '');
    c = c.replace(/^    combat:[^\n]*\n/gm, '');
    const craftMatch = /^    craft:/m.exec(c);
    if (craftMatch) {
      c = c.slice(0, craftMatch.index) + SANDBOX_ENTRY_GATE + '\n' + c.slice(craftMatch.index);
    }
    log.push('正文协议：entry_gate precombat/combat → sandbox_init/sandbox_report');
  }

  // e) boundary
  const targetBoundary = '    boundary: 待定结果及其后续不算已触发，普通新事件触发专用流程时也止于入口';
  let boundaryChanged = false;
  c = c.replace(/^    boundary: .*$/m, m => {
    if (m !== targetBoundary) boundaryChanged = true;
    return targetBoundary;
  });
  if (boundaryChanged) {
    log.push('正文协议：boundary 去掉「保留未完回合/阶段」');
  }

  // f) source_policy.allow += 沙盘战报
  const allowMatch = /^(    allow: )([^\n]*)$/m.exec(c);
  if (allowMatch && !allowMatch[2].includes('沙盘战报')) {
    const valEnd = allowMatch.index + allowMatch[0].length;
    c = c.slice(0, valEnd) + '、沙盘战报' + c.slice(valEnd);
    log.push('正文协议：source_policy.allow += 沙盘战报');
  }

  // g) output bullets cleanup
  const targetBullet1 = '    - 每面板前仅一个对应`<!-- ${item/task/char/craft/evolve}Sheet:... -->`（`<battle_init>`无需前置数据单），按其模板填写；数据冲突按有效来源与公式纠正';
  let bullet1Changed = false;
  c = c.replace(/^    - 继承已确定的`PRE_ROLL_LOCK`\/`DICE_LEDGER`[^\n]*$/m, m => {
    if (m !== targetBullet1) bullet1Changed = true;
    return targetBullet1;
  });
  if (bullet1Changed) {
    log.push('正文协议：output bullet1 → 无战斗前置数据单');
  }
  c = c.replace(/^(\s*- 每面板前仅一个对应`<!-- \$\{[^}]*\}\/char\/)action\//gm, '$1');
  c = c.replaceAll(
    '<!-- ${item/task/char/action/craft/evolve}Sheet:... -->',
    '<!-- ${item/task/char/craft/evolve}Sheet:... -->',
  );
  c = c.replaceAll(
    '；战斗与生产面板按<战斗协议>/<生产制作协议>模板完整输出一次，依数据单的决策、数值与骰值逐行代入，每行只写算式与结果，不重新决策、掷骰或重复结算；同式只展开一次，逐目标差异逐一写出；算出的结果即为定论',
    '；生产面板按<生产制作协议>模板完整输出一次，依数据单的阶段、数值与骰值逐行代入，每行只写算式与结果，不重新决策、掷骰或重复结算；同式只展开一次，算出的结果即为定论',
  );

  // h) Remove [REFLECT] combat-panel transition bullet.
  c = c.replace(/^\s*- 战斗面板闭合后，先以一到两句叙事承接该槽[^\n]*\n/gm, '');

  log.push(...ejsLogs);
  return { text: c, changed: c !== orig };
}

export function stripWordcountText(text, log = []) {
  const orig = text;
  let c = text;
  let insertPos = -1;

  // Strip paired `isCombatActive` EJS probes/gates BEFORE removing XML blocks so
  // non-combat EJS blocks elsewhere in squashed messages are never touched.
  const ejsRes = stripCombatGates(c, [], '语言与字数');
  const ejsChanged = ejsRes.changed;
  if (ejsChanged) c = ejsRes.text;

  if (c.includes('<combat_pacing')) {
    const r = stripXmlBlock(c, 'combat_pacing');
    if (r.count > 0) {
      c = r.text;
      if (insertPos < 0) insertPos = r.firstIndex;
      log.push('语言与字数：删除 <combat_pacing>（单次推送回合数上限）');
    }
  }
  if (c.includes('<dice_integrity')) {
    const r = stripXmlBlock(c, 'dice_integrity');
    if (r.count > 0) {
      c = r.text;
      if (insertPos < 0) insertPos = r.firstIndex;
      log.push('语言与字数：删除 <dice_integrity>（战前锁骰）');
    }
  }
  if (ejsChanged) {
    log.push('语言与字数：删除 isCombatActive 战斗状态探测 EJS');
  }

  if (!c.includes('<craft_dice_integrity')) {
    let inserted = false;
    if (insertPos >= 0) {
      const pos = Math.min(insertPos, c.length);
      const localSetvar = /^[ \t\r\n]*(\{\{\/setvar\}\}|<\/setvar>)/.exec(c.slice(pos));
      if (localSetvar) {
        const anchorIdx = pos + localSetvar[0].length - localSetvar[1].length;
        const before = c.slice(0, pos).replace(/[ \t]+$/, '');
        const sep = before.length && !before.endsWith('\n') ? '\n' : '';
        c = before + sep + CRAFT_DICE + '\n' + c.slice(anchorIdx);
        inserted = true;
      } else {
        const before = c.slice(0, pos);
        const after = c.slice(pos);
        const leadingNl = before.length && !before.endsWith('\n') ? '\n' : '';
        const trailingNl = after.length && !after.startsWith('\n') ? '\n' : '';
        c = before + leadingNl + CRAFT_DICE + trailingNl + after;
        inserted = true;
      }
    } else {
      for (const anchor of ['{{/setvar}}', '</setvar>']) {
        const idx = c.indexOf(anchor);
        if (idx >= 0) {
          c = c.slice(0, idx) + CRAFT_DICE + '\n' + c.slice(idx);
          inserted = true;
          break;
        }
      }
    }
    if (inserted) {
      log.push('语言与字数：追加 <craft_dice_integrity>（只约束生产骰）');
    }
  }

  return { text: c, changed: c !== orig };
}

export function stripCotText(text, log = [], where = '思维链') {
  const orig = text;
  let c = text;
  const ejsLogs = [];

  // Strip paired `isCombatActive` EJS gates first while EJS scopes are intact.
  c = stripCombatGates(c, ejsLogs, where).text;

  // a) Replace 2_action_info block.
  const actionMatch = /^- 2_action_info=/m.exec(c);
  if (actionMatch) {
    const bodyStart = actionMatch.index + actionMatch[0].length;
    const rest = c.slice(bodyStart);
    const nxt = /^- 3_New Character Info/m.exec(rest) || /^- \d+_\w+/m.exec(rest);
    const end = nxt ? bodyStart + nxt.index : c.length;
    if (!c.slice(actionMatch.index, end).includes('SANDBOX_INIT')) {
      c = c.slice(0, actionMatch.index) + SANDBOX_ACTION_INFO + c.slice(end);
      log.push(`${where}：2_action_info → 沙盘版（SCOPE_LOCK 只锁初始化与生产）`);
    }
  }

  // b) Enum renames.
  for (const [from, to] of [
    ['PRECOMBAT|COMBAT|CRAFT', 'SANDBOX_INIT|SANDBOX_REPORT|CRAFT'],
    ['PRECOMBAT|COMBAT', 'SANDBOX_INIT|SANDBOX_REPORT'],
    ['PRECOMBAT→', 'SANDBOX_INIT→'],
    ['COMBAT→', 'SANDBOX_REPORT→'],
    ['COMBAT_BOUNDARY_LOCKED', 'SANDBOX_SCOPE'],
  ]) {
    c = c.replaceAll(from, to);
  }

  // c) Boundary line.
  let boundaryChanged = false;
  c = c.replace(/^Boundary：[^\n]*$/m, m => {
    if (m !== SANDBOX_BOUNDARY) boundaryChanged = true;
    return SANDBOX_BOUNDARY;
  });
  if (boundaryChanged) {
    log.push(`${where}：Boundary 去掉战斗预排`);
  }

  // d) 5_Mode Style
  c = c.replace(/^(\s*- 5_Mode Style: \[)COMBAT(\/[^\]]*)\]/gm, '$1SANDBOX_INIT/SANDBOX_REPORT$2]');

  // e) Residual actionSheet wording.
  c = c.replaceAll('actionSheet', '对应数据单');

  log.push(...ejsLogs);
  return { text: c, changed: c !== orig };
}

export function stripCombatCommandBlocks(text, log = []) {
  const orig = text;
  let c = text;
  COMBAT_COMMAND_BLOCK_RE.lastIndex = 0;
  if (!COMBAT_COMMAND_BLOCK_RE.test(c)) {
    return { text: c, changed: false };
  }
  const ejsLogs = [];
  c = stripCombatGates(c, ejsLogs, '战斗指挥').text;
  let count = 0;
  COMBAT_COMMAND_BLOCK_RE.lastIndex = 0;
  c = c.replace(COMBAT_COMMAND_BLOCK_RE, () => {
    count++;
    return '';
  });
  if (count > 0) {
    log.push(`战斗指挥：剥离 <combat_command_protocols> 块${count > 1 ? ` ×${count}` : ''}`);
    log.push(...ejsLogs);
  }
  return { text: c, changed: c !== orig };
}

function isLegacyCombatXmlSection(tagName, inner) {
  if (hasSandboxProtection(inner)) return false;
  if (tagName === '战斗协议') {
    return countEntryFingerprints(inner) >= 2 || (inner.includes('{战况总览}') && inner.includes('{战斗结算}'));
  }
  if (tagName === '战斗协议概览') {
    return inner.includes('{战况总览}') || inner.includes('战意判定') || countEntryFingerprints(inner) >= 1;
  }
  if (tagName === '战前资源推演') {
    return inner.includes('{战前资源推演}') || inner.includes('{站位与距离}');
  }
  return false;
}

function hasLegacyCombatXmlBlock(text) {
  for (const tagName of ['战斗协议', '战斗协议概览', '战前资源推演']) {
    if (!text.includes(`<${tagName}>`)) continue;
    const re = new RegExp(
      `^[ \\t]*(?:System:[ \\t]*)?<${tagName}>[ \\t]*\\r?\\n((?:(?!<${tagName}>)[\\s\\S])*?)^[ \\t]*<\\/${tagName}>[ \\t]*\\r?\\n?`,
      'gm',
    );
    let m;
    while ((m = re.exec(text)) !== null) {
      if (isLegacyCombatXmlSection(tagName, m[1])) return true;
    }
  }
  return false;
}

export function stripLegacyCombatXmlBlocks(text, log = []) {
  if (!hasLegacyCombatXmlBlock(text)) {
    return { text, changed: false };
  }
  const orig = text;
  const ejsLogs = [];
  let c = stripCombatGates(text, ejsLogs, '战斗条目').text;
  let strippedAny = false;

  for (const tagName of ['战斗协议', '战斗协议概览', '战前资源推演']) {
    if (!c.includes(`<${tagName}>`)) continue;
    const re = new RegExp(
      `^[ \\t]*(?:System:[ \\t]*)?<${tagName}>[ \\t]*\\r?\\n((?:(?!<${tagName}>)[\\s\\S])*?)^[ \\t]*<\\/${tagName}>[ \\t]*\\r?\\n?`,
      'gm',
    );
    let count = 0;
    c = c.replace(re, (full, inner) => {
      if (!isLegacyCombatXmlSection(tagName, inner)) return full;
      count++;
      return '';
    });
    if (count > 0) {
      strippedAny = true;
      log.push(`战斗条目：剥离旧版 <${tagName}> 块${count > 1 ? ` ×${count}` : ''}`);
    }
  }

  if (strippedAny) {
    c = c.replace(/^[ \t]*(?:System:[ \t]*)?<战斗协议未激活>[ \t]*\r?\n?/gm, '');
    log.push(...ejsLogs);
  }
  return { text: c, changed: c !== orig };
}

function hasSandboxProtection(text) {
  return SANDBOX_PROTECT_MARKERS.some(marker => text.includes(marker));
}

function isStructuralFatedText(text) {
  return (
    text.includes('core_contract:')
    || text.includes('<gametxt_module_protocols')
    || text.includes('<VOID_body_protocols')
    || text.includes('2_action_info=')
    || text.includes('<recorder_thinking>')
  );
}

export function hasFatedPresetFingerprint(text) {
  if (!text) return false;
  if (text.includes('core_contract:') && (
    text.includes('combat_output:')
    || text.includes('precombat_output:')
    || text.includes('combat_sandbox_output:')
    || text.includes('PRE_ROLL_LOCK')
    || text.includes('<gametxt_module_protocols')
  )) return true;
  if (text.includes('<combat_pacing') || text.includes('<dice_integrity')) return true;
  if (text.includes('2_action_info=') && (
    text.includes('PRE_ROLL_LOCK') || text.includes('PRECOMBAT|COMBAT') || text.includes('SANDBOX_INIT')
  )) return true;
  COMBAT_COMMAND_BLOCK_RE.lastIndex = 0;
  if (COMBAT_COMMAND_BLOCK_RE.test(text)) return true;
  if (text.includes('Boundary：') && text.includes('PRE_ROLL_LOCK')) return true;
  if (hasLegacyCombatXmlBlock(text)) return true;
  return false;
}

const ALLOWED_COMBAT_ONLY_XML_TAGS = new Set([
  'action_info', 'bp', 'user', 'combat_pacing', 'dice_integrity',
  'combat_command_protocols', '战斗协议', '战斗协议概览', '战前资源推演', '战斗协议未激活',
]);

function hasNonCombatXmlBlock(text) {
  const re = /^[ \t]*<([A-Za-z_\u4e00-\u9fa5&][\w\u4e00-\u9fa5&-]*)\b[^>]*>/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (!ALLOWED_COMBAT_ONLY_XML_TAGS.has(m[1])) return true;
  }
  return false;
}

function countEntryFingerprints(text) {
  let hits = 0;
  for (const fp of ENTRY_FINGERPRINTS) {
    if (text.includes(fp)) hits++;
  }
  return hits;
}

/**
 * Wash a single prompt text block (handles both standalone and squashed system messages).
 */
export function washPromptText(text, options = {}) {
  const {
    role = 'system',
    where = '思维链',
    log = [],
    requireFingerprint = false,
    preventDrop = false,
  } = options;
  if (typeof text !== 'string' || !text) {
    return { text: text ?? '', changed: false, dropped: false, matchedFated: false };
  }

  let out = text;
  let matchedFated = hasFatedPresetFingerprint(out);

  // Never touch assistant chat history messages.
  if (role === 'assistant') {
    return { text: out, changed: false, dropped: false, matchedFated: false };
  }

  // For user messages (or flat text-completion prompts), only transform if Fated structural markers exist.
  if ((role !== 'system' || requireFingerprint) && !matchedFated) {
    return { text: out, changed: false, dropped: false, matchedFated: false };
  }

  // 1) Strip <combat_command_protocols> blocks first (handles both standalone and squashed).
  if (out.includes('<combat_command_protocols')) {
    const cmdRes = stripCombatCommandBlocks(out, log);
    if (cmdRes.changed) {
      matchedFated = true;
      out = cmdRes.text;
      if (!out.trim()) {
        if (preventDrop) return { text: '', changed: true, dropped: false, matchedFated: true };
        return { text: '', changed: true, dropped: true, matchedFated: true };
      }
    }
  }

  // 1b) Strip legacy standalone XML combat entries (<战斗协议> / <战斗协议概览> / <战前资源推演>),
  // preserving sandbox worldbook versions and surrounding squashed lore.
  if (out.includes('<战斗协议') || out.includes('<战前资源推演>')) {
    const legRes = stripLegacyCombatXmlBlocks(out, log);
    if (legRes.changed) {
      matchedFated = true;
      out = legRes.text;
      if (!out.trim()) {
        if (preventDrop) return { text: '', changed: true, dropped: false, matchedFated: true };
        return { text: '', changed: true, dropped: true, matchedFated: true };
      }
    }
  }

  // 2) Main protocol (core_contract:).
  if (out.includes('core_contract:')) {
    matchedFated = true;
    out = stripMainProtocolText(out, log).text;
  }

  // 3) Wordcount / dice integrity (<combat_pacing> / <dice_integrity>).
  if (out.includes('<combat_pacing') || out.includes('<dice_integrity')) {
    matchedFated = true;
    out = stripWordcountText(out, log).text;
  }

  // 4) CoT protocol (2_action_info= or Boundary：+PRE_ROLL_LOCK).
  if (out.includes('2_action_info=') || (out.includes('Boundary：') && out.includes('PRE_ROLL_LOCK'))) {
    matchedFated = true;
    out = stripCotText(out, log, where).text;
  }

  // 5) Legacy combat-only standalone system message drop (strictly guarded against
  // sandbox worldbook, structural Fated entries, and squashed multi-entry lore).
  if (
    role === 'system'
    && !preventDrop
    && !isStructuralFatedText(out)
    && !hasSandboxProtection(out)
    && !hasNonCombatXmlBlock(out)
    && countEntryFingerprints(out) >= 2
  ) {
    log.push('战斗条目：屏蔽命定原版战斗专属系统消息');
    return { text: '', changed: true, dropped: true, matchedFated: true };
  }

  return { text: out, changed: out !== text, dropped: false, matchedFated };
}

export function checkResidueInText(text) {
  const hits = {};
  if (typeof text !== 'string' || !text) return hits;
  for (const marker of COMBAT_MARKERS) {
    let count = 0;
    let pos = 0;
    while ((pos = text.indexOf(marker, pos)) >= 0) {
      count++;
      pos += marker.length;
    }
    if (count > 0) hits[marker] = count;
  }
  return hits;
}

/**
 * Wash an OpenAI-style `chat` / `messages` array in-place.
 * Non-Fated conversations pass through untouched.
 */
export function washChatMessages(messages, options = {}) {
  const actions = [];
  if (!Array.isArray(messages) || !messages.length) {
    return { matchedFated: false, changed: false, modifiedCount: 0, droppedCount: 0, actions };
  }

  // Quick pre-scan: only activate if at least one non-assistant message carries a Fated preset fingerprint
  // (or a legacy combat-only system message when explicitly allowed).
  let matchedFated = false;
  for (const msg of messages) {
    if (!msg || msg.role === 'assistant') continue;
    const textParts = typeof msg.content === 'string'
      ? [msg.content]
      : Array.isArray(msg.content)
        ? msg.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text)
        : [];
    if (textParts.some(hasFatedPresetFingerprint)) {
      matchedFated = true;
      break;
    }
  }

  if (!matchedFated) {
    return { matchedFated: false, changed: false, modifiedCount: 0, droppedCount: 0, actions };
  }

  let modifiedCount = 0;
  let droppedCount = 0;
  const dropIndices = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role === 'assistant') continue;
    const role = msg.role || 'system';

    if (typeof msg.content === 'string') {
      const res = washPromptText(msg.content, { role, log: actions });
      if (res.dropped) {
        dropIndices.push(i);
        droppedCount++;
      } else if (res.changed) {
        msg.content = res.text;
        modifiedCount++;
      }
    } else if (Array.isArray(msg.content)) {
      let partChanged = false;
      let hasTextPart = false;
      const nextParts = [];
      for (const part of msg.content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          hasTextPart = true;
          const res = washPromptText(part.text, { role, log: actions });
          if (res.dropped || (res.changed && !res.text.trim())) {
            partChanged = true;
            continue;
          }
          if (res.changed) {
            part.text = res.text;
            partChanged = true;
          }
          nextParts.push(part);
        } else {
          nextParts.push(part);
        }
      }
      if (hasTextPart && nextParts.length === 0) {
        dropIndices.push(i);
        droppedCount++;
      } else if (partChanged) {
        msg.content.splice(0, msg.content.length, ...nextParts);
        modifiedCount++;
      }
    }
  }

  // Splice dropped messages in reverse order to preserve the original array reference.
  for (let i = dropIndices.length - 1; i >= 0; i--) {
    messages.splice(dropIndices[i], 1);
  }

  return {
    matchedFated: true,
    changed: modifiedCount > 0 || droppedCount > 0,
    modifiedCount,
    droppedCount,
    actions,
  };
}

/**
 * Pure preset-JSON washer matching `strip_combat.py` (used for parity testing;
 * never called on live ST preset persistence).
 */
export function washPresetData(preset) {
  const data = structuredClone(preset);
  const log = [];
  const prompts = Array.isArray(data?.prompts) ? data.prompts : [];
  const main = prompts.find(p => {
    const c = p?.content || '';
    return c.includes('core_contract:') && (c.includes('combat_output:') || c.includes('combat_sandbox_output:'));
  }) || prompts.find(p => ['📚 正文协议', '📜 正文协议', '📚 正文协议@Fiona＆cancannide'].includes(normalizePromptName(p?.name)));

  if (!main) {
    return { data: null, log: ['✗ 找不到含 core_contract / combat_output 的正文协议条目，放弃改造'] };
  }

  const mainRes = stripMainProtocolText(main.content || '', log);
  if (mainRes.changed) main.content = mainRes.text;
  const touched = new Set([main.identifier]);

  for (const p of prompts) {
    const c = p?.content || '';
    if (c.includes('<combat_pacing') || c.includes('<dice_integrity')) {
      const r = stripWordcountText(c, log);
      if (r.changed) p.content = r.text;
      touched.add(p.identifier);
    }
    if (normalizePromptName(p?.name).startsWith('🧠 ') && (c.includes('2_action_info=') || c.includes('PRE_ROLL_LOCK'))) {
      const r = stripCotText(c, log, normalizePromptName(p.name));
      if (r.changed) p.content = r.text;
      touched.add(p.identifier);
    }
  }

  for (const p of prompts) {
    const name = p?.name || '';
    const content = p?.content || '';
    if (normalizePromptName(name).startsWith('Agent')) continue;
    if (touched.has(p.identifier)) continue;
    const byName = ENTRY_NAME_RE.test(name);
    const hits = countEntryFingerprints(content);
    if (byName || hits >= 2) {
      p.enabled = false;
      log.push(`关闭战斗条目：${name}`);
    }
  }

  const scripts = data?.extensions?.tavern_helper?.scripts || [];
  for (const s of scripts) {
    if (SCRIPT_NAME_RE.test(s?.name || '') && s?.enabled) {
      s.enabled = false;
      log.push(`关闭战斗脚本：${s.name}`);
    }
  }

  return { data, log };
}

/**
 * Read-only detection of enabled legacy combat scripts bundled in the active preset.
 * Never mutates the preset.
 */
export function detectLegacyCombatScripts(preset) {
  const scripts = preset?.extensions?.tavern_helper?.scripts;
  if (!Array.isArray(scripts)) return [];
  return scripts
    .filter(s => s && s.enabled !== false && SCRIPT_NAME_RE.test(String(s.name ?? '')))
    .map(s => String(s.name));
}

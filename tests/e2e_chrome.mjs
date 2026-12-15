// @tier L3 | module: e2e_chrome
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { fixtureWorldbookVersion } from './_helpers/versions.mjs';
import { buildScenario } from '../src/presets/scenarios.js';
import { createGameAPI } from '../src/api/game_api.js';
import { currentUnit } from '../src/core/combat.js';
import { updatePoolCurrent } from '../src/core/vm-pools.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const installVersionFixture = send => send('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input?.url ?? input, document.baseURI);
      if (url.origin === 'https://raw.githubusercontent.com' && url.pathname === '/a398276230-debug/fated-tactical-game/master/worldbook-version.json') {
        return Promise.resolve(Response.json({ worldbookVersion: ${JSON.stringify(fixtureWorldbookVersion)} }));
      }
      if (url.origin === 'https://data.jsdelivr.com' && url.pathname === '/v1/package/gh/a398276230-debug/fated-tactical-game') {
        return Promise.resolve(Response.json({ tags: { latest: '0.5.7' }, versions: ['0.5.7', '0.5.4'] }));
      }
      if (url.origin === 'https://api.github.com' && url.pathname === '/repos/a398276230-debug/fated-tactical-game/tags') {
        return Promise.resolve(Response.json([{ name: 'v0.5.7' }, { name: 'worldbook-' + ${JSON.stringify(fixtureWorldbookVersion)} }]));
      }
      return nativeFetch(input, init);
    };
  })()`,
});
const until = async (probe, description) => {
  for (let i = 0; i < 120; i++) {
    const answer = await probe();
    if (answer) return answer;
    await pause(50);
  }
  throw new Error(`超时：${description}`);
};

test('真实 Chrome：开局、移动、击杀、祭坛、技能、AI、沙盒、下载/导入、窄屏与刷新', { timeout: 90000 }, async t => {
  const normalizationRequests = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
      if (url.pathname === '/csrf-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ token: 'test-csrf' }));
        return;
      }
      if (url.pathname.startsWith('/api/backends/chat-completions/')) {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        if (body.custom_url === 'https://normalization.example.test/v1') {
          const valid = req.method === 'POST' && req.headers['x-csrf-token'] === 'test-csrf'
            && body.chat_completion_source === 'custom'
            && JSON.parse(body.custom_include_headers).Authorization === 'Bearer normalization-test';
          let data;
          if (!valid) data = { error: { message: 'unexpected normalization credentials' } };
          else if (url.pathname.endsWith('/status')) data = { data: [{ id: 'normalization-model' }] };
          else if (body.model !== 'normalization-model') data = { error: { message: 'unexpected normalization model' } };
          else if (body.messages.at(-1).content === '只回复 OK') data = { choices: [{ message: { content: 'OK' } }] };
          else {
            normalizationRequests.push(body.messages);
            const content = '<std_audit>ok</std_audit>\n' + (normalizationRequests.length === 2 ? '{"patch":[]}' : JSON.stringify({ patch: [
              { op: 'replace', path: '/units/p1/armor', value: 7 },
              { op: 'replace', path: '/skills/missing/rules', value: [{ op: 'bad_op' }] },
            ], unresolved: ['模拟待处理项'] }));
            data = { choices: [{ message: { content } }] };
          }
          res.writeHead(data.error ? 400 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
          return;
        }
        const valid = req.method === 'POST' && req.headers['x-csrf-token'] === 'test-csrf'
          && body.chat_completion_source === 'custom' && body.custom_url === 'https://upstream.example.test/v1'
          && JSON.parse(body.custom_include_headers).Authorization === 'Bearer aux-test';
        const data = url.pathname.endsWith('/status') ? { data: [{ id: 'aux-model' }] }
          : body.model === 'aux-model' ? { choices: [{ message: { content: 'OK' } }] } : { error: { message: 'unexpected model' } };
        res.writeHead(valid ? 200 : 400, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
        return;
      }
      const path = resolve(root, `.${url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)}`);
      if (!path.startsWith(resolve(root) + sep)) { res.writeHead(403).end(); return; }
      const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' }[extname(path)];
      res.writeHead(200, { 'Content-Type': `${type ?? 'application/octet-stream'}; charset=utf-8` }).end(await readFile(path));
    } catch { if (!res.headersSent) res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = await mkdtemp(join(tmpdir(), 'fated-chrome-'));
  const child = spawn(chrome, ['--headless=new','--disable-gpu','--disable-extensions','--no-first-run','--remote-debugging-port=0',
    `--user-data-dir=${profile}`,'--window-size=1440,1000','about:blank'], { stdio: 'ignore' });
  let spawnError;
  child.on('error', e => { spawnError = e; });
  let socket;
  t.after(async () => {
    socket?.close();
    child.kill();
    server.close();
    await pause(400);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });
  const port = await until(async () => {
    if (spawnError) throw spawnError;
    try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { return null; }
  }, 'Chrome CDP 端口');
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true });
  });
  let serial = 0;
  const responses = new Map(), pageErrors = [], consoleErrors = [];
  socket.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
      const reply = responses.get(m.id); responses.delete(m.id);
      if (m.error) reply.reject(new Error(`${reply.method}: ${m.error.message}`)); else reply.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map(a => a.description ?? a.value));
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(m.params.entry.text);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    responses.set(++serial, { method, resolve, reject }); socket.send(JSON.stringify({ id: serial, method, params }));
  });
  await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
  const run = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const get = s => `document.querySelector(${JSON.stringify(s)})`;
  const click = async (selector, hover = false) => {
    if (selector === '[data-tab="sandbox"]') {
      const isOpen = await run(`Boolean(document.querySelector('.fated-drawer-shell[data-drawer="open"]'))`);
      if (!isOpen) return;
      const toastBlocking = await run(`(() => {
        const el = document.querySelector('.fated-drawer-shell [data-close-drawer]');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.fated-toast'));
      })()`);
      if (toastBlocking) await click('.fated-toast footer button:last-child');
      await click('.fated-drawer-shell [data-close-drawer]');
      await pause(280);
      return;
    }
    // 新界面把次要控件收在抽屉里：先像玩家一样点开对应抽屉
    const drawer = await run(`(() => { const el = ${get(selector)}; for (let d = el?.parentElement?.closest('details:not([open])'); d; d = d.parentElement?.closest('details:not([open])')) d.open = true;
      const shell = el?.closest('.fated-drawer-shell');
      if (shell && shell.dataset.drawer !== 'open') return 'open-console';
      const closingShell = !shell && document.querySelector('.fated-drawer-shell[data-drawer="open"]');
      if (closingShell) document.querySelector('.fated-drawer-shell [data-close-drawer]')?.click();
      const d = el?.closest('aside[data-drawer]:not(.fated-drawer-shell)');
      const closingNative = !shell && !d && document.querySelector('aside[data-drawer]:not(.fated-drawer-shell):not([hidden])');
      if (closingNative) document.querySelector('aside[data-drawer]:not(.fated-drawer-shell):not([hidden]) [data-close-drawer]')?.click();
      if (d?.hidden) return d.dataset.drawer;
      return shell ? 'console' : closingShell ? 'closing-console' : closingNative ? 'closing-native' : null; })()`);
    if (drawer === 'open-console') { await click('[data-drawer-menu]'); await pause(280); }
    else if (drawer === 'console' || drawer === 'closing-console' || drawer === 'closing-native') await pause(280);
    else if (drawer) { await click(`[data-open-drawer="${drawer}"]`); await pause(280); }
    let box = await run(`(() => { const el = ${get(selector)}; if (!el) return null; el.scrollIntoView({block:'center',inline:'center'});
      const r=el.getBoundingClientRect(); const p=document.querySelector('.fated-tavern-panel')?.getBoundingClientRect(); const s=document.querySelector('.fated-drawer-shell')?.getBoundingClientRect(); return { x:r.left+r.width/2, y:r.top+r.height/2, clickable:!el.disabled && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)), panel:p && {left:p.left,right:p.right,width:p.width}, shell:s && {left:s.left,right:s.right,width:s.width} }; })()`);
    if (!box?.clickable) { await pause(280); box = await run(`(() => { const el = ${get(selector)}; if (!el) return null; const r=el.getBoundingClientRect(); return { x:r.left+r.width/2, y:r.top+r.height/2, clickable:!el.disabled && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)) }; })()`); }
    if (!box?.clickable && await run(`(() => {
      const el = ${get(selector)};
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.fated-toast'));
    })()`)) {
      await click('.fated-toast footer button:last-child');
      return click(selector, hover);
    }
    if (!box?.clickable) {
      await pause(120);
      box = await run(`(() => { const el = ${get(selector)}; if (!el) return null; const r=el.getBoundingClientRect(); const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); return { x:r.left+r.width/2, y:r.top+r.height/2, clickable:!el.disabled && el.contains(hit), hit:hit?.tagName + '.' + hit?.className }; })()`);
    }
    assert.ok(box?.clickable, `可点击 ${selector}: ${JSON.stringify(box)}`);
    const { x, y } = box;
    await send('Input.dispatchMouseEvent', { type:'mouseMoved', x, y });
    if (hover) return;
    await send('Input.dispatchMouseEvent', { type:'mousePressed', x, y, button:'left', clickCount:1 });
    await send('Input.dispatchMouseEvent', { type:'mouseReleased', x, y, button:'left', clickCount:1 });
  };
  const select = (selector, value) => run(`(() => { const input = ${get(selector)}; input.value=${JSON.stringify(value)}; input.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  const state = () => run('window.FatedTacticalGame.getBattleState()');
  const souls = async () => {
    const battle = await state();
    return battle.pools[battle.items['soulblade-lan'].pools.souls].current;
  };
  const actor = async () => { const s = await state(); return s.units[s.order[s.turn]]; };
  const cell = (x, y) => `#board [data-x="${x}"][data-y="${y}"]`;
  await installVersionFixture(send);
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/tavern.html` });
  await until(() => run('!!window.__fatedTacticalTavern'), '酒馆控制台加载');
  await run(`(async () => {
    const iframe = document.createElement('iframe');
    iframe.hidden = true;
    document.body.append(iframe);
    const bundle = await (await fetch('/dist/tavern.iife.js')).text();
    const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    window.SillyTavern = { substituteParams: macro => macro === '{{userAvatarPath}}' ? pixel : macro };
    window.getCurrentCharacterName = () => '头像测试卡';
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('status-avatar-db', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('avatars', { keyPath:'key' }).createIndex('scope_key', 'scope_key');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('avatars', 'readwrite');
        tx.objectStore('avatars').put({ key:'status:头像测试卡::partner::对手', scope_key:'status:头像测试卡', owner_type:'partner', owner_name:'对手', source_type:'upload', value:pixel });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
    window.hostEvents = new Map();
    window.eventOn = (name, fn) => { hostEvents.set(name, fn); return () => hostEvents.delete(name); };
    iframe.contentWindow.eval(bundle);
    const battle = '<battle_init>\\nbattle|1|chrome-host|酒馆联调|terrain|1\\nunit|p1|blue|mvu:主角|玩家|2,2\\nunit|e1|red|char_info|对手|7,7\\nunit|e2|red|char_info|对手|8,7\\n</battle_init>';
    window.battleFixture = battle;
    window.overlayFrame = iframe;
    window.overlayBundle = bundle;
    const messages = window.hostMessages = [
      {message_id:0, role:'assistant', message:'<char_info>{"name":"对手","原始资料校验":"对手私有原文","stats":{"agi":-20},"装备":{"木弩":{"类型":"武器","位置":"主手","标签":["弩","攻击: 10"],"效果":{"恒定发射":"以稳定机括发射钝头木矢，攻击力恒定为10。"}}}}</char_info>' + battle},
      {message_id:1, role:'assistant', message:'后续叙事'},
    ];
    window.hostCalls = [];
    window.emitMvuUpdate = () => hostEvents.get('mag_variable_update_ended')?.(Mvu.getMvuData({message_id:0}));
    window.getLastMessageId = () => messages.at(-1).message_id;
    window.getChatMessages = (range) => { window.hostRange = range; return messages; };
    window.Mvu = {getMvuData({message_id}) {
      hostCalls.push(message_id);
      // The new clauses belong to floor 4; reopening floor 0 reads its own equipment text.
      const effects = message_id >= 4 ? window.extraBowEffects : undefined;
      return {stat_data:{主角:{原始资料校验:'玩家私有原文',属性:{敏捷:50},生命值:{当前:window.narrativeHp ?? 321,上限:321},背包:window.battleBag,装备:{...window.reserveWeapons,旧弩:{类型:'武器',位置:'主手',标签:['弩','攻击: 14'],效果:{恒定拉距:'弩箭攻击恒定为10',...effects}}}}}};
    }};
    window.generateRaw = window.generateNormalization = async config => new Promise((resolve,reject) => {
      window.hostRequests ||= [];
      // Independent enemy lane. Keep the manually stepped transcript below specific to the player.
      const live=window.__fatedTacticalTavern.getState();
      const enemy=live.warnings.find(w=>w.unitId==='e1' && w.message.includes('恒定发射'));
      const warningSlot=config.ordered_prompts.find(m=>m.content.includes('待处理警告：'))?.content.split('待处理警告：').at(-1);
      if (enemy && warningSlot?.includes(JSON.stringify(enemy.message))) {
        const calls=window.enemyRequests??=[]; calls.push(config);
        if (calls.length<=2) return resolve('无有效补丁');
        const {unitId,originPath,message}=enemy, id=originPath.split('/').at(-1);
        return resolve('<std_audit>ok</std_audit>\\n' + JSON.stringify({patch:[{op:'replace',path:originPath+'/rules',resolves:[{unitId,originPath,message}],value:[...live.equipment[id].rules,
          {id:'fixed-shot',hook:'before_commit',filter:"event.actorId == self.id && event.actionType == 'attack' && event.weaponTemplateId == '"+id+"' && event.damageType == 'physical'",program:[{op:'mutate_event',patch:{finalAmount:10}}]}]}]}));
      }
      hostRequests.push(config);
      window.completeHostAI = () => {
        if (hostRequests.length === 1 || hostRequests.length === 2) return resolve('推理草稿：先分析冰冻箭和恒定发射，然后输出 {"patch":');
        const state = window.__fatedTacticalTavern.getState();
        const id = state.items[state.units.p1.mainHand].templateId;
        if (!config.ordered_prompts.some(m => m.role === 'system' && m.content.includes(JSON.stringify(id)) && m.content.includes('旧弩'))) return reject(new Error('系统槽位缺少战局装备快照'));
        const warning = state.warnings.find(w => w.message.includes('恒定拉距'));
        const resolves = warning ? [{unitId:warning.unitId, originPath:warning.originPath, message:warning.message}] : [];
        const fixedShot = templateId => ({
          id:'fixed-shot', hook:'before_commit',
          filter:"event.actorId == self.id && event.actionType == 'attack' && event.weaponTemplateId == '"+templateId+"' && event.damageType == 'physical'",
          program:[{op:'mutate_event',patch:{finalAmount:hostRequests.length === 6 ? 14 : 10}}],
        });
        const rulePatch = (path, resolves) => {
          const templateId = path.split('/').at(-1);
          return {op:'add',path:path+'/rules/-',value:fixedShot(templateId),resolves};
        };
        const patch = [rulePatch('/equipment/'+id,resolves)];
        const unresolved = state.warnings.filter(w => w.message.includes('冰冻箭')).map(({unitId,originPath,message}) =>
          ({unitId,originPath,message,effectName:'冰冻箭',reason:'仍缺冰冻持续时间',kind:'missing_info'}));
        if (hostRequests.length === 4 && unresolved.length) {
          const {unitId,originPath,message} = unresolved[0];
          patch.unshift({op:'add',path:'/statusTemplates/freeze',value:{id:'freeze',name:'冰冻',category:'control',mods:[{locks:['attack','action','move','cast']}]}});
          patch.push({op:'add',path:originPath+'/rules/-',resolves:[{unitId,originPath,message}],value:{
            id:'ice-partial',hook:'after_hit',filter:'attacker.id == self.id',
            program:[{op:'apply_status',target:'target',statusId:'freeze'}],
          }});
        }
        if (hostRequests.length === 4) {
          const missing = state.warnings.find(w => w.message.includes('震荡尾音'));
          if (missing) unresolved.push({unitId:missing.unitId,originPath:missing.originPath,message:missing.message,
            reason:'原文没有写持续时间',kind:'missing_info'});
          patch.find(operation => operation.path.endsWith('/rules/-') && operation.value?.id === 'fixed-shot').value.program = [{op:'mutate_event'}];
          patch.push({op:'add',path:'/statusTemplates/repair_probe',value:{id:'repair_probe',name:'校验探针',category:'special'}});
          unresolved.push({unitId:'p1',originPath:'/equipment/typo',effectName:'写错引用',reason:'缺少细节',kind:'missing_info'});
        }
        resolve('<std_audit>ok</std_audit>\\n' + JSON.stringify(hostRequests.length === 5 ? {unresolved:[{unitId:'p1',originPath:'/equipment/typo',effectName:'写错引用',reason:'缺少细节',kind:'missing_info'}]} : {patch, unresolved}));
      };
    });
  })()`);
  const launcherBefore = await run(`(() => { const r=document.querySelector('.fated-tavern-launcher').getBoundingClientRect(); return {left:r.left,top:r.top}; })()`);
  await run(`(() => { const b=document.querySelector('.fated-tavern-launcher'); const fire=(type,x,y)=>b.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:9,button:0,clientX:x,clientY:y})); fire('pointerdown',${launcherBefore.left+20},${launcherBefore.top+20}); fire('pointermove',${launcherBefore.left+120},${launcherBefore.top+70}); fire('pointerup',${launcherBefore.left+120},${launcherBefore.top+70}); })()`);
  const launcherAfter = await run(`(() => { const r=document.querySelector('.fated-tavern-launcher').getBoundingClientRect(); return {left:r.left,top:r.top,hidden:document.querySelector('.fated-tavern-launcher').hidden}; })()`);
  assert.ok(launcherAfter.left !== launcherBefore.left || launcherAfter.top !== launcherBefore.top, JSON.stringify({ launcherBefore, launcherAfter, style: await run(`document.querySelector('.fated-tavern-launcher').getAttribute('style')`) }));
  assert.equal(launcherAfter.hidden, false);
  assert.equal(await run('document.querySelector(".fated-tavern-panel").hidden'), true);
  await run('document.querySelector(".fated-tavern-launcher").removeAttribute("data-dragged")');
  await click('.fated-tavern-launcher');
  await until(() => run('window.hostRequests?.length === 1'), '有警告自动调用酒馆助手').catch(async error => { throw new Error(`${error.message}: ${await run('window.__fatedTacticalTavern.getDiagnostics().error')} / ${pageErrors.join('\n')} / ${consoleErrors.join('\n')}`); });
  await until(() => run(`['p1', 'e1'].every(id => {
    const image = document.querySelector('#board [data-unit-id="' + id + '"] .axis-unit-portrait');
    return image && !image.hidden && image.naturalWidth > 0 && getComputedStyle(image.nextElementSibling).visibility === 'hidden';
  })`), '主角酒馆头像与对手本地立绘显示在兵牌上').catch(async error => {
    throw new Error(`${error.message} ${await run(`JSON.stringify([...document.querySelectorAll('#board [data-unit-id]')].map(n => [n.dataset.unitId, n.querySelector('img')?.outerHTML]))`)}`);
  });
  await t.test('酒馆标准化进行中锁定开战按钮与战斗行动', async () => {
    assert.deepEqual(await run(`({ hidden: ${get('#battle-opening')}.hidden, disabled: ${get('#start-battle')}.disabled,
      end: ${get('#end-turn')}.disabled, enemy: ${get('#ai-step')}.disabled, auto: ${get('#auto-ai')}.checked })`),
      { hidden: false, disabled: true, end: true, enemy: true, auto: true });
    assert.match(await run(`${get('#battle-opening-status')}.textContent`), /正在标准化/);
    const before = await run('window.__fatedTacticalTavern.getState()');
    await run(`${get('#start-battle')}.click(); ${get('#end-turn')}.click(); ${get('#ai-step')}.click()`);
    await pause(400);
    assert.deepEqual(await run('window.__fatedTacticalTavern.getState()'), before);
  });
  assert.equal(await run(`document.querySelectorAll('article.fated-instance').length`), 2);
  assert.match(await run(`${get('.fated-instance[data-unit-id="e1"]')}.textContent`), /×2/);
  assert.equal(await run(`window.__fatedTacticalTavern.getDiagnostics().warnings.filter(w => w.message.includes('恒定发射')).length`), 1);
  assert.match(await run(`${get('article.fated-instance')}.textContent`), /体型 中型 \(1\.7m\)/);
  const cardWarnings = '.fated-instance[data-unit-id="p1"] .fated-char-diagnostics';
  assert.match(await run(`${get(cardWarnings)}.textContent`), /待编译词条（1 项）.*恒定拉距/);
  assert.doesNotMatch(await run(`${get(cardWarnings)}.textContent`), /请用 VM|\/statusTemplates/);
  // 实例卡：三色资源条、折叠后只剩卡头，状态刷新后保留
  const card = '.fated-instance[data-unit-id="p1"]';
  assert.deepEqual(await run(`[...document.querySelectorAll('${card} .fated-char-bar')].map(b => b.className.split(' ').pop())`), ['is-hp', 'is-mp', 'is-sp']);
  await run(`document.querySelector('${card} .fated-char-toggle').click()`);
  assert.deepEqual(await run(`({ hidden: document.querySelector('${card} .fated-char-body').hidden, mini: getComputedStyle(document.querySelector('${card} .fated-char-mini')).display !== 'none' })`), { hidden: true, mini: true });
  await run(`document.querySelector('[data-fold-all="false"]').click()`);
  assert.equal(await run(`document.querySelector('${card} .fated-char-body').hidden`), false);
  await run(`document.querySelector('[data-fold-all="true"]').click()`);
  assert.equal(await run(`[...document.querySelectorAll('.fated-instance .fated-char-body')].every(b => b.hidden)`), true);
  await run(`document.querySelector('[data-fold-all="false"]').click()`);
  assert.equal(await run('window.hostRange'), '0-1');
  assert.deepEqual(await run('window.hostCalls'), [0]);
  assert.equal(await run(`document.querySelector('.fated-toast strong').textContent`), '正在标准化中…');
  assert.equal(await run('hostRequests[0].should_stream'), true);
  await run('window.__fatedTacticalTavern.scan()');
  assert.equal(await run('window.hostRequests.length'), 1);
  assert.equal(await run(`document.querySelector('.fated-toast strong').textContent`), '正在标准化中…');
  await run('window.completeHostAI()');
  await until(() => run('hostRequests.length === 2'), '自动纠正模型补丁');
  assert.doesNotMatch(await run('hostRequests[1].ordered_prompts.at(-1).content'), /推理草稿/);
  await run('window.completeHostAI()');
  await until(() => run(`document.querySelector('.fated-toast strong').textContent === '标准化失败'`), '错误提示');
  assert.match(await run(`document.querySelector('.fated-toast > p:not(.fated-toast-summary)').textContent`), /模型未返回有效的战局补丁/);
  assert.equal(await run(`document.querySelector('.fated-toast-summary').textContent`), '已应用 0 项补丁');
  assert.match(await run(`document.querySelector('.fated-toast-issues').textContent`), /待编译词条（2 项）.*恒定拉距.*恒定发射/);
  assert.equal(await run(`!!document.querySelector('.fated-toast-raw')`), false);
  await run('window.__fatedTacticalTavern.scan()');
  assert.equal(await run('hostRequests.length'), 2);
  assert.match(await run(`${get('#battle-opening-status')}.textContent`), /待标准化/);
  await click('.fated-toast button');
  await until(() => run('hostRequests.length === 3'), '重试请求');
  await run('window.completeHostAI()');
  await until(() => run(`document.querySelector('.fated-toast strong').textContent === '标准化完成'`), '应用校验补丁');
  await click('.fated-toast button:nth-of-type(2)');
  for (const rescan of [false,true]) {
    if(rescan) await run('window.__fatedTacticalTavern.scan()');
    assert.equal(await run(`!!${get(cardWarnings)}`),false);
    assert.deepEqual(await run(`window.__fatedTacticalTavern.getState().warnings.filter(w=>w.unitId==='p1')`),[]);
    assert.equal(await run('hostRequests.length'),3);
  }
  const tavernState = () => run('window.__fatedTacticalTavern.getState()');
  const activeStorageKey = () => run('window.__fatedTacticalTavern.getSources().battleKey');
  const savedBattleKeys = () => run(`Object.keys(localStorage).filter(k => k.endsWith('/fated-tactical/battle-v1'))`);
  const assertCurrentBattleStorage = async key => {
    assert.deepEqual(await savedBattleKeys(), [`fated-tactical/${key}/fated-tactical/battle-v1`]);
    const storage = await run('window.__fatedTacticalTavern.getDiagnostics().storage');
    const count = await run(`Object.keys(localStorage).filter(k => k.startsWith('fated-tactical/')).length`);
    assert.equal(storage.activeBattleKey, key);
    assert.equal(storage.keyCount, count);
    assert.equal(Object.values(storage.categories).reduce((sum, bytes) => sum + bytes, 0), storage.totalBytes);
    assert.ok(storage.categories.battleSnapshotBytes > 0 && storage.categories.openingSourceBytes > 0);
    assert.deepEqual(await run(`JSON.parse(document.querySelector('[data-diagnostics]').textContent).storage`), storage);
  };
  assert.equal(await run('enemyRequests.length'),3,'敌方独立泳道经历首次失败、一次返修和手动重试');
  const opening = await tavernState();
  assert.equal(await run(`${get('#start-battle')}.disabled || ${get('#battle-opening')}.hidden`), false);
  await pause(400);
  assert.deepEqual(await tavernState(), opening);
  assert.deepEqual(await run(`JSON.parse(document.querySelector('[data-diagnostics]').textContent).scale`), opening.scale);
  const openingBow = state => state.equipment[state.items[state.units.p1.mainHand].templateId];
  const notesKey = await run(`Object.keys(localStorage).find(k => k.startsWith('fated-tactical/tavern/') && k.split('/').length === 3) + '/unresolvedNotes'`);
  const originalKey = await activeStorageKey();
  const notesA = { p1: { example: { reason: '原战局需确认' } } };
  const notesB = { p1: { example: { reason: '新战局需确认' } } };
  const seedNotes = record => run(`localStorage.setItem(${JSON.stringify(notesKey)}, ${JSON.stringify(JSON.stringify(record))})`);
  await seedNotes({ [originalKey]: notesA });
  await run(`hostMessages.push({message_id:8,role:'assistant',message:battleFixture.replace('chrome-host','chrome-reuse')});
    window.__fatedTacticalTavern.open()`);
  await until(async () => (await tavernState())?.scenarioId === 'chrome-reuse', '新战场复用同一聊天的条目补丁');
  assert.deepEqual(openingBow(await tavernState()), openingBow(opening));
  assert.equal(await run('hostRequests.length'), 3);
  const reuseKey = await activeStorageKey();
  const notes = () => run('window.__fatedTacticalTavern.getConfig().unresolvedNotes');
  assert.deepEqual(await notes(), { [originalKey]: notesA }, '空战局不写入空说明');
  await seedNotes({ [originalKey]: notesA, [reuseKey]: notesB });
  await run(`hostMessages.pop(); window.__fatedTacticalTavern.open()`);
  await until(async () => (await tavernState())?.scenarioId === opening.scenarioId, '返回原战场');
  assert.deepEqual(await notes(), { [reuseKey]: notesB }, '返回原战局清除已核销的说明，但保留另一场说明');
  await run(`if (document.querySelector('.fated-drawer-shell[data-drawer="open"]')) document.querySelector('.fated-drawer-shell [data-close-drawer]')?.click();
    const auto = document.querySelector('#auto-ai'); if (auto.checked) auto.click();`);
  await click('#start-battle');
  assert.equal(await run(`${get('#battle-opening')}.hidden`), true);
  await click('#end-turn');
  const halfBattle = await tavernState();
  assert.ok(halfBattle.logs.length > opening.logs.length);
  await run(`const draft = document.createElement('textarea'); draft.id = 'send_textarea'; document.body.append(draft);
    document.querySelector('[data-page="sandbox"] > .fated-actions button').click();`);
  assert.match(await run(`document.querySelector('#send_textarea').value`), /战斗尚未结束/);
  assert.equal(await run(`document.querySelector('.fated-tavern-panel').hidden`), true);
  await run(`window.narrativeHp=123; window.extraBowEffects={冰冻箭:'命中后冰冻目标',震荡尾音:'命中后令目标晕眩'};
    hostMessages.push({message_id:2,role:'user',message:document.querySelector('#send_textarea').value},
      {message_id:3,role:'assistant',message:'续写<char_info>{"name":"对手","stats":{"agi":99}}</char_info>'});
    document.querySelector('#send_textarea').remove(); window.emitMvuUpdate();
    window.__fatedTacticalTavern.open();`);
  await run('window.__fatedTacticalTavern.scan()');
  assert.deepEqual(await tavernState(), halfBattle);
  assert.equal(await run('hostRequests.length'), 3);
  await run(`(async () => { const frame = document.createElement('iframe'); frame.hidden = true;
    document.body.append(frame); frame.contentWindow.eval(overlayBundle); overlayFrame.remove(); window.overlayFrame = frame;
    await window.__fatedTacticalTavern.open(); })()`);
  assert.deepEqual(await tavernState(), halfBattle);
  assert.equal(await run('hostRequests.length'), 3);
  const hostBattleKey = await activeStorageKey();
  await assertCurrentBattleStorage(hostBattleKey);
  await run(`hostMessages.push({message_id:4,role:'assistant',message:battleFixture.replace('chrome-host','chrome-next')});
    window.__fatedTacticalTavern.open()`);
  await until(() => run('hostRequests.length === 4'), '新战场发起首次自动标准化');
  const nextBattleKey = await activeStorageKey();
  assert.notEqual(nextBattleKey, hostBattleKey);
  await assertCurrentBattleStorage(nextBattleKey);
  assert.equal(await run(`localStorage.getItem(${JSON.stringify(`fated-tactical/${hostBattleKey}/opening-source`)})`), null);
  assert.deepEqual(await run('Object.keys(window.__fatedTacticalTavern.getConfig().charSnapshots)'), [nextBattleKey]);
  assert.equal(await run(`localStorage.getItem('fated-tactical/auto')`), 'false');
  assert.equal(await run(`Object.keys(localStorage).some(k => k.endsWith('/fated-tactical/auto'))`), false);
  assert.equal((await tavernState()).units.p1.hp, 123);
  await run('window.completeHostAI()');
  await until(() => run('hostRequests.length === 5'), '拒收项自动修复');
  const repairPrompt = await run('hostRequests[4].ordered_prompts.at(-1).content');
  assert.match(repairPrompt, /fixed-shot/);
  assert.match(repairPrompt, /program\/0\/patch/);
  const partialState = await tavernState();
  assert.equal(partialState.statusTemplates?.repair_probe?.name, '校验探针', '坏收据未回滚同批模板');
  assert.ok(openingBow(partialState).rules.some(rule => rule.id === 'ice-partial'), '坏收据未回滚同批战斗规则');
  await run('window.completeHostAI()');
  await until(() => run(`document.querySelector('.fated-toast strong').textContent.startsWith('标准化部分完成')`), '保留部分结果与漏答警告');
  const reviewedSelector = '[data-normalization-diagnostics="approximated"]';
  const pendingSelector = '[data-normalization-diagnostics="pending"]';
  const toastIssues = await run(`document.querySelector('.fated-toast-issues').textContent`);
  assert.match(toastIssues, /待编译词条（1 项）.*恒定拉距/);
  assert.match(toastIssues, /已近似实装（1 项）.*「冰冻箭」.*仍缺冰冻持续时间/);
  assert.match(toastIssues, /无法唯一匹配本批词条/);
  assert.equal(toastIssues.match(/「冰冻箭」/g)?.length, 1);
  assert.doesNotMatch(toastIssues, /"unitId"|"originPath"|"reason"|请用 VM/);
  const playerCard = '.fated-instance[data-unit-id="p1"]';
  assert.match(await run(`${get(`${playerCard} ${pendingSelector}`)}.textContent`), /待编译词条（1 项）.*恒定拉距/);
  assert.match(await run(`${get(`${playerCard} ${reviewedSelector}`)}.textContent`), /「冰冻箭」.*仍缺冰冻持续时间/);
  assert.doesNotMatch(await run(`${get(`${playerCard} ${reviewedSelector} li`)}.title`), /请用 VM|\/statusTemplates/);
  await run(`(async () => { const frame = document.createElement('iframe'); frame.hidden = true;
    document.body.append(frame); frame.contentWindow.eval(overlayBundle); overlayFrame.remove(); window.overlayFrame = frame;
    await window.__fatedTacticalTavern.open(); await window.__fatedTacticalTavern.scan(); })()`);
  assert.match(await run(`${get(`${playerCard} ${reviewedSelector}`)}.textContent`), /「冰冻箭」.*仍缺冰冻持续时间/);
  assert.match(await run(`${get(`${playerCard} ${pendingSelector}`)}.textContent`), /待编译词条（1 项）.*恒定拉距/);
  assert.equal(await run('hostRequests.length'), 5);
  const attention = `${playerCard} [data-normalization-diagnostics="needsAttention"]`;
  const ignored = `${playerCard} [data-normalization-diagnostics="nonCombat"]`;
  assert.match(await run(`${get(attention)}.textContent`), /震荡尾音.*原文缺参/);
  assert.doesNotMatch(await run(`${get(`${playerCard} ${pendingSelector}`)}.textContent`), /震荡尾音/);
  const repairMessages = await run('hostRequests[4].ordered_prompts.map(prompt => prompt.content)');
  const reviewedMessage = await run(`window.__fatedTacticalTavern.getDiagnostics().warnings.find(w => w.message.includes('震荡尾音')).message`);
  assert.ok(repairMessages.every(content => !content.includes(JSON.stringify(reviewedMessage))), '已审阅词条不进修复批次');
  await run(`${get(`${attention} [data-warning-action="supplement"]`)}.click()`);
  assert.equal(await run(`${get('[data-tab="ai"]')}.getAttribute('aria-selected')`), 'true');
  assert.match(await run(`${get('[data-page="ai"] textarea[aria-label="输入消息"]')}.value`), /震荡尾音[\s\S]*原文没有写持续时间/);
  await run(`${get('[data-page="ai"] textarea[aria-label="输入消息"]')}.value = ''; ${get('[data-page="ai"] textarea[aria-label="输入消息"]')}.dispatchEvent(new Event('input')); ${get('[data-tab="instances"]')}.click()`);
  await run(`${get(`${attention} [data-warning-action="ignore"]`)}.click()`);
  assert.equal(await run(`!!${get(attention)}`), false);
  assert.match(await run(`${get(ignored)}.textContent`), /震荡尾音.*玩家已设为非战斗忽略/);
  await run(`(async () => { const frame = document.createElement('iframe'); frame.hidden = true;
    document.body.append(frame); frame.contentWindow.eval(overlayBundle); overlayFrame.remove(); window.overlayFrame = frame;
    await window.__fatedTacticalTavern.open(); })()`);
  assert.match(await run(`${get(ignored)}.textContent`), /震荡尾音/);
  await run(`${get(`${ignored} [data-warning-action="restore"]`)}.click()`);
  assert.equal(await run(`!!${get(ignored)}`), false);
  assert.match(await run(`${get(`${playerCard} ${pendingSelector}`)}.textContent`), /震荡尾音/);
  assert.equal(await run('hostRequests.length'), 5);

  await run(`(() => {
    const { renderBattleInitEntry } = overlayFrame.contentWindow.FatedTacticalTavern;
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const entry = frame.contentDocument;
    entry.body.insertAdjacentHTML('beforeend', renderBattleInitEntry(battleFixture));
    frame.contentWindow.eventEmit = (name, payload) => hostEvents.get(name)?.(payload);
    const script = entry.querySelector('script');
    const executable = entry.createElement('script'); executable.textContent = script.textContent;
    script.replaceWith(executable);
    entry.querySelector('button').click();
    frame.remove();
  })()`);
  await until(async () => (await tavernState())?.scenarioId === halfBattle.scenarioId, '旧楼入口重建原战场');
  const reopened = await tavernState();
  assert.equal(reopened.logs.length, opening.logs.length, '被淘汰的快照不会恢复战斗进度');
  assert.equal(reopened.units.p1.hp, 123, '从 MVU 重建开场而非恢复旧快照');
  assert.deepEqual(openingBow(reopened), openingBow(opening), '保留旧场标准化装备规则');
  assert.equal(await run('hostRequests.length'), 5, '回到旧楼不额外请求 AI');
  await assertCurrentBattleStorage(hostBattleKey);
  assert.equal(await run(`!!${get(`${playerCard} ${reviewedSelector}`)}`), false);
  // Whole-entry reset and reroll: restore the raw warning and only this
  // equipment root; sibling entries and combat progress remain intact.
  const rerollEntry = '.fated-instance[data-unit-id="p1"] .fated-entry-discard';
  assert.equal(await run(`document.querySelectorAll('${rerollEntry}').length`), 1);
  const combatBeforeReset = await tavernState();
  await run(`document.querySelector('${rerollEntry}').click()`);
  await until(() => run(`document.querySelector('${cardWarnings}').textContent.includes('恒定拉距')`), '重置后恢复原始警告');
  const afterReset = await tavernState();
  assert.equal(afterReset.logs.length, combatBeforeReset.logs.length);
  assert.equal(afterReset.units.p1.hp, combatBeforeReset.units.p1.hp);
  const itemTemplateId = afterReset.items[afterReset.units.p1.mainHand].templateId;
  assert.equal(afterReset.equipment[itemTemplateId].rules.length, 0);
  await run(`(async () => { const frame = document.createElement('iframe'); frame.hidden = true;
    document.body.append(frame); frame.contentWindow.eval(overlayBundle); overlayFrame.remove(); window.overlayFrame = frame;
    const entry = document.createElement('details');
    entry.innerHTML = '<pre class="fated-battle-source"></pre><button class="fated-battle-enter">打开战场控制台</button>';
    entry.querySelector('pre').textContent = battleFixture.replaceAll('|', ' | ').replaceAll('\\n', '\\r\\n');
    document.body.append(entry);
    entry.querySelector('button').click();
    entry.remove(); })()`);
  await until(async () => (await tavernState())?.scenarioId === afterReset.scenarioId, '按入口正文重载所选旧楼战场');
  assert.equal(await run('window.__fatedTacticalTavern.getSources().source.messageId'), '0');
  assert.deepEqual(await tavernState(), afterReset);
  assert.match(await run(`${get(cardWarnings)}.textContent`), /恒定拉距/);
  assert.equal(await run(`document.querySelectorAll('${rerollEntry}').length`), 0);
  await run(`document.querySelector('[data-normalize]').click()`);
  await until(() => run('hostRequests.length === 6'), '重roll请求');
  await run('window.completeHostAI()');
  await until(() => run(`document.querySelector('.fated-toast strong').textContent === '标准化部分完成' || document.querySelector('.fated-toast strong').textContent === '标准化完成'`), '重roll应用补丁');
  assert.doesNotMatch(await run(`document.querySelector('${cardWarnings}')?.textContent ?? ''`), /恒定拉距/);
  const rerolled = await tavernState();
  assert.equal(rerolled.logs.length, combatBeforeReset.logs.length);
  assert.deepEqual(rerolled.equipment[itemTemplateId].rules.map(rule => rule.program[0].patch.finalAmount), [14]);
  assert.equal(await run('hostRequests.length'), 6);
  await click('.fated-toast footer button:last-child');
  await run(`document.querySelector('#reset-button').click(); document.querySelector('[data-tab="instances"]').click();`);
  const panelBefore = await run(`(() => { const r=document.querySelector('.fated-tavern-panel').getBoundingClientRect(); return {left:r.left,top:r.top,width:r.width,height:r.height}; })()`);
  await click('.fated-tavern-fullscreen');
  assert.equal(await run('document.querySelector(".fated-tavern-panel").classList.contains("is-fullscreen")'), true);
  assert.equal(await run('document.querySelector(".fated-tavern-fullscreen").getAttribute("aria-label")'), '还原');
  await click('.fated-tavern-fullscreen');
  const panelRestored = await run(`(() => { const r=document.querySelector('.fated-tavern-panel').getBoundingClientRect(); return {left:r.left,top:r.top,width:r.width,height:r.height}; })()`);
  assert.ok(Math.abs(panelRestored.width-panelBefore.width)<2 && Math.abs(panelRestored.height-panelBefore.height)<2, `窗口恢复尺寸异常：${JSON.stringify({ panelBefore, panelRestored })}`);
  const resizeBefore = panelRestored;
  await run(`(() => { const h=document.querySelector('.fated-tavern-resize'),r=h.getBoundingClientRect(); const fire=(type,x,y)=>h.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:10,button:0,clientX:x,clientY:y})); fire('pointerdown',r.left+2,r.top+2); fire('pointermove',r.left+52,r.top+42); fire('pointerup',r.left+52,r.top+42); })()`);
  const resized = await run(`(() => { const r=document.querySelector('.fated-tavern-panel').getBoundingClientRect(); return {width:r.width,height:r.height}; })()`);
  assert.ok(resized.width > resizeBefore.width && resized.height > resizeBefore.height);
  await click('[data-tab="prompt"]');
  const preview = () => run(`JSON.parse(document.querySelector('[data-page="prompt"] .preview-panel pre').textContent)`);
  const toggle = '[data-page="prompt"] .wf-card:nth-child(2) .toggle-switch';
  const enabledMessages = await preview();
  assert.deepEqual(enabledMessages.map(m => m.role), ['system']);
  assert.match(enabledMessages[0].slotId, /^identity\+protocol\+/);
  await click(toggle);
  assert.deepEqual((await preview()).map(m => m.role), ['system']);
  assert.ok(!(await preview())[0].slotId.split('+').includes('protocol'));
  assert.equal(await run(`JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('fated-tactical/tavern/') && k.split('/').length === 3))).slots.find(s => s.id === 'protocol').enabled`), false);
  await click('[data-tab="api"]');
  assert.equal(await run(`document.querySelector('[name="apiSource"]').disabled`), true);
  const batchFields = `['normalizationConcurrency','normalizationWarningsPerBatch'].map(name => Number(document.querySelector('[name="'+name+'"]').value))`;
  assert.deepEqual(await run(batchFields), [1, 5]);
  await select('[name="normalizationConcurrency"]', '3');
  await select('[name="normalizationWarningsPerBatch"]', '4');
  assert.deepEqual(await run(`(() => { const c = window.__fatedTacticalTavern.getConfig(); return [c.normalizationConcurrency, c.normalizationWarningsPerBatch]; })()`), [3, 4]);
  await select('[name="apiMode"]', 'custom');
  await select('[name="apiTransport"]', 'tavern');
  await select('[name="baseUrl"]', 'https://upstream.example.test/v1');
  await select('[name="apiKey"]', 'aux-test');
  const apiButton = text => run(`Array.from(document.querySelectorAll('[data-page="api"] .cmd-row button')).find(b => b.textContent.includes(${JSON.stringify(text)})).click()`);
  await apiButton('拉取模型');
  await until(() => run(`!!document.querySelector('[aria-label="可用模型"]')`), '后端返回模型列表');
  await select('[aria-label="可用模型"]', 'aux-model');
  await apiButton('测试连接');
  await until(() => run(`document.querySelector('#fated-settings-assistant-api .api-status').textContent === '测试连接成功'`), '经酒馆后端测试生成');
  await select('[name="apiTransport"]', 'direct');
  await select('[name="apiMode"]', 'tavern');
  assert.equal(await run(`document.querySelector('[name="normalizationAiMode"]').value`), 'same');
  assert.equal(await run(`document.querySelector('[name="normalizationAiModel"]').disabled`), true);
  await select('[name="normalizationAiMode"]', 'custom');
  await select('[name="normalizationAiApiTransport"]', 'tavern');
  await select('[name="normalizationAiBaseUrl"]', 'https://normalization.example.test/v1');
  await select('[name="normalizationAiApiKey"]', 'normalization-test');
  const normalizationCard = `document.querySelector('[name="normalizationAiModel"]').closest('.api-card')`;
  const normalizationButton = text => run(`Array.from(${normalizationCard}.querySelectorAll('.cmd-row button')).find(b => b.textContent.includes(${JSON.stringify(text)})).click()`);
  await normalizationButton('拉取模型');
  await until(() => run(`!!document.querySelector('[aria-label="标准化可用模型"]')`), '标准化通道返回独立模型列表');
  await select('[aria-label="标准化可用模型"]', 'normalization-model');
  await normalizationButton('测试连接');
  await until(() => run(`${normalizationCard}.querySelector('.api-status').textContent === '测试连接成功'`), '标准化通道测试生成');
  await click('[data-tab="prompt"]');
  assert.equal(await run(`${get(toggle)}.checked`), false);
  await click(toggle);
  assert.deepEqual(await preview(), enabledMessages);
  await click('[data-tab="sandbox"]');
  let imported = await tavernState();
  assert.equal(imported.title, '酒馆联调');
  assert.equal(imported.order[0], 'p1');
  assert.equal(imported.units.p1.ap, 2);
  assert.equal(imported.units.p1.hp, reopened.units.p1.hp);
  const fixedShotRule = state => state.equipment[state.items[state.units.p1.mainHand].templateId].rules.find(rule => rule.id === 'fixed-shot');
  assert.notEqual(imported.units.e1.mainHand, imported.units.e2.mainHand);
  for (const id of ['e1', 'e2']) {
    const templateId = imported.items[imported.units[id].mainHand].templateId;
    const rule = imported.equipment[templateId].rules.find(rule => rule.id === 'fixed-shot');
    assert.ok(rule?.filter.includes(`'${templateId}'`), `standardized crossbow on ${id}`);
  }
  assert.deepEqual(fixedShotRule(imported)?.program,[{op:'mutate_event',patch:{finalAmount:14}}]);
  assert.equal(await run(`document.querySelector('#scenario-select').options.length`), 0);
  assert.equal(await run(`document.querySelectorAll('#seed-input').length`), 1);
  assert.equal(await run(`document.querySelector('#seed-input').value`), '1');
  await select('#seed-input', '13');
  await click('#reset-button');
  const restarted = await tavernState();
  assert.equal(restarted.title, imported.title);
  assert.notDeepEqual(restarted.grid, imported.grid);
  assert.equal(restarted.units.p1.ap, 2);
  assert.deepEqual(fixedShotRule(restarted), fixedShotRule(imported));
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('[data-tab]'), b => b.dataset.tab)`), ['instances', 'prompt', 'api', 'ai']);
  assert.deepEqual(await run(`Array.from(document.querySelectorAll('[data-page="sandbox"] > .fated-actions button'), b => b.textContent)`), ['战报交付', '重新扫描']);
  assert.equal(await run(`!!document.querySelector('[data-page="sandbox"] > .fated-chat')`), false);
  await click('[data-tab="instances"]');
  const sandboxBehindDrawer = await run(`(() => { const s = document.querySelector('[data-page="sandbox"]'); const b = document.querySelector('#board'); const r = b?.getBoundingClientRect(); return { display: getComputedStyle(s).display, width: r?.width ?? 0, height: r?.height ?? 0 }; })()`);
  assert.notEqual(sandboxBehindDrawer.display, 'none', '抽屉展开时沙盘页不得被隐藏');
  assert.ok(sandboxBehindDrawer.width > 200 && sandboxBehindDrawer.height > 200, `抽屉展开时背后棋盘应完整渲染：${JSON.stringify(sandboxBehindDrawer)}`);
  await click('[data-tab="sandbox"]');
  await run(`document.querySelector('.fated-tavern-version').click()`);
  const versionGeometry = await run(`(() => { const panel = document.querySelector('.fated-version-popover'); const r = panel.getBoundingClientRect(); const inset = 12; const points = [[r.left + inset, r.top + inset], [r.right - inset, r.top + inset], [r.left + inset, r.bottom - inset], [r.right - inset, r.bottom - inset], [r.left + r.width / 2, r.top + r.height / 2]]; return { points, topmost: points.every(([x, y]) => panel.contains(document.elementFromPoint(x, y))), rect: { left:r.left, top:r.top, right:r.right, bottom:r.bottom } }; })()`);
  assert.equal(versionGeometry.topmost, true, `版本浮层被遮挡：${JSON.stringify(versionGeometry)}`);
  await run(`document.querySelector('.fated-version-popover .fated-drawer-close').click()`);
  await run(`
    window.aiListeners = new Map();
    window.eventOn = (name, fn) => { aiListeners.set(name, fn); return () => aiListeners.delete(name); };
    window.stopGenerationById = id => { window.stoppedId = id; };
    window.generateRaw = args => new Promise((resolve, reject) => {
      window.aiProbe = { args, resolve, reject, chunk: text => aiListeners.get('js_stream_token_received_fully')(text, args.generation_id) };
    });
    window.aiButton = name => [...document.querySelectorAll('[data-page="ai"] button')].find(b => b.textContent === name);
    window.aiInput = document.querySelector('[data-page="ai"] textarea');
    window.aiSend = value => {
      aiProbe = null;
      aiInput.value = value;
      aiInput.dispatchEvent(new Event('input'));
      aiInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    };
    window.aiProbe = null;
  `);
  await click('[data-tab="instances"]');
  const sourceCheck = '.fated-instance[data-unit-id="e1"] input[type="checkbox"]';
  await run(`if (document.querySelector('${sourceCheck}').checked) document.querySelector('${sourceCheck}').click()`);
  await click('[data-tab="prompt"]');
  await select('[aria-label="提示词预览类型"]', 'chat');
  assert.match(JSON.stringify(await preview()), /玩家私有原文/);
  assert.doesNotMatch(JSON.stringify(await preview()), /对手私有原文/);
  await click('[data-tab="ai"]');
  assert.match(await run(`document.querySelector('[data-page="ai"] small.fated-ai-info').textContent`), /已勾选 1 名角色 · 待发送 [1-9]\d* 字符/);
  await run(`aiButton('清空当前会话').click()`);
  const selectSession = id => select('[aria-label="切换会话"]', id);
  const aiData = () => run(`window.__fatedTacticalTavern.getConfig().aiSessions`);
  const bubble = () => run(`(() => { const b = [...document.querySelectorAll('.fated-ai-message[data-role="assistant"]')].at(-1); return b && {status:b.dataset.status, body:b.querySelector('.fated-ai-body').textContent}; })()`);
  const sessions = [];
  for (let i = 1; i <= 3; i++) {
    if (i > 1) await run(`aiButton('新建').click()`);
    await run(`aiButton('重命名').click(); document.querySelector('[aria-label="会话名称"]').value = '会话 ${i}'; aiButton('保存名称').click()`);
    sessions.push((await aiData()).activeId);
    await run(`aiSend('问题 ${i}')`);
    assert.deepEqual(await run(`aiProbe.args.ordered_prompts.filter(m => m.role !== 'system').map(m => m.content)`), [`问题 ${i}`]);
    assert.equal(await run(`aiButton('发送').disabled && !aiButton('停止').hidden`), true);
    if (i === 1) {
      const payload = await run('JSON.stringify(aiProbe.args.ordered_prompts)');
      assert.match(payload, /玩家私有原文/);
      assert.doesNotMatch(payload, /对手私有原文/);
      const snapshots = [];
      for (const word of ['答', '回答', '回答 1']) {
        await run(`aiProbe.chunk(${JSON.stringify(word)})`);
        snapshots.push((await bubble()).body);
      }
      assert.deepEqual(snapshots, ['答', '回答', '回答 1']);
      t.diagnostic('G54 流式 DOM 答 → 回答 → 回答 1');
    }
    await run(`aiProbe.resolve('回答 ${i}')`);
    await until(async () => (await bubble())?.status === 'ok', '会话回复完成');
    assert.equal((await aiData()).sessions.find(s => s.id === sessions[i - 1]).messages.length, 2);
  }
  await click('[data-tab="instances"]');
  await click(sourceCheck);
  await click('[data-tab="ai"]');
  for (const [index, id] of sessions.entries()) {
    await selectSession(id);
    assert.equal((await bubble()).body, `回答 ${index + 1}`);
  }
  t.diagnostic('G49/G50 三会话切换分别恢复 问题 1/回答 1、问题 2/回答 2、问题 3/回答 3');
  await run(`aiSend('中止测试'); aiProbe.chunk('已收到的片段')`);
  const generation = await run(`aiProbe.args.generation_id`);
  await selectSession(sessions[0]);
  await run(`aiButton('停止').click()`);
  await until(() => run(`aiButton('停止').hidden`), '停止后恢复输入');
  assert.equal(await run('stoppedId'), generation);
  assert.equal((await bubble()).body, '回答 1');
  await selectSession(sessions[2]);
  assert.deepEqual(await bubble(), { status: 'aborted', body: '已收到的片段' });
  t.diagnostic(`G51 ${JSON.stringify(await bubble())}`);
  await run(`aiSend('失败测试'); aiProbe.reject(new Error('模拟网络断开'))`);
  await until(async () => (await bubble())?.status === 'error', '气泡显示失败');
  assert.deepEqual(await bubble(), { status: 'error', body: '错误：模拟网络断开' });
  t.diagnostic(`G52 ${JSON.stringify(await bubble())}`);
  const chatPatch = { patch: [
    { op: 'replace', path: '/units/p1/armor', value: 6 },
    { op: 'replace', path: '/units/p1/name', value: '补丁即时刷新验证' },
  ] };
  const currentBoard = 'document.querySelector(".fated-tavern-panel #board")';
  const boardUnitName = () => run(`${currentBoard}.querySelector('.axis-unit[data-unit-id="p1"] .axis-unit-name').textContent`);
  const originalName = await boardUnitName();
  await run(`window.boardBeforeChatPatch = ${currentBoard}; aiSend('调整护甲'); aiProbe.resolve(${JSON.stringify(JSON.stringify(chatPatch))})`);
  await until(async () => (await bubble())?.status === 'ok', '会话补丁到达');
  const lastAssistant = `[...document.querySelectorAll('.fated-ai-message[data-role="assistant"]')].at(-1)`;
  const originalArmor = (await tavernState()).units.p1.armor;
  assert.notEqual(originalArmor, 6);
  assert.equal(await boardUnitName(), originalName, '收到回复后仍等待手动应用');
  await run(`${lastAssistant}.querySelector('[data-ai-apply]').click()`);
  await until(async () => (await tavernState()).units.p1.armor === 6, '点击应用才写入护甲');
  await until(async () => (await boardUnitName()) === '补丁即时刷新验证', '当前棋盘原位刷新');
  assert.equal(await run(`${currentBoard} === window.boardBeforeChatPatch`), true);
  assert.match(await run(`${lastAssistant}.querySelector('.fated-ai-msg-feedback').textContent`), /已应用/);
  const restartKey = await activeStorageKey();
  const retainedBeforeRestart = (await run('window.__fatedTacticalTavern.getConfig().normalizationBatches'))[restartKey];
  assert.ok(retainedBeforeRestart.some(batch => batch.receipts?.length), '需覆盖已核销警告的批次');
  await run(`(() => {
    const base = Object.keys(localStorage).find(k => k.startsWith('fated-tactical/tavern/') && k.split('/').length === 3);
    const storageKey = base + '/normalizationBatches', battle = ${JSON.stringify(restartKey)};
    const map = JSON.parse(localStorage.getItem(storageKey));
    map[battle].push({ entries: [], receipts: [], patch: [{ op: 'replace', path: '/zones/no-longer-present/name', value: '过期区域' }] });
    localStorage.setItem(storageKey, JSON.stringify(map));
    document.querySelector('[data-tab="prompt"]').click();
    document.querySelector('.fated-drawer-shell [data-close-drawer]')?.click();
    document.querySelector('.fated-tavern-panel #reset-button').click();
  })()`);
  assert.deepEqual((await run('window.__fatedTacticalTavern.getConfig().normalizationBatches'))[restartKey], retainedBeforeRestart,
    '重开只剔除无效区域批次，保留有核销收据的有效补丁');
  assert.equal((await tavernState()).units.p1.armor, 6, '重开保留已应用的辅助 AI 补丁');
  assert.equal(await boardUnitName(), '补丁即时刷新验证');
  await run(`document.querySelector('[data-tab="ai"]').click()`);
  const beforeReroll = await aiData();
  await run(`${lastAssistant}.querySelector('[data-ai-reroll]').click(); aiProbe.resolve(JSON.stringify([{op:'replace',path:'/units/missing/armor',value:9}]))`);
  assert.equal(await run(`aiProbe.args.ordered_prompts.some(m => m.role === 'system' && m.content.includes('玩家私有原文'))`), true);
  await until(() => run(`Boolean(${lastAssistant}.querySelector('[data-ai-apply]:not(:disabled)'))`), '重生成原位显示应用按钮');
  assert.equal((await aiData()).sessions.at(-1).messages.length, beforeReroll.sessions.at(-1).messages.length);
  await run(`${lastAssistant}.querySelector('[data-ai-apply]').click()`);
  assert.match(await run(`${lastAssistant}.querySelector('.fated-ai-msg-feedback[data-tone="error"]').textContent`), /\/units\/missing\/armor/);
  assert.equal((await tavernState()).units.p1.armor, 6);
  await run(`${lastAssistant}.querySelector('[aria-label="上一个回复版本"]').click()`);
  assert.equal(await run(`${lastAssistant}.querySelector('[data-ai-versions]').textContent`), '1 / 2');
  await send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'], origin: `http://127.0.0.1:${server.address().port}` });
  await run(`${lastAssistant}.querySelector('[data-ai-copy]').click()`);
  await until(() => run(`${lastAssistant}.querySelector('.fated-ai-msg-feedback').textContent === '已复制回复'`), '复制回复完成');
  assert.deepEqual(JSON.parse(await run('navigator.clipboard.readText()')), chatPatch);
  await run(`${lastAssistant}.querySelector('[data-ai-undo]').click()`);
  assert.equal((await tavernState()).units.p1.armor, originalArmor);
  await until(async () => (await boardUnitName()) === originalName, '撤销后当前棋盘原位刷新');
  await run(`document.querySelector('.fated-drawer-shell [data-close-drawer]')?.click(); document.querySelector('.fated-tavern-panel #reset-button').click();`);
  assert.equal((await tavernState()).units.p1.armor, originalArmor, '重开不会恢复已撤销的补丁');
  assert.equal(await boardUnitName(), originalName);
  await run(`document.querySelector('[data-tab="ai"]').click()`);
  await run(`document.querySelector('[data-ai-edit]:not([hidden])').click()`);
  const editor = `document.querySelector('.fated-ai-editor:not([hidden])')`;
  assert.equal(await run(`${editor}.querySelector('textarea').value`), '调整护甲');
  await run(`${editor}.querySelector('textarea').value='编辑后的护甲问题'; ${editor}.requestSubmit()`);
  assert.equal(await run('aiProbe.args.ordered_prompts.at(-1).content'), '编辑后的护甲问题');
  assert.equal(await run(`aiProbe.args.ordered_prompts.some(m => m.role === 'system' && m.content.includes('玩家私有原文'))`), true);
  await run(`aiProbe.resolve('编辑后回复')`);
  await until(async () => (await bubble())?.body === '编辑后回复', '编辑后重新生成完成');
  assert.equal((await aiData()).sessions.at(-1).messages.at(-2).content, '编辑后的护甲问题');
  const beforeNormalize = await aiData();
  await run(`document.querySelector('[data-tab="instances"]').click();`);
  assert.equal(await run(`${get('[data-normalize]')}.disabled`), true, '没有待编译词条时不发送空批次');
  await run(`${get(rerollEntry)}.click(); document.querySelector('[data-normalize]').click(); document.querySelector('[data-tab="ai"]').click();`);
  await until(async () => (await tavernState()).units.p1.armor === 7, '手动标准化通过独立 API 写入');
  await until(() => normalizationRequests.length === 2, '已生效护甲后仅补答静默漏项一次');
  assert.match(normalizationRequests[1].at(-1).content, /检查漏答.*仅对这次列出的词条补答/);
  assert.match(normalizationRequests[1].at(-1).content, /恒定拉距/);
  assert.doesNotMatch(JSON.stringify(normalizationRequests[0]), /编辑后的护甲问题|调整错误路径/);
  assert.equal(await run('aiProbe.args.ordered_prompts.at(-1).content'), '编辑后的护甲问题');
  assert.deepEqual(await aiData(), beforeNormalize);
  await until(() => run(`document.querySelector('.fated-toast[data-tone="warning"]')?.textContent.includes('/skills/missing/rules')`), '局部返修未进展仍报告原始拒收');
  assert.match(await run(`document.querySelector('.fated-toast[data-tone="warning"]').textContent`), /1 项报错未应用.*\/skills\/missing\/rules/s);
  await run(`aiSend('Markdown 测试'); aiProbe.resolve(${JSON.stringify('一段 `行内代码`。\n\n```js\nconst n = 1;\n```\n\n下一段。')})`);
  await until(async () => (await bubble())?.status === 'ok', 'Markdown 回复完成');
  assert.equal(await run(`[...document.querySelectorAll('.fated-ai-message[data-role="assistant"]')].at(-1).querySelector('p code').textContent`), '行内代码');
  assert.equal(await run(`[...document.querySelectorAll('.fated-ai-message[data-role="assistant"]')].at(-1).querySelector('pre code').textContent`), 'const n = 1;');
  await run(`aiSend('滚动测试'); aiProbe.chunk('长回复\\n\\n'.repeat(60))`);
  const scroll = () => run(`(() => { const log = document.querySelector('.fated-ai-log'); return {top:log.scrollTop, bottom:log.scrollHeight-log.clientHeight-log.scrollTop}; })()`);
  assert.ok((await scroll()).bottom <= 2, '跟随时滚到底部');
  await run(`(() => { const log = document.querySelector('.fated-ai-log'); log.scrollTop = 0; log.dispatchEvent(new Event('scroll')); aiProbe.chunk('长回复\\n\\n'.repeat(80)); })()`);
  assert.ok((await scroll()).top <= 2, '回看时保持滚动位置');
  await run(`aiButton('停止').click()`);
  await until(() => run(`aiButton('停止').hidden`), '滚动测试结束');
  await selectSession(sessions[1]);
  await run(`aiButton('清空当前会话').click()`);
  assert.deepEqual((await aiData()).sessions[1].messages, []);
  await run(`aiButton('删除').click()`);
  assert.deepEqual((await aiData()).sessions.map(s => s.id), [sessions[0], sessions[2]]);
  await selectSession(sessions[0]);
  await click('[data-tab="sandbox"]');
  const reportToggle = '[data-auto-deliver-report]';
  const panelHidden = () => run(`${get('.fated-tavern-panel')}.hidden`);
  assert.equal(await run(`${get(reportToggle)}.checked`), true);
  // 悬浮按钮可收进魔术棒菜单，取消勾选后恢复
  await run(`document.body.append(Object.assign(document.createElement('div'), { id: 'extensionsMenu' }))`);
  await run(`${get('[data-hide-launcher]')}.click()`);
  assert.deepEqual(await run(`({ launcher: document.querySelector('.fated-tavern-launcher').hidden, entry: Boolean(document.querySelector('#extensionsMenu [data-fated-tavern-entry]')),
    saved: Object.values(localStorage).some(v => v.includes('"hideLauncher":true')) })`), { launcher: true, entry: true, saved: true });
  await run(`${get('[data-hide-launcher]')}.click()`);
  assert.equal(await run(`Boolean(document.querySelector('#extensionsMenu [data-fated-tavern-entry]'))`), false);
  await run(`(() => {
    const input = document.createElement('textarea');
    input.id = 'send_textarea';
    input.hidden = true;
    document.body.append(input);
    window.deliveredReports = [];
    input.addEventListener('input', () => deliveredReports.push(input.value));
  })()`);
  const winBattle = () => run(`(() => {
    document.querySelector('#sandbox-editor').value = JSON.stringify([
      {type:'set_unit_stat', unitId:'e1', patch:{hp:0}},
      {type:'set_unit_stat', unitId:'e2', patch:{hp:0}}
    ]);
    document.querySelector('#sandbox-preview').click();
    document.querySelector('#sandbox-commit').click();
    const outcome = window.__fatedTacticalTavern.getState().outcome;
    if (!outcome) throw new Error(JSON.stringify({ waiting: !document.querySelector('#battle-opening').hidden,
      preparation: document.querySelector('#battle-opening-status').textContent, output: document.querySelector('#sandbox-output').textContent }));
    return { outcome, deliveries: deliveredReports.length };
  })()`);
  await select('#anim-speed', '1');
  await click('#start-battle');
  assert.deepEqual(await winBattle(), { outcome: 'blue', deliveries: 0 });
  await until(panelHidden, '胜利演出后自动交付并关闭');
  const reports = () => run('window.deliveredReports');
  assert.equal((await reports()).length, 1);
  assert.match((await reports())[0], /蓝方/);
  assert.doesNotMatch((await reports())[0], /<UpdateVariable>/);
  await run('window.__fatedTacticalTavern.open()');
  assert.equal(await panelHidden(), false);
  assert.equal((await reports()).length, 1);
  await click(reportToggle);
  await select('#anim-speed', '0');
  // Reopening from the launcher may select the latest battle instead of the floor entry.
  if (await run(`!${get('#battle-opening')}.hidden`)) await click('#start-battle');
  await run(`${get('#sandbox-undo')}.click()`);
  assert.deepEqual(await winBattle(), { outcome: 'blue', deliveries: 1 });
  assert.equal(await panelHidden(), false);
  await click('[data-page="sandbox"] > .fated-actions button:first-child');
  assert.equal(await panelHidden(), true);
  assert.equal((await reports()).length, 2);
  assert.equal((await reports())[1], (await reports())[0]);
  await run(`window.__fatedTacticalTavern.open()`);
  await click('[data-tab="instances"]');
  const requestsBeforeHydrate = await run('hostRequests.length');
  const resetKey=await run('window.__fatedTacticalTavern.getSources().battleKey');
  assert.ok(await run(`window.__fatedTacticalTavern.getConfig().normalizationBatches[${JSON.stringify(resetKey)}].length`));
  const openingPatchKey = JSON.stringify(`fated-tactical/${resetKey}/chat-opening-patches`);
  await run(`localStorage.setItem(${openingPatchKey}, '[]')`);
  assert.deepEqual(await savedBattleKeys(), [`fated-tactical/${resetKey}/fated-tactical/battle-v1`]);
  await run(`for (const id of ['p1','e1']) [...document.querySelectorAll('.fated-instance[data-unit-id="'+id+'"] button')].find(b=>b.textContent==='删除').click()`);
  assert.equal(await run(`document.querySelectorAll('article.fated-instance').length`), 0);
  assert.deepEqual(await savedBattleKeys(), []);
  assert.equal(await run(`localStorage.getItem(${openingPatchKey})`), null);
  await run(`window.confirm = () => true; window.battleBag={急救包:{类型:'消耗品',数量:3,target:'self',rules:[{id:'heal_self',hook:'active',usesPerBattle:1,program:[{op:'heal',target:'self',amount:10}]}]}}; window.reserveWeapons={黑灵:{类型:'武器',标签:['匕首','攻击：150'],位置:''}}; window.narrativeHp = 245; [...document.querySelectorAll('[data-page="instances"] button')].find(b=>b.textContent==='从当前聊天重新水合').click()`);
  await until(() => run(`document.querySelectorAll('article.fated-instance').length===2`), '手动重新水合恢复已删除的角色');
  const raw = await tavernState();
  assert.deepEqual(await run(`window.__fatedTacticalTavern.getConfig().normalizationBatches[${JSON.stringify(resetKey)}]`),[],'删除角色后重读不会回放旧标准化');
  assert.equal(raw.units.p1.hp, 245);
  const staleSkillId = Object.keys(raw.units.p1.inventory)[0];
  await run(`(() => {
    const key='fated-tactical/'+window.__fatedTacticalTavern.getSources().battleKey+'/fated-tactical/battle-v1';
    const snapshot=JSON.parse(localStorage.getItem(key));
    for (const section of [snapshot.origin,snapshot.state]) section.skills[${JSON.stringify(staleSkillId)}].rules=[];
    localStorage.setItem(key,JSON.stringify(snapshot));
  })()`);
  await run('window.__fatedTacticalTavern.scan({rehydrate:true})');
  assert.ok((await tavernState()).skills[staleSkillId].rules.length, '相同来源：重新水合不能恢复缺机制的旧模板');
  assert.ok(await run(`window.__fatedTacticalTavern.getDiagnostics().warnings.some(w=>w.message.includes('恒定拉距'))`));
  assert.equal(raw.equipment[raw.items[raw.units.p1.mainHand].templateId].attack, 14);
  await run('window.__fatedTacticalTavern.scan()');
  assert.deepEqual(await tavernState(), raw);
  const quotaProbe = await run(`(async () => {
    const { scan } = window.__fatedTacticalTavern;
    const stale = 'fated-tactical/old-quota-probe/fated-tactical/battle-v1';
    const snapshot = ${JSON.stringify(`fated-tactical/${resetKey}/fated-tactical/battle-v1`)};
    const nativeSetItem = Storage.prototype.setItem;
    localStorage.setItem(stale, '{}');
    let blocked = 0, alwaysFail = false;
    Storage.prototype.setItem = function(key, value) {
      if (key === snapshot && (alwaysFail || this.getItem(stale))) {
        blocked += 1;
        throw new DOMException('quota probe', 'QuotaExceededError');
      }
      return nativeSetItem.call(this, key, value);
    };
    try {
      await scan({ rehydrate: true });
      const healed = !localStorage.getItem(stale) && document.querySelector('#action-error').hidden;
      alwaysFail = true;
      await scan({ rehydrate: true });
      const status = document.querySelector('#action-error');
      return { blocked, healed, visible: !status.hidden, message: status.textContent };
    } finally { Storage.prototype.setItem = nativeSetItem; }
  })()`);
  assert.deepEqual(quotaProbe, { blocked: 2, healed: true, visible: true,
    message: '浏览器存储空间不足或已关闭；请下载快照保存战局。' });
  await click('[data-tab="prompt"]');
  const configWriteProbe = await run(`(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('fated-tactical/tavern/') && k.split('/').length === 3);
    const stale = 'fated-tactical/old-config-probe/fated-tactical/battle-v1';
    const setItem = Storage.prototype.setItem;
    const toggleProtocol = () => document.querySelector('[data-page="prompt"] .wf-card:nth-child(2) .toggle-switch').click();
    localStorage.setItem(stale, '{}');
    const before = localStorage.getItem(key);
    let quota = false, failures = 0;
    Storage.prototype.setItem = function(k, value) {
      if (k === key && this.getItem(stale)) {
        failures++;
        throw quota ? new DOMException('quota', 'QuotaExceededError') : new Error('not a quota error');
      }
      return setItem.call(this, k, value);
    };
    try {
      toggleProtocol();
      const ordinaryFailurePreservedOldBattle = localStorage.getItem(stale) !== null && localStorage.getItem(key) === before;
      quota = true;
      toggleProtocol();
      return { ordinaryFailurePreservedOldBattle, quotaEvictedOldBattle: localStorage.getItem(stale) === null, failures };
    } finally { Storage.prototype.setItem = setItem; localStorage.removeItem(stale); }
  })()`);
  assert.deepEqual(configWriteProbe, { ordinaryFailurePreservedOldBattle: true, quotaEvictedOldBattle: true, failures: 2 });
  assert.equal(await run('hostRequests.length'), requestsBeforeHydrate);
  // Deleting the instances also deletes their normalization receipts. Compile the enemy before testing item use.
  await select('[name="normalizationAiMode"]', 'same');
  await click('[data-tab="instances"]');
  await run(`window.generateRaw = window.generateNormalization;
  for (const control of document.querySelectorAll('.fated-instance input[type="checkbox"]')) {
    if (control.closest('.fated-instance').dataset.unitId === 'p1' && control.checked) control.click();
  }
  document.querySelector('[data-normalize]').click();`);
  await until(() => run(`!${get('#start-battle')}.disabled`), '重新水合后完成敌方标准化').catch(async error => {
    throw new Error(`${error.message}: ${await run(`JSON.stringify({ status: ${get('#battle-opening-status')}.textContent,
      toast: ${get('.fated-toast')}.textContent, roster: window.__fatedTacticalTavern.getConfig().rosterSelection,
      host: hostRequests.length, enemies: enemyRequests.length })`)}`);
  });
  await click('[data-tab="sandbox"]');
  await click('#start-battle');
  await click(`#board [data-x="${raw.units.p1.x}"][data-y="${raw.units.p1.y}"]`);
  const bagId = Object.keys(raw.units.p1.inventory)[0];
  assert.equal(await run(`document.querySelector('#target-actions [data-skill-id="${bagId}"]')`), null);
  await click('#target-actions [data-action="bag_menu"]');
  assert.equal(await run(`${get(`#target-actions [data-skill-id="${bagId}"]`)}.disabled`),false,await run(`${get(`#target-actions [data-skill-id="${bagId}"]`)}.title`));
  assert.match(await run(`${get(`#target-actions [data-skill-id="${bagId}"]`)}.textContent`), /剩余 1 次/);
  await click(`#target-actions [data-skill-id="${bagId}"]`);
  await click(`#board [data-x="${raw.units.p1.x}"][data-y="${raw.units.p1.y}"]`);
  assert.equal((await tavernState()).units.p1.inventory[bagId],3);
  await click('#confirm-action');
  const afterHeal = await tavernState();
  assert.equal(afterHeal.units.p1.hp, 255);
  assert.equal(afterHeal.units.p1.inventory[bagId],2);
  await run('window.__fatedTacticalTavern.scan({rehydrate:true})');
  assert.deepEqual(await tavernState(), afterHeal, '相同来源和开场模板：重新水合保留已消耗的物品和战斗进度');
  await click(`#board [data-x="${raw.units.p1.x}"][data-y="${raw.units.p1.y}"]`);
  await click('#target-actions [data-action="bag_menu"]');
  assert.equal(await run(`${get(`#target-actions [data-skill-id="${bagId}"]`)}.disabled`), true);
  assert.match(await run(`${get(`#target-actions [data-skill-id="${bagId}"]`)}.textContent`), /剩余 0 次.*次数已用尽/);
  await click('#bag-submenu-back');
  assert.ok(await run(`Boolean(${get('#target-actions [data-action="bag_menu"]')})`));
  await run(`${get('#sandbox-undo')}.click()`);
  assert.equal((await tavernState()).units.p1.inventory[bagId],3);
  await click(`#board [data-x="${raw.units.p1.x}"][data-y="${raw.units.p1.y}"]`);
  const swapButton = '#target-actions [data-action="switch_weapon"]';
  assert.match(await run(`${get(swapButton)}.textContent`), /切换武器：黑灵/);
  await click(swapButton);
  const switched = await tavernState();
  assert.equal(switched.equipment[switched.items[switched.units.p1.mainHand].templateId].name, '黑灵');
  assert.deepEqual(switched.units.p1.used,{action:0,attack:0});
  await run(`(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('fated-tactical/tavern/') && k.endsWith('/ai-sessions'));
    const data = JSON.parse(localStorage.getItem(key));
    data.sessions[0].messages.push({role:'tool', content:'占位', ts:Date.now(), toolName:'test', toolResult:{ok:true}});
    localStorage.setItem(key, JSON.stringify(data));
  })()`);
  const storedBatches = await run('window.__fatedTacticalTavern.getConfig().normalizationBatches');
  assert.ok(Object.values(storedBatches).some(batches => batches.length), '刷新前确有标准化批次');
  await send('Page.reload');
  await until(() => run(`window.__fatedTacticalTavern?.getConfig().aiSessions.activeId === ${JSON.stringify(sessions[0])}`), '刷新恢复会话');
  assert.deepEqual(await run('window.__fatedTacticalTavern.getConfig().normalizationBatches'), storedBatches, '刷新逐批恢复标准化补丁');
  assert.equal(await run(`${get(reportToggle)}.checked`), false);
  await click('.fated-tavern-launcher');
  await click('[data-tab="ai"]');
  assert.deepEqual((await aiData()).sessions[0].messages.map(m => m.role), ['user', 'assistant', 'tool']);
  assert.equal((await bubble()).body, '回答 1');
  assert.match(await run(`document.querySelector('.fated-ai-message[data-role="tool"]').textContent`), /test[\s\S]*占位/);
  assert.equal(await run(`getComputedStyle(document.querySelector('.fated-ai-message[data-role="tool"]')).borderTopStyle`), 'dashed');
  t.diagnostic('G47–G54 通过，刷新后恢复会话与工具占位');
  await click('[data-tab="instances"]');
  assert.equal(await run(`document.querySelector('[data-script-reset]').previousElementSibling.textContent`),'从当前聊天重新水合');
  await run(`localStorage.setItem('other-script/probe','keep'); localStorage.setItem('fated-tactical/reset-probe','old'); window.confirm=()=>false`);
  await click('[data-script-reset]'); assert.equal(await run(`localStorage.getItem('fated-tactical/reset-probe')`),'old');
  await run(`window.confirm=()=>true; document.querySelector('[data-script-reset]').click()`);
  await until(()=>run(`!!window.__fatedTacticalTavern && !localStorage.getItem('fated-tactical/reset-probe')`),'清理脚本缓存后重新初始化');
  assert.equal(await run(`localStorage.getItem('other-script/probe')`),'keep');
  assert.deepEqual(await run('window.__fatedTacticalTavern.getConfig().normalizationBatches'),{});
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await until(() => run('!!window.FatedTacticalGame && document.querySelectorAll("#board .tactical-cell").length === 100'), '100 格棋盘加载');
  await click('#auto-ai');
  await click('#start-battle');
  const hoverWrites = await run(`(async () => {
    const cells = [...document.querySelectorAll('#board .tactical-cell')];
    const originals = cells.map(cell => cell.setAttribute);
    let writes = 0;
    cells.forEach((cell, index) => { cell.setAttribute = function (...args) { writes++; return originals[index].apply(this, args); }; });
    for (let i = 0; i < 5; i++) {
      const event = new Event('pointerover', { bubbles:true });
      Object.defineProperty(event, 'relatedTarget', { value:i ? cells[i - 1] : null });
      cells[i].dispatchEvent(event);
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    cells.forEach((cell, index) => { cell.setAttribute = originals[index]; });
    return { writes, hovered:cells.filter(cell => cell.classList.contains('is-hovered')).map(cell => cell.dataset.x) };
  })()`);
  assert.ok(hoverWrites.writes <= 20, `同一帧连续 hover 应合并渲染，实际属性写入 ${hoverWrites.writes} 次`);
  assert.deepEqual(hoverWrites.hovered, ['4'], '合并后只保留最后一次 hover 格');
  // 逐格断言 DOM 的步骤关闭演出；演出本身在自动敌方回合处单独验证
  await select('#anim-speed', '0');
  const multi = await run(`(() => {
    const game = window.FatedTacticalGame, fixture = game.getBattleState();
    const actor = fixture.units[fixture.order[fixture.turn]];
    fixture.skills.multi_choice = { name:'多选测试', ap:1, slot:'attack', range:0, shape:'single', target:'self',
      rules:[{ id:'multi_choice', hook:'active', program:[
        { op:'ask', chooser:'self', kind:'entity', prompt:'选择多个单位', out:'chosen', aiPolicy:'first',
          maxSelect:2, select:{ from:'units', where:'candidate.team != self.team' } },
        { op:'for_each', select:{ from:'vars.chosen' }, bind:'victim', body:[
          { op:'damage', target:'vars.victim', amount:1, damageType:'true' },
        ] },
      ] }] };
    actor.skills.push('multi_choice');
    game.createBattle({ kind:'custom_state', state:fixture });
    game.playAction({ type:'skill', skillId:'multi_choice', x:actor.x, y:actor.y });
    return game.getBattleState().vm.pendingAsk.options.map(({id}) => ({id, hp:fixture.units[id].hp}));
  })()`);
  const choice = id => `#pending-ask [data-ask-entity="${id}"]`;
  const unitCell = id => `#board .tactical-cell[data-unit-id="${id}"]`;
  const confirmChoices = '#pending-ask .primary';
  await until(() => run(`!${get('#pending-ask')}.hidden`), '多选面板打开');
  assert.equal(await run(`${get(confirmChoices)}.disabled`), true);
  await click(unitCell(multi[1].id));
  assert.equal(await run(`${get(choice(multi[1].id))}.getAttribute('aria-pressed')`), 'true');
  await click(choice(multi[0].id));
  assert.equal(await run(`${get(unitCell(multi[0].id))}.classList.contains('is-ask-selected')`), true);
  assert.equal(await run(`${get(choice(multi[2].id))}.disabled`), true);
  assert.match(await run(`${get('#pending-ask output')}.textContent`), /2 \/ 2/);
  assert.ok((await state()).vm.pendingAsk);
  await click(choice(multi[1].id));
  assert.equal(await run(`${get(choice(multi[2].id))}.disabled`), false);
  await click(unitCell(multi[2].id));
  await click(confirmChoices);
  const chosenState = await state();
  assert.equal(chosenState.vm.pendingAsk, null);
  assert.deepEqual(multi.map(({id, hp}) => chosenState.units[id].hp - hp), [-1, 0, -1]);
  await click('#reset-button');
  // 桌面：100% 时整盘放满舞台；滚轮以指针为锚点缩放
  const wheelAt = async (deltaY) => { const b = await run(`(() => { const r=${get('#board')}.getBoundingClientRect(); return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)}; })()`);
    await send('Input.dispatchMouseEvent', { type:'mouseWheel', x:b.x, y:b.y, deltaX:0, deltaY }); await pause(120); };
  const cellSize = () => run(`Math.round(${get('#board .tactical-cell')}.getBoundingClientRect().width)`);
  const fitted = await cellSize();
  assert.ok(fitted > 60, `1440×920 下 100% 应放大填满舞台，实际每格 ${fitted}px`);
  await wheelAt(-300);
  assert.ok(await cellSize() > fitted, '滚轮向上放大');
  assert.notEqual(await run(`${get('#zoom-reset')}.textContent`), '100%');
  await click('#zoom-reset');
  assert.equal(await cellSize(), fitted);
  await select('#scenario-select', 'altar');
  assert.match(await run(`${get('#scenario-preview')}.textContent`), /坡道/);
  await click('#reset-button');
  assert.equal((await state()).scenarioId, 'altar');
  assert.ok(await run('document.querySelectorAll("#board .terrain-slope").length >= 2'));
  await select('#scenario-select', 'ruins'); await click('#reset-button');
  assert.equal((await state()).scenarioId, 'ruins');
  const layout = await run(`(() => { const board = ${get('#board')}.getBoundingClientRect(), box = ${get('.axis-scroll')}.getBoundingClientRect();
    return {cells:document.querySelectorAll('#board .tactical-cell').length, covers:document.querySelectorAll('#board .tactical-cover').length,
    items:document.querySelectorAll('#board .tactical-interact').length, fit:board.width>350&&board.left>=box.left&&board.right<=box.right+1&&box.right<=innerWidth,
    spill:document.documentElement.scrollWidth>innerWidth }; })()`);
  assert.deepEqual(layout, { cells:100, covers:4, items:4, fit:true, spill:false });
  assert.equal(await run('document.querySelector("#mode-select")'), null);
  assert.equal((await state()).mode, 'split');
  await run(`(() => { const g = window.FatedTacticalGame, s = g.getBattleState();
    const a = s.units[s.order[s.turn]], enemy = Object.values(s.units).find(u => u.team !== a.team);
    s.items['audit-shield'] = {id:'audit-shield',templateId:'towerShield'};
    Object.assign(a,{x:0,y:0,shield:'audit-shield',stance:'sword_shield'}); Object.assign(enemy,{x:1,y:0});
    g.createBattle({kind:'custom_state',state:s}); })()`);
  await click(cell(1,0));
  await click('#target-actions [data-action="shield_bash"]');
  assert.ok((await state()).tape.some(record => record.actionType === 'shield_bash') && (await actor()).used.attack === 1, '点击盾击实际消耗攻击槽');
  await click('#reset-button');
  await t.test('同格扇形技能可沿当前朝向命中敌方', async () => {
    await run(`(() => {
      const game = window.FatedTacticalGame, s = game.getBattleState();
      const a = s.units[s.order[s.turn]], enemy = s.units.scout;
      Object.assign(a, {x:1,y:2,facing:[1,0],skills:['overlap_fan']});
      Object.assign(enemy, {x:1,y:2,hp:1});
      s.pools[enemy.pools.hp].current = 1;
      s.skills.overlap_fan = {name:'碧海潮生',ap:1,slot:'attack',shape:'fan',target:'enemy',range:3,radius:2,
        damage:{count:1,sides:1,bonus:5,type:'physical'}};
      game.createBattle({kind:'custom_state',state:s});
    })()`);
    await click(`${cell(1,2)} [data-unit-id="scout"]`);
    const skill = '#target-actions [data-skill-id="overlap_fan"]';
    assert.equal(await run(`${get(skill)}.disabled`), false, await run(`${get(skill)}.title`));
    await click(skill);
    await click('#confirm-action');
    assert.ok((await state()).logs.some(log => log.type === 'hit_result' && log.detail.targetId === 'scout'));
  });
  await click('#reset-button');
  await t.test('玩家可在同一回合切换附随召唤物并操控其走位', async () => {
    await run(`(() => {
      const game = window.FatedTacticalGame, s = game.getBattleState();
      const a = s.units[s.order[s.turn]];
      s.skills.squad_proof = {name:'协战测试召唤',ap:1,slot:'action',shape:'single',target:'self',range:0,
        rules:[{id:'squad_proof_spawn',hook:'active',program:[{op:'spawn',entityKind:'unit',at:{x:1,y:1},
          spec:{name:'协战测试单位',turnMode:'linked_each'}}]}]};
      a.skills.push('squad_proof');
      game.createBattle({kind:'custom_state',state:s});
      const result = game.playAction({type:'skill',skillId:'squad_proof',x:a.x,y:a.y});
      if (!result.ok) throw new Error(result.error);
    })()`);
    const summon = Object.values((await state()).units).find(unit => unit.summoned);
    assert.ok(summon);
    await click(`${cell(summon.x,summon.y)} [data-unit-id="${summon.id}"]`);
    await click(cell(1,0));
    await click('#action-toolbar [data-action="move"]');
    const s = await state();
    assert.deepEqual([s.units[summon.id].x, s.units[summon.id].y], [1, 0]);
    assert.equal(s.order.includes(summon.id), false);
    assert.equal(s.order[s.turn], 'swordsman');
    assert.equal(s.units.swordsman.y, 2);
  });
  await click('#reset-button');
  await click('#start-battle');
  await t.test('角色卡反应策略按钮写入 journal 并循环三态', async () => {
    const activeUnit = await actor();
    await click(`${cell(activeUnit.x, activeUnit.y)} [data-unit-id="${activeUnit.id}"]`);
    await click('[data-reaction-policy]');
    assert.equal((await state()).units[activeUnit.id].reactionPolicy, 'ask');
    await click('[data-reaction-policy]');
    assert.equal((await state()).units[activeUnit.id].reactionPolicy, 'hold');
    await click('[data-reaction-policy]');
    assert.equal(Object.hasOwn((await state()).units[activeUnit.id], 'reactionPolicy'), false);
    assert.ok((await run('window.FatedTacticalGame.exportBattleSnapshot().journal')).some(entry =>
      entry.kind === 'actions' && entry.entries?.some(action => action.type === 'reaction_policy')));
  });
  const actions = type => `#action-toolbar [data-action="${type}"]`;
  await run(`(() => {
    const game = window.FatedTacticalGame;
    const fixture = game.getBattleState();
    Object.assign(fixture.units.swordsman, {x:7,y:9,weapon:'ranger-weapon',mainHand:'ranger-weapon'});
    Object.assign(fixture.units.ranger, {weapon:null,mainHand:null});
    Object.assign(fixture.units.scout, {x:7,y:7,hp:1,armor:0});
    fixture.pools[fixture.units.scout.pools.hp].current = 1;
    game.createBattle({kind:'custom_state',state:fixture});
  })()`);
  assert.ok(await run(`${get(cell(7,6))}.classList.contains('is-in-range')`));
  await click(cell(7,6));
  assert.match(await run(`${get(actions('attack'))}.textContent`), /引爆/);
  await click(actions('attack'));
  assert.match(await run(`${get('#tactical-preview')}.textContent`), /爆炸波及/);
  assert.ok(await run(`${get(cell(7,7))}.classList.contains('axis-covered')`));
  await click('#confirm-action');
  assert.equal((await state()).interactives.I2.spent, true);
  assert.equal((await state()).units.scout.hp, 0);
  await click('#reset-button');
  await click('#start-battle');
  assert.equal((await actor()).id, 'swordsman');
  assert.ok(await run(`${get(cell(2, 2))}.classList.contains('is-reachable')`));
  await click(cell(1, 2));
  assert.equal(await run('document.querySelector(\'#action-toolbar [data-action="bag_menu"]\')'), null, '空背包不展示背包道具入口');
  assert.match(await run(`${get('#unit-card')}.textContent`), /体型 中型 \(1\.7m\)/);
  assert.match(await run(`${get('#sprint-indicator')}.textContent`), /疾跑范围/);
  await click(cell(1, 2));
  const scrollBefore = await run('scrollY');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape'});
  assert.equal(await run(`${get('#target-actions')}.hidden`), true);
  assert.equal(await run('scrollY'),scrollBefore);
  // 背包二级菜单：8 种背包道具下，一级菜单克制不平铺、二级菜单可滚动/返回/Esc取消/瞄准扣库存/切格自动复位
  const level1WithoutBagCount = await run(`(() => {
    document.querySelector(${JSON.stringify(cell(1, 2))}).click();
    return document.querySelectorAll('#action-toolbar > button').length;
  })()`);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape'});
  await run(`(() => {
    const game = window.FatedTacticalGame, fixture = game.getBattleState(), u = fixture.units.swordsman;
    u.hp = Math.max(1, u.maxHp - 20);
    fixture.pools[u.pools.hp].current = u.hp;
    u.inventory = {};
    for (let i = 0; i < 8; i++) {
      const id = 'bag_item_' + i;
      const costly = i === 7;
      fixture.skills[id] = {
        name: (costly ? '禁咒卷轴' : '战地药剂') + (i + 1),
        backpackItem: true, ap: 1, ...(costly ? { mp: 999 } : i === 1 ? { sp: 2 } : {}),
        slot: 'action', range: i === 0 ? 0 : 3, shape: 'single', target: i === 0 ? 'self' : 'ally',
        rules: [{ id: 'rule_' + id, label: costly ? '高阶奥术消耗品' : '回复 6 点生命', hook: 'active', program: [{ op: 'heal', target: 'target', amount: 6 }] }],
      };
      u.inventory[id] = i + 2;
    }
    fixture.skills.bag_zero = {
      name: '耗尽药剂', backpackItem: true, ap: 1, slot: 'action', range: 0, shape: 'single', target: 'self',
      rules: [{ id: 'rule_zero', hook: 'active', program: [{ op: 'heal', target: 'self', amount: 1 }] }],
    };
    u.inventory.bag_zero = 0;
    game.createBattle({ kind: 'custom_state', state: fixture });
  })()`);
  await click(cell(1, 2));
  const level1Summary = await run(`(() => {
    const buttons = [...document.querySelectorAll('#action-toolbar > button')];
    const actions = buttons.map(b => b.dataset.action);
    const bagBtn = document.querySelector('#action-toolbar [data-action="bag_menu"]');
    return {
      totalButtons: buttons.length,
      bagMenuCount: buttons.filter(b => b.dataset.action === 'bag_menu').length,
      flatBagItems: buttons.filter(b => b.dataset.skillId?.startsWith('bag_')).length,
      beforeEnd: actions.indexOf('bag_menu') > 0 && actions.indexOf('bag_menu') < actions.indexOf('end'),
      label: bagBtn?.textContent ?? '',
    };
  })()`);
  assert.equal(level1Summary.totalButtons, level1WithoutBagCount + 1, '8 种道具仅在一级菜单新增 1 个聚合入口');
  assert.equal(level1Summary.bagMenuCount, 1);
  assert.equal(level1Summary.flatBagItems, 0);
  assert.equal(level1Summary.beforeEnd, true, '背包入口位于动作后、结束回合前');
  assert.match(level1Summary.label, /背包道具（8 种）.*共 44 件.*7 种可用/);
  await click('#action-toolbar [data-action="bag_menu"]');
  const submenuState = await run(`(() => {
    const card = document.querySelector('#target-actions'), back = document.querySelector('#bag-submenu-back'), toolbar = document.querySelector('#action-toolbar');
    const items = [...toolbar.querySelectorAll('button')];
    toolbar.scrollTop = toolbar.scrollHeight;
    const cr = card.getBoundingClientRect(), br = back.getBoundingClientRect(), tr = toolbar.getBoundingClientRect();
    return {
      hidden: card.hidden, submenu: card.dataset.submenu, title: document.querySelector('#target-title').textContent,
      backVisible: !document.querySelector('#target-submenu-nav').hidden && br.top >= cr.top && br.bottom <= tr.top + 2,
      inViewport: cr.left >= 0 && cr.right <= innerWidth && cr.top >= 0 && cr.bottom <= innerHeight,
      count: items.length,
      firstText: items[0]?.textContent ?? '',
      secondText: items[1]?.textContent ?? '',
      disabledLast: items[7]?.disabled,
      lastText: items[7]?.textContent ?? '',
    };
  })()`);
  assert.equal(submenuState.hidden, false);
  assert.equal(submenuState.submenu, 'bag');
  assert.match(submenuState.title, /背包道具 · 共 8 种（44 件）/);
  assert.equal(submenuState.backVisible, true, '二级菜单滚动到底部后返回按钮仍固定在顶部');
  assert.equal(submenuState.inViewport, true);
  assert.equal(submenuState.count, 8, 'count=0 的道具不渲染，全部 8 种有效道具完整渲染');
  assert.match(submenuState.firstText, /战地药剂1 ×2.*1 AP.*自身.*回复 6 点生命/);
  assert.match(submenuState.secondText, /战地药剂2 ×3.*1 AP · 2 SP/);
  assert.equal(submenuState.disabledLast, true);
  assert.match(submenuState.lastText, /禁咒卷轴8 ×9.*1 AP · 999 MP · 魔力不足 · 高阶奥术消耗品/);
  // 返回按钮与 Backspace 均可无缝切回一级菜单；切格/重开自动复位一级视图
  await click('#bag-submenu-back');
  assert.equal(await run('document.querySelector("#target-actions").dataset.submenu ?? null'), null);
  assert.equal(await run('document.querySelector("#target-submenu-nav").hidden'), true);
  assert.ok(await run('Boolean(document.querySelector(\'#action-toolbar [data-action="bag_menu"]\'))'));
  await click('#action-toolbar [data-action="bag_menu"]');
  assert.equal(await run('document.querySelector("#target-actions").dataset.submenu'), 'bag');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace' });
  assert.equal(await run('document.querySelector("#target-actions").dataset.submenu ?? null'), null);
  await click('#action-toolbar [data-action="bag_menu"]');
  await click(cell(0, 2));
  assert.equal(await run('document.querySelector("#target-actions").dataset.submenu ?? null'), null, '切换选中格自动复位回一级视图');
  // 横屏 844×390 与竖屏 390×850 下二级菜单滚动不溢出、不丢失返回按钮
  for (const vp of [{ width: 844, height: 390, mobile: true }, { width: 390, height: 850, mobile: true }]) {
    await send('Emulation.setDeviceMetricsOverride', { ...vp, deviceScaleFactor: 1 });
    await pause(60);
    await click(cell(1, 2));
    await click('#action-toolbar [data-action="bag_menu"]');
    const check = await run(`(() => {
      const card = document.querySelector('#target-actions'), back = document.querySelector('#bag-submenu-back'), toolbar = document.querySelector('#action-toolbar');
      toolbar.scrollTop = toolbar.scrollHeight;
      const cr = card.getBoundingClientRect(), br = back.getBoundingClientRect(), tr = toolbar.getBoundingClientRect();
      return {
        fits: cr.left >= 0 && cr.right <= innerWidth + 1 && cr.top >= 0 && cr.bottom <= innerHeight + 1,
        scrolled: toolbar.scrollHeight > toolbar.clientHeight && toolbar.scrollTop > 0,
        backPinned: br.height >= 30 && br.top >= cr.top && br.bottom <= tr.top + 2 && br.right <= cr.right,
      };
    })()`);
    assert.deepEqual(check, { fits: true, scrolled: true, backPinned: true }, `${vp.width}×${vp.height} 二级菜单不溢出且保留返回按钮`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' });
  }
  await send('Emulation.clearDeviceMetricsOverride');
  await pause(60);
  // 选中二级菜单道具进入 bagAim：Esc 取消不扣库存，再次选中施放成功扣减库存并复位回一级菜单
  const hpBeforePotion = (await state()).units.swordsman.hp;
  await click(cell(1, 2));
  assert.equal(await run('document.querySelector("#target-actions").dataset.submenu ?? null'), null, 'Esc 关闭重开后回到一级菜单');
  await click('#action-toolbar [data-action="bag_menu"]');
  await click('#action-toolbar [data-skill-id="bag_item_0"]');
  assert.equal(await run('document.querySelector("#target-actions").hidden'), true);
  assert.match(await run('document.querySelector("#action-error").textContent'), /请选择战地药剂1的目标/);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape' });
  assert.equal((await state()).units.swordsman.inventory.bag_item_0, 2);
  await click(cell(1, 2));
  await click('#action-toolbar [data-action="bag_menu"]');
  await click('#action-toolbar [data-skill-id="bag_item_0"]');
  await click(cell(1, 2));
  await click('#confirm-action');
  const afterPotion = (await state()).units.swordsman;
  assert.equal(afterPotion.inventory.bag_item_0, 1, '施放消耗道具扣减库存');
  assert.equal(afterPotion.hp, hpBeforePotion + 6);
  await click('#reset-button');
  await click('#start-battle');
  await click(cell(2, 2)); assert.equal((await state()).units.swordsman.x, 1);
  await click(actions('move')); assert.equal((await state()).units.swordsman.x, 2);
  await click(cell(3, 2)); await click(actions('attack'));
  assert.match(await run(`${get('#tactical-preview')}.textContent`), /dXYZ|命中/);
  await click('#confirm-action');
  assert.equal((await state()).units.scout.hp, 0);
  const corpse = await run(`(() => {
    const token = document.querySelector('[data-corpse-id="scout"]');
    const tile = token?.closest('.tactical-cell');
    return token && { filter: getComputedStyle(token).filter, pointer: getComputedStyle(token).pointerEvents,
      unit: tile.dataset.unitId ?? null, selected: tile.getAttribute('aria-pressed') };
  })()`);
  assert.deepEqual(corpse, { filter: 'grayscale(1)', pointer: 'none', unit: null, selected: 'false' });
  t.diagnostic(`G57 ${JSON.stringify(corpse)}`);
  assert.equal(await souls(), 1);
  assert.match(await run(`${get('#actor-card')}.textContent`), /移动 2\/3 格/);
  await click(cell(1, 2)); await click(actions('move'));
  assert.equal((await state()).units.swordsman.x, 1);
  assert.equal((await actor()).id, 'swordsman');
  assert.equal((await actor()).ap, 1);
  await click(cell(2, 2)); await click(actions('move'));
  const returnToSwordsman = async () => {
    for (let step = 0; (await actor()).id !== 'swordsman'; step++) {
    assert.ok(step < 20, '先攻队列应回到剑客');
    if ((await actor()).team === 'red') {
      const n = (await state()).logs.length;
      await click('#ai-step'); assert.ok((await state()).logs.length > n);
    } else await click('#end-turn');
    }
  };
  await returnToSwordsman();
  await click(cell(2, 3)); await click(actions('interact'));
  assert.equal((await state()).interactives.I1.spent, true);
  assert.ok((await state()).units.swordsman.statuses.haste);
  await click(cell(2, 2));
  assert.equal(await run('document.querySelector(\'#action-toolbar [data-skill-id="armor"]\')'), null);
  await click('#end-turn');
  await returnToSwordsman();
  const swordPosition = (await state()).units.swordsman;
  await click(cell(swordPosition.x, swordPosition.y));
  if (await run('!!document.querySelector("#target-unit-options [data-target-id=swordsman]")')) await click('#target-unit-options [data-target-id="swordsman"]');
  await click('#action-toolbar [data-skill-id="armor"]'); await click('#confirm-action');
  assert.ok((await state()).units.swordsman.statuses.thorns);
  await click('#api-sandbox summary'); await click('[data-example="counter"]'); await click('#sandbox-preview');
  assert.match(await run(`${get('#sandbox-output')}.textContent`), /souls/);
  assert.equal(await souls(), 1);
  await click('#sandbox-commit'); assert.equal(await souls(), 2);
  await click('#sandbox-undo'); assert.equal(await souls(), 1);
  await t.test('自定义状态示例可通过 VM 校验', async () => {
    await click('[data-example="custom-status"]');
    await click('#sandbox-preview');
    assert.equal(await run(`${get('#sandbox-commit')}.disabled`), false, await run(`${get('#sandbox-output')}.textContent`));
  });
  await run(`(() => {
    const editor = ${get('#sandbox-editor')};
    editor.value = JSON.stringify([
      {type:'define_status_template',template:{id:'bone_frost',name:'蚀骨寒霜',category:'dot',
        remainingTurns:2,durationType:'battle_turns',stackMode:'refresh',maxStacks:1,
        rules:[{id:'bone-frost-tick',hook:'turn_start',program:[{op:'damage',target:'self',amount:3,damageType:'energy',direct:false}]}]}},
      {type:'upsert_status',unitId:'swordsman',statusId:'bone_frost'},
    ]);
    editor.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
  await click('#sandbox-preview');
  assert.match(await run(`${get('#sandbox-output')}.textContent`), /bone_frost/);
  assert.equal((await state()).statusTemplates?.bone_frost, undefined);
  await click('#sandbox-commit');
  assert.equal((await state()).statusTemplates.bone_frost.name, '蚀骨寒霜');
  assert.ok((await state()).units.swordsman.statuses.bone_frost);
  await click('#sandbox-undo');
  assert.equal((await state()).statusTemplates?.bone_frost, undefined);
  await send('Browser.setDownloadBehavior', { behavior:'allow', downloadPath: profile });
  await click('#export-report');
  assert.equal(await run(`${get('#report-dialog')}.open`), true);
  const deliveredReport = await run(`${get('#report-text')}.value`);
  assert.match(deliveredReport, /回合一[\s\S]*确定先攻次序[\s\S]*受伤斥候\(\d+, \d+, z=-?\d+\)倒下/);
  assert.doesNotMatch(deliveredReport, /<UpdateVariable>/);
  await click('#download-report');
  const reportFile = join(profile, 'fated-ruins-report.txt');
  const reportText = await until(async () => { try { return await readFile(reportFile, 'utf8'); } catch { return null; } }, '战报 TXT 下载');
  assert.equal(reportText, await run(`${get('#report-text')}.value`));
  await click('#report-dialog form button');
  await click('#export-snapshot');
  const download = join(profile, 'fated-ruins-battle.json');
  const exported = await until(async () => { try { return JSON.parse(await readFile(download, 'utf8')); } catch { return null; } }, '快照下载');
  assert.deepEqual(exported.state, await state());
  await click('#reset-button'); assert.notDeepEqual(await state(), exported.state);
  const { root: { nodeId } } = await send('DOM.getDocument');
  const { nodeId: inputId } = await send('DOM.querySelector', { nodeId, selector:'#import-snapshot' });
  await send('DOM.setFileInputFiles', { nodeId: inputId, files:[download] });
  await until(async () => await souls() === 1, '导入恢复');
  assert.deepEqual(await state(), exported.state);
  await send('Page.reload');
  await until(() => run('!!window.FatedTacticalGame && document.querySelectorAll("#board .tactical-cell").length === 100'), '刷新恢复');
  assert.deepEqual(await state(), exported.state);
  let red = await actor();
  for (let i=0; red.team !== 'red' && i<8; i++) { await click('#end-turn'); red = await actor(); }
  assert.equal(red.team,'red');
  const logsBeforeAuto = (await state()).logs.length;
  await select('#anim-speed', '0.5');
  await select('#ai-speed','80'); await click('#auto-ai');
  await until(() => run(`document.querySelector('.ft-app').dataset.busy === 'true'`), '敌方行动有演出');
  await until(async () => (await state()).logs.length > logsBeforeAuto, '自动敌方回合');
  await until(() => run(`document.querySelector('.ft-app').dataset.busy === 'false'`), '演出播完');
  await select('#anim-speed', '0');
  await click('#auto-ai');
  await send('Browser.setDownloadBehavior', { behavior:'allow', downloadPath: profile });
  const soulsBeforeCarry = await souls();
  assert.equal(soulsBeforeCarry, 1);
  await click('#export-persistent');
  const carry = join(profile, 'fated-ruins-persistent.json');
  await until(async () => { try { return JSON.parse(await readFile(carry, 'utf8')); } catch { return null; } }, '跨战文件下载');
  await select('#scenario-select', 'boss');
  const doc = await send('DOM.getDocument');
  const input = await send('DOM.querySelector', { nodeId:doc.root.nodeId, selector:'#import-snapshot' });
  await send('DOM.setFileInputFiles', { nodeId:input.nodeId, files:[carry] });
  await until(async () => (await state()).scenarioId === 'boss', '导入跨战文件').catch(async e => { throw new Error(e.message + ' | ' + await run(`document.querySelector('#action-error').textContent + ' | ' + window.FatedTacticalGame.getBattleState().scenarioId`)); });
  await click('#start-battle');
  await t.test('跨战存档保留武器灵魂池', async () => {
    assert.equal(await souls(), soulsBeforeCarry);
  });
  await run(`(() => {
    const g=window.FatedTacticalGame;
    const p=g.proposeCommands([{type:'set_unit_stat',unitId:'colossus',patch:{x:2,y:4}}],{baseRevision:g.getStateSummary().revision,reason:'测试撤离'});
    if (!p.ok || !g.commitProposal(p.proposalId).ok) throw new Error(p.error);
  })()`);
  await click(cell(0,3));
  assert.match(await run(`${get('#tactical-preview')}.textContent`), /借机风险.*守门巨像/);
  await click(actions('disengage')); assert.equal((await state()).units.swordsman.x,0);
  assert.equal((await state()).logs.some(e=>e.type==='opportunity'),false);
  // 手机：默认整盘可见且不被 HUD 遮挡；放大后棋盘可拖动
  const boardFit = () => run(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => {
    const g=document.querySelector('#board').getBoundingClientRect(), s=document.querySelector('.axis-scroll'), hud=document.querySelector('.ft-hud-top').getBoundingClientRect(), dock=document.querySelector('.ft-dock').getBoundingClientRect();
    const side = dock.height > innerHeight*.7;
    done({ pageFits: document.documentElement.scrollWidth<=innerWidth, scrollable: s.scrollWidth>s.clientWidth+1 || s.scrollHeight>s.clientHeight+1,
      clear: g.top>=hud.bottom-1 && g.left>=0 && (side ? g.right<=dock.left+1 : g.bottom<=dock.top+1 && g.right<=innerWidth),
      side, compact: document.querySelector('#board-frame').dataset.compact, cell: Math.round(document.querySelector('#board .tactical-cell').getBoundingClientRect().width) });
  })))`);
  await send('Emulation.setDeviceMetricsOverride', { width:390, height:844, deviceScaleFactor:1, mobile:true });
  let fit = await boardFit();
  assert.deepEqual({ ...fit, cell: fit.cell >= 30 }, { pageFits:true, scrollable:false, clear:true, side:false, compact:'true', cell:true }, '竖屏手机整盘可见');
  await click('#zoom-in'); await click('#zoom-in'); await click('#zoom-in');
  fit = await boardFit();
  assert.deepEqual([fit.scrollable, fit.cell >= 50, fit.compact, await run(`${get('#zoom-reset')}.textContent`)], [true, true, 'false', '195%'], '放大后可拖动');
  await click('#zoom-reset');
  assert.equal(await run(`${get('#zoom-reset')}.textContent`), '100%');
  await send('Emulation.setTouchEmulationEnabled', { enabled:true, maxTouchPoints:2 });
  { const c = await run(`(() => { const r=${get('#board')}.getBoundingClientRect(); return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)}; })()`);
    const at = d => [{ x:c.x-d, y:c.y, id:1 }, { x:c.x+d, y:c.y, id:2 }];
    await send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:at(40) });
    for (const d of [60, 80, 100]) await send('Input.dispatchTouchEvent', { type:'touchMove', touchPoints:at(d) });
    await send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] }); }
  assert.equal(await run(`${get('#zoom-reset')}.textContent`), '250%', '双指张开放大');
  assert.equal(await run('visualViewport.scale'), 1, '双指不缩放整页');
  await click('#zoom-reset');
  await send('Emulation.setDeviceMetricsOverride', { width:844, height:390, deviceScaleFactor:1, mobile:true });
  fit = await boardFit();
  assert.deepEqual({ ...fit, cell: fit.cell >= 28 }, { pageFits:true, scrollable:false, clear:true, side:true, compact:'true', cell:true }, '横屏手机：动作区在右侧，棋盘不被遮挡');
  await send('Emulation.setDeviceMetricsOverride', { width:390, height:850, deviceScaleFactor:1, mobile:true });
  await boardFit();
  await send('Emulation.setTouchEmulationEnabled', { enabled:true, maxTouchPoints:1 });
  const tap = async selector => {
    const box = await run(`(() => { const e=${get(selector)}; e.scrollIntoView({block:'center',inline:'center'}); const r=e.getBoundingClientRect(); return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}; })()`);
    await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[box]});
    await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  };
  await tap(cell(0,3));
  await until(() => run(`!${get('#target-actions')}.hidden`), '触屏打开目标动作');
  assert.ok(await run(`(() => {
    const a=${get(cell(0,3))}.getBoundingClientRect(), c=${get('#target-actions')}.getBoundingClientRect();
    const separation=Math.max(a.left-c.right,c.left-a.right,a.top-c.bottom,c.top-a.bottom);
    return separation>=4 && separation<=10 && c.left>=0 && c.right<=innerWidth && c.top>=0 && c.bottom<=innerHeight && c.width<innerWidth*.8;
  })()`), '触屏浮卡紧贴目标且不盖住目标格');
  assert.equal(await run(`Boolean(${get(actions('brace'))})`), false);
  await click('#end-turn');
  await returnToSwordsman();
  await run(`(() => {
    const game = window.FatedTacticalGame, fixture = game.getBattleState();
    for (let i=0; i<24; i++) {
      const id='mobile-armor-'+i;
      fixture.skills[id]={...fixture.skills.armor,name:'竖屏护甲 '+i};
      fixture.units.swordsman.skills.push(id);
    }
    game.createBattle({kind:'custom_state',state:fixture});
  })()`);
  const rested = (await state()).units.swordsman;
  await tap(cell(rested.x, rested.y));
  await until(() => run(`Boolean(${get(actions('brace'))})`), '下一回合恢复动作槽');
  assert.ok(await run(`${get(actions('brace'))}.getBoundingClientRect().height>=44`));
  const armorButton = '#action-toolbar [data-skill-id="armor"]';
  await tap(armorButton);
  await until(() => run(`!${get('#confirm-action')}.hidden`), '触屏选择技能等待确认');
  const offset = await run(`(() => { const card=${get('#target-actions')}; card.scrollTop=card.scrollHeight; return card.scrollTop; })()`);
  assert.ok(offset > 0, '竖屏长菜单确实需要滚动');
  await run('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  assert.equal(await run(`${get('#target-actions')}.scrollTop`), offset, '浮卡滚动不能把确认按钮刷走');
  await tap('#confirm-action');
  await until(async () => (await state()).units.swordsman.statuses.thorns, '触屏滚动后确认技能');
  await click('#resource-button');
  await run(`${get('#resource-input')}.value = JSON.stringify({stats:{str:7,agi:21,con:6,int:4,spi:4},tier:1,previous:{hp:{current:22,max:44}}})`);
  await click('#calculate-resources');
  assert.match(await run(`${get('#resource-output')}.textContent`), /HP 321\/642/);
  await click('#resource-dialog form button');
  assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors:[], consoleErrors:[] });
  t.diagnostic('实测 100 格、4 掩体、4 互动点；1440px 无重叠，390 竖屏与 844×390 横屏整盘可见；0 pageerror / 0 console.error');
});

test('真实 Chrome：黑灵灵魂计数跨两场 0→3→5，MVU 写回幂等、Swipe 拦截、重开回滚与战报交付', { timeout: 90000 }, async t => {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
      const path = resolve(root, `.${url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)}`);
      if (!path.startsWith(resolve(root) + sep)) { res.writeHead(403).end(); return; }
      const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' }[extname(path)];
      res.writeHead(200, { 'Content-Type': `${type ?? 'application/octet-stream'}; charset=utf-8` }).end(await readFile(path));
    } catch { if (!res.headersSent) res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = await mkdtemp(join(tmpdir(), 'fated-black-spirit-'));
  const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  let socket;
  t.after(async () => {
    socket?.close(); child.kill(); server.close(); await pause(400);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });
  const port = await until(async () => {
    if (spawnError) throw spawnError;
    try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { return null; }
  }, '黑灵 Chrome CDP 端口');
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true });
  });
  let serial = 0;
  const responses = new Map(), pageErrors = [], consoleErrors = [];
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const reply = responses.get(message.id); responses.delete(message.id);
      if (message.error) reply.reject(new Error(`${reply.method}: ${message.error.message}`)); else reply.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') pageErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') consoleErrors.push(message.params.args.map(arg => arg.description ?? arg.value));
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    responses.set(++serial, { method, resolve, reject }); socket.send(JSON.stringify({ id: serial, method, params }));
  });
  await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable');
  const run = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const get = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async selector => {
    if (selector === '[data-tab="sandbox"]') {
      const isOpen = await run(`Boolean(document.querySelector('.fated-drawer-shell[data-drawer="open"]'))`);
      if (!isOpen) return;
      await click('.fated-drawer-shell [data-close-drawer]');
      await pause(280);
      return;
    }
    const needOpen = await run(`(() => { const el=${get(selector)}; const shell=el?.closest('.fated-drawer-shell'); return Boolean(shell && shell.dataset.drawer !== 'open'); })()`);
    if (needOpen) {
      await click('[data-drawer-menu]');
      await pause(280);
    }
    const box = await run(`(() => { const element=${get(selector)}; if (!element) return null; element.scrollIntoView({block:'center',inline:'center'}); const r=element.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2,disabled:element.disabled}; })()`);
    assert.ok(box && !box.disabled, `黑灵场景可点击 ${selector}; ${await run(`JSON.stringify({output:${get('#sandbox-output')}.textContent,editor:${get('#sandbox-editor')}.value,state:window.__fatedTacticalTavern.getState()})`)}`);
    await send('Input.dispatchMouseEvent', { type:'mousePressed', x:box.x, y:box.y, button:'left', clickCount:1 });
    await send('Input.dispatchMouseEvent', { type:'mouseReleased', x:box.x, y:box.y, button:'left', clickCount:1 });
  };
  const select = (selector, value) => run(`(() => { const input=${get(selector)}; input.value=${JSON.stringify(value)}; input.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  const state = () => run('window.__fatedTacticalTavern.getState()');
  const battleFixture = id => `<battle_init>\nbattle|1|${id}|黑灵测试|flat|7\nunit|p1|blue|mvu:主角|玩家|1,1\nunit|e1|red|char_info|木桩|2,1\n</battle_init>`;
  const statData = souls => ({ 主角: {
    属性: { 力量:6, 敏捷:6, 体质:6, 智力:5, 精神:5 },
    生命值: { 当前:100, 上限:{ _基础:100, 额外:0 } },
    法力值: { 当前:20, 上限:{ _基础:20, 额外:0 } },
    体力值: { 当前:20, 上限:{ _基础:20, 额外:0 } },
    装备: { 黑灵: { 类型:'武器', 位置:'主手', pools:{ souls:{ cap:10, initial:souls } }, 标签:['匕首','攻击: 100',`灵魂计数：${souls}`] } },
  } });
  await installVersionFixture(send);
  await send('Page.navigate', { url:`http://127.0.0.1:${server.address().port}/tavern.html` });
  await until(() => run('document.readyState === "complete"'), '黑灵酒馆页面加载');
  await run(`(async () => {
    window.hostEvents = new Map();
    window.eventOn = (name, fn) => { hostEvents.set(name, fn); return () => hostEvents.delete(name); };
    window.eventEmit = (name, payload) => hostEvents.get(name)?.(payload);
    window.SillyTavern = { substituteParams: value => value };
    window.deliveredReports = [];
    const textarea = document.createElement('textarea'); textarea.id = 'send_textarea';
    textarea.addEventListener('input', () => deliveredReports.push(textarea.value)); document.body.append(textarea);
    const bundle = await (await fetch('/dist/tavern.iife.js')).text();
    const iframe = document.createElement('iframe'); iframe.hidden = true; document.body.append(iframe);
    window.overlayFrame = iframe; window.overlayBundle = bundle;
    window.hostMessages = [
      { message_id:10, swipe_id:0, role:'assistant', message:'<char_info>{"name":"木桩","stats":{"agi":-20}}</char_info>'+${JSON.stringify(battleFixture('black-spirit-b1'))} },
      { message_id:11, swipe_id:0, role:'assistant', message:'首战后续' },
    ];
    window.mvuEnvelopes = Object.fromEntries([[10,0],[11,0]].map(([message_id,souls]) => [message_id,{ swipe_id:0, stat_data:${JSON.stringify(statData(0))}, initialized_lorebooks:['原卡'] }]));
    window.mvuWrites = [];
    window.Mvu = {
      getMvuData({message_id}) { return structuredClone(mvuEnvelopes[message_id]); },
      replaceMvuData(next, {message_id}) { mvuWrites.push({messageId:message_id,next:structuredClone(next)}); mvuEnvelopes[message_id]=structuredClone(next); },
    };
    window.getLastMessageId = () => hostMessages.at(-1).message_id;
    window.getChatMessages = () => hostMessages;
    iframe.contentWindow.eval(bundle);
  })()`);
  await until(() => run('!!window.__fatedTacticalTavern'), '黑灵 overlay 挂载');
  await run(`window.__fatedTacticalTavern.open()`);
  await until(() => run(`window.__fatedTacticalTavern.getState()?.scenarioId === 'black-spirit-b1'`), '首战状态加载');
  await click('[data-tab="sandbox"]');
  await run(`(() => {
    const state=window.__fatedTacticalTavern.getState();
    const poolId=state.pools[state.items[state.units.p1.mainHand].pools.souls].id;
    const editor=document.querySelector('#sandbox-editor');
    const enemyHp=state.pools[state.units.e1.pools.hp].id;
    document.querySelector('#start-battle').click();
    editor.value=JSON.stringify([{type:'adjust_pool',poolId,operation:'set',value:3},{type:'adjust_pool',poolId:enemyHp,operation:'set',value:0}]);
    editor.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await run(`document.querySelector('#sandbox-preview').click()`);
  await until(() => run(`${get('#sandbox-output')}.textContent.length > 0`), '首战沙盒试算');
  await run(`document.querySelector('#sandbox-commit').click()`);
  await until(() => run(`window.__fatedTacticalTavern.getState().outcome === 'blue'`), '首战胜负结算').catch(async error => { throw new Error(`${error.message}: ${await run(`JSON.stringify({output:${get('#sandbox-output')}.textContent,state:window.__fatedTacticalTavern.getState()})`)}`); });
  await until(() => run(`!${get('[data-mvu-settlement]')}.hidden`), '首战显示 MVU 结算');
  assert.match(await run(`${get('[data-mvu-summary]')}.textContent`), /灵魂计数/);
  await run('window.mvuEnvelopes[10].swipe_id=9');
  await click('[data-mvu-writeback]');
  await until(() => run(`${get('[data-page="sandbox"] [data-status]')}.textContent.includes('SWIPE_MISMATCH')`), '首战 Swipe 错误提示');
  assert.equal(await run('window.mvuWrites.length'), 0);
  await run('window.mvuEnvelopes[10].swipe_id=0');
  await click('[data-mvu-writeback]');
  await until(() => run('window.mvuWrites.length === 1'), '首战 MVU 写回');
  assert.equal(await run(`window.mvuEnvelopes[11].stat_data.主角.装备.黑灵.标签[2]`), '灵魂计数：3');
  assert.equal(await run(`window.mvuEnvelopes[11].initialized_lorebooks[0]`), '原卡');
  assert.equal(await run('window.deliveredReports.length'), 1);
  assert.doesNotMatch(await run('window.deliveredReports[0]'), /<UpdateVariable>[\s\S]*<\/UpdateVariable>/);
  await run('window.__fatedTacticalTavern.open()'); await click('[data-tab="sandbox"]');
  await click('[data-page="sandbox"] > .fated-actions button:first-child');
  await until(() => run(`!${get('[data-mvu-settlement]')}.hidden`), '首战重复确认界面');
  assert.equal(await run(`${get('[data-mvu-writeback]')}.disabled`), true);
  assert.equal(await run('window.mvuWrites.length'), 1);
  await click('[data-mvu-deliver-only]');
  await until(() => run(`${get('.fated-tavern-panel')}.hidden`), '仅交付首战战报');
  assert.equal(await run('window.mvuWrites.length'), 1);
  assert.equal(await run('window.deliveredReports.length'), 2);
  await run(`(() => {
    window.hostMessages.push({message_id:12,swipe_id:0,role:'assistant',message:'<char_info>{"name":"木桩","stats":{"agi":-20}}</char_info>'+${JSON.stringify(battleFixture('black-spirit-b2'))}});
    window.hostMessages.push({message_id:13,swipe_id:0,role:'assistant',message:'次战后续'});
    window.mvuEnvelopes[12]={swipe_id:0,stat_data:${JSON.stringify(statData(3))},initialized_lorebooks:['原卡']};
    window.mvuEnvelopes[13]={swipe_id:0,stat_data:${JSON.stringify(statData(3))},initialized_lorebooks:['原卡']};
  })()`);
  await run('window.__fatedTacticalTavern.open()');
  await until(() => run(`window.__fatedTacticalTavern.getState()?.scenarioId === 'black-spirit-b2'`), '次战状态加载');
  await click('[data-tab="sandbox"]');
  await run(`(() => {
    const state=window.__fatedTacticalTavern.getState();
    const poolId=state.pools[state.items[state.units.p1.mainHand].pools.souls].id;
    const editor=document.querySelector('#sandbox-editor');
    const enemyHp=state.pools[state.units.e1.pools.hp].id;
    document.querySelector('#start-battle').click();
    editor.value=JSON.stringify([{type:'adjust_pool',poolId,operation:'set',value:5},{type:'adjust_pool',poolId:enemyHp,operation:'set',value:0}]);
    editor.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await run(`document.querySelector('#sandbox-preview').click()`);
  await until(() => run(`${get('#sandbox-output')}.textContent.length > 0`), '次战沙盒试算');
  await run(`document.querySelector('#sandbox-commit').click()`);
  await until(() => run(`window.__fatedTacticalTavern.getState().outcome === 'blue'`), '次战胜负结算');
  await until(() => run(`!${get('[data-mvu-settlement]')}.hidden`), '次战显示 MVU 结算');
  assert.deepEqual(await run(`Array.from(${get('[data-mvu-target]')}.options).map(option=>option.value)`), ['latestFloor','battleFloor']);
  await select('[data-mvu-target]', 'latestFloor');
  await click('[data-mvu-writeback]');
  await until(() => run('window.mvuWrites.length === 2'), '次战 MVU 写回');
  assert.equal(await run(`window.mvuEnvelopes[13].stat_data.主角.装备.黑灵.标签[2]`), '灵魂计数：5');
  assert.equal(await run('window.deliveredReports.at(-1).includes("无需在 <UpdateVariable> 中重复扣减")'), true);
  await run('window.__fatedTacticalTavern.open()'); await click('[data-tab="sandbox"]');
  await click('[data-page="sandbox"] > .fated-actions button:first-child');
  await until(() => run(`!${get('[data-mvu-settlement]')}.hidden`), '次战重复确认界面');
  assert.equal(await run(`${get('[data-mvu-writeback]')}.disabled`), true);
  assert.equal(await run('window.mvuWrites.length'), 2);
  await run(`document.querySelector('#reset-button').click()`);
  await until(() => run(`window.__fatedTacticalTavern.getState().outcome === null`), '次战重开');
  assert.equal(await run(`window.__fatedTacticalTavern.getState().pools[window.__fatedTacticalTavern.getState().items[window.__fatedTacticalTavern.getState().units.p1.mainHand].pools.souls].current`), 3);
  assert.equal(await run(`window.mvuEnvelopes[13].stat_data.主角.装备.黑灵.标签[2]`), '灵魂计数：3');
  assert.equal(await run('window.mvuWrites.length'), 3);
  assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors:[], consoleErrors:[] });
  t.diagnostic('黑灵两战完成 0→3→5；重复写回未增加 host write，Swipe 错误未写入，重开回滚次战至 3，战报交付不含 UpdateVariable');

  await t.test('战场区域独立编译、重置、跨楼豁免和撤回', async () => {
    const scene = (battleId, flavorId, mechanical = false) => `<!-- endingSheet: 并输出<battle_init>块。 -->
<think>讨论<battle_init>语法</think>
${battleFixture(battleId).replace('</battle_init>', `${mechanical ? '效果|fog|红|雾障：区域内闪避降低4点|全场(0-1)\n' : ''}效果|${flavorId}|全体|海风：空气微咸|全场\n</battle_init>`)}`;
    const nextFloor = async (id, battleId, flavorId, mechanical = false) => {
      await run(`hostMessages.push({message_id:${id},swipe_id:0,role:'assistant',message:${JSON.stringify(scene(battleId, flavorId, mechanical))}});
        mvuEnvelopes[${id}]={swipe_id:0,stat_data:${JSON.stringify(statData(id - 13))}};
        void window.__fatedTacticalTavern.open()`);
      await until(() => run(`window.__fatedTacticalTavern.getState()?.scenarioId === ${JSON.stringify(battleId)}`), '环境战场加载');
      await click('[data-tab="instances"]');
    };
    await run(`window.sceneRequests=[]; window.generateRaw=async config=>{
      sceneRequests.push(config.ordered_prompts);
      const warnings=window.__fatedTacticalTavern.getState().warnings.filter(w=>w.scope==='scene' && config.ordered_prompts.some(p=>p.content.includes(JSON.stringify(w.message))));
      const fog=warnings.find(w=>w.originPath==='/zones/fog');
      return '<std_audit>ok</std_audit>\\n' + JSON.stringify({patch:fog?[{op:'replace',path:'/zones/fog/mods',resolves:[{unitId:null,originPath:fog.originPath,effectName:'雾障'}],value:[{stat:'dodge',flat:-4,when:"self.team == 'red'"}]}]:[],
        narrative:warnings.filter(w=>w!==fog).map(w=>({unitId:null,originPath:w.originPath,message:w.message,reason:'纯背景风味'}))});
    }`);
    await nextFloor(14, 'scene-one', 'flavor1', true);
    const fog = '.fated-battle-zone-item[data-zone-id="fog"]';
    const flavor = id => `.fated-battle-zone-item[data-zone-id="${id}"]`;
    const zoneRow = selector => run(`${get(selector)}?.textContent ?? ''`);
    await until(async () => (await zoneRow(fog)).includes('已编译') && (await zoneRow(flavor('flavor1'))).includes('已豁免'), '仅环境自动编译及 AI 豁免').catch(async error => {
      throw new Error(`${error.message}: ${await zoneRow(fog)} / ${await zoneRow(flavor('flavor1'))} / ${await run('sceneRequests.length')} 请求 / ${await run(`document.querySelector('.fated-toast')?.textContent`)} / ${JSON.stringify(consoleErrors)}`);
    });
    assert.equal(await run(`${get('[data-normalize]')}.disabled`), true, await run(`JSON.stringify(window.__fatedTacticalTavern.getState().warnings)`));
    assert.equal(await run('sceneRequests.length'), 1);
    assert.match(await run(`JSON.stringify(sceneRequests[0])`), /rawZones/);
    await click('[data-tab="sandbox"]');
    await click('#board [data-unit-id="e1"]');
    assert.match(await run(`${get('#unit-card')}.textContent`), /所处区域.*雾障（常驻）/);
    await click('[data-tab="instances"]');
    await run(`${get('[data-zone-discard="fog"]')}.click(); [...${get('[data-page="instances"]')}.querySelectorAll('button')].find(b=>b.textContent==='取消全选').click()`);
    assert.equal(await run(`${get('[data-normalize]')}.disabled`), false, '取消全选仍可编译待处理区域');
    await run(`${get('.fated-battle-card [data-warning-action="ignore"]')}.click()`);
    assert.match(await zoneRow(fog), /已豁免/);
    assert.equal(await run(`${get('[data-normalize]')}.disabled`), true);
    await run(`[...document.querySelectorAll('.fated-battle-card [data-warning-action="restore"]')].find(b=>b.closest('li').textContent.includes('雾障')).click()`);
    await run(`${get('[data-normalize]')}.click()`);
    await until(async () => (await zoneRow(fog)).includes('已编译') && await run(`${get('[data-normalize]')}.disabled`), '零角色手动重编译区域');
    await nextFloor(15, 'scene-two', 'flavor2');
    assert.match(await zoneRow(flavor('flavor2')), /已豁免/, '不同楼层与 ID、不同 MVU 不影响 AI 豁免');
    assert.equal(await run('sceneRequests.length'), 2);
    await run(`${get('.fated-battle-card [data-warning-action="restore"]')}.click()`);
    assert.match(await zoneRow(flavor('flavor2')), /待标准化/);
    // Rehydrate on another floor, outside the automatic first-entry job, to
    // check that the new tombstone suppresses the older receipt across floors.
    await run(`hostMessages[hostMessages.length-1].message=${JSON.stringify(scene('scene-two', 'flavor3'))};
      window.__fatedTacticalTavern.scan({rehydrate:true})`);
    await until(async () => (await zoneRow(flavor('flavor3'))).includes('待标准化'), '撤回墓碑保留');
    assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors:[], consoleErrors:[] });
  });

  await t.test('六议题 F1-F4：真实回放分段触发格落位取证、工作台局部提交/撤回/补修/重开、种族双端展示', async () => {
    // 1. 加载含多来源种族（char_info 魔物-深海锤头兽、MVU 主角与关系 东方龙裔、同人双来源、临时野怪含 < 特殊字符、恶魔、魔族、空种族）的新楼层战场
    const raceBattle = [
      '<battle_init>',
      'battle|1|six-topics-b1|六议题综合验收|flat|42',
      'unit|p1|blue|mvu:主角|猎魔人|1,1|种族=混血',
      'unit|ally1|blue|mvu:关系列表/青龙姬|青龙姬|1,3',
      'unit|w1|red|char_info|深海锤头兽|2,4',
      'unit|w2|red|char_info|深渊魅魔|3,4',
      'unit|e_mozuku|red|char_info|夜裔剑士|4,4',
      'unit|e_wild|red|char_info|荒原狼|5,4|种族=野兽<测试>',
      'unit|e_plain|red|char_info|路人哨兵|6,4',
      '</battle_init>',
    ].join('\n');
    const raceCharInfos = [
      '<char_info>\n姓名: 猎魔人\n种族: 灵体\n</char_info>',
      '<char_info>\n姓名: 深海锤头兽\n种族: 魔物-深海锤头兽\n生命值: 500/500\n</char_info>',
      '<char_info>\n姓名: 深渊魅魔\n种族: 恶魔\n生命值: 400/400\n</char_info>',
      '<char_info>\n姓名: 夜裔剑士\n种族: 魔族\n生命值: 450/450\n</char_info>',
      '<char_info>\n姓名: 荒原狼\n生命值: 300/300\n</char_info>',
      '<char_info>\n姓名: 路人哨兵\n生命值: 280/280\n</char_info>',
    ].join('\n');
    const raceMvu = {
      主角: {
        名称: '猎魔人',
        种族: '东方龙裔',
        生命层级: '第四层级',
        属性: { 力量: 16, 敏捷: 18, 体质: 16, 智力: 14, 精神: 14 },
        生命值: { 当前: 1400, 上限: { _基础: 1400, 额外: 0 } },
        法力值: { 当前: 600, 上限: { _基础: 600, 额外: 0 } },
        体力值: { 当前: 800, 上限: { _基础: 800, 额外: 0 } },
        装备: { 猎魔长剑: { 类型: '武器', 位置: '主手', 标签: ['长剑', '攻击: 80', '距离: 近距(1)'] } },
        技能: { 圣光斩: { 标签: ['主动', '威力: 60', '伤害: 能量', '距离: 近距(1)', '单体'] } },
      },
      关系列表: {
        青龙姬: {
          名称: '青龙姬',
          种族: '东方龙裔',
          生命层级: '第四层级',
          属性: { 力量: 14, 敏捷: 16, 体质: 14, 智力: 16, 精神: 16 },
          生命值: { 当前: 1100, 上限: { _基础: 1100 } },
          法力值: { 当前: 700, 上限: { _基础: 700 } },
          体力值: { 当前: 600, 上限: { _基础: 600 } },
        },
      },
    };
    await run(`(() => {
      window.generateRaw = async () => JSON.stringify({ patch: [], unresolved: [], narrative: [] });
      hostMessages.push({ message_id: 20, swipe_id: 0, role: 'assistant', message: ${JSON.stringify(raceCharInfos + '\n' + raceBattle)} });
      mvuEnvelopes[20] = { swipe_id: 0, stat_data: ${JSON.stringify(raceMvu)}, initialized_lorebooks: ['原卡'] };
      void window.__fatedTacticalTavern.open();
    })()`);
    await until(() => run(`window.__fatedTacticalTavern.getState()?.scenarioId === 'six-topics-b1'`), '六议题战场加载');

    // 2. 验证种族双端展示（角色实例卡 + 沙盘 #unit-card，桌面与手机视口）
    await click('[data-tab="instances"]');
    const instanceRaceCheck = await run(`(() => {
      const cards = [...document.querySelectorAll('.fated-char-card')];
      const byName = name => cards.find(c => c.querySelector('.fated-char-name')?.textContent === name);
      const tagOf = name => {
        const card = byName(name);
        const tag = card?.querySelector('.fated-char-tag[data-creature-type]');
        return tag ? {
          text: tag.textContent,
          primary: tag.dataset.creatureType,
          subtypes: tag.dataset.creatureSubtypes ?? '',
          title: tag.title ?? '',
          injectedTag: Boolean(tag.querySelector('测试')),
        } : null;
      };
      return {
        p1: tagOf('猎魔人'),
        ally1: tagOf('青龙姬'),
        w1: tagOf('深海锤头兽'),
        w2: tagOf('深渊魅魔'),
        mozuku: tagOf('夜裔剑士'),
        wild: tagOf('荒原狼'),
        plain: tagOf('路人哨兵'),
      };
    })()`);
    assert.equal(instanceRaceCheck.w1?.primary, '魔物-深海锤头兽');
    assert.ok(instanceRaceCheck.w1?.subtypes.includes('魔物'), '深海锤头兽包含魔物子标签');
    assert.equal(instanceRaceCheck.ally1?.primary, '东方龙裔');
    assert.ok(instanceRaceCheck.ally1?.subtypes.includes('龙类'), '东方龙裔包含龙类子标签');
    assert.equal(instanceRaceCheck.p1?.primary, '东方龙裔');
    assert.ok(instanceRaceCheck.p1?.subtypes.includes('灵体') && instanceRaceCheck.p1?.subtypes.includes('混血'), '同人 MVU+char_info+unit| 多源合并保留');
    assert.equal(instanceRaceCheck.w2?.primary, '恶魔');
    assert.ok(!instanceRaceCheck.w2?.subtypes.includes('魔物'), '恶魔不误标为魔物');
    assert.equal(instanceRaceCheck.mozuku?.primary, '魔族');
    assert.ok(!instanceRaceCheck.mozuku?.subtypes.includes('魔物'), '魔族不误标为魔物');
    assert.equal(instanceRaceCheck.wild?.primary, '野兽<测试>');
    assert.equal(instanceRaceCheck.wild?.injectedTag, false, '< 特殊字符走纯文本节点不注入 HTML');
    assert.equal(instanceRaceCheck.plain, null, '空种族不显示空标签');

    await click('[data-tab="sandbox"]');
    assert.match(await run(`${get('#unit-card')}.textContent`), /种族：东方龙裔（灵体 \/ 混血 \/ 龙类）/);
    await run(`document.querySelector('#turn-order [data-unit-id="w1"]')?.click()`);
    await until(async () => (await run(`${get('#unit-card')}.textContent`)).includes('深海锤头兽'), '切换查看深海锤头兽详情');
    assert.match(await run(`${get('#unit-card')}.textContent`), /种族：魔物-深海锤头兽（魔物 \/ 深海锤头兽）/);
    await run(`document.querySelector('#turn-order [data-unit-id="e_plain"]')?.click()`);
    await until(async () => (await run(`${get('#unit-card')}.textContent`)).includes('路人哨兵'), '切换查看路人哨兵详情');
    assert.doesNotMatch(await run(`${get('#unit-card')}.textContent`), /种族：/, '空种族单位详情不显示空种族标题');

    // 3. F2 工作台局部提交、单批撤回、定向追问补修、版本切换与重开本场
    await click('[data-tab="ai"]');
    const skId = await run(`window.__fatedTacticalTavern.getState().units.p1.skills[0]`);
    const mixedReply = JSON.stringify({
      patch: [
        { op: 'replace', path: `/skills/${skId}/power`, value: 95 },
        { op: 'replace', path: '/units/p1/hp', value: 1200 },
        { op: 'replace', path: '/units/p1/nonExistentBadField', value: 999 },
      ],
    });
    await run(`(() => {
      window.chatRequests = [];
      window.generateRaw = async config => {
        window.chatRequests.push(config.ordered_prompts);
        if (window.nextChatReply) return window.nextChatReply;
        return ${JSON.stringify('已为您生成混合调整补丁：\n```json\n' + mixedReply + '\n```')};
      };
      const ta = document.querySelector('[data-page="ai"] .fated-chat textarea');
      ta.value = '请帮我调整圣光斩威力与当前生命';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-page="ai"] .fated-chat').requestSubmit();
    })()`);
    await until(() => run(`Boolean(document.querySelector('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-apply]:not([hidden])'))`), 'AI 回复生成并显示应用按钮');
    await run(`document.querySelector('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-apply]').click()`);
    await until(() => run(`Boolean(document.querySelector('[data-page="ai"] .fated-ai-message[data-role="assistant"] .fated-ai-patch-report:not([hidden])'))`), '局部补丁报告渲染');

    const reportSnapshot = await run(`(() => {
      const msg = document.querySelector('[data-page="ai"] .fated-ai-message[data-role="assistant"]');
      const report = msg?.querySelector('.fated-ai-patch-report');
      const applyBtn = msg?.querySelector('[data-ai-apply]');
      const undoBtn = msg?.querySelector('[data-ai-undo]');
      const repairBtn = msg?.querySelector('[data-ai-repair]');
      const st = window.__fatedTacticalTavern.getState();
      return {
        reportState: report?.dataset.reportState,
        text: report?.textContent ?? '',
        applyHidden: applyBtn?.hidden,
        undoHidden: undoBtn?.hidden,
        undoText: undoBtn?.textContent,
        repairHidden: repairBtn?.hidden,
        repairText: repairBtn?.textContent,
        power: st.skills[${JSON.stringify(skId)}]?.power,
        maxHp: st.units.p1.maxHp,
        hp: st.units.p1.hp,
      };
    })()`);
    assert.equal(reportSnapshot.reportState, 'partial');
    assert.match(reportSnapshot.text, /当前已应用 2 项（重开保留 1 \/ 仅本局 1）/);
    assert.match(reportSnapshot.text, /未通过 1 项/);
    assert.match(reportSnapshot.text, /\/units\/p1\/nonExistentBadField/);
    assert.equal(reportSnapshot.applyHidden, true);
    assert.equal(reportSnapshot.undoHidden, false);
    assert.equal(reportSnapshot.undoText, '撤回已应用（2 项）');
    assert.equal(reportSnapshot.repairHidden, false);
    assert.equal(reportSnapshot.repairText, '补修未通过项（1 项）');
    assert.equal(reportSnapshot.power, 95);
    assert.equal(reportSnapshot.maxHp, 1400);
    assert.equal(reportSnapshot.hp, 1200);

    // 点击「补修未通过项（1 项）」：仅填入草稿框，不自动发送，且不含已通过的 /power 或 /hp
    const reqCountBeforeRepair = await run('window.chatRequests.length');
    await run(`document.querySelector('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-repair]').click()`);
    const draftAfterClick1 = await run(`document.querySelector('[data-page="ai"] .fated-chat textarea').value`);
    assert.equal(await run('window.chatRequests.length'), reqCountBeforeRepair, '点击补修按钮不得自动发送请求');
    assert.match(draftAfterClick1, /nonExistentBadField/);
    assert.doesNotMatch(draftAfterClick1, /\/units\/p1\/hp|\/power/, '补修草稿不夹带已通过 ops');
    // 重复点击相同补修块不重复追加
    await run(`document.querySelector('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-repair]').click()`);
    assert.equal(await run(`document.querySelector('[data-page="ai"] .fated-chat textarea').value`), draftAfterClick1);

    // 手动发送补修请求并应用修正后的单条补丁
    await run(`(() => {
      window.nextChatReply = ${JSON.stringify('已修正失败项：\n```json\n{"patch":[{"op":"replace","path":"/units/p1/armor","value":15}]}\n```')};
      document.querySelector('[data-page="ai"] .fated-chat').requestSubmit();
    })()`);
    await until(() => run(`document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"]').length === 2 && !document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-apply]')[1].hidden`), '补修回复到达');
    await run(`document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-apply]')[1].click()`);
    await until(() => run(`window.__fatedTacticalTavern.getState().units.p1.armor === 15`), '补修项单独应用成功');
    const secondReport = await run(`(() => {
      const msg2 = document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"]')[1];
      return {
        state: msg2.querySelector('.fated-ai-patch-report')?.dataset.reportState,
        text: msg2.querySelector('.fated-ai-patch-report')?.textContent ?? '',
        repairHidden: msg2.querySelector('[data-ai-repair]')?.hidden,
      };
    })()`);
    assert.equal(secondReport.state, 'accepted');
    assert.match(secondReport.text, /当前已应用 1 项（重开保留 1 \/ 仅本局 0）/);
    assert.equal(secondReport.repairHidden, true);

    // 撤回第一条消息的补丁：保留第二条消息对 armor=15 的无关修改，仅逆转第一条的 power/hp
    await run(`document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-undo]')[0].click()`);
    await until(() => run(`document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"] .fated-ai-patch-report')[0]?.dataset.reportState === 'undone'`), '第一条补丁撤回完成');
    const afterUndoFirst = await run(`(() => {
      const msg1 = document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"]')[0];
      const st = window.__fatedTacticalTavern.getState();
      return {
        reportText: msg1.querySelector('.fated-ai-patch-report')?.textContent ?? '',
        repairHidden: msg1.querySelector('[data-ai-repair]')?.hidden,
        power: st.skills[${JSON.stringify(skId)}]?.power,
        armor: st.units.p1.armor,
        maxHp: st.units.p1.maxHp,
        hp: st.units.p1.hp,
      };
    })()`);
    assert.match(afterUndoFirst.reportText, /已撤回 2 项/);
    assert.match(afterUndoFirst.reportText, /未通过 1 项/, '撤回后未通过项历史仍可查看');
    assert.equal(afterUndoFirst.repairHidden, false);
    assert.equal(afterUndoFirst.power, 60, '第一条修改的 power 已回滚');
    assert.equal(afterUndoFirst.maxHp, 1400, 'maxHp 保持 1400');
    assert.equal(afterUndoFirst.hp, 1400, '第一条修改的 hp 已回滚');
    assert.equal(afterUndoFirst.armor, 15, '第二条无关修改 armor=15 完整保留');

    // 重新应用第一条混合补丁后，点击 #reset-button 重开本场：验证永久模板保留（power=95, armor=15），仅本局的 hp=1200 重置回满血
    await run(`document.querySelectorAll('[data-page="ai"] .fated-ai-message[data-role="assistant"] [data-ai-apply]')[0].click()`);
    await until(() => run(`window.__fatedTacticalTavern.getState().units.p1.hp === 1200`), '重新应用第一条混合补丁');
    await click('[data-tab="sandbox"]');
    await run(`document.querySelector('#reset-button').click()`);
    await until(() => run(`window.__fatedTacticalTavern.getState().units.p1.hp === 1400`), '重开本场后仅本局 HP 恢复开场基线');
    const afterReset = await run(`(() => {
      const st = window.__fatedTacticalTavern.getState();
      return { power: st.skills[${JSON.stringify(skId)}]?.power, armor: st.units.p1.armor, hp: st.units.p1.hp, maxHp: st.units.p1.maxHp };
    })()`);
    assert.equal(afterReset.power, 95, '重开保留永久模板修改 power=95');
    assert.equal(afterReset.armor, 15, '重开保留永久修改 armor=15');
    assert.equal(afterReset.hp, 1400, '仅本局资源修改不污染重开基线');

    // 4. 手机窄屏视口（390×850）验证：AI 补丁报告自动单列展示且不横向溢出
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 850, deviceScaleFactor: 1, mobile: true });
    await click('[data-tab="ai"]');
    const mobileAiLayout = await run(`(() => {
      const report = document.querySelector('[data-page="ai"] .fated-ai-message[data-role="assistant"] .fated-ai-patch-report');
      const cols = [...(report?.querySelectorAll('.fated-ai-patch-col') ?? [])].map(c => c.getBoundingClientRect());
      return {
        colCount: cols.length,
        stackedVertically: cols.length >= 2 ? cols[1].top >= cols[0].bottom - 1 : true,
        fitsViewport: report ? report.getBoundingClientRect().right <= window.innerWidth : false,
      };
    })()`);
    assert.equal(mobileAiLayout.stackedVertically, true, '390px 窄屏下补丁报告两栏自动转为上下单列堆叠');
    assert.equal(mobileAiLayout.fitsViewport, true, '390px 窄屏下补丁报告不横向溢出视口');
    await send('Emulation.clearDeviceMetricsOverride');

    // 4b. 自动标准化浮窗「停止标准化」按钮：第 1 批落盘、第 2 批进行中点击停止 -> 中止请求、保留第 1 批、解锁 #start-battle、支持点击「继续标准化」续跑
    await click('[data-tab="sandbox"]');
    const stopNormBattle = [
      '<battle_init>',
      'battle|1|stop-norm-b1|停止标准化验收|flat|99',
      'unit|p1|blue|mvu:主角|猎魔人|1,1',
      'unit|e_boss|red|char_info|深渊督军|4,4',
      '</battle_init>',
    ].join('\n');
    const stopNormChar = [
      '<char_info>',
      '姓名: 深渊督军',
      '生命值: 600',
      '技能:',
      '  督军战吼:',
      '    效果: 常驻被动。受击时获得督军战意护体。',
      '</char_info>',
    ].join('\n');
    const stopNormMvu = {
      ...raceMvu,
      主角: {
        ...raceMvu.主角,
        装备: {
          猎魔披风: {
            类型: '防具',
            位置: '防具',
            效果: '常驻被动。穿戴者在疾风中闪避提升。',
          },
        },
      },
    };
    await run(`(() => {
      window.normCalls = [];
      window.stoppedGenIds = [];
      window.stopGenerationById = id => { window.stoppedGenIds.push(id); };
      window.allowSecondBatch = false;
      window.generateRaw = async config => {
        window.normCalls.push(config);
        const st = window.__fatedTacticalTavern.getState();
        const warnings = st?.warnings ?? [];
        const p1Warn = warnings.find(w => w.unitId === 'p1' && config.ordered_prompts.some(p => p.content.includes(JSON.stringify(w.message))));
        const bossWarn = warnings.find(w => w.unitId === 'e_boss' && config.ordered_prompts.some(p => p.content.includes(JSON.stringify(w.message))));
        if (p1Warn && !window.allowSecondBatch) {
          return '<std_audit>ok</std_audit>\\n' + JSON.stringify({
            patch: [{
              op: 'add',
              path: p1Warn.originPath + '/mods',
              value: [{ stat: 'dodge', flat: 2 }],
              resolves: [{ unitId: 'p1', originPath: p1Warn.originPath, message: p1Warn.message }],
            }],
            unresolved: [],
            narrative: [],
          });
        }
        if (!window.allowSecondBatch) {
          return new Promise(resolve => { window.resolvePendingSecondBatch = resolve; });
        }
        if (bossWarn) {
          return '<std_audit>ok</std_audit>\\n' + JSON.stringify({
            patch: [{
              op: 'add',
              path: bossWarn.originPath + '/mods',
              value: [{ stat: 'armor', flat: 5 }],
              resolves: [{ unitId: 'e_boss', originPath: bossWarn.originPath, message: bossWarn.message }],
            }],
            unresolved: [],
            narrative: [],
          });
        }
        return '<std_audit>ok</std_audit>\\n' + JSON.stringify({ patch: [], unresolved: [], narrative: [] });
      };
      hostMessages.push({ message_id: 21, swipe_id: 0, role: 'assistant', message: ${JSON.stringify(stopNormChar + '\n' + stopNormBattle)} });
      mvuEnvelopes[21] = { swipe_id: 0, stat_data: ${JSON.stringify(stopNormMvu)}, initialized_lorebooks: ['原卡'] };
      void window.__fatedTacticalTavern.open();
    })()`);
    await until(() => run(`window.__fatedTacticalTavern.getState()?.scenarioId === 'stop-norm-b1' && window.normCalls.length === 2`), '第 1 批完成并进入第 2 批标准化请求');
    const runningToast = await run(`(() => {
      const toast = document.querySelector('.fated-toast');
      const stopBtn = toast?.querySelector('button[data-toast-stop]');
      return {
        title: toast?.querySelector('strong')?.textContent,
        body: toast?.querySelector('p')?.textContent,
        stopHidden: stopBtn?.hidden,
        stopText: stopBtn?.textContent,
        startDisabled: document.querySelector('#start-battle')?.disabled,
      };
    })()`);
    assert.equal(runningToast.title, '正在标准化中…');
    assert.equal(runningToast.stopHidden, false, '标准化进行中浮窗必须显示停止标准化按钮');
    assert.equal(runningToast.stopText, '停止标准化');
    assert.equal(runningToast.startDisabled, true, '标准化进行中锁定开始战斗按钮');

    // 点击「停止标准化」按钮
    await run(`document.querySelector('.fated-toast button[data-toast-stop]').click()`);
    await until(() => run(`document.querySelector('.fated-toast strong')?.textContent === '标准化已停止'`), '点击停止后浮窗切换为标准化已停止');
    const stoppedToast = await run(`(() => {
      const toast = document.querySelector('.fated-toast');
      const stopBtn = toast?.querySelector('button[data-toast-stop]');
      const retryBtn = toast?.querySelector('footer button:first-of-type');
      const dismissBtn = toast?.querySelector('footer button:nth-of-type(2)');
      const st = window.__fatedTacticalTavern.getState();
      const cloakMods = Object.values(st.equipment ?? {}).find(e => e.name === '猎魔披风')?.mods ?? [];
      return {
        title: toast?.querySelector('strong')?.textContent,
        body: toast?.querySelector('p')?.textContent,
        summary: toast?.querySelector('.fated-toast-summary')?.textContent,
        stopHidden: !stopBtn || stopBtn.hidden,
        retryHidden: retryBtn?.hidden,
        retryText: retryBtn?.textContent,
        dismissHidden: dismissBtn?.hidden,
        startDisabled: document.querySelector('#start-battle')?.disabled,
        openingStatus: document.querySelector('#battle-opening-status')?.textContent,
        stoppedCount: window.stoppedGenIds.length,
        normCallCount: window.normCalls.length,
        cloakDodge: cloakMods[0]?.flat,
      };
    })()`);
    assert.equal(stoppedToast.title, '标准化已停止');
    assert.match(stoppedToast.body, /已完成 1 \/ 2 批/);
    assert.equal(stoppedToast.summary, '已应用 1 项补丁');
    assert.equal(stoppedToast.cloakDodge, 2, '第 1 批已完成的标准化结果完整保留在战局中');
    assert.equal(stoppedToast.stoppedCount, 1, '正在进行的第 2 批请求已触发 stopGenerationById 中止');
    assert.equal(stoppedToast.normCallCount, 2, '未额外发起第 3 次请求');
    assert.equal(stoppedToast.stopHidden, true, '停止完成后隐藏停止按钮');
    assert.equal(stoppedToast.retryHidden, false, '剩余待编译词条保留继续标准化按钮');
    assert.equal(stoppedToast.retryText, '继续标准化');
    assert.equal(stoppedToast.dismissHidden, false, '停止完成后显示关闭按钮');
    assert.equal(stoppedToast.startDisabled, false, '方案 A：手动停止后立即解锁开始战斗按钮');

    // 点击「继续标准化」按钮接续跑完剩余第 2 批
    await run(`(() => {
      window.allowSecondBatch = true;
      document.querySelector('.fated-toast footer button:first-of-type').click();
    })()`);
    await until(() => run(`document.querySelector('.fated-toast strong')?.textContent === '标准化完成'`), '点击继续标准化后接续完成剩余批次');
    const resumedState = await run(`(() => {
      const st = window.__fatedTacticalTavern.getState();
      const bossSkill = Object.values(st.skills ?? {}).find(s => s.name === '督军战吼');
      return {
        normCallCount: window.normCalls.length,
        bossArmorFlat: bossSkill?.mods?.[0]?.flat,
        startDisabled: document.querySelector('#start-battle')?.disabled,
      };
    })()`);
    assert.equal(resumedState.normCallCount, 3, '继续标准化仅针对剩余未完成的第 2 批发起 1 次请求');
    assert.equal(resumedState.bossArmorFlat, 5, '剩余批次补丁成功写入战局');
    assert.equal(resumedState.startDisabled, false);

    // 5. F1 真实 playback 途中取证：A(1,1) -> B(2,1) 触发双守望 -> C(3,1)，以及 spawn 在同串 damage 前现身
    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await until(() => run(`Boolean(window.FatedTacticalGame?.getBattleState?.())`), '独立战斗沙盘页面加载');
    // 确保非 reduced-motion，使真实 playback 队列逐步执行并可由 MutationObserver + rAF 逐帧取样
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    const f1TraceResult = await run(`(async () => {
      const game = window.FatedTacticalGame;
      const base = structuredClone(game.getBattleState());
      const mover = base.units.swordsman, a = base.units.scout, b = base.units.raider;
      for (const u of Object.values(base.units)) {
        if (![mover, a, b].includes(u)) {
          u.hp = 0;
          if (base.pools?.[u.pools?.hp]) base.pools[u.pools.hp].current = 0;
          u.x = 9; u.y = 9;
        }
      }
      base.grid = base.grid.map(row => row.map(() => ({ kind: 'floor', z: 0 })));
      base.covers = {}; base.interactives = {}; base.zones = {};
      base.round = 1;
      base.order = ['swordsman', 'scout', 'raider'];
      base.turn = 0;
      Object.assign(mover, { x: 1, y: 1, ap: 2, used: { attack: 0, action: 0 }, move: 6, rawMove: 6, moveM: 12, moveSpentPermille: 0, moveCarryPermille: 0, statuses: {} });
      for (const [w, wx] of [[a, 2], [b, 2]]) {
        Object.assign(w, { x: wx, y: 2, reactionAvailable: true });
        const itemId = 'watch_' + w.id;
        base.items[itemId] = { id: itemId, templateId: 'watch_weapon', ownerId: w.id };
        base.equipment.watch_weapon = {
          name: '守望弓', kind: 'weapon', rangeType: 'ranged', range: 2,
          accuracy: 100, damage: { count: 0, sides: 0, bonus: 10, type: 'true' },
        };
        w.mainHand = w.weapon = itemId;
        w.mods = [{ flags: ['guaranteed_hit'] }];
        w.statuses = {
          overwatch: {
            id: 'overwatch', templateId: 'overwatch', name: '守望', category: 'buff',
            stacks: 1, remainingTurns: 1, durationType: 'battle_turns', stackMode: 'refresh',
            ownerId: w.id, sourceId: w.id, vars: { watchRange: 1 },
          },
        };
      }
      game.createBattle({ kind: 'custom_state', state: base });

      const board = document.querySelector('#board');
      const samples = [];
      const sampleNow = tag => {
        const token = [...board.querySelectorAll('.axis-unit[data-unit-id]')].find(n => n.dataset.unitId === 'swordsman');
        const cell = token?.closest('.tactical-cell');
        const rect = token?.getBoundingClientRect();
        const ribbon = document.querySelector('#action-ribbon');
        const actorHpText = document.querySelector('#actor-card .ft-bar.hp b')?.textContent ?? '';
        samples.push({
          tag,
          cellX: Number(cell?.dataset.x),
          cellY: Number(cell?.dataset.y),
          transform: token?.style.transform ?? '',
          moving: token?.classList.contains('is-moving') ?? false,
          centerX: rect ? rect.left + rect.width / 2 : null,
          centerY: rect ? rect.top + rect.height / 2 : null,
          ribbonHidden: ribbon?.hidden ?? true,
          ribbonText: ribbon?.textContent ?? '',
          actorHpText,
        });
      };

      let active = true;
      const obs = new MutationObserver(() => { if (active) sampleNow('mutation'); });
      obs.observe(document.querySelector('.ft-app'), { childList: true, subtree: true, attributes: true, characterData: true });
      const rafLoop = () => {
        if (!active) return;
        sampleNow('raf');
        requestAnimationFrame(rafLoop);
      };
      sampleNow('before_play');
      requestAnimationFrame(rafLoop);

      // 通过真实 UI 点击触发 swordsman 从 (1,1) 移动到 (3,1)
      document.querySelector('#board [data-x="3"][data-y="1"]').click();
      await new Promise(r => setTimeout(r, 40));
      const moveBtn = document.querySelector('#action-toolbar [data-action-type="move"]');
      moveBtn?.click();
      await new Promise(r => setTimeout(r, 40));
      document.querySelector('#confirm-action')?.click();

      // 等待 playback 队列播放完毕（app.dataset.busy 变回 'false'）
      const t0 = performance.now();
      while (document.querySelector('.ft-app')?.dataset.busy === 'true' && performance.now() - t0 < 15000) {
        await new Promise(r => setTimeout(r, 50));
      }
      active = false;
      obs.disconnect();
      sampleNow('after_play');

      const finalState = game.getBattleState();
      const moveLogs = finalState.logs.filter(l => l.type === 'move' || l.type === 'overwatch' || l.type === 'damage');
      return {
        samples,
        finalPos: { x: finalState.units.swordsman.x, y: finalState.units.swordsman.y, hp: finalState.units.swordsman.hp },
        logSequence: moveLogs.map(l => ({ type: l.type, actor: l.actor, to: l.detail?.to, segment: l.detail?.segment, targetId: l.detail?.targetId })),
      };
    })()`);

    // 验证后端日志顺序：第一段 move 到 (2,1) -> scout/raider 双守望 -> 第二段 move 到 (3,1)
    const seqTypes = f1TraceResult.logSequence.map(l => l.type);
    assert.equal(seqTypes[0], 'move', '首条日志必须是第一段移动');
    assert.deepEqual(f1TraceResult.logSequence[0].to, { x: 2, y: 1, z: 0 }, '第一段移动终点为触发格 (2,1)');
    assert.equal(f1TraceResult.logSequence.filter(l => l.type === 'overwatch').length, 2, '两名守望者按序依次触发');
    assert.deepEqual(f1TraceResult.finalPos.x, 3);
    assert.deepEqual(f1TraceResult.finalPos.y, 1);

    // 验证前端播放途中取证：一旦第一段落位到 (2,1)，后续所有守望横幅与受击扣血帧的父格绝不退回 (1,1)，且落位帧 transform 为空
    const firstLandedIdx = f1TraceResult.samples.findIndex(s => s.cellX === 2 && s.cellY === 1);
    assert.ok(firstLandedIdx >= 0, '回放途中必须采集到棋子落位进入触发格 (2,1) 的 DOM 状态');
    assert.equal(f1TraceResult.samples[firstLandedIdx].transform, '', 'B 段落位瞬间 style.transform 必须已清空');
    const postLandingSamples = f1TraceResult.samples.slice(firstLandedIdx);
    const snappedBackToStart = postLandingSamples.find(s => s.cellX === 1 && s.cellY === 1);
    assert.equal(snappedBackToStart, undefined, '落位触发格 (2,1) 后在守望受击期间绝不能有任何一帧闪回起点 (1,1)');
    const overwatchRibbonSamples = postLandingSamples.filter(s => !s.ribbonHidden && s.ribbonText.includes('守望射击！'));
    assert.ok(overwatchRibbonSamples.length > 0, '回放途中必须展示「守望射击！」反应横幅');
    for (const s of overwatchRibbonSamples) {
      assert.deepEqual([s.cellX, s.cellY], [2, 1], '守望射击横幅与受击期间棋子稳居触发格 (2,1)');
    }
    const finalSample = f1TraceResult.samples.at(-1);
    assert.deepEqual([finalSample.cellX, finalSample.cellY, finalSample.transform], [3, 1, ''], '播放结束后棋子稳居终点 (3,1) 且无 transform 残留');

    // 6. 验证在触发格 B(2,1) 被定身时停在 (2,1) 无 C 段，且同事务 spawn (visualUnit) 在受击 damage 前已现身、item spawn 不造棋子
    const spawnAndStopCheck = await run(`(async () => {
      const game = window.FatedTacticalGame;
      const st = structuredClone(game.getBattleState());
      st.statusTemplates.pin_root = {
        id: 'pin_root', name: '钉地定身', category: 'control', durationType: 'battle_turns',
        remainingTurns: 1, stackMode: 'refresh', maxStacks: 1, mods: [{ locks: ['move'] }],
      };
      st.equipment.watch_weapon.rules = [{
        id: 'pin_and_spawn', hook: 'after_hit', filter: 'attacker.id == self.id',
        program: [
          { op: 'apply_status', target: 'target', statusId: 'pin_root' },
          { op: 'spawn', entityKind: 'item', spec: { templateId: 'watch_weapon', count: 1 } },
          { op: 'spawn', entityKind: 'unit', at: { x: 5, y: 1 }, spec: { name: '超预算幻影', spawnPanel: { stats: { str: 20, agi: 20, con: 20, int: 20, spi: 20 } } } },
          { op: 'spawn', entityKind: 'unit', out: 'doll', at: { x: 4, y: 1 }, spec: { name: '雷光灵偶', count: 1 } },
          { op: 'damage', target: 'vars.doll', amount: 5, damageType: 'true' },
        ],
      }];
      st.round = 1; st.turn = 0; st.order = ['swordsman', 'scout', 'raider']; st.logs = [];
      Object.assign(st.units.swordsman, { x: 1, y: 1, ap: 2, used: { attack: 0, action: 0 }, moveSpentPermille: 0, statuses: {} });
      Object.assign(st.units.scout, { x: 2, y: 2, reactionAvailable: true });
      st.units.scout.statuses = {
        overwatch: {
          id: 'overwatch', templateId: 'overwatch', name: '守望', category: 'buff',
          stacks: 1, remainingTurns: 1, durationType: 'battle_turns', stackMode: 'refresh',
          ownerId: 'scout', sourceId: 'scout', vars: { watchRange: 1 },
        },
      };
      st.units.raider.statuses = {};
      game.createBattle({ kind: 'custom_state', state: st });

      const board = document.querySelector('#board');
      let dollSeenBeforeDamage = false;
      let itemTokenCreated = false;
      const obs = new MutationObserver(() => {
        const tokens = [...board.querySelectorAll('.axis-unit[data-unit-id]')];
        if (tokens.some(n => n.dataset.unitId?.startsWith('item') || n.textContent.includes('超预算幻影'))) itemTokenCreated = true;
        const doll = tokens.find(n => n.textContent.includes('雷光灵偶') || n.querySelector('.token-name')?.textContent === '雷光灵偶');
        if (doll) {
          const cell = doll.closest('.tactical-cell');
          if (Number(cell?.dataset.x) === 4 && Number(cell?.dataset.y) === 1) dollSeenBeforeDamage = true;
        }
      });
      obs.observe(board, { childList: true, subtree: true });

      document.querySelector('#board [data-x="3"][data-y="1"]').click();
      await new Promise(r => setTimeout(r, 40));
      document.querySelector('#action-toolbar [data-action-type="move"]')?.click();
      await new Promise(r => setTimeout(r, 40));
      document.querySelector('#confirm-action')?.click();

      const t0 = performance.now();
      while (document.querySelector('.ft-app')?.dataset.busy === 'true' && performance.now() - t0 < 15000) {
        await new Promise(r => setTimeout(r, 50));
      }
      obs.disconnect();
      const after = game.getBattleState();
      const moveLogs = after.logs.filter(l => l.type === 'move');
      const p1TokenCell = [...board.querySelectorAll('.axis-unit[data-unit-id]')].find(n => n.dataset.unitId === 'swordsman')?.closest('.tactical-cell');
      return {
        p1Final: { x: after.units.swordsman.x, y: after.units.swordsman.y },
        p1DomCell: { x: Number(p1TokenCell?.dataset.x), y: Number(p1TokenCell?.dataset.y) },
        moveLogCount: moveLogs.length,
        dollSeenBeforeDamage,
        itemTokenCreated,
      };
    })()`);
    assert.deepEqual(spawnAndStopCheck.p1Final, { x: 2, y: 1 }, '在触发格 (2,1) 被定身时必须停在 (2,1)，不走 B->C');
    assert.deepEqual(spawnAndStopCheck.p1DomCell, { x: 2, y: 1 }, 'DOM 棋子最终坐标与状态一致停在 (2,1)');
    assert.equal(spawnAndStopCheck.moveLogCount, 1, '被定身打断后不产生第二段 B->C 移动日志');
    assert.equal(spawnAndStopCheck.dollSeenBeforeDamage, true, 'spawn 单位在同事务受击前已在 (4,1) 格现身');
    assert.equal(spawnAndStopCheck.itemTokenCreated, false, 'item spawn 不得创建棋盘单位 token');
    assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors: [], consoleErrors: [] });
  });

  await t.test('友方队友背包道具闭环：切人清理、同格多友军瞄准切换、单位情报与酒馆实例卡及 MVU 结算', async () => {
    const allyBagBattle = [
      '<battle_init>',
      'battle|1|ally-bag-b1|友方背包闭环|flat|77',
      'unit|p1|blue|mvu:主角|猎魔人|2,2',
      'unit|a1|blue|mvu:关系列表/艾莉亚|艾莉亚|2,2',
      'unit|e1|red|char_info|哥布林|4,2',
      '</battle_init>',
    ].join('\n');
    const allyBagChar = '<char_info>\n名称: 哥布林\n生命值: 40\n力量: 4\n敏捷: -20\n体质: 4\n智力: 2\n精神: 2\n</char_info>';
    const allyBagMvu = {
      主角: {
        属性: { 力量: 8, 敏捷: 10, 体质: 8, 智力: 6, 精神: 6 },
        生命值: { 当前: 60, 上限: { _基础: 100, 额外: 0 } },
        法力值: { 当前: 30, 上限: { _基础: 30, 额外: 0 } },
        体力值: { 当前: 30, 上限: { _基础: 30, 额外: 0 } },
        装备: { 猎魔剑: { 类型: '武器', 位置: '主手', 标签: ['单手剑', '攻击: 25'] } },
        背包: {
          主角药剂: {
            类型: '消耗品', 品质: '优良', 数量: 2, 标签: ['[有效距离: 近程(2)]'], 效果: { 疗愈: '恢复12点生命值' },
            rules: [{ id: 'hero_heal', hook: 'active', program: [{ op: 'heal', target: 'target', amount: 12 }] }],
          },
        },
      },
      关系列表: {
        艾莉亚: {
          属性: { 力量: 6, 敏捷: 10, 体质: 6, 智力: 8, 精神: 8 },
          生命值: { 当前: 65, 上限: { _基础: 100, 额外: 0 } },
          法力值: { 当前: 40, 上限: { _基础: 40, 额外: 0 } },
          体力值: { 当前: 30, 上限: { _基础: 30, 额外: 0 } },
          装备: { 长弓: { 类型: '武器', 位置: '主手', 标签: ['弓', '双手', '攻击: 20'] } },
          背包: {
            圣光药剂: {
              类型: '消耗品', 品质: '稀有', 数量: 1, 标签: ['[有效距离: 近程(2)]'], 效果: { 疗愈: '恢复20点生命值' },
              rules: [{ id: 'ally_heal', hook: 'active', program: [{ op: 'heal', target: 'target', amount: 20 }] }],
            },
            强心药剂: {
              类型: '消耗品', 品质: '优良', 数量: 1, target: 'self', 效果: { 疗愈: '恢复15点生命值' },
              rules: [{ id: 'ally_self_heal', hook: 'active', program: [{ op: 'heal', target: 'self', amount: 15 }] }],
            },
            未定药粉: { 类型: '消耗品', 品质: '普通', 数量: 1, 效果: '触发未知神秘祝福' },
            备用短刀: { 类型: '武器', 品质: '优良', 数量: 1, 标签: ['匕首', '攻击: 15'] },
          },
        },
      },
    };

    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/tavern.html` });
    await until(() => run('document.readyState === "complete"'), '友方背包酒馆页加载');
    await run(`(async () => {
      window.hostEvents = new Map();
      window.eventOn = (name, fn) => { hostEvents.set(name, fn); return () => hostEvents.delete(name); };
      window.eventEmit = (name, payload) => hostEvents.get(name)?.(payload);
      window.SillyTavern = { substituteParams: value => value };
      window.deliveredReports = [];
      const textarea = document.createElement('textarea'); textarea.id = 'send_textarea';
      textarea.addEventListener('input', () => deliveredReports.push(textarea.value)); document.body.append(textarea);
      const bundle = await (await fetch('/dist/tavern.iife.js')).text();
      const iframe = document.createElement('iframe'); iframe.hidden = true; document.body.append(iframe);
      window.hostMessages = [
        { message_id: 30, swipe_id: 0, role: 'assistant', message: ${JSON.stringify(allyBagChar + '\n' + allyBagBattle)} },
      ];
      window.mvuEnvelopes = {
        30: { swipe_id: 0, stat_data: ${JSON.stringify(allyBagMvu)}, initialized_lorebooks: ['原卡'] },
      };
      window.mvuWrites = [];
      window.Mvu = {
        getMvuData({ message_id }) { return structuredClone(mvuEnvelopes[message_id]); },
        replaceMvuData(next, { message_id }) { mvuWrites.push({ messageId: message_id, next: structuredClone(next) }); mvuEnvelopes[message_id] = structuredClone(next); },
      };
      window.getLastMessageId = () => hostMessages.at(-1).message_id;
      window.getChatMessages = () => hostMessages;
      window.generateRaw = async () => '<std_audit>ok</std_audit>\\n' + JSON.stringify({ patch: [], unresolved: [], narrative: [] });
      iframe.contentWindow.eval(bundle);
    })()`);
    await until(() => run('!!window.__fatedTacticalTavern'), '友方背包 overlay 挂载');
    await run(`window.__fatedTacticalTavern.open()`);
    await until(() => run(`window.__fatedTacticalTavern.getState()?.scenarioId === 'ally-bag-b1'`), '友方背包战局加载');
    await until(() => run(`!document.querySelector('#start-battle')?.disabled`), '友方背包开战按钮就绪');

    // 1. 酒馆角色实例维护卡展示背包（艾莉亚有背包分区，哥布林无背包分区）
    await click('[data-tab="instances"]');
    await until(() => run(`document.querySelectorAll('[data-page="instances"] article.fated-instance').length >= 3`), '实例页渲染 3 名角色');
    const instanceBagCheck = await run(`(() => {
      const cards = [...document.querySelectorAll('[data-page="instances"] article.fated-instance')];
      const expandBtn = document.querySelector('[data-page="instances"] [data-fold-all="false"]');
      if (expandBtn) expandBtn.click();
      const readCard = unitId => {
        const card = document.querySelector('[data-page="instances"] article.fated-instance[data-unit-id="' + unitId + '"]');
        const headings = [...(card?.querySelectorAll('.fated-char-section h5') ?? [])].map(h => h.textContent.trim());
        const bagSec = [...(card?.querySelectorAll('.fated-char-section') ?? [])].find(s => s.querySelector('h5')?.textContent.trim().startsWith('背包'));
        return { headings, bagText: bagSec?.textContent ?? '' };
      };
      return {
        ally: readCard('a1'),
        enemy: readCard('e1'),
      };
    })()`);
    assert.ok(instanceBagCheck.ally.headings.some(h => h.startsWith('背包')), '艾莉亚实例卡应渲染「背包」分区');
    assert.match(instanceBagCheck.ally.bagText, /\[背包备用\] 备用短刀/);
    assert.match(instanceBagCheck.ally.bagText, /圣光药剂/);
    assert.match(instanceBagCheck.ally.bagText, /×1/);
    assert.ok(!instanceBagCheck.enemy.headings.some(h => h.startsWith('背包')), '敌军哥布林实例卡不得渲染「背包」分区');

    // 2. 切回战斗页并开战：检查共享回合切人 + 切人清空残留瞄准提示 + Esc 清空提示
    await click('[data-tab="sandbox"]');
    await run(`document.querySelector('#start-battle').click()`);
    await until(() => run(`document.querySelector('#battle-opening')?.hidden === true`), '战局开战');

    // 选中主角 p1，点自身格 (2,2) -> 打开背包道具 -> 点主角药剂进入 bagAim -> 验证施放者署名提示
    const bagAimSwitchCheck = await run(`(async () => {
      const pickActor = id => document.querySelector('#linked-squad [data-actor-id="' + id + '"]')?.click();
      const openActorMenu = id => {
        pickActor(id);
        document.querySelector('#board [data-x="2"][data-y="2"]').click();
        const opt = document.querySelector('#target-unit-options [data-target-id="' + id + '"]');
        if (opt && !opt.closest('#target-unit-options').hidden && opt.getAttribute('aria-pressed') !== 'true') opt.click();
      };
      openActorMenu('p1');
      await new Promise(r => setTimeout(r, 30));
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('背包道具'))?.click();
      await new Promise(r => setTimeout(r, 30));
      const heroBagTexts = [...document.querySelectorAll('#action-toolbar button')].map(b => b.textContent);
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('主角药剂'))?.click();
      await new Promise(r => setTimeout(r, 30));
      const heroAimError = document.querySelector('#action-error')?.textContent ?? '';

      // 切人到队友 a1：必须退出 bagAim 且清空残留 #action-error
      pickActor('a1');
      await new Promise(r => setTimeout(r, 30));
      const afterSwitchError = document.querySelector('#action-error')?.textContent ?? '';

      // 在 a1 上进入 bagAim 后按 Esc：也必须清空残留 #action-error
      openActorMenu('a1');
      await new Promise(r => setTimeout(r, 30));
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('背包道具'))?.click();
      await new Promise(r => setTimeout(r, 30));
      const allyBagTexts = [...document.querySelectorAll('#action-toolbar button')].map(b => b.textContent);
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('强心药剂'))?.click();
      await new Promise(r => setTimeout(r, 30));
      const allyAimError = document.querySelector('#action-error')?.textContent ?? '';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 30));
      const afterEscError = document.querySelector('#action-error')?.textContent ?? '';

      return { heroBagTexts, heroAimError, afterSwitchError, allyBagTexts, allyAimError, afterEscError };
    })()`);
    assert.ok(bagAimSwitchCheck.heroBagTexts.some(t => t.includes('主角药剂')), '主角背包子菜单应列出主角药剂');
    assert.ok(!bagAimSwitchCheck.heroBagTexts.some(t => t.includes('圣光药剂')), '主角背包子菜单不得混入队友圣光药剂');
    assert.match(bagAimSwitchCheck.heroAimError, /^猎魔人：请选择主角药剂的目标（Esc 取消）$/);
    assert.equal(bagAimSwitchCheck.afterSwitchError, '', '切换队友时必须清空上一名角色的 bagAim 瞄准提示');
    assert.ok(bagAimSwitchCheck.allyBagTexts.some(t => t.includes('圣光药剂')), '队友背包子菜单应列出圣光药剂');
    assert.match(bagAimSwitchCheck.allyAimError, /^艾莉亚：请选择强心药剂的目标（Esc 取消）$/);
    assert.equal(bagAimSwitchCheck.afterEscError, '', 'Esc 退出 bagAim 时必须清空残留瞄准提示');

    // 3. 同格双友军（p1 与 a1 同在 2,2）：
    //    (a) a1 瞄准 self 道具「强心药剂」点击 (2,2) -> 自动锁定 a1（不报错、不展示切换器）
    //    (b) a1 瞄准 ally 道具「圣光药剂」点击 (2,2) -> 展示 #target-unit-options 并在确认浮卡内切换同格目标到 p1，确认施放扣 a1 AP/库存，不扣主角库存
    //    (c) a1 从背包换装「备用短刀」
    const sameCellAndSwap = await run(`(async () => {
      const waitIdle = async () => {
        const t0 = performance.now();
        while (document.querySelector('.ft-app')?.dataset.busy === 'true' && performance.now() - t0 < 8000) {
          await new Promise(r => setTimeout(r, 30));
        }
      };
      const openSelfBag = async id => {
        document.querySelector('#linked-squad [data-actor-id="' + id + '"]')?.click();
        document.querySelector('#board [data-x="2"][data-y="2"]').click();
        const opt = document.querySelector('#target-unit-options [data-target-id="' + id + '"]');
        if (opt && !opt.closest('#target-unit-options').hidden && opt.getAttribute('aria-pressed') !== 'true') opt.click();
        await new Promise(r => setTimeout(r, 30));
      };

      // (a) self 道具在同格双友军下点中 p1 token，也必须自动锁定施放者 a1
      await openSelfBag('a1');
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('背包道具'))?.click();
      await new Promise(r => setTimeout(r, 20));
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('强心药剂'))?.click();
      await new Promise(r => setTimeout(r, 20));
      const p1Token = document.querySelector('#board [data-x="2"][data-y="2"] [data-unit-id="p1"]');
      (p1Token ?? document.querySelector('#board [data-x="2"][data-y="2"]')).click();
      await new Promise(r => setTimeout(r, 30));
      const selfConfirm = {
        cardHidden: document.querySelector('#target-actions').hidden,
        switcherHidden: document.querySelector('#target-unit-options').hidden,
        confirmText: document.querySelector('#confirm-action').textContent,
        previewText: document.querySelector('#tactical-preview').textContent,
        err: document.querySelector('#action-error').textContent,
      };
      document.querySelector('#close-target').click();
      await new Promise(r => setTimeout(r, 20));

      // (b) ally 道具在同格双友军下点 (2,2)：保留 #target-unit-options，切换目标不退回一级菜单，最终给 p1 治疗
      const before = window.__fatedTacticalTavern.getState();
      const beforeP1Hp = before.units.p1.hp;
      const beforeP1Ap = before.units.p1.ap;
      const heroPotionId = Object.keys(before.units.p1.inventory)[0];
      const beforeHeroCount = before.units.p1.inventory[heroPotionId];
      const allyHealId = Object.keys(before.units.a1.inventory).find(id => before.skills[id]?.name === '圣光药剂');

      await openSelfBag('a1');
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('背包道具'))?.click();
      await new Promise(r => setTimeout(r, 20));
      [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('圣光药剂'))?.click();
      await new Promise(r => setTimeout(r, 20));
      document.querySelector('#board [data-x="2"][data-y="2"]').click();
      await new Promise(r => setTimeout(r, 30));
      const switcherBtns = [...document.querySelectorAll('#target-unit-options .ft-target-unit')].map(b => ({
        id: b.dataset.targetId, pressed: b.getAttribute('aria-pressed'), text: b.textContent,
      }));
      // 先切到 a1 再切到 p1，确认两种切换都留在确认浮卡内
      document.querySelector('#target-unit-options [data-target-id="a1"]')?.click();
      await new Promise(r => setTimeout(r, 20));
      const switchedToA1 = {
        pressed: document.querySelector('#target-unit-options [data-target-id="a1"]')?.getAttribute('aria-pressed'),
        confirmHidden: document.querySelector('#confirm-action').hidden,
        toolbarCount: document.querySelectorAll('#action-toolbar button').length,
      };
      document.querySelector('#target-unit-options [data-target-id="p1"]')?.click();
      await new Promise(r => setTimeout(r, 20));
      const switchedToP1 = {
        pressed: document.querySelector('#target-unit-options [data-target-id="p1"]')?.getAttribute('aria-pressed'),
        confirmHidden: document.querySelector('#confirm-action').hidden,
      };
      document.querySelector('#confirm-action').click();
      await waitIdle();

      const afterHeal = window.__fatedTacticalTavern.getState();

      // (c) 推进到第 2 轮（动作槽刷新），队友从背包换装「备用短刀」
      const waitDeadline = Date.now() + 12000;
      while (Date.now() < waitDeadline) {
        await waitIdle();
        const cur = window.__fatedTacticalTavern.getState();
        const activeU = cur.units[cur.order[cur.turn]];
        if (cur.round >= 2 && activeU?.team === 'blue' && cur.units.a1.used?.action === 0) break;
        if (activeU?.team === 'blue') {
          const btn = document.querySelector('#end-turn');
          if (btn && !btn.disabled) btn.click();
        } else {
          const aiBtn = document.querySelector('#ai-step');
          if (aiBtn && !aiBtn.disabled) aiBtn.click();
        }
        await new Promise(r => setTimeout(r, 120));
      }
      await waitIdle();
      await openSelfBag('a1');
      const swapBtn = [...document.querySelectorAll('#action-toolbar button')].find(b => b.textContent.includes('备用短刀'));
      const swapFound = Boolean(swapBtn);
      swapBtn?.click();
      await new Promise(r => setTimeout(r, 40));
      if (!document.querySelector('#confirm-action').hidden) document.querySelector('#confirm-action').click();
      await waitIdle();
      const afterSwap = window.__fatedTacticalTavern.getState();
      const swappedWeaponName = afterSwap.equipment[afterSwap.items[afterSwap.units.a1.mainHand]?.templateId]?.name;

      return {
        selfConfirm,
        switcherBtns,
        switchedToA1,
        switchedToP1,
        beforeP1Hp,
        afterP1Hp: afterHeal.units.p1.hp,
        beforeP1Ap,
        afterP1Ap: afterHeal.units.p1.ap,
        afterA1Ap: afterHeal.units.a1.ap,
        afterA1ActionUsed: afterHeal.units.a1.used.action,
        allyHealAfter: afterHeal.units.a1.inventory[allyHealId] ?? 0,
        heroCountBefore: beforeHeroCount,
        heroCountAfter: afterHeal.units.p1.inventory[heroPotionId],
        swapFound,
        swappedWeaponName,
      };
    })()`);
    assert.equal(sameCellAndSwap.selfConfirm.cardHidden, false, 'self 道具点击同格双友军格应打开确认浮卡');
    assert.equal(sameCellAndSwap.selfConfirm.switcherHidden, true, 'self 道具不需要展示同格目标切换器');
    assert.equal(sameCellAndSwap.selfConfirm.err, '', 'self 道具同格自动选自身不应报错');
    assert.match(sameCellAndSwap.selfConfirm.confirmText, /强心药剂/);
    assert.equal(sameCellAndSwap.switcherBtns.length, 2, 'ally 单体道具在同格双友军下应保留 #target-unit-options 两位候选');
    assert.equal(sameCellAndSwap.switchedToA1.pressed, 'true');
    assert.equal(sameCellAndSwap.switchedToA1.confirmHidden, false, '点击同格目标切换按钮不得退出确认浮卡');
    assert.equal(sameCellAndSwap.switchedToA1.toolbarCount, 0, '切换同格目标不得退回一级动作菜单');
    assert.equal(sameCellAndSwap.switchedToP1.pressed, 'true');
    assert.equal(sameCellAndSwap.switchedToP1.confirmHidden, false);
    assert.equal(sameCellAndSwap.afterP1Hp, sameCellAndSwap.beforeP1Hp + 20, '切换目标到主角并确认后主角应恢复 20 HP');
    assert.equal(sameCellAndSwap.afterA1Ap, 1, '队友共享回合开动并消耗自身 1 AP 后剩余 1 AP');
    assert.equal(sameCellAndSwap.afterA1ActionUsed, 1, '应占用队友自身动作槽');
    assert.equal(sameCellAndSwap.afterP1Ap, sameCellAndSwap.beforeP1Ap, '不得扣除主角 AP');
    assert.equal(sameCellAndSwap.allyHealAfter, 0, '队友圣光药剂库存应减至 0');
    assert.equal(sameCellAndSwap.heroCountAfter, sameCellAndSwap.heroCountBefore, '不得误扣主角背包库存');
    assert.equal(sameCellAndSwap.swapFound, true, '队友菜单应提供从背包换装备用短刀');
    assert.equal(sameCellAndSwap.swappedWeaponName, '备用短刀', '队友主手应切换为备用短刀');

    // 4. 单位情报抽屉：蓝方有包队友显示「背包」且实时反映圣光药剂已用完、未定药粉带「待标准化」、[备用] 长弓；敌军不显示「背包」
    const unitDrawerCheck = await run(`(async () => {
      const readUnit = id => {
        document.querySelector('#turn-order [data-unit-id="' + id + '"]')?.click();
        const card = document.querySelector('#unit-card');
        const headings = [...card.querySelectorAll('h3.ft-section')].map(h => h.textContent.trim());
        const bag = card.querySelector('[data-unit-bag]');
        return { headings, bagText: bag?.textContent ?? '', pendingText: bag?.querySelector('.ft-bag-pending')?.textContent ?? '' };
      };
      return { ally: readUnit('a1'), enemy: readUnit('e1') };
    })()`);
    assert.ok(unitDrawerCheck.ally.headings.includes('背包'), '单位情报抽屉应为有包队友显示「背包」分区');
    assert.doesNotMatch(unitDrawerCheck.ally.bagText, /圣光药剂/, '已耗尽的圣光药剂应实时从背包分区消失');
    assert.match(unitDrawerCheck.ally.bagText, /强心药剂 ×1/);
    assert.match(unitDrawerCheck.ally.bagText, /未定药粉 ×1/);
    assert.equal(unitDrawerCheck.ally.pendingText, '待标准化', '未标准化背包道具应带待标准化静音提示');
    assert.match(unitDrawerCheck.ally.bagText, /\[备用\] 长弓/, '换下的原主手长弓应显示为 [备用] 武器');
    assert.ok(!unitDrawerCheck.enemy.headings.includes('背包'), '敌军单位情报抽屉不得渲染「背包」分区');

    // 5. 战后结算：击杀敌军 -> 验证 [data-mvu-summary] 清晰展示关系列表队友背包移除摘要（非原始 JSON 坨）与消耗品战报投影
    await click('[data-tab="sandbox"]');
    await run(`(() => {
      const st = window.__fatedTacticalTavern.getState();
      const enemyHp = st.pools[st.units.e1.pools.hp].id;
      const editor = document.querySelector('#sandbox-editor');
      editor.value = JSON.stringify([{ type: 'adjust_pool', poolId: enemyHp, operation: 'set', value: 0 }]);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await run(`document.querySelector('#sandbox-preview').click()`);
    await until(() => run(`document.querySelector('#sandbox-output').textContent.length > 0`), '友方背包战局沙盒试算');
    await run(`document.querySelector('#sandbox-commit').click()`);
    await until(() => run(`window.__fatedTacticalTavern.getState()?.outcome === 'blue'`), '友方背包战局胜利');
    await until(() => run(`!document.querySelector('[data-mvu-settlement]').hidden`), '显示 MVU 结算条');
    const settlementCheck = await run(`(() => ({
      summary: document.querySelector('[data-mvu-summary]')?.textContent ?? '',
      desktopOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }))()`);
    assert.match(settlementCheck.summary, /关系列表\/艾莉亚\/背包\/圣光药剂：数量 1 → 移除（已耗尽）/, 'MVU 结算摘要应清晰展示队友耗尽物品的移除文案而非原始 JSON');
    assert.doesNotMatch(settlementCheck.summary, /\{"类型"/, 'MVU 结算摘要不得泄漏整段物品对象 JSON');
    assert.equal(settlementCheck.desktopOverflow, false, '桌面视口不得出现横向滚动');
    // 确认写回 MVU 且战报包含消耗品结算
    await run(`document.querySelector('[data-mvu-writeback]').click()`);
    await until(() => run('window.mvuWrites.length === 1'), '友方背包 MVU 写回完成');
    const writebackCheck = await run(`(() => ({
      allyHasHealPotion: Object.prototype.hasOwnProperty.call(window.mvuEnvelopes[30].stat_data.关系列表.艾莉亚.背包, '圣光药剂'),
      heroPotionCount: window.mvuEnvelopes[30].stat_data.主角.背包.主角药剂.数量,
      report: window.deliveredReports[0] ?? '',
    }))()`);
    assert.equal(writebackCheck.allyHasHealPotion, false, '耗尽的队友圣光药剂写回后应从 MVU 背包移除');
    assert.equal(writebackCheck.heroPotionCount, 2, '主角未使用的药剂数量写回后保持不变');
    assert.match(writebackCheck.report, /消耗品结算/, '战报应包含消耗品结算分区');
    assert.match(writebackCheck.report, /圣光药剂/, '战报消耗品结算应列出队友消耗的圣光药剂');

    // 6. 390px 移动端视口检查（结算条 + 战斗页 + 实例页均无横向溢出）
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await new Promise(r => setTimeout(r, 80));
    const mobileCheck = await run(`(() => {
      const checkOverflow = () => document.documentElement.scrollWidth > document.documentElement.clientWidth;
      const sandboxOverflow = checkOverflow();
      document.querySelector('[data-drawer-menu]')?.click();
      document.querySelector('[data-tab="instances"]')?.click();
      const instancesOverflow = checkOverflow();
      document.querySelector('.fated-drawer-shell [data-close-drawer]')?.click();
      const battleOverflow = checkOverflow();
      return { sandboxOverflow, instancesOverflow, battleOverflow };
    })()`);
    await send('Emulation.clearDeviceMetricsOverride');
    assert.deepEqual(mobileCheck, { sandboxOverflow: false, instancesOverflow: false, battleOverflow: false }, '390px 移动端下三页均不得出现横向溢出');
    assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors: [], consoleErrors: [] });
  });
});

test('真实 Chrome：额外回合、加槽、共享窗口挂起恢复、AI 接管与待选重载', { timeout: 90000 }, async t => {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
      const filePath = resolve(root, `.${url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)}`);
      if (!filePath.startsWith(resolve(root) + sep)) { res.writeHead(403).end(); return; }
      const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' }[extname(filePath)];
      res.writeHead(200, { 'Content-Type': `${type ?? 'application/octet-stream'}; charset=utf-8` }).end(await readFile(filePath));
    } catch { if (!res.headersSent) res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const profile = await mkdtemp(join(tmpdir(), 'fated-extra-turn-chrome-'));
  let spawnError;
  const child = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  child.on('error', e => { spawnError = e; });
  let socket;
  t.after(async () => {
    socket?.close();
    child.kill();
    server.close();
    await pause(400);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });
  const port = await until(async () => {
    if (spawnError) throw spawnError;
    try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { return null; }
  }, 'Chrome CDP 端口');
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', resolveOpen, { once: true });
    socket.addEventListener('error', rejectOpen, { once: true });
  });
  let serial = 0;
  const responses = new Map(), pageErrors = [], consoleErrors = [];
  socket.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
      const reply = responses.get(m.id); responses.delete(m.id);
      if (m.error) reply.reject(new Error(`${reply.method}: ${m.error.message}`)); else reply.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map(a => a.description ?? a.value));
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(m.params.entry.text);
  });
  const send = (method, params = {}) => new Promise((resolveMsg, rejectMsg) => {
    responses.set(++serial, { method, resolve: resolveMsg, reject: rejectMsg });
    socket.send(JSON.stringify({ id: serial, method, params }));
  });
  await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
  const run = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
  await send('Page.navigate', { url: baseUrl });
  await until(() => run('Boolean(window.FatedTacticalGame && document.querySelector("#board .tactical-cell"))'), '独立战术页面初始化');

  const loadSnapshot = async (snapshot, { anim = '0', autoAi = 'false' } = {}) => {
    await run(`(() => {
      localStorage.setItem('fated-tactical/battle-v1', ${JSON.stringify(JSON.stringify(snapshot))});
      localStorage.setItem('fated-tactical/anim', ${JSON.stringify(anim)});
      localStorage.setItem('fated-tactical/auto', ${JSON.stringify(autoAi)});
    })()`);
    await send('Page.reload', { ignoreCache: true });
    await until(() => run('Boolean(window.FatedTacticalGame && document.querySelector("#board .tactical-cell"))'), '快照重载完成');
    await run(`(() => {
      const startBtn = document.querySelector('#start-battle');
      const opening = document.querySelector('#battle-opening');
      if (opening && !opening.hidden && startBtn && !startBtn.disabled) startBtn.click();
    })()`);
    await until(() => run('document.querySelector(".ft-app")?.dataset.busy !== "true"'), '等待演出空闲');
  };
  const cellSel = (x, y) => `#board [data-x="${x}"][data-y="${y}"]`;
  const clickDom = async selector => {
    const ok = await run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`);
    assert.equal(ok, true, `应能点击 ${selector}`);
    await pause(40);
  };
  const confirmIfOpen = async () => {
    await run(`(() => {
      const btn = document.querySelector('#confirm-action');
      if (btn && !btn.hidden && !btn.disabled) btn.click();
    })()`);
    await pause(40);
  };
  const selfSkill = (name, slot, ...program) => ({
    name, ap: 1, slot, target: 'self', range: 0, shape: 'single',
    rules: [{ id: 'use', hook: 'active', program }],
  });
  const makeApi = state => {
    const api = createGameAPI();
    api.createBattle({ kind: 'custom_state', state });
    return api;
  };

  // ---------- 场景 1：单回合加槽、选两个不同目标、棱晶/槽位/2 AP 重型技能禁用原因与下回合重置 ----------
  await t.test('1. 单回合加攻击槽、双目标普攻、重型技能禁用原因与下回合重置', async () => {
    const s = buildScenario('ruins');
    const hero = currentUnit(s);
    const [enemy1, enemy2] = Object.values(s.units).filter(u => u.team === 'red');
    hero.x = 2; hero.y = 2;
    enemy1.x = 3; enemy1.y = 2;
    enemy2.x = 2; enemy2.y = 3;
    for (const u of Object.values(s.units)) {
      if (u.team === 'red' && u.id !== enemy1.id && u.id !== enemy2.id) updatePoolCurrent(s, u.pools.hp, 'set', 0);
    }
    hero.skills.push('boost_atk', 'heavy_cleave');
    s.skills.boost_atk = selfSkill('迅刃充能', 'action', { op: 'resource', target: 'self', pool: 'attack', mode: 'add', amount: 1 });
    s.skills.heavy_cleave = {
      name: '重型破阵斩', ap: 2, slot: 'attack', target: 'enemy', range: 2, shape: 'single',
      damage: { count: 2, sides: 6, stat: 'str', type: 'physical' },
    };
    const api = makeApi(s);
    await loadSnapshot(api.exportBattleSnapshot());

    const initial = await run(`(() => ({
      aria: document.querySelector('#actor-card .ft-ap-meter')?.getAttribute('aria-label'),
      crystals: document.querySelectorAll('#actor-card .ap-crystal').length,
      usedCrystals: document.querySelectorAll('#actor-card .ap-crystal.is-used').length,
      slots: document.querySelector('#actor-card .ft-slot-chip')?.textContent,
    }))()`);
    assert.deepEqual(initial, { aria: '剩余 2 / 2 AP', crystals: 2, usedCrystals: 0, slots: '攻击 ×1 · 动作 ×1' });

    await clickDom(cellSel(2, 2));
    await clickDom('#action-toolbar [data-skill-id="boost_atk"]');
    await confirmIfOpen();

    const boosted = await run(`(() => ({
      aria: document.querySelector('#actor-card .ft-ap-meter')?.getAttribute('aria-label'),
      crystals: document.querySelectorAll('#actor-card .ap-crystal').length,
      usedCrystals: document.querySelectorAll('#actor-card .ap-crystal.is-used').length,
      slots: document.querySelector('#actor-card .ft-slot-chip')?.textContent,
      boosted: document.querySelector('#actor-card .ft-slot-chip')?.dataset.quotaBoosted,
    }))()`);
    assert.deepEqual(boosted, { aria: '剩余 2 / 3 AP', crystals: 3, usedCrystals: 1, slots: '攻击 ×2 · 动作 ×0', boosted: 'true' });

    // 选目标 1，检查 2 AP 重型技能禁用原因，再执行第一次普攻
    await clickDom(cellSel(3, 2));
    const heavyCheck = await run(`(() => {
      const btn = document.querySelector('#action-toolbar [data-skill-id="heavy_cleave"]');
      return btn ? { disabled: btn.disabled, title: btn.title, text: btn.textContent } : null;
    })()`);
    assert.ok(heavyCheck, '加槽且剩 2 AP 时点敌人应显示被行动槽禁用的 2 AP 重型技能');
    assert.equal(heavyCheck.disabled, true);
    assert.match(heavyCheck.title, /本回合对应的行动槽已使用/);
    assert.match(heavyCheck.text, /本回合对应的行动槽已使用/);

    await clickDom('#action-toolbar [data-action="attack"]');
    await confirmIfOpen();
    const afterFirst = await run(`(() => ({
      aria: document.querySelector('#actor-card .ft-ap-meter')?.getAttribute('aria-label'),
      usedCrystals: document.querySelectorAll('#actor-card .ap-crystal.is-used').length,
      slots: document.querySelector('#actor-card .ft-slot-chip')?.textContent,
    }))()`);
    assert.deepEqual(afterFirst, { aria: '剩余 1 / 3 AP', usedCrystals: 2, slots: '攻击 ×1 · 动作 ×0' });

    // 选第二个不同目标并执行第二次普攻
    await clickDom(cellSel(2, 3));
    await clickDom('#action-toolbar [data-action="attack"]');
    await confirmIfOpen();
    const afterSecond = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      const targets = st.logs.filter(l => l.type === 'roll' && l.actor === ${JSON.stringify(hero.id)}).map(l => l.detail?.targetId);
      return {
        targets,
        aria: document.querySelector('#actor-card .ft-ap-meter')?.getAttribute('aria-label'),
        slots: document.querySelector('#actor-card .ft-slot-chip')?.textContent,
      };
    })()`);
    assert.deepEqual(afterSecond.targets, [enemy1.id, enemy2.id], '两次普攻应分别作用在两个不同目标上');
    assert.equal(afterSecond.aria, '剩余 0 / 3 AP');
    assert.equal(afterSecond.slots, '攻击 ×0 · 动作 ×0');

    // 推进到下一轮回到主角回合，验证棱晶和槽位完整重置
    for (let step = 0; step < 16; step++) {
      const info = await run(`(() => {
        const st = window.FatedTacticalGame.getBattleState();
        const cur = st.units[st.vm?.activeExtraTurn?.unitId ?? st.order[st.turn]];
        return { round: st.round, id: cur?.id, team: cur?.team };
      })()`);
      if (info.round >= 2 && info.id === hero.id) break;
      if (info.team === 'blue') await clickDom('#end-turn');
      else await clickDom('#ai-step');
    }
    const resetCheck = await run(`(() => ({
      aria: document.querySelector('#actor-card .ft-ap-meter')?.getAttribute('aria-label'),
      crystals: document.querySelectorAll('#actor-card .ap-crystal').length,
      usedCrystals: document.querySelectorAll('#actor-card .ap-crystal.is-used').length,
      slots: document.querySelector('#actor-card .ft-slot-chip')?.textContent,
      boosted: document.querySelector('#actor-card .ft-slot-chip')?.dataset.quotaBoosted ?? null,
    }))()`);
    assert.deepEqual(resetCheck, { aria: '剩余 2 / 2 AP', crystals: 2, usedCrystals: 0, slots: '攻击 ×1 · 动作 ×1', boosted: null });
  });

  // ---------- 场景 2：同宿主连续两张额外回合票焦点重置/独占隐藏协同 + 敌方击杀额外回合 AI 接管 ----------
  await t.test('2. 连续两张额外回合票焦点重置、连携/独占切换与敌方击杀额外回合 AI 接管', async () => {
    const s = buildScenario('ruins');
    const hero = currentUnit(s);
    const ally = s.units.oracle;
    hero.skills.push('summon_pet', 'double_extra');
    s.skills.summon_pet = selfSkill('召唤连携傀儡', 'action', {
      op: 'spawn', entityKind: 'unit', spec: { name: '星辉灵偶', turnMode: 'linked_group', remainingTurns: 4, durationUnit: 'anchor_turns' },
    });
    s.skills.double_extra = selfSkill('双段额外回合', 'attack',
      { op: 'grant_turn', target: 'self', timing: 'after_current', solo: false },
      { op: 'grant_turn', target: 'self', timing: 'after_current', solo: true },
    );
    const api = makeApi(s);
    await loadSnapshot(api.exportBattleSnapshot());
    const orderBefore = await run('window.FatedTacticalGame.getBattleState().order');

    await clickDom(cellSel(hero.x, hero.y));
    await clickDom('#action-toolbar [data-skill-id="summon_pet"]');
    await confirmIfOpen();
    await clickDom(cellSel(hero.x, hero.y));
    await clickDom('#action-toolbar [data-skill-id="double_extra"]');
    await confirmIfOpen();

    const queuedUi = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      const pet = Object.values(st.units).find(u => u.summoned);
      const chip = document.querySelector('#turn-order [data-unit-id="${hero.id}"]');
      return {
        petId: pet?.id,
        petPos: pet ? { x: pet.x, y: pet.y } : null,
        order: st.order,
        activeBadge: Boolean(chip?.querySelector('[data-extra-badge="active"]')),
        queuedCount: chip?.querySelector('[data-extra-badge="queued"]')?.dataset.extraCount ?? null,
        queuedText: chip?.querySelector('[data-extra-badge="queued"]')?.textContent ?? null,
      };
    })()`);
    assert.ok(queuedUi.petId);
    assert.deepEqual(queuedUi.order, orderBefore, '入队后不改动 state.order');
    assert.equal(queuedUi.activeBadge, false, '入队时不得显示为进行中额外回合');
    assert.equal(queuedUi.queuedCount, '2');
    assert.match(queuedUi.queuedText, /待×2·插队/);

    // 结束普通回合 -> 进入第 1 张非独占额外回合
    await clickDom('#end-turn');
    const firstExtra = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      const chip = document.querySelector('#turn-order [data-unit-id="${hero.id}"]');
      const squadIds = [...document.querySelectorAll('#linked-squad [data-actor-id]')].map(b => b.dataset.actorId);
      return {
        order: st.order,
        activeExtra: st.vm?.activeExtraTurn,
        activeText: chip?.querySelector('[data-extra-badge="active"]')?.textContent ?? '',
        soloBadge: Boolean(chip?.querySelector('[data-extra-solo="true"]')),
        queuedCount: chip?.querySelector('[data-extra-badge="queued"]')?.dataset.extraCount ?? null,
        squadHidden: document.querySelector('#linked-squad').hidden,
        collabHidden: document.querySelector('#linked-collaborate').hidden,
        squadIds,
      };
    })()`);
    assert.deepEqual(firstExtra.order, orderBefore);
    assert.equal(firstExtra.activeExtra?.unitId, hero.id);
    assert.equal(firstExtra.activeExtra?.solo, false);
    assert.match(firstExtra.activeText, /⚡ 额外回合/);
    assert.equal(firstExtra.soloBadge, false);
    assert.equal(firstExtra.queuedCount, '1');
    assert.equal(firstExtra.squadHidden, false);
    assert.equal(firstExtra.collabHidden, false);
    assert.deepEqual(firstExtra.squadIds, [hero.id, queuedUi.petId], '非独占额外回合应关闭队友共享，仅保留宿主与连携召唤物');

    // 切到连携召唤物行动
    await clickDom(`#linked-squad [data-actor-id="${queuedUi.petId}"]`);
    const focusedPet = await run('document.querySelector("#actor-card .ft-actor-name > span")?.textContent');
    assert.equal(focusedPet, '星辉灵偶');

    // 结束第 1 张额外回合 -> 自动进入同一宿主的第 2 张独占额外回合，焦点重置回宿主并隐藏协同控件
    await clickDom('#end-turn');
    const secondExtra = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      const chip = document.querySelector('#turn-order [data-unit-id="${hero.id}"]');
      return {
        activeExtra: st.vm?.activeExtraTurn,
        actorName: document.querySelector('#actor-card .ft-actor-name > span')?.textContent,
        cardExtra: document.querySelector('#actor-card').dataset.extraTurn,
        cardSolo: document.querySelector('#actor-card').dataset.extraSolo,
        chipSolo: Boolean(chip?.querySelector('[data-extra-solo="true"]')),
        queuedBadge: Boolean(chip?.querySelector('[data-extra-badge="queued"]')),
        squadHidden: document.querySelector('#linked-squad').hidden,
        collabHidden: document.querySelector('#linked-collaborate').hidden,
        allyPos: { x: st.units[${JSON.stringify(ally.id)}].x, y: st.units[${JSON.stringify(ally.id)}].y },
        petPos: { x: st.units[${JSON.stringify(queuedUi.petId)}].x, y: st.units[${JSON.stringify(queuedUi.petId)}].y },
      };
    })()`);
    assert.equal(secondExtra.activeExtra?.unitId, hero.id);
    assert.equal(secondExtra.activeExtra?.solo, true);
    assert.equal(secondExtra.actorName, hero.name, '连续第二张票应强制重置焦点回宿主，不残留连携召唤物');
    assert.equal(secondExtra.cardExtra, 'active');
    assert.equal(secondExtra.cardSolo, 'true');
    assert.equal(secondExtra.chipSolo, true);
    assert.equal(secondExtra.queuedBadge, false);
    assert.equal(secondExtra.squadHidden, true);
    assert.equal(secondExtra.collabHidden, true);

    // 独占额外回合期间点击棋盘上的召唤物与队友，不得切代行
    await clickDom(cellSel(secondExtra.petPos.x, secondExtra.petPos.y));
    assert.equal(await run('document.querySelector("#actor-card .ft-actor-name > span")?.textContent'), hero.name);
    await clickDom(cellSel(secondExtra.allyPos.x, secondExtra.allyPos.y));
    assert.equal(await run('document.querySelector("#actor-card .ft-actor-name > span")?.textContent'), hero.name);

    // 390px 移动端视口检查额外回合 HUD 无横向溢出
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await pause(80);
    const mobileOverflow = await run('document.documentElement.scrollWidth > document.documentElement.clientWidth');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false });
    assert.equal(mobileOverflow, false, '390px 移动端展示额外回合与独占徽标不得出现横向溢出');

    // 子场景 2B：敌方击杀触发额外回合后，自动 AI 接管走完额外回合再归还蓝方
    const aiState = buildScenario('ruins');
    const blueHero = aiState.units.swordsman;
    const bait = aiState.units.oracle;
    const boss = aiState.units.scout;
    blueHero.x = 0; blueHero.y = 0;
    bait.x = 2; bait.y = 2;
    updatePoolCurrent(aiState, bait.pools.hp, 'set', 1);
    boss.x = 3; boss.y = 2;
    boss.skills.push('boss_exec');
    aiState.skills.boss_exec = {
      name: '处决斩', ap: 1, slot: 'attack', target: 'enemy', range: 2, shape: 'single',
      rules: [{ id: 'exec', hook: 'active', program: [{ op: 'damage', target: 'target', damageType: 'true', amount: 50 }] }],
    };
    boss.rules = [{ id: 'kill_extra', hook: 'on_kill', program: [{ op: 'grant_turn', target: 'self', timing: 'after_current', solo: true }] }];
    for (const u of Object.values(aiState.units)) {
      if ((u.team === 'red' && u.id !== boss.id) || (u.team === 'blue' && u.id !== blueHero.id && u.id !== bait.id)) {
        updatePoolCurrent(aiState, u.pools.hp, 'set', 0);
      }
    }
    aiState.order = [blueHero.id, boss.id, bait.id, ...aiState.order.filter(id => ![blueHero.id, boss.id, bait.id].includes(id))];
    aiState.turn = 0;
    const aiApi = makeApi(aiState);
    await loadSnapshot(aiApi.exportBattleSnapshot(), { autoAi: 'true' });
    await run(`(() => {
      const sel = document.querySelector('#ai-speed');
      if (sel) { sel.value = '80'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      const auto = document.querySelector('#auto-ai');
      if (auto && !auto.checked) { auto.checked = true; auto.dispatchEvent(new Event('change', { bubbles: true })); }
    })()`);
    await clickDom('#end-turn');
    await until(() => run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      const cur = st.units[st.vm?.activeExtraTurn?.unitId ?? st.order[st.turn]];
      return st.round >= 2 && cur?.id === ${JSON.stringify(blueHero.id)} && !st.vm?.activeExtraTurn;
    })()`), '敌方击杀触发额外回合后应由自动 AI 接管执行并把回合交回蓝方');
    const aiSummary = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      return {
        baitHp: st.units[${JSON.stringify(bait.id)}].hp,
        queued: st.logs.filter(l => l.type === 'extra_turn_queued' && l.detail?.unitId === ${JSON.stringify(boss.id)}).length,
        extraStarts: st.logs.filter(l => l.type === 'turn' && l.actor === ${JSON.stringify(boss.id)} && l.detail?.extraTurn === true).length,
        bossEnds: st.logs.filter(l => l.type === 'end' && l.actor === ${JSON.stringify(boss.id)}).length,
      };
    })()`);
    assert.equal(aiSummary.baitHp, 0);
    assert.equal(aiSummary.queued, 1);
    assert.equal(aiSummary.extraStarts, 1);
    assert.equal(aiSummary.bossEnds, 2, '敌方常规回合 + 额外回合应各正常结束一次');
  });

  // ---------- 场景 3：蓝方共享窗口中挂起进入额外回合，恢复队友与原预算且不串 AP/移动力 ----------
  await t.test('3. 共享窗口挂起进入额外回合，结束后精确恢复队友预算与位置且不串 AP/移动力', async () => {
    const s = buildScenario('ruins');
    const hero = currentUnit(s);
    const ally = s.units.oracle;
    hero.skills.push('solo_extra');
    s.skills.solo_extra = selfSkill('剑客独占再动', 'attack', { op: 'grant_turn', target: 'self', timing: 'after_current', solo: true });
    const api = makeApi(s);
    await loadSnapshot(api.exportBattleSnapshot());

    // 切到队友 oracle，移动 1 格并消耗 1 AP 架势防御
    await clickDom(`#linked-squad [data-actor-id="${ally.id}"]`);
    const stepCell = await run(`(() => {
      const plan = window.FatedTacticalGame.previewAction({ type: 'move', actorId: ${JSON.stringify(ally.id)} });
      return plan.cells?.find(c => c.steps === 1) ?? null;
    })()`);
    assert.ok(stepCell, '队友应有一步可达格');
    await clickDom(cellSel(stepCell.x, stepCell.y));
    await clickDom('#action-toolbar [data-action="move"]');
    await clickDom(cellSel(stepCell.x, stepCell.y));
    await clickDom('#action-toolbar [data-action="brace"]');
    await confirmIfOpen();

    const beforeSuspend = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      const mv = window.FatedTacticalGame.previewAction({ type: 'move', actorId: ${JSON.stringify(ally.id)} });
      const u = st.units[${JSON.stringify(ally.id)}];
      return { x: u.x, y: u.y, ap: u.ap, used: u.used, moveRemaining: mv.ok ? mv.moveRemaining : 0 };
    })()`);
    assert.equal(beforeSuspend.ap, 1);
    assert.deepEqual(beforeSuspend.used, { attack: 0, action: 1 });

    // 切回主角触发独占额外回合（共享窗口在动作结算边界立即挂起并开启额外回合）
    await clickDom(`#linked-squad [data-actor-id="${hero.id}"]`);
    await clickDom(cellSel(hero.x, hero.y));
    await clickDom('#action-toolbar [data-skill-id="solo_extra"]');
    await confirmIfOpen();

    const duringExtra = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      return {
        hasSuspended: Boolean(st.vm?.suspendedSharedTurn),
        activeExtra: st.vm?.activeExtraTurn,
        squadHidden: document.querySelector('#linked-squad').hidden,
        apAria: document.querySelector('#actor-card .ft-ap-meter')?.getAttribute('aria-label'),
      };
    })()`);
    assert.equal(duringExtra.hasSuspended, true);
    assert.equal(duringExtra.activeExtra?.unitId, hero.id);
    assert.equal(duringExtra.activeExtra?.solo, true);
    assert.equal(duringExtra.squadHidden, true);
    assert.equal(duringExtra.apAria, '剩余 2 / 2 AP');

    // 额外回合内主角消耗 1 AP 架势防御并结束额外回合 -> 恢复共享窗口，切到队友验证原预算与位置未串
    await clickDom(cellSel(hero.x, hero.y));
    await clickDom('#action-toolbar [data-action="brace"]');
    await confirmIfOpen();
    await clickDom('#end-turn');

    const resumedHero = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      return {
        hasActiveExtra: Boolean(st.vm?.activeExtraTurn),
        hasShared: Boolean(st.vm?.sharedTurn),
        heroAp: st.units[${JSON.stringify(hero.id)}].ap,
        heroUsed: st.units[${JSON.stringify(hero.id)}].used,
        squadHidden: document.querySelector('#linked-squad').hidden,
      };
    })()`);
    assert.equal(resumedHero.hasActiveExtra, false);
    assert.equal(resumedHero.hasShared, true);
    assert.equal(resumedHero.heroAp, 1, '恢复共享窗口后主角应恢复挂起前剩余 1 AP');
    assert.deepEqual(resumedHero.heroUsed, { attack: 1, action: 0 }, '额外回合内消耗的动作槽不应串到恢复后的共享窗口');
    assert.equal(resumedHero.squadHidden, false);

    // 切到队友 oracle 检查挂起前保存的位置、AP、槽位与移动力精确一致
    await clickDom(`#linked-squad [data-actor-id="${ally.id}"]`);
    await clickDom('[data-open-drawer="log"]');
    const afterResume = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      const mv = window.FatedTacticalGame.previewAction({ type: 'move', actorId: ${JSON.stringify(ally.id)} });
      const logText = document.querySelector('#combat-log')?.textContent ?? '';
      return {
        ally: { x: st.units[${JSON.stringify(ally.id)}].x, y: st.units[${JSON.stringify(ally.id)}].y, ap: st.units[${JSON.stringify(ally.id)}].ap, used: st.units[${JSON.stringify(ally.id)}].used },
        moveRemaining: mv.ok ? mv.moveRemaining : 0,
        apAria: document.querySelector('#actor-card .ft-ap-meter')?.getAttribute('aria-label'),
        slotText: document.querySelector('#actor-card .ft-slot-chip')?.textContent,
        logText,
      };
    })()`);
    assert.deepEqual(afterResume.ally, { x: beforeSuspend.x, y: beforeSuspend.y, ap: 1, used: { attack: 0, action: 1 } });
    assert.equal(afterResume.moveRemaining, beforeSuspend.moveRemaining);
    assert.equal(afterResume.apAria, '剩余 1 / 2 AP');
    assert.equal(afterResume.slotText, '攻击 ×1 · 动作 ×0');
    assert.match(afterResume.logText, /获得一个独占额外回合/);
    assert.match(afterResume.logText, /开始额外回合（独占）/);
    assert.doesNotMatch(afterResume.logText, /extra_\d+/, '前端日志不得泄漏内部 ticketId');
  });

  // ---------- 场景 4：额外回合首尾 pendingAsk 重载后回答只播报一次 + 击杀最后敌人直接胜利并停止 AI ----------
  await t.test('4. 额外回合首尾挂起选择重载回答只播报一次，击杀最后敌人直接胜利并停止 AI', async () => {
    for (const hook of ['turn_start', 'turn_end']) {
      const s = buildScenario('ruins');
      const hero = currentUnit(s);
      hero.protagonist = true;
      hero.rules = [{
        id: `ask_${hook}`, hook, filter: 'event.extraTurn && event.soloTurn && self.inExtraTurn',
        program: [
          { op: 'ask', chooser: 'self', kind: 'option', out: 'pick', prompt: `额外回合${hook === 'turn_start' ? '开场' : '结尾'}抉择`, aiPolicy: 'first',
            options: [{ id: 'alpha', label: '迅捷架势' }, { id: 'beta', label: '坚毅架势' }] },
          { op: 'let', name: 'picked', value: 'vars.pick', scope: 'owner' },
        ],
      }];
      hero.skills.push('again');
      s.skills.again = selfSkill('额外回合', 'attack', { op: 'grant_turn', target: 'self', timing: 'after_current', solo: true });
      const api = makeApi(s);
      assert.equal(api.playAction({ type: 'skill', skillId: 'again', x: hero.x, y: hero.y }).ok, true);
      assert.equal(api.playAction({ type: 'end' }).ok, true);
      if (hook === 'turn_end') assert.equal(api.playAction({ type: 'end' }).ok, true);
      assert.ok(api.getBattleState().vm.pendingAsk, `${hook} 应已挂起选择`);

      // 真实浏览器重载恢复挂起选择（开启默认动画速度 1 测试播报不重复）
      await loadSnapshot(api.exportBattleSnapshot(), { anim: '1' });
      const askUi = await run(`(() => ({
        askHidden: document.querySelector('#pending-ask').hidden,
        prompt: document.querySelector('#pending-ask-prompt')?.textContent ?? '',
        controlsHidden: document.querySelector('#turn-controls').hidden,
        extraActive: Boolean(document.querySelector('#turn-order [data-unit-id="${hero.id}"] [data-extra-badge="active"]')),
      }))()`);
      assert.equal(askUi.askHidden, false);
      assert.match(askUi.prompt, hook === 'turn_start' ? /开场抉择/ : /结尾抉择/);
      assert.equal(askUi.controlsHidden, true);
      assert.equal(askUi.extraActive, true);

      await clickDom('#pending-ask-choices button');
      await until(() => run('document.querySelector("#pending-ask").hidden && document.querySelector(".ft-app")?.dataset.busy !== "true"'), `${hook} 回答后恢复`);
      if (hook === 'turn_start') await clickDom('#end-turn');
      await until(() => run('document.querySelector(".ft-app")?.dataset.busy !== "true"'), '等待结束演出完成');

      const settled = await run(`(() => {
        const st = window.FatedTacticalGame.getBattleState();
        return {
          picked: st.units[${JSON.stringify(hero.id)}].vars?.picked,
          extraStarts: st.logs.filter(l => l.type === 'turn' && l.detail?.extraTurn === true).length,
          heroEnds: st.logs.filter(l => l.type === 'end' && l.actor === ${JSON.stringify(hero.id)}).length,
          currentId: st.units[st.vm?.activeExtraTurn?.unitId ?? st.order[st.turn]]?.id,
        };
      })()`);
      assert.equal(settled.picked, 'alpha');
      assert.equal(settled.extraStarts, 1, `${hook} 重载回答后额外回合开始日志只应出现一次`);
      assert.equal(settled.heroEnds, 2, `${hook} 重载回答后不应重复结束回合`);
      assert.equal(settled.currentId, s.order[1]);
    }

    // 4C：击杀最后一名敌人时直接胜利，不开启无效额外回合且停止所有 AI
    const fin = buildScenario('ruins');
    const hero = currentUnit(fin);
    const lastEnemy = fin.units.scout;
    updatePoolCurrent(fin, lastEnemy.pools.hp, 'set', 1);
    for (const u of Object.values(fin.units)) {
      if (u.team === 'red' && u.id !== lastEnemy.id) updatePoolCurrent(fin, u.pools.hp, 'set', 0);
    }
    hero.rules = [{ id: 'kill_extra', hook: 'on_kill', program: [{ op: 'grant_turn', target: 'self', timing: 'after_current', solo: true }] }];
    hero.skills.push('finisher');
    fin.skills.finisher = {
      name: '终结一击', ap: 1, slot: 'attack', target: 'enemy', range: 10, shape: 'single',
      rules: [{ id: 'fin', hook: 'active', program: [{ op: 'damage', target: 'target', damageType: 'true', amount: 50 }] }],
    };
    const finApi = makeApi(fin);
    await loadSnapshot(finApi.exportBattleSnapshot(), { autoAi: 'true' });

    await clickDom(cellSel(lastEnemy.x, lastEnemy.y));
    await clickDom('#action-toolbar [data-skill-id="finisher"]');
    await confirmIfOpen();

    const victory = await run(`(() => {
      const st = window.FatedTacticalGame.getBattleState();
      return {
        outcome: st.outcome,
        queueLen: st.vm?.extraTurnQueue?.length ?? 0,
        activeExtra: st.vm?.activeExtraTurn ?? null,
        status: document.querySelector('#battle-status')?.textContent ?? '',
        endDisabled: document.querySelector('#end-turn')?.disabled,
        aiDisabled: document.querySelector('#ai-step')?.disabled,
        logCount: st.logs.length,
      };
    })()`);
    assert.equal(victory.outcome, 'blue');
    assert.equal(victory.queueLen, 0);
    assert.equal(victory.activeExtra, null);
    assert.equal(victory.status, '战斗结束：我方胜利');
    assert.equal(victory.endDisabled, true);
    assert.equal(victory.aiDisabled, true);
    await pause(500);
    assert.equal(await run('window.FatedTacticalGame.getBattleState().logs.length'), victory.logCount, '胜利后应彻底停止 AI，日志不再增长');
  });

  assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors: [], consoleErrors: [] });
});

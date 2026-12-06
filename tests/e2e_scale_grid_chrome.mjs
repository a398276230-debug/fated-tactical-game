// @tier L3 | module: e2e_scale_grid_chrome
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('Chrome UI: dynamic rectangle, scale badge, stacked units, exact target picker', { timeout: 30000 }, async t => {
  const server = createServer(async (req, res) => {
    try {
      const path = resolve(root, `.${new URL(req.url, 'http://localhost').pathname === '/' ? '/index.html' : decodeURIComponent(new URL(req.url, 'http://localhost').pathname)}`);
      if (!path.startsWith(resolve(root) + sep)) { res.writeHead(403).end(); return; }
      const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' }[extname(path)];
      res.writeHead(200, { 'Content-Type': `${type ?? 'application/octet-stream'}; charset=utf-8` }).end(await readFile(path));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolveServer => server.listen(0, '127.0.0.1', resolveServer));
  const profile = await mkdtemp(join(tmpdir(), 'fated-scale-chrome-'));
  const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
  let socket;
  t.after(async () => { socket?.close(); child.kill(); server.close(); await pause(300); await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  let port;
  for (let i = 0; i < 100 && !port; i++) { try { port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch { await pause(50); } }
  assert.ok(port, 'Chrome CDP port');
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolveSocket, reject) => { socket.addEventListener('open', resolveSocket, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let serial = 0; const responses = new Map(), pageErrors = [], consoleErrors = [];
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const pending = responses.get(message.id); responses.delete(message.id);
      message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') pageErrors.push(message.params.exceptionDetails);
    else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') consoleErrors.push(message.params.args);
    else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') consoleErrors.push(message.params.entry.text);
  });
  const send = (method, params = {}) => new Promise((resolveCall, reject) => { const id = ++serial; responses.set(id, { resolve: resolveCall, reject }); socket.send(JSON.stringify({ id, method, params })); });
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  const run = async expression => { for (let i = 0; i < 100; i++) { const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text); if (result.result?.value !== undefined) return result.result.value; await pause(50); } throw new Error(`timeout: ${expression}`); };
  for (let i = 0; i < 100 && !(await run('document.readyState === "complete" && !!window.FatedTacticalGame')); i++) await pause(30);
  assert.ok(await run('!!window.FatedTacticalGame'), 'standalone UI loaded');
  await t.test('独立端开战门禁在点击后才允许 AI 执行首回合', async () => {
    assert.equal(await run('window.FatedTacticalGame.exportBattleSnapshot().started'), false);
    const initial = await run(`(() => {
      const game = window.FatedTacticalGame;
      const state = game.getBattleState();
      state.units[state.order[state.turn]].team = 'red';
      game.createBattle({ kind: 'custom_state', state }, { requireStart: true });
      const auto = document.querySelector('#auto-ai');
      auto.checked = true;
      auto.dispatchEvent(new Event('change'));
      return game.exportBattleSnapshot();
    })()`);
    assert.equal(await run('document.querySelector("#start-battle").disabled'), false);
    assert.equal(await run('document.querySelector("#battle-opening").hidden'), false);
    assert.equal(await run('document.querySelector("#ai-step").disabled'), true);
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 850 }, { width: 844, height: 390 }]) {
      await send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false });
      for (const theme of ['amethyst', 'night-gold', 'frost-silver']) {
        const visible = await run(`new Promise(resolve => {
          const banner = document.querySelector('#battle-opening');
          banner.closest('.fated-tactical-root').dataset.dlcTheme = ${JSON.stringify(theme)};
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const button = document.querySelector('#start-battle');
            const r = button.getBoundingClientRect(), b = banner.getBoundingClientRect();
            resolve(b.left >= 0 && b.right <= innerWidth && b.bottom <= innerHeight &&
              button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)));
          }));
        })`);
        assert.ok(visible, `${theme} ${viewport.width}×${viewport.height} 开战按钮应可点击`);
      }
    }
    await send('Emulation.clearDeviceMetricsOverride');
    await pause(450);
    assert.deepEqual(await run('window.FatedTacticalGame.exportBattleSnapshot()'), initial);
    await run('document.querySelector("#start-battle").click(); true');
    assert.equal(await run('document.querySelector("#battle-opening").hidden'), true);
    for (let i = 0; i < 50 && !(await run('window.FatedTacticalGame.exportBattleSnapshot().journal.length')); i++) await pause(30);
    assert.equal(await run('window.FatedTacticalGame.exportBattleSnapshot().journal[0]?.kind'), 'actions');
    await run(`const auto = document.querySelector('#auto-ai'); auto.checked = false; auto.dispatchEvent(new Event('change'));
      window.FatedTacticalGame.createBattle('ruins'); true`);
  });
  await run(`(() => {
    const game = window.FatedTacticalGame;
    const state = game.getBattleState();
    const floor = () => ({ kind: 'floor', z: 0 });
    state.grid = Array.from({ length: 12 }, () => Array.from({ length: 14 }, floor));
    state.scale = { cellM: 50, width: 14, height: 12, anchorTier: 5, explicit: true };
    const units = Object.values(state.units);
    const actor = state.units[state.order[state.turn]];
    actor.x = 2; actor.y = 2; actor.team = 'blue';
    const enemies = units.filter(unit => unit.id !== actor.id).slice(0, 2);
    enemies.forEach(unit => { unit.x = 3; unit.y = 2; unit.team = 'red'; });
    for (const unit of units.filter(unit => unit.id !== actor.id && !enemies.includes(unit))) { unit.x = 10; unit.y = 9; }
    const playAction = game.playAction.bind(game);
    game.playAction = command => { window.__scaleTargetCommand = command; return playAction(command); };
    game.createBattle({ kind: 'custom_state', state });
    return true;
  })()`);
  const waitFor = async expression => { for (let i = 0; i < 100; i++) { const value = await run(expression); if (value) return value; await pause(30); } throw new Error(`timeout: ${expression}`); };
  await waitFor('document.querySelectorAll("#board .tactical-cell").length === 168 && document.querySelector("#board .tactical-cell[data-x=\\"3\\"][data-y=\\"2\\"] .tactical-cell-units").dataset.stack === "2"');
  assert.equal(await run('document.querySelector("#round-badge").textContent'), '第 1 回合 · 14×12 · 1格=50m (700m×600m)');
  assert.equal(await run('document.querySelector("#board .tactical-cell[data-x=\\"3\\"][data-y=\\"2\\"] .tactical-cell-units").dataset.stack'), '2');
  assert.equal(await run('document.querySelectorAll("#board .tactical-cell[data-x=\\"3\\"][data-y=\\"2\\"] [data-unit-id]").length'), 2);
  await run('(() => { document.querySelector("#board .tactical-cell[data-x=\\"3\\"][data-y=\\"2\\"]").click(); return true; })()');
  await waitFor('!document.querySelector("#target-actions").hidden');
  assert.equal(await run('document.querySelectorAll("#target-unit-options [data-target-id]").length'), 2);
  const targetIds = await run('[...document.querySelectorAll("#target-unit-options [data-target-id]")].map(button => button.dataset.targetId)');
  const targetId = targetIds[1];
  await run(`(() => { document.querySelector('#target-unit-options [data-target-id="${targetId}"]').click(); return true; })()`);
  await run('(() => { document.querySelector("#action-toolbar [data-action=\\"attack\\"]")?.click(); return true; })()');
  await waitFor('!document.querySelector("#confirm-action").hidden');
  assert.equal(await run('document.querySelector("#target-unit-options [aria-pressed=\\"true\\"]")?.dataset.targetId'), targetId);
  assert.equal(await run('document.querySelector("#board .tactical-cell[data-x=\\"3\\"][data-y=\\"2\\"] [data-unit-id][aria-pressed=\\"true\\"]")?.dataset.unitId'), targetId);

  for (const [count, withInteractive] of [[2, false], [3, false], [4, false], [1, true], [2, true]]) {
    const layout = await run(`(() => {
      const game = window.FatedTacticalGame;
      const state = game.getBattleState();
      const actorId = state.order[state.turn];
      const others = Object.values(state.units).filter(unit => unit.id !== actorId);
      others.forEach((unit, index) => {
        if (index < ${count}) Object.assign(unit, { x: 3, y: 2 });
        else if (unit.x === 3 && unit.y === 2) Object.assign(unit, { x: 10, y: 9 });
      });
      if (${withInteractive}) Object.assign(Object.values(state.interactives)[0], { x: 3, y: 2 });
      game.createBattle({ kind: 'custom_state', state });
      const stack = document.querySelector('#board .tactical-cell[data-x="3"][data-y="2"] .tactical-cell-units');
      const rect = element => {
        const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
        return { left, top, right, bottom, width, height };
      };
      const cards = [...stack.children].map(rect);
      const hitCell = cards.every(card => document.elementFromPoint(card.left + card.width / 2, card.top + card.height / 2)?.closest('.tactical-cell') === stack.parentElement);
      return { box: rect(stack), cards, hitCell };
    })()`);
    const { box, cards } = layout;
    assert.equal(cards.length, count + Number(withInteractive));
    assert.ok(layout.hitCell, 'clicking a shared card still activates its cell');
    for (const card of cards) {
      assert.ok(card.width > 0 && card.height > 0 && card.left >= box.left - 1 && card.top >= box.top - 1
        && card.right <= box.right + 1 && card.bottom <= box.bottom + 1, `stack ${count} exceeds its cell: ${JSON.stringify(layout)}`);
    }
    for (const [i, card] of cards.entries()) {
      for (const other of cards.slice(i + 1)) {
        assert.ok(card.right <= other.left + 1 || card.bottom <= other.top + 1, `stack ${count} cards overlap`);
      }
    }
    assert.ok(Math.abs(cards[0].left - box.left) < 1 && Math.abs(cards[1].right - box.right) < 1);
    assert.ok(Math.abs(cards.at(-1).bottom - box.bottom) < 1);
    if (cards.length === 3) assert.ok(Math.abs(cards[2].width - box.width) < 1);
  }

  // Co-located actor + enemy in the SAME cell:
  // 1) clicking the cell edge defaults to the enemy so melee attack appears immediately;
  // 2) clicking actor's sub-card directly or clicking actor in #target-unit-options switches to self menu (brace/end);
  // 3) switching back to enemy restores attack/disengage without needing pixel-perfect aim.
  await run(`(() => {
    const game = window.FatedTacticalGame;
    const state = game.getBattleState();
    document.querySelector('#auto-ai').checked = false;
    state.turn = 0;
    const actorId = state.order[0];
    const actor = state.units[actorId];
    actor.x = 2; actor.y = 2; actor.team = 'blue';
    const [enemy, ...rest] = Object.values(state.units).filter(u => u.id !== actor.id);
    enemy.x = 2; enemy.y = 2; enemy.team = 'red';
    for (const u of rest) { u.x = 10; u.y = 9; }
    for (const item of Object.values(state.interactives)) { item.x = 11; item.y = 9; }
    window.__colocatedIds = { actorId: actor.id, enemyId: enemy.id };
    game.createBattle({ kind: 'custom_state', state });
    return true;
  })()`);
  const { actorId: coActorId, enemyId: coEnemyId } = await run('window.__colocatedIds');
  const sharedStack = await run(`(() => {
    const stack = document.querySelector('#board .tactical-cell[data-x="2"][data-y="2"] .tactical-cell-units');
    const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height }; };
    return { cell: r(stack.parentElement), box: r(stack), cards: [...stack.children].map(r) };
  })()`);
  assert.equal(sharedStack.cards.length, 2, 'two unit tokens in the same cell');
  for (const card of sharedStack.cards) {
    assert.ok(card.left >= sharedStack.cell.left - 1 && card.right <= sharedStack.cell.right + 1
      && card.top >= sharedStack.cell.top - 1 && card.bottom <= sharedStack.cell.bottom + 1,
      `two unit tokens must shrink inside the cell without overflowing: ${JSON.stringify(sharedStack)}`);
  }
  assert.ok(sharedStack.cards[0].right <= sharedStack.cards[1].left + 1, 'two unit tokens sit side-by-side without overlapping');

  // Click cell container directly -> defaults to enemy, attack option is immediately visible!
  await run('document.querySelector("#board .tactical-cell[data-x=\\"2\\"][data-y=\\"2\\"]").click(); true');
  await waitFor('!document.querySelector("#target-actions").hidden');
  assert.equal(await run('document.querySelector("#target-unit-options [aria-pressed=\\"true\\"]")?.dataset.targetId'), coEnemyId);
  assert.ok(await run('!!document.querySelector("#action-toolbar [data-action=\\"attack\\"]")'), 'attack is shown immediately on shared enemy cell');

  // Switch to self via #target-unit-options -> rebuilds toolbar with self actions (brace / end)
  await run(`document.querySelector('#target-unit-options [data-target-id="${coActorId}"]').click(); true`);
  assert.equal(await run('document.querySelector("#target-unit-options [aria-pressed=\\"true\\"]")?.dataset.targetId'), coActorId);
  assert.ok(await run('!!document.querySelector("#action-toolbar [data-action=\\"brace\\"]")'), 'switching to self rebuilds self actions');
  assert.equal(await run('document.querySelector("#action-toolbar [data-action=\\"attack\\"]")'), null);

  // Direct click on enemy sub-card on the board -> selects enemy directly and shows attack again
  await run(`document.querySelector('#board .tactical-cell[data-x="2"][data-y="2"] [data-unit-id="${coEnemyId}"]').click(); true`);
  assert.equal(await run('document.querySelector("#target-unit-options [aria-pressed=\\"true\\"]")?.dataset.targetId'), coEnemyId);
  assert.ok(await run('!!document.querySelector("#action-toolbar [data-action=\\"attack\\"]")'), 'clicking enemy sub-card directly shows attack');

  const openMovementMenu = anchorTier => run(`(() => {
    const game = window.FatedTacticalGame;
    const state = game.getBattleState();
    Object.assign(state.scale, { anchorTier: ${anchorTier}, cellM: ${anchorTier === 5 ? 50 : 15} });
    const actor = state.units[state.order[state.turn]];
    actor.moveM = state.scale.cellM * 0.3;
    actor.moveCarryPermille = 0;
    game.createBattle({ kind: 'custom_state', state });
    document.querySelector('#board .tactical-cell[data-x="2"][data-y="2"]').click();
    return true;
  })()`);
  await openMovementMenu(5);
  const suppressedCard = await run('document.querySelector("#actor-card").textContent');
  assert.match(suppressedCard, /尺度压制（限同格）/);
  assert.doesNotMatch(suppressedCard, /蓄步 0%/);
  assert.equal(await run('document.querySelectorAll("#action-toolbar [data-action=move], #action-toolbar [data-action=sprint]").length'), 0);
  await openMovementMenu(4);
  assert.match(await run('document.querySelector("#actor-card").textContent'), /蓄步 0%/);
  assert.match(await run('document.querySelector("#action-toolbar [data-action=move]")?.textContent ?? ""'), /蓄步推进/);
  assert.match(await run('document.querySelector("#action-toolbar [data-action=sprint]")?.textContent ?? ""'), /疾跑推进/);
  await run('document.querySelector("#action-toolbar [data-action=move]").click(); true');
  await waitFor('document.querySelector("#actor-card").textContent.includes("蓄步 30%")');
  await waitFor('document.querySelector("#caption").textContent.includes("约 30%")');
  const banked = await run(`(() => {
    const state = window.FatedTacticalGame.getBattleState();
    const actor = state.units[state.order[state.turn]];
    return [actor.x, actor.y, actor.moveCarryPermille, actor.used.action, actor.moveBanked];
  })()`);
  assert.deepEqual(banked, [2, 2, 300, 0, true]);
  await run('document.querySelector(\'#board .tactical-cell[data-x="2"][data-y="2"]\').click(); true');
  assert.equal(await run('!!document.querySelector("#action-toolbar [data-action=move]")'), false);
  const report = await run('window.FatedTacticalGame.exportBattleReportText()');
  assert.match(report, /约 30%/);
  assert.doesNotMatch(report, /\d+(?:\.\d+)?\s*m\b|移动 0 格/);

  await run(`(() => {
    const game = window.FatedTacticalGame;
    const state = game.exportBattleSnapshot().origin;
    game.createBattle({ kind: 'custom_state', state });
    document.querySelector('#board .tactical-cell[data-x="2"][data-y="2"]').click();
    document.querySelector('#action-toolbar [data-action=sprint]').click();
    return true;
  })()`);
  await waitFor('Object.values(window.FatedTacticalGame.getBattleState().units).some(unit => unit.moveCarryPermille === 600)');
  assert.match(await run('window.FatedTacticalGame.exportBattleReportText()'), /疾跑推进.*约 60%/);

  await t.test('现代胶囊开关与 390×844 竖屏大瘦身（棋盘占比 >= 60%、零中盘遮挡、折叠抽屉）', async () => {
    await send('Emulation.clearDeviceMetricsOverride');
    for (const theme of ['amethyst', 'night-gold', 'frost-silver']) {
      const pillInfo = await run(`(() => {
        const root = document.querySelector('.fated-tactical-root');
        root.dataset.dlcTheme = ${JSON.stringify(theme)};
        const auto = document.querySelector('#auto-ai');
        const llm = document.querySelector('#llm-enemy-ai');
        const speed = document.querySelector('#ai-speed');
        const autoLabel = auto.closest('.ft-switch');
        const pill = autoLabel.querySelector('.ft-switch-pill');
        auto.checked = true; auto.dispatchEvent(new Event('change'));
        const checkedRadius = getComputedStyle(autoLabel).borderRadius;
        const checkedThumb = getComputedStyle(pill, '::after').transform;
        auto.checked = false; auto.dispatchEvent(new Event('change'));
        const uncheckedThumb = getComputedStyle(pill, '::after').transform;
        const mirrorAuto = document.querySelector('[data-mirror-for="auto-ai"]');
        return {
          hasPill: Boolean(pill && llm.closest('.ft-switch')?.querySelector('.ft-switch-pill')),
          checkedRadius,
          thumbMoved: checkedThumb !== uncheckedThumb && checkedThumb !== 'none',
          mirrorSynced: mirrorAuto?.checked === false,
          speedRadius: getComputedStyle(speed.closest('.ft-mini-select')).borderRadius,
        };
      })()`);
      assert.equal(pillInfo.hasPill, true, `${theme} 胶囊开关包含 .ft-switch-pill`);
      assert.equal(pillInfo.checkedRadius, '999px', `${theme} 胶囊外框圆角`);
      assert.equal(pillInfo.thumbMoved, true, `${theme} 胶囊圆点滑动位移`);
      assert.equal(pillInfo.mirrorSynced, true, `${theme} 镜像开关同步`);
      assert.equal(pillInfo.speedRadius, '999px', `${theme} 间隔选择器胶囊对齐`);
    }

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const portrait = await run(`new Promise(resolve => {
      const game = window.FatedTacticalGame;
      const state = game.getBattleState();
      const actor = state.units[state.order[state.turn]];
      actor.ap = 1;
      game.createBattle({ kind: 'custom_state', state }, { requireStart: true });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const hud = document.querySelector('.ft-hud-top').getBoundingClientRect();
        const dock = document.querySelector('.ft-dock').getBoundingClientRect();
        const title = document.querySelector('#battle-title').getBoundingClientRect();
        const actorCard = document.querySelector('#actor-card').getBoundingClientRect();
        const opening = document.querySelector('#battle-opening').getBoundingClientRect();
        const centerCell = document.querySelector('#board .tactical-cell[data-x="5"][data-y="5"]')?.getBoundingClientRect()
          ?? document.querySelector('#board .tactical-cell[data-x="4"][data-y="4"]').getBoundingClientRect();
        const extra = document.querySelector('#turn-extra-controls');
        const extraHiddenDefault = getComputedStyle(extra).display === 'none';
        document.querySelector('#turn-more-toggle').click();
        const extraOpenAfterClick = getComputedStyle(extra).display === 'flex';
        document.querySelector('#turn-more-toggle').click();
        const usedCrystalOpacity = Number(getComputedStyle(document.querySelector('.ap-crystal.is-used')).opacity);
        const stageHeight = dock.top - hud.bottom;
        const overlapsCenter = !(opening.right < centerCell.left || opening.left > centerCell.right || opening.bottom < centerCell.top || opening.top > centerCell.bottom);
        resolve({
          hudHeight: Math.round(hud.height),
          dockHeight: Math.round(dock.height),
          titleHeight: Math.round(title.height),
          actorCardHeight: Math.round(actorCard.height),
          stageRatio: Number((stageHeight / innerHeight).toFixed(3)),
          extraHiddenDefault,
          extraOpenAfterClick,
          usedCrystalOpacity,
          overlapsCenter,
        });
      }));
    })`);
    assert.ok(portrait.titleHeight <= 24, `竖屏标题单行不竖排：${JSON.stringify(portrait)}`);
    assert.ok(portrait.actorCardHeight <= 84, `竖屏角色卡紧凑双列迷你条：${JSON.stringify(portrait)}`);
    assert.ok(portrait.stageRatio >= 0.6, `竖屏棋盘可视舞台占比 >= 60%（实测 ${(portrait.stageRatio * 100).toFixed(1)}%）：${JSON.stringify(portrait)}`);
    assert.equal(portrait.extraHiddenDefault, true, '竖屏默认折叠低频 AI 控件');
    assert.equal(portrait.extraOpenAfterClick, true, '点击 AI/回合 一键展开低频控件');
    assert.equal(portrait.overlapsCenter, false, '等待开战细横条不遮挡棋盘中心格');
    assert.ok(portrait.usedCrystalOpacity < 0.6, `已用行动力水晶高对比区分：opacity=${portrait.usedCrystalOpacity}`);
    await send('Emulation.clearDeviceMetricsOverride');
  });

  assert.deepEqual({ pageErrors, consoleErrors }, { pageErrors: [], consoleErrors: [] });
  t.diagnostic('0 pageerror / 0 console.error');
});

const roleLabels = { user: '玩家', assistant: '辅助 AI', system: '系统', tool: '工具' };
const statusLabels = { ok: '完成', error: '失败', aborted: '已中止' };
const formatTime = ts => new Date(ts).toLocaleString();

const listMarker = /^ {0,3}(?:([-+*])|(\d{1,9})[.)])[ \t]+(.*)$/;
const headingMarker = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const quoteMarker = /^ {0,3}>[ \t]?/;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})/;
const ruleMarker = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

// Stream a Markdown subset through text nodes, including literal raw HTML.
function appendInline(target, text, make, depth = 0, allowLinks = true) {
  if (depth >= 4) { target.append(text); return; }
  const tokens = /\\([\\`*_[\]~])|(?<!`)(`+)(?!`)([^\n]+?)\2(?!`)|(?<!!)(\[([^\]\n]+)\]\(([^\s()]+)\))|(\*\*|__|~~|\*|(?<!\w)_)(?=\S)(.+?)(?<=\S)\7/g;
  let end = 0;
  for (const token of text.matchAll(tokens)) {
    const [literal, escaped, backticks, code, link, label, destination, marker, formatted] = token;
    if (token.index > end) target.append(text.slice(end, token.index));
    end = token.index + literal.length;
    if (escaped) { target.append(escaped); continue; }
    if (backticks) { target.append(make('code', {}, code)); continue; }
    if (link) {
      if (!allowLinks || !/^https?:\/\//i.test(destination)) { target.append(literal); continue; }
      let url;
      try { url = new URL(destination); }
      catch { target.append(literal); continue; }
      const anchor = make('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer' });
      appendInline(anchor, label, make, depth + 1, false);
      target.append(anchor);
      continue;
    }
    const tag = marker === '~~' ? 'del' : marker.length === 2 ? 'strong' : 'em';
    const node = make(tag);
    appendInline(node, formatted, make, depth + 1, allowLinks);
    target.append(node);
  }
  if (end < text.length) target.append(text.slice(end));
}

function renderMarkdown(target, content, make) {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const startsBlock = line => !line.trim() || [fenceMarker, headingMarker, ruleMarker, quoteMarker, listMarker].some(marker => marker.test(line));
  for (let i = 0; i < lines.length;) {
    const line = lines[i++];
    if (!line.trim()) continue;
    const fence = line.match(fenceMarker)?.[1];
    const heading = line.match(headingMarker);
    const item = line.match(listMarker);
    if (fence) {
      const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
      const start = i;
      while (i < lines.length && !closing.test(lines[i])) i++;
      const pre = make('pre');
      pre.append(make('code', {}, lines.slice(start, i).join('\n')));
      target.append(pre);
      if (i < lines.length) i++;
    } else if (heading) {
      const node = make(`h${heading[1].length}`);
      appendInline(node, heading[2].replace(/[ \t]+#+[ \t]*$/, '').trimEnd(), make);
      target.append(node);
    } else if (ruleMarker.test(line)) {
      target.append(make('hr'));
    } else if (quoteMarker.test(line)) {
      const quote = [line.replace(quoteMarker, '')];
      while (i < lines.length && quoteMarker.test(lines[i])) quote.push(lines[i++].replace(quoteMarker, ''));
      const node = make('blockquote');
      appendInline(node, quote.join('\n'), make);
      target.append(node);
    } else if (item) {
      const ordered = item[2] != null;
      const list = ordered ? make('ol', { start: item[2] }) : make('ul');
      for (let entry = item; entry;) {
        const node = make('li');
        appendInline(node, entry[3], make);
        list.append(node);
        entry = lines[i]?.match(listMarker);
        if (!entry || (entry[2] != null) !== ordered || ruleMarker.test(lines[i])) break;
        i++;
      }
      target.append(list);
    } else {
      const paragraph = [line];
      while (i < lines.length && !startsBlock(lines[i])) paragraph.push(lines[i++]);
      const node = make('p');
      appendInline(node, paragraph.join('\n'), make);
      target.append(node);
    }
  }
}

const AI_STYLE_ID = 'fated-ai-page-style';
const pageStyles = `
.fated-drawer-page[data-page="ai"].active {
  display:flex; flex-direction:column; gap:8px; flex:1; min-height:0; overflow:hidden; padding:12px 16px 14px;
}
[data-page="ai"] > :not(.fated-ai-log) { flex:none; }
[data-page="ai"] > :is(h3, .fated-actions, .fated-ai-info, .fated-chat) { margin:0; }
[data-page="ai"] > .fated-actions > select { flex:1 1 8em; min-width:0; }
[data-page="ai"] > .fated-ai-info:empty, [data-page="ai"] .fated-ai-msg-feedback:empty,
[data-page="ai"] .fated-ai-message header span:empty { display:none; }
[data-page="ai"] > .fated-ai-log {
  flex:1 1 0; min-height:0; max-height:none; gap:8px; padding:10px;
  overflow:auto; overscroll-behavior:contain; overflow-anchor:none;
  scrollbar-width:thin; scrollbar-color:var(--scrollbar) transparent;
}
[data-page="ai"] .fated-ai-empty {
  margin:auto; max-width:340px; padding:18px 16px; text-align:center;
  border:1px dashed var(--line-mid); border-radius:12px; background:rgb(255 255 255 / .025);
  color:var(--text-muted); font-size:.84em; line-height:1.6;
}
[data-page="ai"] .fated-ai-empty strong { display:block; margin-bottom:4px; color:var(--gold); font-size:1.05em; }
[data-fated-tavern-overlay] [data-page="ai"] > .fated-chat textarea {
  box-sizing:border-box; flex:1 1 11em; min-width:0; max-height:6em; resize:none;
}
[data-page="ai"] > .fated-chat { padding:10px; border:1px solid var(--line-mid); border-radius:12px; background:var(--card-bg, var(--panel-bg)); box-shadow:inset 0 1px 0 rgb(var(--sheen-rgb) / .06); }
[data-page="ai"] > .fated-chat [role="status"]:empty { display:none; }
[data-page="ai"] .fated-ai-message { max-width:100%; min-width:0; padding:8px 11px; }
[data-page="ai"] .fated-ai-message[data-role="user"] { max-width:92%; }
[data-page="ai"] .fated-ai-message header {
  justify-content:flex-start; align-items:baseline; flex-wrap:wrap; gap:2px 8px; margin:0 0 4px;
}
[data-page="ai"] .fated-ai-message header time { margin-inline-start:auto; font-variant-numeric:tabular-nums; }
[data-page="ai"] .fated-ai-message header span { color:var(--text-muted); }
[data-page="ai"] .fated-ai-message[data-status="error"] header span { color:var(--red-text); }
[data-page="ai"] .fated-ai-msg-actions { gap:4px; margin-top:6px; }
[data-fated-tavern-overlay] [data-page="ai"] .fated-ai-msg-actions button:not([data-sandbox-mount] *) {
  min-height:26px; padding-block:2px; padding-inline:8px; font-size:.8em;
}
@media (pointer:coarse) {
  [data-fated-tavern-overlay] [data-page="ai"] .fated-ai-msg-actions button:not([data-sandbox-mount] *) { min-height:36px; }
}
[data-page="ai"] .fated-ai-msg-feedback { margin-top:4px; font-size:.8em; }
[data-page="ai"] .fated-ai-patch-report {
  display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:8px; margin-top:6px; font-size:.8em;
}
[data-page="ai"] .fated-ai-patch-report[hidden] { display:none; }
@media (max-width:520px) {
  [data-page="ai"] .fated-ai-patch-report { grid-template-columns:1fr; }
}
[data-page="ai"] .fated-ai-patch-col {
  padding:7px 9px; border:1px solid var(--line-mid); border-radius:8px; background:rgb(0 0 0 / .22);
}
[data-page="ai"] .fated-ai-patch-col[data-patch-col="applied"] { border-color:rgba(82, 184, 117, .45); }
[data-page="ai"] .fated-ai-patch-col[data-patch-col="undone"] { border-color:var(--line-mid); opacity:.88; }
[data-page="ai"] .fated-ai-patch-col[data-patch-col="rejected"] { border-color:var(--red-line); }
[data-page="ai"] .fated-ai-patch-head { display:block; margin-bottom:4px; font-weight:700; color:var(--gold); }
[data-page="ai"] .fated-ai-patch-col[data-patch-col="applied"] .fated-ai-patch-head { color:var(--ci-success, #7fd49a); }
[data-page="ai"] .fated-ai-patch-col[data-patch-col="rejected"] .fated-ai-patch-head { color:var(--red-text); }
[data-page="ai"] .fated-ai-patch-list { margin:0; padding-inline-start:16px; display:grid; gap:3px; }
[data-page="ai"] .fated-ai-patch-item { color:var(--text-soft); overflow-wrap:anywhere; line-height:1.45; }
[data-page="ai"] .fated-ai-patch-path { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; color:var(--accent-label); }
[data-page="ai"] .fated-ai-body :is(h1,h2,h3,h4,h5,h6) { margin:6px 0 3px; color:var(--gold); font-size:1em; }
[data-page="ai"] .fated-ai-body :is(h1,h2) { font-size:1.1em; }
[data-page="ai"] .fated-ai-body :is(ul,ol) { margin:4px 0; padding-inline-start:1.6em; }
[data-page="ai"] .fated-ai-body ul { list-style:disc outside; }
[data-page="ai"] .fated-ai-body ol { list-style:decimal outside; }
[data-page="ai"] .fated-ai-body blockquote {
  margin:4px 0; padding-inline-start:8px; border-inline-start:2px solid var(--line); color:var(--text-soft);
}
[data-page="ai"] .fated-ai-body hr { margin:6px 0; border:0; border-top:1px solid var(--line); }
[data-page="ai"] .fated-ai-body a { color:var(--accent-label); text-decoration:underline; }
[data-page="ai"] .fated-ai-body :not(pre) > code { padding:1px 4px; border-radius:4px; background:var(--row-bg); }
[data-page="ai"] .fated-ai-body pre { white-space:pre-wrap; overflow-wrap:anywhere; overflow:visible; }
[data-page="ai"] .fated-ai-body > :first-child { margin-block-start:0; }
[data-page="ai"] .fated-ai-body > :last-child { margin-block-end:0; }
`;

function ensureAiStyle(doc) {
  if (!doc || typeof doc.createElement !== 'function') return;
  let node = doc.getElementById?.(AI_STYLE_ID) ?? doc.querySelector?.(`#${AI_STYLE_ID}`);
  if (!node) {
    node = doc.createElement('style');
    node.id = AI_STYLE_ID;
    (doc.head || doc.documentElement)?.append?.(node);
  }
  if (node.textContent !== pageStyles) node.textContent = pageStyles;
}

export function mountAiPage(page, { make, on, sessions, send, stop, reroll, editMessage, applyJson, undoJson, copyText, rawSummary, extractJson = () => [] }) {
  ensureAiStyle(page.ownerDocument);
  const button = (label, attrs = {}) => make('button', { type: 'button', ...attrs }, label);
  const toolbar = make('div', { class: 'fated-actions' });
  const select = make('select', { 'aria-label': '切换会话' });
  const create = button('新建'), rename = button('重命名'), remove = button('删除', { 'data-tone': 'danger' }), clear = button('清空当前会话', { 'data-tone': 'danger' });
  toolbar.append(select, create, rename, remove, clear);
  const edit = make('form', { class: 'fated-actions', hidden: '' });
  const title = make('input', { 'aria-label': '会话名称', maxlength: '80', required: '' });
  const cancel = button('取消');
  edit.append(title, make('button', { type: 'submit', 'data-tone': 'primary' }, '保存名称'), cancel);
  const info = make('p', { class: 'fated-ai-info' });
  const log = make('div', { class: 'fated-ai-log', role: 'log', 'aria-label': '消息流', tabindex: '0' });
  const composer = make('form', { class: 'fated-chat' });
  const sourceHint = make('small', { class: 'fated-ai-info' });
  const input = make('textarea', { rows: '2', 'aria-label': '输入消息', placeholder: '输入消息 · Shift+Enter 换行' });
  const submit = make('button', { type: 'submit', 'data-tone': 'primary' }, '发送');
  const abort = button('停止', { 'data-tone': 'danger' });
  const status = make('span', { role: 'status' });
  composer.append(input, submit, abort, status);
  page.append(toolbar, edit, info, sourceHint, log, composer);

  let shownId, busy = false, pinned = true;
  const rows = new Map(), drafts = new Map();
  function scrollToEnd() { if (pinned && log.clientHeight) log.scrollTop = log.scrollHeight; }

  function buildRepairPrompt(rejected) {
    const items = (rejected ?? []).map(({ key, indexes, ops, path, reason }) => ({
      ...(key ? { key } : {}),
      ...(Array.isArray(indexes) ? { indexes } : {}),
      path: path || key || '',
      reason: reason || '校验未通过',
      ops: Array.isArray(ops) ? ops : [],
    }));
    const json = JSON.stringify(items, null, 2);
    return `请仅针对以下未通过校验的补丁项（共 ${items.length} 项）修正并输出新的 JSON 补丁，不要重复已应用的修改：\n\`\`\`json\n${json}\n\`\`\``;
  }

  function renderPatchReport(reportBox, patchReport, make) {
    reportBox.replaceChildren();
    if (!patchReport || typeof patchReport !== 'object') {
      reportBox.hidden = true;
      delete reportBox.dataset.reportState;
      return;
    }
    const acceptedLive = Array.isArray(patchReport.acceptedLive) ? patchReport.acceptedLive : [];
    const acceptedOpening = Array.isArray(patchReport.acceptedOpening) ? patchReport.acceptedOpening : [];
    const liveOnly = Array.isArray(patchReport.liveOnly) ? patchReport.liveOnly : [];
    const rejected = Array.isArray(patchReport.rejected) ? patchReport.rejected : [];
    const undone = Boolean(patchReport.undone);
    const n = acceptedLive.length, p = acceptedOpening.length, m = liveOnly.length, k = rejected.length;
    if (!n && !k) {
      reportBox.hidden = true;
      delete reportBox.dataset.reportState;
      return;
    }
    reportBox.hidden = false;
    reportBox.dataset.reportState = undone ? 'undone' : n && k ? 'partial' : n ? 'accepted' : 'rejected';
    const openingSet = new Set(acceptedOpening);
    const liveOnlyMap = new Map(liveOnly.map(entry => [entry.key, entry.reason]));

    if (n > 0) {
      const col = make('div', { class: 'fated-ai-patch-col', 'data-patch-col': undone ? 'undone' : 'applied' });
      const headText = undone
        ? `已撤回 ${n} 项（原含重开保留 ${p} / 仅本局 ${m}）`
        : `当前已应用 ${n} 项（重开保留 ${p} / 仅本局 ${m}）`;
      col.append(make('strong', { class: 'fated-ai-patch-head' }, headText));
      const list = make('ul', { class: 'fated-ai-patch-list' });
      for (const item of acceptedLive) {
        const li = make('li', { class: 'fated-ai-patch-item' });
        const pathLabel = (Array.isArray(item.paths) && item.paths.length ? [...new Set(item.paths)].join('、') : item.key) || '/';
        li.append(make('span', { class: 'fated-ai-patch-path' }, pathLabel));
        const tagText = undone ? ' · 已撤回'
          : liveOnlyMap.has(item.key) ? ` · 仅本局（${liveOnlyMap.get(item.key)}）`
          : openingSet.has(item.key) ? ' · 重开保留' : '';
        if (tagText) li.append(tagText);
        list.append(li);
      }
      col.append(list);
      reportBox.append(col);
    }

    if (k > 0) {
      const col = make('div', { class: 'fated-ai-patch-col', 'data-patch-col': 'rejected' });
      col.append(make('strong', { class: 'fated-ai-patch-head' }, `未通过 ${k} 项`));
      const list = make('ul', { class: 'fated-ai-patch-list' });
      for (const item of rejected) {
        const li = make('li', { class: 'fated-ai-patch-item' });
        const pathLabel = item.path || item.key || '(根路径)';
        li.append(make('span', { class: 'fated-ai-patch-path' }, pathLabel), `：${item.reason || '校验未通过'}`);
        list.append(li);
      }
      col.append(list);
      reportBox.append(col);
    }
  }

  function updateMessage(message) {
    let row = rows.get(message);
    if (!row) {
      const bubble = make('article', { class: 'fated-ai-message', 'data-role': message.role });
      const heading = make('header');
      const date = new Date(message.ts);
      const time = make('time', { datetime: date.toISOString(), title: formatTime(message.ts) }, date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      const badge = make('span');
      heading.append(make('strong', {}, roleLabels[message.role] ?? message.role), badge, time);
      const body = make('div', { class: 'fated-ai-body' });
      const actions = make('div', { class: 'fated-ai-msg-actions' });
      const reportBox = make('div', { class: 'fated-ai-patch-report', role: 'status', hidden: '' });
      const feedback = make('div', { class: 'fated-ai-msg-feedback' });
      const rerollButton = make('button', { type: 'button', class: 'fated-ai-icon-btn', 'data-ai-reroll': '', title: '重新生成此回复', 'aria-label': '重新生成此回复' }, '↻');
      const applyButton = make('button', { type: 'button', 'data-ai-apply': '' }, '应用');
      const undoButton = make('button', { type: 'button', 'data-ai-undo': '' }, '撤销应用');
      const repairButton = make('button', { type: 'button', 'data-ai-repair': '', hidden: '' }, '补修未通过项');
      const copyButton = make('button', { type: 'button', 'data-ai-copy': '' }, '复制');
      const editButton = make('button', { type: 'button', 'data-ai-edit': '' }, '编辑');
      const previous = make('button', { type: 'button', 'aria-label': '上一个回复版本' }, '‹');
      const next = make('button', { type: 'button', 'aria-label': '下一个回复版本' }, '›');
      const counter = make('span', { 'data-ai-versions': '' });
      const editor = make('form', { class: 'fated-ai-editor', hidden: '' });
      const text = make('textarea', { rows: '4', 'aria-label': '编辑上一条提问', required: '' });
      const saveEdit = make('button', { type: 'submit' }, '保存并重新生成');
      const cancelEdit = button('取消');
      editor.append(text, saveEdit, cancelEdit);
      actions.append(editButton, rerollButton, applyButton, undoButton, repairButton, copyButton, previous, counter, next);
      feedback.setAttribute('role', 'status');
      bubble.append(heading, body, editor, actions, reportBox, feedback);
      const report = (value, tone) => { feedback.textContent = value; feedback.dataset.tone = tone; };
      on(rerollButton, 'click', () => { if (message.role === 'assistant') reroll?.(message); });
      on(applyButton, 'click', () => { if (message.role === 'assistant') applyJson?.(message, extractJson(message.content).at(-1)); });
      on(undoButton, 'click', () => { if (message.role === 'assistant') undoJson?.(message); });
      on(repairButton, 'click', () => {
        if (message.role !== 'assistant') return;
        const rejected = message.patchReport?.rejected;
        if (!Array.isArray(rejected) || !rejected.length) return;
        const snippet = buildRepairPrompt(rejected);
        const activeSessionId = sessions.active().id;
        shownId = activeSessionId;
        const existing = input.value.trim();
        if (!existing) {
          input.value = snippet;
        } else if (!existing.includes(snippet)) {
          input.value = `${input.value.replace(/\s+$/, '')}\n\n${snippet}`;
        }
        drafts.set(activeSessionId, input.value);
        input.focus();
        if (typeof input.setSelectionRange === 'function') {
          input.setSelectionRange(input.value.length, input.value.length);
        }
        refresh();
      });
      on(copyButton, 'click', async () => {
        try { await copyText(message.content); report('已复制回复', 'ok'); }
        catch { report('无法写入剪贴板，可选中回复正文手动复制', 'error'); }
      });
      function switchVersion(offset) {
        sessions.selectVersion(shownId, message, message.versionIndex + offset);
        render();
        rows.get(sessions.active().messages[messageIndex])?.[offset < 0 ? 'previous' : 'next'].focus();
      }
      const messageIndex = sessions.active().messages.indexOf(message);
      on(previous, 'click', () => switchVersion(-1));
      on(next, 'click', () => switchVersion(1));
      on(editButton, 'click', () => {
        editor.hidden = false;
        body.hidden = true;
        refresh();
        text.value = message.content;
        text.focus();
        text.setSelectionRange(text.value.length, text.value.length);
      });
      on(cancelEdit, 'click', () => {
        editor.hidden = true;
        body.hidden = false;
        report('', '');
        refresh();
        editButton.focus();
      });
      on(editor, 'submit', event => {
        event.preventDefault();
        if (busy || !text.value.trim()) return;
        try { editMessage?.(message, text.value); }
        catch (error) { report(error.message, 'error'); }
      });
      log.append(bubble);
      row = { bubble, badge, body, actions, reportBox, feedback, editor, saveEdit, editButton, rerollButton, applyButton, undoButton, repairButton, copyButton, previous, counter, next };
      rows.set(message, row);
    }
    row.bubble.dataset.status = message.status ?? '';
    row.badge.textContent = statusLabels[message.status] ?? '';
    const assistant = message.role === 'assistant';
    const content = assistant ? message.content : [message.toolName, message.content, message.toolResult == null ? '' :
      typeof message.toolResult === 'string' ? message.toolResult : JSON.stringify(message.toolResult, null, 2)].filter(Boolean).join('\n');
    if (row.content !== content) {
      row.content = content;
      row.body.replaceChildren();
      if (assistant) renderMarkdown(row.body, content, make);
      else row.body.textContent = content;
    }
    const versionCount = message.versions?.length ?? 1;
    const pr = assistant && message.patchReport && typeof message.patchReport === 'object' ? message.patchReport : null;
    const appliedCount = Array.isArray(pr?.acceptedLive) ? pr.acceptedLive.length : 0;
    const rejectedCount = Array.isArray(pr?.rejected) ? pr.rejected.length : 0;
    const partialGuard = Boolean(pr && appliedCount > 0 && !pr.undone);
    row.rerollButton.hidden = !assistant;
    row.applyButton.hidden = !assistant || !!message.undoReceipt || partialGuard || message.status !== 'ok' || !extractJson(message.content).length;
    row.undoButton.hidden = !assistant || !message.undoReceipt;
    row.undoButton.textContent = pr && appliedCount > 0 ? `撤回已应用（${appliedCount} 项）` : '撤销应用';
    row.repairButton.hidden = !assistant || !pr || rejectedCount === 0;
    if (pr && rejectedCount > 0) row.repairButton.textContent = `补修未通过项（${rejectedCount} 项）`;
    row.copyButton.hidden = !assistant || !message.content.trim();
    row.previous.hidden = row.next.hidden = row.counter.hidden = versionCount < 2;
    row.counter.textContent = `${(message.versionIndex ?? 0) + 1} / ${versionCount}`;
    renderPatchReport(row.reportBox, pr, make);
    row.feedback.dataset.tone = message.applyError ? 'error' : 'ok';
    row.feedback.textContent = message.applyError ?? message.applyNotice ?? '';
  }

  function render() {
    const session = sessions.active();
    select.replaceChildren(...sessions.data.sessions.map(s => make('option', { value: s.id }, s.title)));
    select.value = session.id;
    const scrollTop = shownId === session.id && !pinned ? log.scrollTop : null;
    if (shownId !== session.id) {
      shownId = session.id;
      edit.hidden = true;
      input.value = drafts.get(shownId) ?? '';
      pinned = true;
    }
    rows.clear();
    log.replaceChildren();
    if (!session.messages.length) {
      const empty = make('div', { class: 'fated-ai-empty' });
      empty.append(make('strong', {}, '辅助 AI 战术工坊'), '输入自然语言指令以微调角色技能、补充词条或生成 JSON 补丁，生成后可一键应用并支持撤销。');
      log.append(empty);
    } else {
      for (const message of session.messages) updateMessage(message);
    }
    if (scrollTop !== null) log.scrollTop = scrollTop;
    refresh();
  }

  function refresh() {
    const session = sessions.active();
    const lastUser = session.messages.findLast(message => message.role === 'user');
    const editing = lastUser && rows.has(lastUser) && !rows.get(lastUser).editor.hidden;
    for (const [message, row] of rows) {
      row.editButton.hidden = message !== lastUser || editing;
      row.actions.hidden = message.role === 'user' ? row.editButton.hidden : message.role !== 'assistant' || !message.status;
      row.editButton.disabled = row.saveEdit.disabled = row.applyButton.disabled = row.undoButton.disabled = busy;
      row.repairButton.disabled = busy || editing;
      row.rerollButton.disabled = busy || editing;
      row.previous.disabled = busy || !message.versions?.[message.versionIndex - 1];
      row.next.disabled = busy || !message.versions?.[message.versionIndex + 1];
    }
    info.textContent = `${session.messages.length} 条消息 · 创建于 ${formatTime(session.createdAt)}`;
    submit.disabled = busy || !input.value.trim() || editing;
    remove.disabled = clear.disabled = busy;
    abort.hidden = !busy;
    status.textContent = busy ? 'AI 正在回复…' : '';
    scrollToEnd();
  }

  function submitMessage() {
    const value = input.value.trim();
    if (submit.disabled || !value) return;
    input.value = '';
    drafts.delete(shownId);
    pinned = true;
    send(value);
    refresh();
  }

  on(log, 'scroll', () => { pinned = log.scrollHeight - log.clientHeight - log.scrollTop <= 24; });
  on(select, 'change', () => { sessions.select(select.value); render(); });
  on(create, 'click', () => { sessions.create(); render(); input.focus(); });
  on(rename, 'click', () => { title.value = sessions.active().title; edit.hidden = false; title.focus(); title.select(); });
  on(cancel, 'click', () => { edit.hidden = true; });
  on(edit, 'submit', event => { event.preventDefault(); if (!title.value.trim()) return; sessions.rename(shownId, title.value); edit.hidden = true; render(); });
  on(remove, 'click', () => { drafts.delete(shownId); sessions.remove(shownId); render(); });
  on(clear, 'click', () => { sessions.clear(shownId); render(); });
  on(abort, 'click', stop);
  on(input, 'input', () => { drafts.set(shownId, input.value); refresh(); });
  on(input, 'keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    submitMessage();
  });
  on(composer, 'submit', event => { event.preventDefault(); submitMessage(); });
  render();

  return {
    render,
    show() { sourceHint.textContent = rawSummary?.() ?? ''; scrollToEnd(); },
    prefill(text) {
      input.value = [input.value.trim(), text].filter(Boolean).join('\n\n');
      drafts.set(shownId, input.value);
      refresh();
      input.focus();
    },
    setBusy(value) { busy = value; refresh(); },
    feed(id, ...messages) {
      if (id !== shownId) return;
      log.querySelector('.fated-ai-empty')?.remove();
      for (const message of messages) updateMessage(message);
      refresh();
    },
  };
}

// Console chrome. Unified three-theme frosted glass aesthetic (amethyst, night-gold, frost-silver)
// shared across the Tavern overlay shell, slide-over drawer, instance cards, and chat entry banners.
const ciAmethyst = `--ci-bg:#141222;--ci-surface:#1d1a30;--ci-surface-raised:#26213d;--ci-surface-soft:#312b4d;--ci-input:#12101f;--ci-border:rgba(185,150,255,.26);--ci-border-strong:rgba(223,192,128,.55);--ci-text:#f3ecff;--ci-text-secondary:#d6cbe8;--ci-text-muted:#a89ec0;--ci-primary:#b996ff;--ci-primary-strong:#9b72f2;--ci-primary-soft:rgba(185,150,255,.18);--ci-on-primary:#161124;--ci-success:#7fd1ae;--ci-danger:#ef8a9a;--ci-warning:#e5c378;--ci-shadow:rgba(6,4,14,.52);color-scheme:dark;`;
const ciNightGold = `--ci-bg:#0f0e11;--ci-surface:#18161a;--ci-surface-raised:#231f21;--ci-surface-soft:#2e2824;--ci-input:#100f12;--ci-border:rgba(229,184,92,.26);--ci-border-strong:rgba(240,202,120,.58);--ci-text:#f4ece0;--ci-text-secondary:#d5c8b4;--ci-text-muted:#9f927f;--ci-primary:#e5b85c;--ci-primary-strong:#f0ca78;--ci-primary-soft:rgba(229,184,92,.18);--ci-on-primary:#19140b;--ci-success:#88c49e;--ci-danger:#e8878f;--ci-warning:#e8c476;--ci-shadow:rgba(0,0,0,.6);color-scheme:dark;`;
const ciFrostSilver = `--ci-bg:#0f1620;--ci-surface:#16202e;--ci-surface-raised:#1f2c3f;--ci-surface-soft:#2a3a52;--ci-input:#0d141e;--ci-border:rgba(124,196,250,.26);--ci-border-strong:rgba(200,223,245,.55);--ci-text:#ebf3fc;--ci-text-secondary:#c4d4e6;--ci-text-muted:#8da2b8;--ci-primary:#7cc4fa;--ci-primary-strong:#c8dff5;--ci-primary-soft:rgba(124,196,250,.18);--ci-on-primary:#0c1520;--ci-success:#84cfb8;--ci-danger:#ea8b96;--ci-warning:#d9c484;--ci-shadow:rgba(4,9,16,.6);color-scheme:dark;`;

export const tavernTheme = `
:where([data-fated-tavern-overlay], .fated-battle-entry) {
  --ink-0:#141222; --ink-1:#1c1930; --ink-2:#0f0d1b;
  --surface:#241f3a; --surface-hover:#2e2849; --raised-a:#382f57; --raised-b:#241f3a;
  --field:#161326; --accent:#b996ff; --accent-rgb:185 150 255; --gold:#dfc080; --gold-rgb:223 192 128;
  --gold-bright:#f3d89b; --gold-soft:#d5b87c; --gold-dim:#958268;
  --frame-rgb:185 150 255; --glow-rgb:148 112 232; --sheen-rgb:255 248 255;
  --accent-text:#f6edff; --accent-label:#e7d5a8; --selected-bg:#382e54;
  --btn-a:#8d6bd6; --btn-b:#6548a8; --btn-hover-a:#9f7ee8; --btn-hover-b:#7456ba;
  --btn-text:#fff9ef; --btn-line-rgb:223 192 128; --focus:#e8d3ff;
  --text:#efe7fa; --text-soft:#d2c6e4; --text-key:#cab5f5; --text-muted:#a69ab9;
  --neutral-rgb:206 196 226; --scrollbar:#76619e;
  --panel-bg:linear-gradient(180deg, rgba(22, 19, 36, .95) 0%, rgba(15, 13, 27, .98) 100%);
  --drawer-bg:linear-gradient(165deg, rgba(28, 24, 46, .88), rgba(18, 15, 31, .94));
  --popover-bg:linear-gradient(165deg, rgba(30, 26, 50, .96), rgba(17, 15, 30, .98));
  --card-bg:linear-gradient(165deg, rgba(42, 35, 66, .72), rgba(25, 22, 42, .86));
  --panel-border:1px solid rgba(185, 150, 255, .28);
  --drawer-border:rgba(223, 192, 128, .28);
  --topline:linear-gradient(90deg, transparent, rgba(223, 192, 128, .7), rgba(185, 150, 255, .75), transparent);
  --topline-left:0px; --topline-width:100%; --topline-height:2px;
  --header-bg:linear-gradient(90deg, rgba(34, 28, 56, .95) 0%, rgba(44, 36, 72, .95) 50%, rgba(30, 25, 49, .95) 100%);
  --header-hover:rgba(185, 150, 255, .12);
  --header-line:rgba(185, 150, 255, .22); --title-shadow:0 0 12px rgba(185, 150, 255, .28);
  --row-bg:rgba(10, 8, 20, .34); --row-border:rgba(185, 150, 255, .16);
  --heading:#dfc080; --entry-text:#d8cee8; --entry-current:#f4d98d;
  --icon-glow:0 0 10px rgba(223, 192, 128, .4);
  --font-display:"Noto Serif SC", "Source Han Serif SC", "Source Han Serif CN", serif;
  --font-body:"Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  --line:rgba(185, 150, 255, .14); --line-mid:rgba(185, 150, 255, .26); --line-strong:rgba(223, 192, 128, .48);
  --blue-line:#68a2dc; --blue-text:#d4e8fb; --red-line:#d87886; --red-text:#ffd4da;
  color-scheme:dark; color:var(--text); text-align:start;
  font:13.5px/1.55 var(--font-body);
  ${ciAmethyst}
}

[data-fated-tavern-overlay][data-dlc-theme="night-gold"],
.fated-battle-entry[data-dlc-theme="night-gold"] {
  --ink-0:#0f0e11; --ink-1:#171519; --ink-2:#0b0a0d;
  --surface:#201c1a; --surface-hover:#2a2420; --raised-a:#332a21; --raised-b:#211c18;
  --field:#131113; --accent:#e5b85c; --accent-rgb:229 184 92; --gold:#f0ca78; --gold-rgb:240 202 120;
  --gold-bright:#ffe09c; --gold-soft:#d7af62; --gold-dim:#8f7852;
  --frame-rgb:229 184 92; --glow-rgb:198 148 64; --sheen-rgb:255 244 218;
  --accent-text:#fdf2da; --accent-label:#ebd29c; --selected-bg:#2d251b;
  --btn-a:#9a7736; --btn-b:#6b5122; --btn-hover-a:#ae8840; --btn-hover-b:#7c5e28;
  --btn-text:#fff8e6; --btn-line-rgb:240 202 120; --focus:#ffe19c;
  --text:#f0e7d8; --text-soft:#d0c4b0; --text-key:#e3c68a; --text-muted:#9f9381;
  --neutral-rgb:198 184 160; --scrollbar:#7d643b;
  --panel-bg:linear-gradient(180deg, rgba(19, 17, 20, .96) 0%, rgba(13, 12, 15, .98) 100%);
  --drawer-bg:linear-gradient(165deg, rgba(25, 22, 23, .88), rgba(16, 14, 16, .94));
  --popover-bg:linear-gradient(165deg, rgba(28, 24, 24, .96), rgba(16, 14, 16, .98));
  --card-bg:linear-gradient(165deg, rgba(38, 32, 25, .78), rgba(20, 18, 17, .90));
  --panel-border:1px solid rgba(229, 184, 92, .32);
  --drawer-border:rgba(240, 202, 120, .32);
  --topline:linear-gradient(90deg, transparent, rgba(240, 202, 120, .82), transparent);
  --header-bg:linear-gradient(90deg, rgba(26, 22, 20, .96) 0%, rgba(36, 29, 22, .96) 50%, rgba(22, 19, 18, .96) 100%);
  --header-line:rgba(229, 184, 92, .22); --title-shadow:0 0 10px rgba(229, 184, 92, .22);
  --row-bg:rgba(0, 0, 0, .3); --row-border:rgba(229, 184, 92, .16);
  --line:rgba(229, 184, 92, .14); --line-mid:rgba(229, 184, 92, .26); --line-strong:rgba(240, 202, 120, .5);
  ${ciNightGold}
}

[data-fated-tavern-overlay][data-dlc-theme="frost-silver"],
.fated-battle-entry[data-dlc-theme="frost-silver"] {
  --ink-0:#0f1620; --ink-1:#151f2d; --ink-2:#0b1119;
  --surface:#1a2637; --surface-hover:#223247; --raised-a:#26384f; --raised-b:#182434;
  --field:#0f1722; --accent:#7cc4fa; --accent-rgb:124 196 250; --gold:#c8dff5; --gold-rgb:200 223 245;
  --gold-bright:#e8f3ff; --gold-soft:#a5c2dd; --gold-dim:#6f88a3;
  --frame-rgb:124 196 250; --glow-rgb:86 154 224; --sheen-rgb:235 245 255;
  --accent-text:#eef6ff; --accent-label:#c8dff5; --selected-bg:#1e3046;
  --btn-a:#3e6f9e; --btn-b:#2a4f75; --btn-hover-a:#4b82b5; --btn-hover-b:#345e8a;
  --btn-text:#f3f9ff; --btn-line-rgb:160 208 248; --focus:#bce0ff;
  --text:#e6eff9; --text-soft:#bed0e3; --text-key:#9fd2fc; --text-muted:#899fb5;
  --neutral-rgb:170 192 214; --scrollbar:#4f6b8a;
  --panel-bg:linear-gradient(180deg, rgba(16, 24, 35, .95) 0%, rgba(11, 17, 26, .98) 100%);
  --drawer-bg:linear-gradient(165deg, rgba(21, 31, 45, .88), rgba(14, 21, 32, .94));
  --popover-bg:linear-gradient(165deg, rgba(22, 33, 49, .96), rgba(14, 21, 32, .98));
  --card-bg:linear-gradient(165deg, rgba(31, 43, 61, .78), rgba(19, 27, 40, .90));
  --panel-border:1px solid rgba(124, 196, 250, .3);
  --drawer-border:rgba(200, 223, 245, .3);
  --topline:linear-gradient(90deg, transparent, rgba(124, 196, 250, .78), rgba(200, 223, 245, .75), transparent);
  --header-bg:linear-gradient(90deg, rgba(18, 28, 41, .96) 0%, rgba(25, 39, 58, .96) 50%, rgba(16, 25, 37, .96) 100%);
  --header-line:rgba(124, 196, 250, .22); --title-shadow:0 0 10px rgba(124, 196, 250, .25);
  --row-bg:rgba(6, 12, 20, .32); --row-border:rgba(124, 196, 250, .16);
  --line:rgba(124, 196, 250, .14); --line-mid:rgba(124, 196, 250, .26); --line-strong:rgba(200, 223, 245, .48);
  ${ciFrostSilver}
}

[data-fated-tavern-overlay] { position:fixed; z-index:2147483647; pointer-events:none }
[data-fated-tavern-overlay] *, .fated-battle-entry { box-sizing:border-box }
[data-fated-tavern-overlay] [hidden] { display:none !important }

/* ---------- panels & cards ---------- */
[data-fated-tavern-overlay] :is(.action-panel,.form-card,.wf-card,.fated-battle-card,.fated-instance,.fated-prompt):not([data-sandbox-mount] *) {
  position:relative; overflow:hidden; margin:0;
  color:var(--text); background:var(--card-bg); border:1px solid var(--line-mid); border-radius:12px;
  box-shadow:0 6px 20px rgba(0,0,0,.22), inset 0 1px 0 rgb(var(--sheen-rgb) / .07);
  overflow-wrap:anywhere;
}
[data-fated-tavern-overlay] :is(.action-panel,.form-card,.fated-battle-card,.fated-prompt):not([data-sandbox-mount] *)::before {
  content:""; position:absolute; z-index:1; top:0; left:0; width:100%;
  height:1px; background:var(--topline); opacity:.72; pointer-events:none;
}
.panel-header-bar { display:flex; align-items:center; gap:8px; min-width:0; padding:9px 12px; background:var(--header-bg); border-bottom:1px solid var(--header-line) }
.panel-title { flex:1; min-width:0; color:var(--gold-bright); font-family:var(--font-display); font-size:.98em; font-weight:700; line-height:1.4; letter-spacing:.05em; overflow-wrap:anywhere }
.panel-content { padding:10px 12px 12px }

/* ---------- buttons (primary / secondary / danger hierarchy) ---------- */
[data-fated-tavern-overlay] button:not([data-sandbox-mount] *), .fated-battle-entry button {
  display:inline-flex; align-items:center; justify-content:center; gap:5px; cursor:pointer;
  min-height:30px; padding:4px 11px; border:1px solid var(--line-mid); border-radius:8px;
  background:linear-gradient(160deg, var(--raised-a), var(--raised-b)); color:var(--text);
  font:inherit; font-size:.86em; overflow-wrap:anywhere;
  transition:border-color 150ms ease, background 150ms ease, color 150ms ease, transform 110ms ease, box-shadow 150ms ease;
}
[data-fated-tavern-overlay] button:not([data-sandbox-mount] *):active:not(:disabled) { transform:scale(.97); }
[data-fated-tavern-overlay] :is(.game-button.primary, .fated-primary, button[data-tone="primary"]):not([data-sandbox-mount] *),
.fated-battle-entry button.fated-battle-enter {
  background:linear-gradient(155deg, var(--btn-a), var(--btn-b));
  border-color:rgb(var(--btn-line-rgb) / .72);
  color:var(--btn-text); font-weight:600;
  box-shadow:inset 0 1px 0 rgb(255 255 255 / .18), 0 4px 12px rgb(0 0 0 / .24);
}
[data-fated-tavern-overlay] button[data-tone="danger"]:not([data-sandbox-mount] *) {
  border-color:rgba(216, 120, 134, .44);
  background:linear-gradient(160deg, rgba(128, 42, 54, .34), rgba(74, 24, 34, .44));
  color:var(--red-text);
}
@media (hover:hover) and (pointer:fine) {
  [data-fated-tavern-overlay] button:not([data-sandbox-mount] *):not(:disabled):hover, .fated-battle-entry button:hover {
    border-color:var(--gold);
    background:linear-gradient(160deg, var(--surface-hover), var(--raised-b));
  }
  [data-fated-tavern-overlay] :is(.game-button.primary, .fated-primary, button[data-tone="primary"]):not([data-sandbox-mount] *):not(:disabled):hover,
  .fated-battle-entry button.fated-battle-enter:hover {
    border-color:var(--gold-bright);
    background:linear-gradient(155deg, var(--btn-hover-a), var(--btn-hover-b));
    box-shadow:inset 0 1px 0 rgb(255 255 255 / .24), 0 6px 16px rgb(var(--glow-rgb) / .28);
  }
  [data-fated-tavern-overlay] button[data-tone="danger"]:not([data-sandbox-mount] *):not(:disabled):hover {
    border-color:#f08898;
    background:linear-gradient(160deg, rgba(164, 52, 68, .5), rgba(102, 30, 42, .56));
    color:#ffe6ea;
  }
}
[data-fated-tavern-overlay] button:disabled { opacity:.44; cursor:not-allowed }
[data-fated-tavern-overlay] :focus-visible, .fated-battle-entry :focus-visible { outline:2px solid var(--focus); outline-offset:2px }

/* ---------- fields ---------- */
[data-fated-tavern-overlay] :is(input:not([type=checkbox]),textarea,select):not([data-sandbox-mount] *) {
  width:100%; min-width:0; min-height:32px; padding:5px 9px; border:1px solid var(--line-mid); border-radius:8px;
  background:var(--field); color:var(--text); font:inherit; font-size:.88em;
  transition:border-color 150ms ease, box-shadow 150ms ease;
}
[data-fated-tavern-overlay] :is(input,textarea,select):not([data-sandbox-mount] *):focus { border-color:var(--gold); box-shadow:0 0 0 2px rgb(var(--gold-rgb) / .22); outline:none }
[data-fated-tavern-overlay] textarea:not([data-sandbox-mount] *) { min-height:56px; resize:vertical; font:.85em/1.5 ui-monospace,SFMono-Regular,Consolas,monospace }
[data-fated-tavern-overlay] .masked-key-input { -webkit-text-security:disc }
[data-fated-tavern-overlay] .field { display:grid; gap:4px; min-width:0 }
[data-fated-tavern-overlay] .field > label, [data-fated-tavern-overlay] label.field { display:grid; gap:4px; min-width:0; color:var(--text-soft); font-size:.82em }
[data-fated-tavern-overlay] .form-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr)); gap:10px 12px; padding:12px }
[data-fated-tavern-overlay] .row-inline { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0 }
[data-fated-tavern-overlay] .row-inline input:not([type=checkbox]) { flex:1 1 10rem }
[data-fated-tavern-overlay] .pill-btn { border-radius:999px; padding-inline:12px }

/* ---------- console shell & clipping layers ---------- */
[data-fated-tavern-overlay] .fated-tavern-launcher {
  position:fixed; right:18px; bottom:18px; width:52px; height:52px; border-radius:50%;
  border-color:var(--gold); font-size:22px; box-shadow:0 10px 28px rgba(0,0,0,.45), 0 0 18px rgb(var(--glow-rgb) / .3); pointer-events:auto;
  touch-action:none; user-select:none; cursor:grab;
}
[data-fated-tavern-overlay] .fated-tavern-launcher[data-dragged="true"] { cursor:grabbing }
.fated-tavern-panel {
  position:fixed; right:16px; bottom:16px; width:min(1180px,calc(100vw - 32px));
  height:min(840px,calc(100dvh - 32px)); display:flex; flex-direction:column;
  z-index:2147483646; border:var(--panel-border); border-radius:14px; background:var(--panel-bg);
  box-shadow:0 24px 68px rgba(0,0,0,.62), inset 0 1px 0 rgb(var(--sheen-rgb) / .08);
  pointer-events:auto; overflow:visible; min-width:480px; min-height:360px;
}
.fated-tavern-panel.is-fullscreen { border-radius:0; max-width:none; max-height:none }
.fated-tavern-panel.is-fullscreen .fated-tavern-header,
.fated-tavern-panel.is-fullscreen .fated-panel-body { border-radius:0; }
.fated-tavern-resize { position:absolute; z-index:430; right:0; bottom:0; width:20px; height:20px; cursor:nwse-resize; touch-action:none }
.fated-tavern-resize::after { content:'◢'; position:absolute; right:3px; bottom:1px; color:var(--gold-dim); font-size:13px; opacity:.8 }
.fated-tavern-panel.is-fullscreen .fated-tavern-resize { display:none }

/* ---------- minimalist single-row header ---------- */
.fated-tavern-header {
  position:relative; z-index:20; flex:none; display:flex; align-items:center; justify-content:space-between; gap:10px;
  height:44px; min-height:44px; padding:0 10px 0 14px; border-radius:14px 14px 0 0;
  cursor:move; touch-action:none; user-select:none; background:var(--header-bg); border-bottom:1px solid var(--header-line);
}
.fated-tavern-header::before {
  content:""; position:absolute; top:0; left:14px; right:14px; height:1px;
  background:var(--topline); opacity:.85; pointer-events:none;
}
.fated-header-brand { display:flex; align-items:center; gap:8px; min-width:0; flex:1; }
.fated-brand-mark { color:var(--gold); font-size:.95rem; text-shadow:var(--icon-glow); flex:none; }
.fated-tavern-header strong {
  min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  color:var(--accent-text); font-family:var(--font-display); font-size:.98rem; font-weight:700; letter-spacing:.06em; text-shadow:var(--title-shadow);
}
.fated-tavern-header-tools { display:flex; align-items:center; gap:6px; flex:none; }
.fated-tavern-header-tools button { min-height:28px; padding:3px 10px; font-size:.82em; }
.fated-tavern-version {
  position:relative; min-height:24px !important; padding:2px 9px !important; border-radius:999px !important;
  border-color:var(--line-mid) !important; background:rgb(0 0 0 / .24) !important;
  color:var(--gold-soft) !important; font:600 .74em/1.3 ui-monospace,SFMono-Regular,Consolas,monospace !important;
}
.fated-tavern-version::before {
  content:""; display:inline-block; width:6px; height:6px; border-radius:50%; background:var(--ci-success); margin-inline-end:2px;
}
.fated-tavern-version[data-attention="true"]::before {
  background:var(--ci-danger); box-shadow:0 0 8px var(--ci-danger);
}
.fated-tavern-theme, .fated-header-settings, .fated-drawer-menu { border-radius:999px !important; }
.fated-drawer-menu { position:relative; color:var(--accent-text) !important; }
.fated-drawer-menu.is-open, .fated-header-settings.is-open {
  border-color:var(--gold) !important;
  background:linear-gradient(155deg, var(--btn-a), var(--btn-b)) !important;
  color:var(--btn-text) !important;
}
.fated-drawer-menu[data-attention="true"]::after {
  content:""; position:absolute; top:2px; right:3px; width:7px; height:7px; border-radius:50%;
  background:var(--ci-danger); box-shadow:0 0 0 2px var(--ink-0), 0 0 8px var(--ci-danger);
}
.fated-header-divider { width:1px; height:18px; background:var(--line-mid); margin:0 2px; flex:none; }
.fated-tavern-fullscreen, .fated-header-win {
  min-width:28px !important; width:28px; height:28px; padding:0 !important; border-radius:7px !important;
  background:transparent !important; border-color:transparent !important; color:var(--text-soft) !important;
}
@media (hover:hover) and (pointer:fine) {
  .fated-tavern-fullscreen:hover, .fated-header-win:hover {
    background:rgb(255 255 255 / .08) !important; border-color:var(--line-mid) !important; color:var(--accent-text) !important;
  }
  .fated-header-close:hover {
    background:rgba(216, 76, 92, .34) !important; border-color:rgba(240, 128, 142, .65) !important; color:#fff !important;
  }
}

/* ---------- panel body: sandbox always visible, drawer clipped cleanly ---------- */
.fated-panel-body {
  flex:1; min-height:0; position:relative; overflow:hidden; border-radius:0 0 14px 14px;
  display:flex; flex-direction:column;
}
.fated-tavern-content {
  flex:1; min-height:0; display:flex; flex-direction:column; position:relative; z-index:1; overflow:hidden;
}
.fated-sandbox-home[data-page="sandbox"] {
  display:grid !important; grid-template-rows:minmax(0, 1fr) auto auto; grid-template-columns:auto minmax(0, 1fr);
  flex:1; min-height:0; width:100%; height:100%;
  position:relative; z-index:1; isolation:isolate; padding:0;
}
[data-page="sandbox"] > [data-sandbox-mount] {
  grid-column:1 / -1; grid-row:1; min-height:0; min-width:0; width:100%; display:flex; flex-direction:column;
}
[data-page="sandbox"] > .fated-actions {
  grid-column:1; grid-row:2; display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px;
  min-height:36px; margin:0; padding:4px 10px 4px 12px; border-top:1px solid var(--line-mid);
  background:linear-gradient(180deg, rgba(16, 14, 28, .76), rgba(10, 9, 20, .88));
  backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px);
  font-size:.76rem; color:var(--text-soft);
}
[data-page="sandbox"] > .fated-actions > button { min-height:26px; padding:2px 10px; border-radius:999px; font-size:.77rem; }
[data-page="sandbox"] > .fated-actions > .fated-bar-more { display:none; }
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle {
  position:relative; display:inline-flex; align-items:center; gap:6px;
  min-height:24px; padding:2px 9px 2px 6px; border:1px solid var(--line); border-radius:999px;
  background:rgb(255 255 255 / .035); color:var(--text-soft); font-size:.75rem; line-height:1.3;
  cursor:pointer; user-select:none;
  transition:border-color 150ms ease, background-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
}
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle input[type="checkbox"] {
  position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; cursor:pointer;
}
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle .fated-bar-pill {
  position:relative; flex:none; width:22px; height:12px; border-radius:999px;
  border:1px solid var(--line-mid); background:rgb(0 0 0 / .42);
  box-shadow:inset 0 1px 2px rgba(0, 0, 0, .5);
  transition:background-color 160ms ease, border-color 160ms ease; pointer-events:none;
}
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle .fated-bar-pill::after {
  content:""; position:absolute; top:1px; left:1px; width:8px; height:8px; border-radius:50%;
  background:var(--text-muted); box-shadow:0 1px 2px rgba(0, 0, 0, .5);
  transition:transform 160ms cubic-bezier(.23,1,.32,1), background-color 160ms ease;
}
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle input:checked + .fated-bar-pill {
  background:rgb(var(--accent-rgb) / .38); border-color:var(--gold);
}
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle input:checked + .fated-bar-pill::after {
  transform:translateX(10px); background:var(--gold-bright); box-shadow:0 0 6px rgb(var(--gold-rgb) / .65);
}
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle:has(input:checked) {
  border-color:rgb(var(--accent-rgb) / .48);
  background:rgb(var(--accent-rgb) / .13);
  color:var(--accent-text);
  box-shadow:inset 0 1px 0 rgb(var(--sheen-rgb) / .08);
}
[data-page="sandbox"] > .fated-actions > label.fated-bar-toggle:has(input:focus-visible) {
  outline:2px solid var(--focus); outline-offset:2px;
}
@media (hover:hover) and (pointer:fine) {
  [data-page="sandbox"] > .fated-actions > label.fated-bar-toggle:hover {
    border-color:var(--line-mid); background:rgb(255 255 255 / .07); color:var(--accent-text);
  }
}
[data-page="sandbox"] > [data-status] {
  grid-column:2; grid-row:2; min-width:0; margin:0; padding:4px 12px 4px 8px;
  border:0; border-top:1px solid var(--line-mid); border-radius:0;
  background:linear-gradient(180deg, rgba(16, 14, 28, .76), rgba(10, 9, 20, .88));
  backdrop-filter:blur(12px); -webkit-backdrop-filter:blur(12px);
  color:var(--text-muted); font-size:.73rem; line-height:28px; text-align:right;
  max-height:none; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
[data-page="sandbox"] > [data-mvu-settlement] {
  grid-column:1 / -1; grid-row:3; margin:6px 12px 8px; padding:10px 12px;
  border:1px solid var(--drawer-border); border-radius:12px; background:var(--card-bg);
  display:flex; flex-wrap:wrap; align-items:center; gap:8px;
  box-shadow:0 10px 28px rgba(0,0,0,.45), inset 0 1px 0 rgb(var(--sheen-rgb) / .08);
}
[data-page="sandbox"] > [data-mvu-settlement] p { flex:1 1 100%; min-width:0; margin:0; font-size:.82em; color:var(--text-soft); overflow-wrap:anywhere; }
@media (max-width:780px) {
  .fated-sandbox-home[data-page="sandbox"] {
    grid-template-columns:minmax(0, 1fr); grid-template-rows:minmax(0, 1fr) auto auto auto;
  }
  [data-page="sandbox"] > .fated-actions { grid-column:1; grid-row:2; padding-inline:10px; }
  [data-page="sandbox"] > [data-status] {
    grid-column:1; grid-row:3; border-top:1px solid var(--line); padding:3px 10px 4px;
    line-height:1.45; text-align:left;
  }
  [data-page="sandbox"] > [data-mvu-settlement] { grid-column:1; grid-row:4; }
}

/* ---------- slide-over drawer & light scrim ---------- */
.fated-drawer-scrim {
  position:absolute; inset:0; z-index:200; width:100%; height:100%;
  border:0 !important; border-radius:0 !important; padding:0 !important;
  background:rgba(6, 8, 16, .18) !important; cursor:pointer;
}
.fated-drawer-shell {
  position:absolute; top:0; right:0; bottom:0; width:min(500px, 44vw); min-width:360px; z-index:220;
  display:flex; flex-direction:column; overflow:hidden;
  background:var(--drawer-bg); backdrop-filter:blur(22px) saturate(145%); -webkit-backdrop-filter:blur(22px) saturate(145%);
  border-inline-start:1px solid var(--drawer-border);
  box-shadow:-20px 0 56px rgba(0, 0, 0, .48), inset 1px 0 0 rgb(var(--sheen-rgb) / .08);
  transform:translateX(102%); opacity:0; visibility:hidden; pointer-events:none;
  transition:transform 260ms cubic-bezier(.22,1,.36,1), opacity 200ms ease, visibility 0s linear 260ms;
}
.fated-drawer-shell[data-drawer="open"] {
  transform:translateX(0); opacity:1; visibility:visible; pointer-events:auto;
  transition:transform 260ms cubic-bezier(.22,1,.36,1), opacity 180ms ease, visibility 0s;
}
.fated-drawer-head {
  display:flex; align-items:center; justify-content:space-between; gap:10px; flex:none;
  padding:12px 16px 10px; border-bottom:1px solid var(--line);
}
.fated-drawer-head-titles { display:flex; align-items:baseline; gap:8px; min-width:0; }
.fated-drawer-head strong { color:var(--gold-bright); font-family:var(--font-display); font-size:1rem; letter-spacing:.05em; }
.fated-drawer-subtitle { color:var(--text-muted); font-size:.78em; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.fated-drawer-head .fated-drawer-close {
  flex:none; min-height:28px; padding:3px 11px; border-radius:999px;
  border-color:rgb(var(--gold-rgb) / .35); color:var(--accent-label); font-size:.8em;
}
.fated-tavern-tabs {
  flex:none; margin:10px 16px 6px; padding:4px; border-radius:10px;
  border:1px solid var(--line); background:rgb(0 0 0 / .24);
  display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); gap:4px;
}
[data-fated-tavern-overlay] .fated-tavern-tabs button {
  min-height:30px; padding:4px 6px; border-radius:7px; border-color:transparent;
  background:transparent; color:var(--text-soft); font-size:.8em; font-weight:500; letter-spacing:.02em;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
[data-fated-tavern-overlay] .fated-tavern-tabs button[aria-selected="true"] {
  background:linear-gradient(155deg, var(--btn-a), var(--btn-b));
  border-color:rgb(var(--btn-line-rgb) / .65);
  color:var(--btn-text); font-weight:600;
  box-shadow:inset 0 1px 0 rgb(255 255 255 / .2), 0 3px 10px rgb(0 0 0 / .28);
}
.fated-drawer-page { display:none; }
.fated-drawer-page.active {
  display:flex; flex-direction:column; gap:12px; flex:1; min-height:0;
  overflow-y:auto; overscroll-behavior:contain; padding:10px 16px 22px;
  scrollbar-width:thin; scrollbar-color:var(--scrollbar) transparent;
}
.fated-drawer-page:not([data-page="ai"]) > * { flex-shrink:0; }
.fated-drawer-page > h3 {
  margin:0; color:var(--gold); font-family:var(--font-display); font-size:.96rem; font-weight:700; letter-spacing:.06em;
}

/* ---------- version popover (outside .fated-panel-body, always topmost) ---------- */
.fated-version-popover {
  position:absolute; top:48px; right:12px; z-index:420; width:min(420px, calc(100% - 24px));
  max-height:calc(100% - 64px); overflow:auto; padding:12px;
  border:1px solid var(--drawer-border); border-radius:14px;
  background:var(--popover-bg); backdrop-filter:blur(20px) saturate(140%); -webkit-backdrop-filter:blur(20px) saturate(140%);
  box-shadow:0 22px 54px rgba(0,0,0,.58), inset 0 1px 0 rgb(var(--sheen-rgb) / .1);
  isolation:isolate; pointer-events:auto;
}
.fated-tavern-panel > .fated-version-popover { z-index:420; pointer-events:auto; }
.fated-version-popover-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:2px 2px 10px; color:var(--gold-bright); border-bottom:1px solid var(--line); margin-bottom:8px; }
.fated-version-popover-head strong { flex:1; font-family:var(--font-display); font-size:.96em; letter-spacing:.04em; }
.fated-version-popover-head .fated-drawer-close { width:28px; min-width:28px; height:28px; padding:0; border-radius:7px; }
.fated-version-popover .fated-version-card.is-embedded {
  padding:0; border:0; border-radius:0; background:transparent; box-shadow:none; overflow:visible;
}
.fated-version-popover .fated-version-card.is-embedded::before { display:none; }
.fated-version-popover .fated-version-lines p:first-child { margin-top:2px; }
.fated-version-popover-foot {
  display:flex; align-items:center; justify-content:space-between; gap:10px;
  margin-top:12px; padding-top:10px; border-top:1px solid var(--line);
}
.fated-version-link { display:inline-flex; align-items:center; gap:4px; margin:0; padding:4px 2px; color:var(--accent-label); font-size:.84em; text-decoration:none; }
.fated-version-link:hover { color:var(--gold-bright); text-decoration:underline; }

@media (max-width:820px) {
  .fated-drawer-shell { width:min(92vw, 480px); min-width:0; }
}
@media (prefers-reduced-motion:reduce) {
  .fated-drawer-shell { transition:opacity 120ms ease; transform:none; }
}

/* ---------- instances & version cards ---------- */
.fated-battle-card { padding-bottom:12px; }
.fated-battle-card h4 { margin:4px 0 4px; padding:0 14px; color:var(--accent-text); font-family:var(--font-display); font-size:1.08rem; letter-spacing:.03em; }
.fated-card-kicker { padding:10px 14px 0; color:var(--gold-soft); font:600 .72em/1.4 ui-monospace,SFMono-Regular,Consolas,monospace; letter-spacing:.08em }
.fated-card-grid { display:grid; grid-template-columns:1fr; gap:10px; align-items:start; }
.fated-card-grid > .fated-instance { margin:0; }
.fated-version-card {
  position:relative; overflow:hidden; margin:0; padding:12px 14px;
  border:1px solid var(--line-mid); border-radius:12px; background:var(--card-bg);
  box-shadow:inset 0 1px 0 rgb(var(--sheen-rgb) / .08), 0 6px 18px rgb(0 0 0 / .2);
}
.fated-version-card.is-collapsible { padding:0; }
.fated-version-card[data-attention="true"] { border-color:rgb(var(--gold-rgb) / .42); }
.fated-version-card::before { content:""; position:absolute; inset:0 0 auto; height:1px; background:var(--topline); opacity:.7; pointer-events:none; }
.fated-version-card-head { display:flex; align-items:center; gap:8px; min-width:0; }
.fated-version-card.is-collapsible > .fated-version-card-head {
  padding:11px 14px; cursor:pointer; user-select:none;
  transition:background-color 150ms ease;
}
.fated-version-card.is-collapsible > .fated-version-card-head:focus-visible {
  outline:2px solid var(--focus); outline-offset:-2px; border-radius:11px;
}
@media (hover:hover) and (pointer:fine) {
  .fated-version-card.is-collapsible > .fated-version-card-head:hover { background:rgb(255 255 255 / .03); }
}
.fated-version-title { flex:none; color:var(--gold-bright); font-family:var(--font-display); font-size:.92em; letter-spacing:.03em; white-space:nowrap; }
.fated-version-status { flex:none; padding:2px 9px; border:1px solid var(--line-mid); border-radius:999px; background:rgb(0 0 0 / .24); color:var(--text-soft); font-size:.73em; font-weight:600; white-space:nowrap; }
.fated-version-status[data-attention="true"] { border-color:var(--red-line); color:var(--red-text); background:rgba(216, 120, 134, .14); }
.fated-version-brief { flex:1 1 auto; min-width:0; color:var(--text-muted); font-size:.75em; text-align:right; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.fated-version-chevron {
  flex:none; display:inline-flex; align-items:center; justify-content:center;
  width:18px; height:18px; color:var(--gold-soft); font-size:.82em;
  transition:transform 180ms cubic-bezier(.22,1,.36,1), color 150ms ease;
}
.fated-version-card[data-collapsed="true"] .fated-version-chevron { transform:rotate(-90deg); color:var(--text-muted); }
.fated-version-card-body { display:flex; flex-direction:column; gap:10px; padding:0 14px 13px; border-top:1px solid var(--line); }
.fated-version-card-body[hidden] { display:none !important; }
.fated-version-section { display:flex; flex-direction:column; gap:6px; padding-top:9px; border-top:1px dashed var(--line); min-width:0; }
.fated-version-section:first-child { border-top:0; padding-top:10px; }
.fated-version-sec-head { display:flex; align-items:center; justify-content:space-between; gap:8px; min-width:0; }
.fated-version-sec-title { color:var(--accent-label); font-size:.79em; font-weight:600; letter-spacing:.02em; }
.fated-version-chip {
  padding:1px 8px; border:1px solid var(--line); border-radius:999px;
  background:rgb(255 255 255 / .04); color:var(--text-muted);
  font:500 .71em/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;
  max-width:56%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
.fated-version-chip[data-cdn-active="true"] {
  border-color:rgb(var(--accent-rgb) / .5); background:rgb(var(--accent-rgb) / .14); color:var(--accent-text);
}
.fated-version-controls { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
[data-fated-tavern-overlay] .fated-version-controls > input.fated-version-input {
  flex:1 1 136px; min-width:0; width:auto; min-height:30px; padding:4px 9px; font-size:.8em;
}
[data-fated-tavern-overlay] .fated-version-controls > button {
  flex:0 0 auto; min-height:30px; padding:4px 10px; font-size:.78em; white-space:nowrap;
}
.fated-version-lines p { margin:5px 0 0; color:var(--text-soft); font-size:.81em; line-height:1.45; }
.fated-version-lines p:first-child { margin-top:2px; }
.fated-version-source-line { color:var(--text-muted) !important; font-size:.77em !important; }
.fated-version-meta, .fated-version-feedback {
  margin:0; color:var(--text-muted); font-size:.76em; line-height:1.45; overflow-wrap:anywhere;
}
:is(.fated-version-meta, .fated-version-feedback, .fated-version-source-line)[data-tone="success"] { color:var(--ci-success) !important; }
:is(.fated-version-meta, .fated-version-feedback, .fated-version-source-line)[data-tone="warning"] { color:var(--ci-warning) !important; }
:is(.fated-version-meta, .fated-version-feedback, .fated-version-source-line)[data-tone="error"] { color:var(--red-text) !important; }
.fated-version-reason { color:var(--red-text) !important; }
.fated-version-repo-box {
  margin-top:2px; padding:7px 10px; border:1px solid var(--line); border-radius:9px;
  background:rgb(0 0 0 / .2); min-width:0;
}
.fated-version-repo-box > summary {
  cursor:pointer; user-select:none; color:var(--text-muted); font-size:.75em;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
.fated-version-repo-box[open] > summary { color:var(--accent-label); margin-bottom:7px; }
.fated-tavern-version[data-cdn-mode="remote"] { border-color:rgb(var(--accent-rgb) / .52); }
@media (max-width:440px) {
  .fated-version-brief { display:none; }
  .fated-version-card-head .fated-version-title { flex:1; }
}
@media (prefers-reduced-motion:reduce) {
  .fated-version-chevron { transition:none; }
}
.fated-tavern-diagnostics { display:grid; gap:8px; }
.fated-tavern-diagnostics__group { padding:8px 10px; border:1px solid var(--line-mid); border-radius:8px; background:rgb(255 255 255 / .025); }
.fated-tavern-diagnostics__title { color:var(--gold); font-weight:700; }
.fated-tavern-diagnostics__list { margin:4px 0 0; padding-inline-start:18px; }
.fated-tavern-diagnostics__entry { display:grid; gap:2px; padding:5px 0; border-top:1px solid var(--line); }
.fated-tavern-diagnostics__entry-text { color:var(--text-soft); overflow-wrap:anywhere; }
.fated-tavern-diagnostics__entry-path { color:var(--text-muted); font:.75em ui-monospace,monospace; overflow-wrap:anywhere; }
.fated-tavern-diagnostics__progress { color:var(--accent-label); font-size:.8em; }
.fated-battle-card > :is(p,details,.fated-actions,.fated-status,.fated-battle-zones) { margin-inline:14px }
.fated-battle-zones { display:grid; gap:6px; padding:0; list-style:none }
.fated-battle-zone-item { padding:7px 9px; border:1px solid var(--line); border-radius:8px; background:rgb(0 0 0 / .2); font-size:.84em; }
.fated-battle-zone-item > p { margin:3px 0 0 }
.fated-mini,.fated-battle-meta { margin:5px 0; color:var(--text-muted); font-size:.82em }
.fated-status,.fated-battle-source {
  margin:6px 0; padding:8px 10px; border:1px solid var(--row-border); border-radius:8px;
  background:var(--row-bg); color:var(--text-soft); max-height:10lh; overflow:auto; scrollbar-width:thin; scrollbar-color:var(--scrollbar) transparent;
  overflow-wrap:anywhere; white-space:pre-wrap; font:.78em/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;
}
.fated-status:empty { display:none }
:is(.fated-battle-source-box,.fated-diagnostics) > summary { cursor:pointer; color:var(--accent-label); padding-block:4px; font-size:.84em; }
.fated-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:8px 0 }
.fated-chat { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:8px 0 }
.fated-chat textarea { flex:1 1 220px }
.fated-ai-log { display:flex; flex-direction:column; gap:8px; max-height:380px; min-height:180px; overflow:auto; padding:8px; border:1px solid var(--line); border-radius:12px; background:rgb(0 0 0 / .2); }
.fated-ai-message { flex:none; max-width:92%; padding:8px 11px; border:1px solid var(--line); border-radius:12px; background:var(--card-bg); white-space:pre-wrap; overflow-wrap:anywhere; box-shadow:inset 0 1px 0 rgb(var(--sheen-rgb) / .05); }
.fated-ai-message[data-role=user] { align-self:flex-end; border-color:rgba(104, 162, 220, .38); background:linear-gradient(160deg, rgba(46, 78, 122, .42), rgba(28, 46, 76, .55)); }
.fated-ai-message[data-role=assistant] { align-self:flex-start; border-color:rgb(var(--gold-rgb) / .32); }
.fated-ai-message[data-role=system] { align-self:center; opacity:.8; font-size:.85em; }
.fated-ai-message[data-role=tool] { align-self:flex-start; border-style:dashed; font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:.82em; }
.fated-ai-message[data-status=error] { border-color:var(--red-line); }
.fated-ai-message[data-status=aborted] { opacity:.7; }
.fated-ai-message header { display:flex; justify-content:space-between; gap:12px; color:var(--gold); font-size:.74em; margin-bottom:4px; }
.fated-ai-message header time { color:var(--text-muted); font-weight:400; }
.fated-ai-body p { margin:0 0 6px; }
.fated-ai-body p:last-child { margin-bottom:0; }
.fated-ai-body pre { margin:5px 0; padding:8px; overflow:auto; background:rgb(0 0 0 / .38); border:1px solid var(--line); border-radius:8px; }
.fated-ai-msg-actions { display:flex; flex-wrap:wrap; align-items:center; gap:5px; margin-top:7px; }
.fated-ai-icon-btn { min-width:30px; padding-inline:6px !important; }
.fated-ai-msg-feedback { margin-top:5px; color:var(--text-soft); white-space:pre-wrap; }
.fated-ai-msg-feedback[data-tone=ok] { color:var(--ci-success); }
.fated-ai-msg-feedback[data-tone=error] { color:var(--red-text); }
.fated-ai-patch-report { display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:8px; margin-top:6px; font-size:.8em; }
.fated-ai-patch-report[hidden] { display:none; }
@media (max-width:520px) { .fated-ai-patch-report { grid-template-columns:1fr; } }
.fated-ai-patch-col { padding:7px 9px; border:1px solid var(--line-mid); border-radius:8px; background:rgb(0 0 0 / .22); }
.fated-ai-patch-col[data-patch-col="applied"] { border-color:rgba(82, 184, 117, .45); }
.fated-ai-patch-col[data-patch-col="undone"] { border-color:var(--line-mid); opacity:.88; }
.fated-ai-patch-col[data-patch-col="rejected"] { border-color:var(--red-line); }
.fated-ai-patch-head { display:block; margin-bottom:4px; font-weight:700; color:var(--gold); }
.fated-ai-patch-col[data-patch-col="applied"] .fated-ai-patch-head { color:var(--ci-success); }
.fated-ai-patch-col[data-patch-col="rejected"] .fated-ai-patch-head { color:var(--red-text); }
.fated-ai-patch-list { margin:0; padding-inline-start:16px; display:grid; gap:3px; }
.fated-ai-patch-item { color:var(--text-soft); overflow-wrap:anywhere; line-height:1.45; }
.fated-ai-patch-path { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; color:var(--accent-label); }
.fated-ai-msg-actions [data-ai-versions] { color:var(--text-muted); font-size:.78em; }
.fated-ai-editor { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
.fated-ai-editor textarea { flex-basis:100%; min-width:0; }
.fated-ai-info { color:var(--text-muted); font-size:.78em; margin:4px 0; }

/* ---------- chat stream tactical battle entry banner ---------- */
details.fated-battle-entry {
  position:relative; overflow:hidden; margin:10px 0; padding:10px 14px;
  border:1px solid var(--line-mid); border-radius:12px;
  background:var(--card-bg); color:var(--text);
  box-shadow:0 8px 24px rgba(0,0,0,.32), inset 0 1px 0 rgb(var(--sheen-rgb) / .08);
}
details.fated-battle-entry::before {
  content:""; position:absolute; top:0; left:0; right:0; height:2px; background:var(--topline); pointer-events:none;
}
details.fated-battle-entry > summary {
  display:flex; align-items:center; gap:8px; cursor:pointer; list-style:none;
  color:var(--gold-bright); font-family:var(--font-display); font-weight:700; font-size:.96em; letter-spacing:.05em;
}
details.fated-battle-entry > summary::-webkit-details-marker { display:none; }
details.fated-battle-entry > summary::after {
  content:"▾"; margin-inline-start:auto; color:var(--gold-soft); transition:transform 180ms ease;
}
details.fated-battle-entry[open] > summary::after { transform:rotate(180deg); }
details.fated-battle-entry .fated-battle-meta { margin:8px 0 6px; color:var(--text-muted); font-size:.82em; }
details.fated-battle-entry pre.fated-battle-source { margin:6px 0 10px; max-height:14em; }
details.fated-battle-entry button.fated-battle-enter { width:100%; min-height:36px; border-radius:9px; font-size:.9em; }

/* ---------- character instance cards ---------- */
[data-fated-tavern-overlay] article.fated-instance.fated-instance {
  position:relative; padding:0; margin:0; overflow:hidden; color:var(--ci-text);
  border:1px solid var(--ci-border); border-radius:12px; background:var(--ci-surface);
  box-shadow:0 4px 16px var(--ci-shadow), inset 0 1px 0 rgb(var(--sheen-rgb) / .06);
}
[data-fated-tavern-overlay] article.fated-instance::before { display:none }
.fated-char-card { --team:var(--ci-primary); --hp:#df5c62; --mp:#5496e0; --sp:#52b875 }
.fated-char-card[data-team=blue] { --team:#6aa4df }
.fated-char-card[data-team=red] { --team:#e07882 }
.fated-char-card::after { content:""; position:absolute; inset:0 auto 0 0; width:3px; background:var(--team); pointer-events:none }
.fated-char-heading { display:flex; align-items:center; gap:10px; padding:10px 12px 10px 15px; cursor:pointer; user-select:none; transition:background-color 140ms ease; }
.fated-char-card[data-collapsed=false] .fated-char-heading { border-bottom:1px solid var(--ci-border) }
.fated-char-heading:hover { background:var(--ci-surface-raised) }
.fated-char-heading input { flex:none; width:17px; height:17px; margin:0; accent-color:var(--ci-primary); cursor:pointer }
.fated-char-avatar {
  flex:none; display:grid; place-items:center; width:36px; height:36px; border-radius:10px;
  border:1px solid color-mix(in srgb,var(--team) 60%,transparent);
  background:color-mix(in srgb,var(--team) 22%,var(--ci-surface-soft)); color:var(--ci-text); font-weight:700; font-size:1.02em;
}
.fated-char-title { flex:1; min-width:0; display:grid; gap:3px }
.fated-char-name-row { display:flex; align-items:baseline; gap:6px; min-width:0 }
.fated-char-name { overflow:hidden; color:var(--ci-text); font-size:1em; white-space:nowrap; text-overflow:ellipsis }
.fated-char-warn { flex:none; padding:0 6px; border-radius:999px; background:rgba(229, 195, 120, .18); color:var(--ci-warning); font-size:.74em }
.fated-char-tags { display:flex; flex-wrap:wrap; gap:4px }
.fated-char-tag { padding:0 7px; border:1px solid var(--ci-border); border-radius:999px; color:var(--ci-text-muted); font-size:.72em; line-height:1.6 }
.fated-char-tag:first-child { border-color:color-mix(in srgb,var(--team) 55%,transparent); color:var(--team) }
.fated-char-mini { flex:none; display:grid; gap:3px; width:64px }
.fated-char-mini-bar { position:relative; display:block; height:4px; overflow:hidden; border-radius:3px; background:var(--ci-input) }
.fated-char-mini-bar::after { content:""; position:absolute; inset:0 auto 0 0; width:calc(100% * var(--ratio,0)); border-radius:3px; background:var(--bar) }
.fated-char-card[data-collapsed=false] .fated-char-mini { display:none }
[data-fated-tavern-overlay] .fated-char-card .fated-char-toggle {
  font-size:1.1em !important; flex:none; display:grid; place-items:center; width:28px; min-width:0; height:28px; padding:0;
  border-radius:8px; line-height:1; transition:transform .2s ease;
}
.fated-char-card[data-collapsed=true] .fated-char-toggle { transform:rotate(-90deg) }
.fated-char-toggle::before { content:""; width:7px; height:7px; margin-top:-3px; border:solid currentColor; border-width:0 2px 2px 0; transform:rotate(45deg) }
.fated-char-body { display:grid; gap:10px; padding:12px 14px 12px 17px }
.fated-char-body[hidden] { display:none }
.is-hp { --bar:linear-gradient(90deg,#a83a3e,var(--hp)) }
.is-mp { --bar:linear-gradient(90deg,#2f63a3,var(--mp)) }
.is-sp { --bar:linear-gradient(90deg,#327a4a,var(--sp)) }
.fated-char-resources { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; margin:0 }
.fated-char-bar { position:relative; display:flex; align-items:center; justify-content:space-between; gap:6px; height:22px; padding:0 8px; overflow:hidden; border-radius:7px; background:var(--ci-input); font-size:.78em; font-variant-numeric:tabular-nums }
.fated-char-bar > i { position:absolute; inset:0 auto 0 0; width:calc(100% * var(--ratio,0)); background:var(--bar); opacity:.9; transition:width .4s ease }
.fated-char-bar > b, .fated-char-bar > span { position:relative; color:#fff; text-shadow:0 1px 2px rgb(0 0 0 / 70%); white-space:nowrap }
.fated-char-bar > span { overflow:hidden; text-overflow:ellipsis }
.fated-char-stats { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:5px; margin:0 }
.fated-char-stats div { display:grid; justify-items:center; padding:5px 2px; border:1px solid var(--ci-border); border-radius:8px; background:var(--ci-surface-raised) }
.fated-char-stats dt { color:var(--ci-text-muted); font-size:.72em }
.fated-char-stats dd { margin:0; color:var(--ci-primary); font-size:1.05em; font-weight:700; font-variant-numeric:tabular-nums }
.fated-char-section { display:grid; gap:5px }
.fated-instance h5 { margin:0; color:var(--ci-primary); font-size:.82em; letter-spacing:.06em }
.fated-char-row { padding:6px 9px; border:1px solid var(--ci-border); border-radius:8px; background:var(--ci-surface-raised) }
.fated-char-row > summary { list-style:none }
.fated-char-row > summary::-webkit-details-marker { display:none }
.fated-char-row-head { display:flex; flex-wrap:wrap; align-items:center; gap:4px 6px }
.fated-char-row-name { color:var(--ci-text); font-weight:600; margin-inline-end:2px }
.fated-char-chip { padding:0 7px; border-radius:999px; background:var(--ci-surface-soft); color:var(--ci-text-secondary); font-size:.74em; line-height:1.6 }
.fated-char-fx { margin-inline-start:auto; color:var(--ci-primary); font-size:.75em }
.fated-char-fx::after { content:" ▾" }
.fated-char-row[open] .fated-char-fx::after { content:" ▴" }
.fated-entry-discard { margin-inline-start:auto; padding:2px 7px; color:var(--ci-warning); font-size:.72em; opacity:.85 }
.fated-entry-discard:hover { color:var(--ci-danger); border-color:var(--ci-danger) }
.fated-char-row > p { margin:5px 0 0; padding-top:5px; border-top:1px dashed var(--ci-border) }
.fated-instance .fated-mini { color:var(--ci-text-muted); font-size:.82em }
.fated-instance summary { cursor:pointer }
.fated-char-diagnostics { padding:7px 10px; border:1px solid currentColor; border-radius:8px; background:rgb(160 180 200 / 8%); color:var(--ci-text-secondary) }
.fated-char-diagnostics[data-normalization-diagnostics="pending"] { background:rgb(229 195 120 / 8%); color:var(--ci-warning) }
.fated-char-diagnostics[data-normalization-diagnostics="approximated"] { color:var(--ci-success) }
.fated-char-diagnostics[data-normalization-diagnostics="autoAdjusted"] { color:#a9bfd5 }
.fated-char-diagnostics[data-normalization-diagnostics="autoAdjusted"] li[data-warning-subkind="quality_overbudget"],
.fated-char-diagnostics[data-normalization-diagnostics="autoAdjusted"] li[data-warning-subkind="control_economy_notice"],
.fated-tavern-diagnostic-entry[data-diagnostic-subkind="quality_overbudget"],
.fated-tavern-diagnostic-entry[data-diagnostic-subkind="control_economy_notice"] { color:var(--ci-text) }
.fated-char-diagnostics ul { margin:5px 0 0; padding-inline-start:18px; color:var(--ci-text-secondary) }
.fated-char-raw { padding:6px 9px; border:1px dashed var(--ci-border); border-radius:8px; background:var(--ci-input); color:var(--ci-text-secondary); font-size:.84em }
.fated-char-raw pre { max-height:12rem; overflow:auto; color:inherit }
.fated-char-body > .fated-actions { justify-content:flex-end; margin:0 }
@media (max-width:520px) { .fated-char-stats { grid-template-columns:repeat(auto-fit,minmax(62px,1fr)); gap:4px } .fated-char-resources { grid-template-columns:1fr } .fated-char-mini { width:52px } }
[data-fated-tavern-overlay] .fated-instance button:not([data-sandbox-mount] *):not([data-tone="danger"]) {
  background:var(--ci-surface-raised); border-color:var(--ci-border); color:var(--ci-text-secondary);
}
[data-fated-tavern-overlay] .fated-instance button:not([data-sandbox-mount] *):not([data-tone="danger"]):hover {
  background:var(--ci-primary-soft); border-color:var(--ci-primary); color:var(--ci-primary);
}

/* ---------- toast ---------- */
.fated-toast {
  position:fixed; z-index:2147483647; top:max(16px,env(safe-area-inset-top)); right:16px; width:min(380px,calc(100vw - 32px));
  padding:12px 14px; border:1px solid var(--drawer-border); border-inline-start:3px solid var(--notice-color,var(--blue-text)); border-radius:12px;
  background:var(--popover-bg); backdrop-filter:blur(16px); color:var(--text); box-shadow:0 16px 44px rgba(0,0,0,.55);
  pointer-events:auto; overflow-wrap:anywhere; max-height:calc(100dvh - 32px); overflow:auto;
}
.fated-toast[data-tone="success"] { --notice-color:var(--ci-success) }
.fated-toast[data-tone="error"] { --notice-color:var(--red-text) }
.fated-toast[data-tone="warning"] { --notice-color:var(--gold) }
.fated-toast header { display:flex; align-items:center; gap:8px; color:var(--notice-color,var(--blue-text)) }
.fated-toast header span { display:grid; place-items:center; width:1.4em; height:1.4em; border:1px solid currentColor; border-radius:50%; font-weight:bold }
.fated-toast p { margin:6px 0; white-space:pre-wrap; color:var(--text-soft) }
.fated-toast-issues { border-top:1px solid var(--line); margin-top:8px; padding-top:8px }
.fated-toast-issues h4 { margin:0; color:var(--text-key) }
.fated-toast-issues ul { margin:4px 0; padding-inline-start:1.5em }
.fated-toast-raw { margin-top:8px; border-top:1px solid var(--line); padding-top:8px }
.fated-toast-raw summary { display:list-item; cursor:pointer; color:var(--text-key) }
.fated-toast-raw summary:focus-visible { outline:2px solid var(--focus); outline-offset:2px }
.fated-toast-raw pre { margin:6px 0 0; padding:8px; max-height:min(12rem,35dvh); overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--text); background:var(--field); border-radius:6px }
.fated-toast footer { display:flex; justify-content:flex-end; gap:6px; margin-top:8px }
.fated-toast footer:has(button:not([hidden])) { border-top:1px solid var(--line); padding-top:8px }
.fated-toast footer button[data-toast-stop] { padding:4px 10px; font-size:.82em; border-color:rgb(224 108 117 / .55); background:rgb(224 108 117 / .16); color:var(--red-text) }
.fated-toast footer button[data-toast-stop]:hover:not(:disabled) { border-color:var(--red-text); background:rgb(224 108 117 / .28) }

/* ---------- switch ---------- */
[data-fated-tavern-overlay] .switch { position:relative; flex:none; display:inline-flex; align-items:center; width:42px; height:22px; margin-left:auto; cursor:pointer }
[data-fated-tavern-overlay] .switch input { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; cursor:pointer }
[data-fated-tavern-overlay] .switch-track { position:absolute; inset:0; border:1px solid var(--line-mid); border-radius:999px; background:var(--row-bg); box-shadow:inset 0 1px 3px rgba(0,0,0,.45); transition:background-color .18s ease, border-color .18s ease; pointer-events:none }
[data-fated-tavern-overlay] .switch-track::after { content:""; position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%; background:var(--text-muted); box-shadow:0 1px 3px rgba(0,0,0,.55); transition:transform .18s cubic-bezier(.23,1,.32,1), background-color .18s ease }
[data-fated-tavern-overlay] .switch input:checked + .switch-track { background:rgb(var(--accent-rgb) / .28); border-color:var(--gold) }
[data-fated-tavern-overlay] .switch input:checked + .switch-track::after { transform:translateX(20px); background:var(--gold-bright) }
[data-fated-tavern-overlay] .switch input:focus-visible + .switch-track { outline:2px solid var(--focus); outline-offset:2px }
@media (prefers-reduced-motion:reduce) { [data-fated-tavern-overlay] .switch-track, [data-fated-tavern-overlay] .switch-track::after { transition:none } }

/* ---------- sandbox game root keeps its own theme & layout variables ---------- */
[data-fated-tavern-overlay] [data-sandbox-mount]:not(:empty) { min-width:0; min-height:0; flex:1; }
[data-fated-tavern-overlay] [data-sandbox-mount] > .fated-tactical-root { height:100%; }
[data-fated-tavern-overlay] [data-sandbox-mount] .ft-app:not(.is-expanded):not(.ft-fullscreen):not(:fullscreen) { height:100%; min-height:0; border-radius:0; }
[data-fated-tavern-overlay] .fated-tactical-root {
  --font-display:"Noto Serif SC", "Source Han Serif SC", serif;
  --font-body:"Noto Sans SC",'PingFang SC','Microsoft YaHei',system-ui,sans-serif; min-height:0;
}
[data-fated-tavern-overlay] .fated-tactical-root > .game-layout { container:fated-board / inline-size; padding:0 }
[data-fated-tavern-overlay] .game-header { border-inline-start:3px solid var(--gold) }
[data-fated-tavern-overlay] .battle-main,[data-fated-tavern-overlay] .battle-sidebar { min-width:0 }
@container fated-board (max-width:850px) { [data-fated-tavern-overlay] .game-columns { grid-template-columns:minmax(0,1fr) } }
@media (max-width:660px),(max-height:460px) {
  .fated-tavern-panel { inset:6px !important; width:auto; height:auto; min-width:0; min-height:0 }
  .fated-tavern-header { cursor:default; touch-action:auto }
  [data-fated-tavern-overlay] button:not([data-sandbox-mount] *) { min-height:34px }
}
@media (max-width:640px) and (orientation:portrait) {
  .fated-tavern-panel { inset:4px !important; }
  .fated-tavern-header { height:36px; min-height:36px; padding:0 6px 0 10px; gap:4px; }
  .fated-header-brand { gap:5px; }
  .fated-tavern-header strong { font-size:.85rem; letter-spacing:.02em; }
  .fated-tavern-version { min-height:20px !important; padding:1px 6px !important; font-size:.68em !important; }
  .fated-tavern-header-tools { gap:3px; }
  .fated-tavern-header-tools .fated-tool-label { display:none; }
  .fated-tavern-header-tools > :is(.fated-tavern-theme, .fated-header-settings, .fated-drawer-menu) {
    min-width:28px !important; width:28px; height:28px; min-height:28px !important;
    padding:0 !important; border-radius:8px !important; font-size:.86em;
  }
  .fated-tavern-fullscreen, .fated-header-win {
    min-width:26px !important; width:26px; height:26px; min-height:26px !important;
  }
  .fated-header-divider { margin:0 1px; height:14px; }
  .fated-drawer-shell { width:min(100%, 420px); min-width:0; }
  .fated-sandbox-home[data-page="sandbox"] {
    grid-template-columns:auto minmax(0, 1fr);
    grid-template-rows:minmax(0, 1fr) auto auto;
  }
  [data-page="sandbox"] > .fated-actions {
    grid-column:1; grid-row:2; flex-wrap:nowrap; gap:4px;
    min-height:30px; padding:2px 6px;
  }
  [data-page="sandbox"] > .fated-actions > button {
    min-height:24px !important; padding:1px 8px; font-size:.72rem; white-space:nowrap;
  }
  [data-page="sandbox"] > .fated-actions > .fated-bar-more {
    display:inline-flex; align-items:center; justify-content:center;
    min-height:22px; padding:1px 7px; border:1px solid var(--line-mid); border-radius:999px;
    background:rgb(255 255 255 / .04); color:var(--text-soft); font-size:.7rem;
    cursor:pointer; user-select:none; white-space:nowrap;
  }
  [data-page="sandbox"]:not([data-bar-expanded="true"]) > .fated-actions > label.fated-bar-toggle {
    display:none;
  }
  [data-page="sandbox"] > [data-status] {
    grid-column:2; grid-row:2; border-top:1px solid var(--line-mid);
    padding:2px 8px 2px 4px; font-size:.68rem; line-height:26px; text-align:right;
  }
  .fated-sandbox-home[data-page="sandbox"][data-bar-expanded="true"] {
    grid-template-columns:minmax(0, 1fr);
    grid-template-rows:minmax(0, 1fr) auto auto auto;
  }
  [data-page="sandbox"][data-bar-expanded="true"] > .fated-actions {
    flex-wrap:wrap;
  }
  [data-page="sandbox"][data-bar-expanded="true"] > [data-status] {
    grid-column:1; grid-row:3; border-top:1px solid var(--line);
    padding:2px 8px 4px; line-height:1.35; text-align:left; white-space:normal;
  }
  [data-page="sandbox"] > [data-mvu-settlement] {
    grid-column:1 / -1; grid-row:4; margin:4px 8px 6px; padding:6px 8px;
  }
}
`;

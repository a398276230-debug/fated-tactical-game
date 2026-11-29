export const THEMES = { amethyst: '紫晶', 'night-gold': '夜金', 'frost-silver': '霜银' };
export const THEME_KEY = 'fated-tactical/theme';
export const THEME_EVENT = 'fated-tactical:theme-change';
export const isTheme = value => Object.hasOwn(THEMES, value);

export function readTheme(storage, fallback = 'amethyst') {
  try {
    const value = storage?.getItem(THEME_KEY);
    if (isTheme(value)) return value;
  } catch { /* Browser storage can be unavailable. */ }
  return fallback;
}

export function setTheme(doc, storage, theme) {
  if (!isTheme(theme)) return;
  try { storage?.setItem(THEME_KEY, theme); } catch { /* Apply for this session. */ }
  doc.dispatchEvent(new doc.defaultView.CustomEvent(THEME_EVENT, { detail: { theme } }));
}

export function makeThemeSelect(doc, theme, onChange) {
  const select = doc.createElement('select');
  select.setAttribute('data-fated-theme-select', '');
  select.setAttribute('aria-label', '艺术风格');
  for (const [value, label] of Object.entries(THEMES)) {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  select.value = theme;
  select.onchange = () => onChange(select.value);
  return select;
}

// icons.js -- standard icons: SF Symbols in the iOS app, the matching Material Symbols everywhere else.
// Meant for core (shared by Moonshot and Ridgeline); each app passes its own name map.
//
// An icon is an element <i class="ic" data-icon="sun"></i> (or icon('sun') for the HTML). It is drawn
// in currentColor through a CSS mask, so colors, opacity and the night theme apply as to text.
//   - iOS app (the Icons plugin, ios/App/App/IconsPlugin.swift): each SF Symbol is rendered natively
//     at start (UIImage(systemName:)). SF Symbols are licensed for Apple platforms only, so none ships
//     in the web files.
//   - Web and Android: Material Symbols (Apache 2.0) from <base>/<material name>.svg, kept in the repo.
// Until the native images arrive (a few ms), the Material ones show.

const CSS = `
.ic { display: inline-block; flex: none; width: 24px; height: 24px; background: currentColor;
  -webkit-mask: var(--ic) center / contain no-repeat; mask: var(--ic) center / contain no-repeat; }
`;

let sheet = null;

/** The HTML for one icon. */
export const icon = (name, cls = '') => `<i class="ic${cls ? ` ${cls}` : ''}" data-icon="${name}" aria-hidden="true"></i>`;

/**
 * map: {name: {sf: 'sun.max', md: 'light_mode'}}. base: where the Material SVGs are (relative to the page).
 * weight: the SF Symbol weight ('regular', 'medium', 'semibold', ...).
 */
export async function initIcons(map, { base = 'icons/md', weight = 'regular' } = {}) {
  if (!sheet) {
    sheet = document.createElement('style');
    sheet.id = 'icon-css';
    document.head.append(sheet);
  }
  const rules = src => Object.entries(src).map(([k, u]) => `.ic[data-icon="${k}"] { --ic: url("${u}"); }`).join('\n');
  const md = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, `${base}/${v.md}.svg`]));
  sheet.textContent = CSS + rules(md);

  const C = window.Capacitor;
  if (!C?.nativePromise || !C.PluginHeaders?.some(h => h.name === 'Icons')) return 'material';
  try {
    const names = [...new Set(Object.values(map).map(v => v.sf).filter(Boolean))];
    const { images = {} } = await C.nativePromise('Icons', 'render', { names, pointSize: 24, weight });
    const sf = {};
    for (const [k, v] of Object.entries(map)) sf[k] = images[v.sf] ? `data:image/png;base64,${images[v.sf]}` : md[k];
    sheet.textContent = CSS + rules(sf);
    return 'sf';
  } catch (e) {
    console.warn('icons: SF Symbols not rendered', e?.message || e);
    return 'material';
  }
}

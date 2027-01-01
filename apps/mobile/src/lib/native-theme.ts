/** Explicit light counterparts to the established dark visual tokens.
 * Geometry, text and financial values are never transformed.
 */
export type NativeTheme = 'dark' | 'light';
type Role = 'text' | 'background' | 'border';

const textGroups: Record<string, string[]> = {
  '#0f172a': ['#e8edff','#f4f7ff','#f8fafc','#f1f5f9','#e2e8f0'],
  '#334155': ['#cbd5e1','#b9c3dd','#b5c3d6','#aebbd1','#a8b3cf','#9fb1c9','#9aa7c7','#94a3b8','#9ca3af'],
  '#475569': ['#6b7494','#65708d','#65718e','#77839f','#7f8ba8','#74809e','#9aabc2','#6b7280'],
  '#0f766e': ['#14b8a6','#2dd4bf','#5eead4','#6ee7d8','#8fded6','#92e9d9','#99f6e4','#67e8d5','#73e4c4','#ccfbf1','#10b981'],
  '#1d4ed8': ['#a8d5ff'],
  '#92400e': ['#d6b95a','#d6c48b','#fbbf24','#fcd34d','#fde68a','#fed7aa','#ffd499','#fff7d6','#f59e0b'],
  '#b91c1c': ['#f87171','#fecaca','#fda4af','#fecdd3','#f43f5e'],
  '#6d28d9': ['#c4b5fd','#e9d5ff','#a78bfa'],
};
const backgroundGroups: Record<string, string[]> = {
  '#f1f5f9': ['#0b1020','#0c1322','#0d1424','#0d1426','#10182a','#11182a'],
  '#ffffff': ['#111d2d','#131a2e','#102338','#101e31'],
  '#e9eff7': ['#142338','#161d31','#172033','#18233b'],
  '#ccfbf1': ['#052e2b','#072f2d','#0b2728','#0d1d27','#0d1e25','#0d2928','#102c31','#123338','#123e42','#22404a'],
  '#ffedd5': ['#271a08','#291f0b','#2a1714','#2a1d06','#34261a','#351f18'],
  '#ffe4e6': ['#2b1118','#3b1620','#3b171c','#361726'],
  '#ede9fe': ['#26202d'],
};
const borderGroups: Record<string, string[]> = {
  '#cbd5e1': ['#243049','#26324b','#33415f','#34465e','#36516c','#3b4865','#416477','#475569','#526781','#587496','#658cb3','#6686a8'],
  '#0f766e': ['#0d9488','#0f766e','#14b8a6','#155e75','#1f6f69','#67e8d5','#73e4c4'],
  '#c2410c': ['#7c2d12','#854d0e','#a16207','#ba884d','#f59e0b'],
  '#be123c': ['#7f1d1d','#b91c1c','#e11d48','#9f3451'],
  '#7c3aed': ['#413060','#51405e','#6d28d9'],
};
const reverse = (groups: Record<string, string[]>) => new Map(Object.entries(groups).flatMap(([target, sources]) => sources.map(source => [source, target])));
const colors = { text: reverse(textGroups), background: reverse(backgroundGroups), border: reverse(borderGroups) };
export function themeColor(value: string, role: Role, scheme: NativeTheme): string {
  if (scheme === 'dark') return value;
  return colors[role].get(value.toLowerCase()) ?? value;
}
export function themeStyle<T extends object>(style: T, scheme: NativeTheme): T {
  if (scheme === 'dark') return style;
  return Object.fromEntries(Object.entries(style).map(([key,value]) => {
    const role = key === 'color' || key === 'tintColor' ? 'text' : key === 'backgroundColor' ? 'background' : /^border.*Color$/.test(key) ? 'border' : null;
    return [key, role && typeof value === 'string' ? themeColor(value, role, scheme) : value];
  })) as T;
}
export function themeStyles<T extends Record<string, object>>(styles: T, scheme: NativeTheme): T {
  if (scheme === 'dark') return styles;
  return Object.fromEntries(Object.entries(styles).map(([key, style]) => [key, themeStyle(style, scheme)])) as T;
}

export type ThemePreference = NativeTheme | 'system';
export function parseThemePreference(value: string | null): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

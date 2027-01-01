import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('Android and iOS follow the device appearance rather than forcing dark mode', () => {
  const config = JSON.parse(readFileSync(resolve(__dirname, '../../../app.json'), 'utf8'));
  expect(config.expo.userInterfaceStyle).toBe('automatic');
});
test('authenticated navigation includes the workspace and reports in the actual app entry', () => {
  const entry = readFileSync(resolve(__dirname, '../../../App.tsx'), 'utf8');
  expect(entry).toContain('<WorkspaceNavigation ');
  expect(entry).toContain('<ReportsScreen />');
  expect(existsSync(resolve(__dirname, '../../screens/ReportsScreen.tsx'))).toBe(true);
});

import { themeColor, themeStyle } from '../native-theme';
test('appearance preserves geometry and contrasting primary button text', () => {
  const original = { color: '#f4f7ff', backgroundColor: '#111d2d', borderColor: '#34465e', flex: 1 };
  expect(themeStyle(original, 'light')).toEqual({ color:'#0f172a', backgroundColor:'#ffffff', borderColor:'#cbd5e1', flex:1 });
  expect(themeStyle(original, 'dark')).toBe(original);
  expect(themeStyle({color:'#06231f',backgroundColor:'#14b8a6'},'light')).toEqual({color:'#06231f',backgroundColor:'#14b8a6'});
  expect(themeColor('#fda4af','text','light')).toBe('#b91c1c');
  expect(themeColor('#5eead4','text','light')).toBe('#0f766e');
});

import { parseThemePreference } from '../native-theme';
test('saved appearance accepts only the supported three modes', () => {
  expect(['light','dark','system','invalid',null].map(parseThemePreference)).toEqual(['light','dark','system','system','system']);
});

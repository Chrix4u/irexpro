import { useMemo } from 'react';
import { useColorScheme, StyleSheet } from 'react-native';
import { themeStyles } from './native-theme';
export function useNativeTheme() {
  return useColorScheme() === 'light' ? 'light' : 'dark';
}
/** Keep the dark styles as the source of truth; derive light styles without mutating them. */
export function useThemedStyles<T extends StyleSheet.NamedStyles<T>>(styles: T): T {
  const scheme = useNativeTheme();
  return useMemo(() => themeStyles(styles as Record<string, object>, scheme) as T, [styles, scheme]);
}

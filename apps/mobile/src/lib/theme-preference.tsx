import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Appearance } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { parseThemePreference, type ThemePreference } from './native-theme';

const key = 'irexpro-appearance';
const Context = createContext<{ preference: ThemePreference; choose: (value: ThemePreference) => void }>({ preference: 'system', choose: () => {} });

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<ThemePreference>('system');
  const manuallyChosen = useRef(false);
  const writes = useRef(Promise.resolve());
  useEffect(() => {
    let active = true;
    void SecureStore.getItemAsync(key).then(raw => {
      if (!active || manuallyChosen.current) return;
      const next = parseThemePreference(raw);
      Appearance.setColorScheme(next === 'system' ? 'unspecified' : next);
      setPreference(next);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  function choose(value: ThemePreference) {
    manuallyChosen.current = true;
    Appearance.setColorScheme(value === 'system' ? 'unspecified' : value);
    setPreference(value);
    writes.current = writes.current.then(() => SecureStore.setItemAsync(key, value)).catch(() => {});
  }
  return <Context.Provider value={{ preference, choose }}>{children}</Context.Provider>;
}
export function useThemePreference() { return useContext(Context); }

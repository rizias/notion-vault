import { useCallback, useEffect, useState } from 'react';
import { getActiveApiProfile } from '@web/api/client.ts';
import { currentLocation, type NavigationEntry, sessionBounds } from './appRoute.ts';
import { saveLastRoute } from './uiPersistence.ts';

export const useThemeSync = () => {
  const [dark, setDark] = useState(() => localStorage.getItem('nv-theme') === 'dark');
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    const light = document.getElementById('hljs-light');
    const darkLink = document.getElementById('hljs-dark');
    if (light instanceof HTMLLinkElement) light.disabled = dark;
    if (darkLink instanceof HTMLLinkElement) darkLink.disabled = !dark;
    localStorage.setItem('nv-theme', dark ? 'dark' : 'light');
  }, [dark]);
  return { dark, toggleTheme: () => setDark((d) => !d) };
};

export const useKeyboardNav = (
  setSearchOpen: React.Dispatch<React.SetStateAction<boolean>>,
  navigateHistory: (delta: -1 | 1) => void,
) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        navigateHistory(-1);
      } else if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault();
        navigateHistory(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigateHistory, setSearchOpen]);
};

export function useRouteHistory(navGenRef: React.RefObject<number>, setPageLoading: (next: boolean) => void) {
  const [entry, setEntry] = useState<NavigationEntry | null>(null);
  useEffect(() => {
    const changed = () => {
      navGenRef.current += 1;
      setPageLoading(false);
      const current = currentLocation(getActiveApiProfile() ?? '').entry;
      if (current) saveLastRoute(current);
      setEntry(current);
    };
    window.addEventListener('nvault:urlchange', changed);
    return () => {
      window.removeEventListener('nvault:urlchange', changed);
    };
  }, [navGenRef, setPageLoading]);
  const navigateHistory = useCallback((delta: -1 | 1) => {
    const bounds = sessionBounds(currentLocation(getActiveApiProfile() ?? '').entry);
    if (delta === -1 ? bounds.canGoBack : bounds.canGoForward) window.history.go(delta);
  }, []);
  return { entry, navigateHistory, ...sessionBounds(entry) };
}

import { useEffect, useState } from 'react';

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

import { useCallback, useEffect, useState } from 'react';
import {
  cachedZhMessages,
  enMessages,
  initialLocale,
  loadZhMessages,
  type Locale,
  type Messages,
} from './i18n';

/** Dark mode, kept in this browser and shared by both pages. */
export function useDark(): [boolean, (dark: boolean) => void] {
  const [dark, setDark] = useState<boolean>(() => {
    const saved = localStorage.getItem('aq-dark');
    if (saved !== null) return saved === '1';
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  });
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    localStorage.setItem('aq-dark', dark ? '1' : '0');
  }, [dark]);
  return [dark, setDark];
}

/** The language, kept in this browser and shared by both pages. */
export function useLanguage(
  title: (t: Messages) => string,
  onError: (message: string) => void,
): { locale: Locale; t: Messages; switchLocale: (next: Locale) => void } {
  const [locale, setLocale] = useState<Locale>(initialLocale);
  // zh-TW ships as its own chunk (see i18n.ts). ui/boot.tsx preloads it
  // before first render when it was the saved language, so this is
  // normally ready; English is the honest fallback until it lands.
  const [t, setT] = useState<Messages>(() =>
    initialLocale() === 'zh-TW' ? (cachedZhMessages() ?? enMessages) : enMessages,
  );
  const docTitle = title(t);
  useEffect(() => {
    // Keep the document language/title in step with the UI language:
    // screen readers, browser translation and the tab title must not
    // claim zh-Hant while the interface is in English (or vice versa).
    document.documentElement.lang = locale === 'zh-TW' ? 'zh-Hant' : 'en';
    document.title = docTitle;
  }, [locale, docTitle]);
  const switchLocale = useCallback(
    (next: Locale) => {
      if (next === 'en') {
        setT(enMessages);
        setLocale('en');
        localStorage.setItem('aq-locale', 'en');
        return;
      }
      // Only switch (and only save the choice) once the zh chunk really
      // loaded; otherwise the saved language and the screen would
      // disagree on the next visit.
      void loadZhMessages()
        .then((messages) => {
          setT(messages);
          setLocale('zh-TW');
          localStorage.setItem('aq-locale', 'zh-TW');
        })
        .catch(() => onError(t.connectError));
    },
    [onError, t],
  );
  return { locale, t, switchLocale };
}

/** A short message that goes away by itself. */
export function useNotice(): [string, (text: string) => void] {
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  return [notice, setNotice];
}

"use client";

import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatDateLong } from "@/app/lib/api";
import { isLanguage, languages, translator, type Language, type Translator } from "@/app/lib/messages";
import { translateTerm } from "@/app/lib/terms";

const storageKey = "panchang.language";
const LanguageContext = createContext<{
  language: Language;
  setLanguage: (language: Language) => void;
  t: Translator;
  term: (value: string) => string;
  formatDateLong: (iso: string) => string;
} | null>(null);

// Render server defaults during hydration, then read client-only preferences.
const subscribe = () => () => {};
export function useHydrated() {
  return useSyncExternalStore(subscribe, () => true, () => false);
}

function savedLanguage(): Language {
  try {
    const saved = localStorage.getItem(storageKey);
    if (isLanguage(saved)) return saved;
  } catch {
    // Switching languages still works in memory.
  }
  return "en";
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const hydrated = useHydrated();
  const [selected, changeLanguage] = useState<Language | null>(null);
  const language = selected ?? (hydrated ? savedLanguage() : "en");

  const value = useMemo(() => ({
    language,
    setLanguage(next: Language) {
      changeLanguage(next);
      try {
        localStorage.setItem(storageKey, next);
      } catch {
        // Persistence is optional.
      }
    },
    t: translator(language),
    term: (name: string) => translateTerm(language, name),
    formatDateLong: (iso: string) => formatDateLong(iso, language)
  }), [language]);

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = `${value.t("Panchang")} — ${value.t("Vedic Almanac")}`;
  }, [language, value]);

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage() {
  const context = useContext(LanguageContext);
  if (!context) throw new Error("Missing LanguageProvider");
  return context;
}

export function LanguagePicker() {
  const { language, setLanguage, t } = useLanguage();
  return (
    <label className="language-picker">
      <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6">
        <circle cx="12" cy="12" r="10" />
        <ellipse cx="12" cy="12" rx="4.5" ry="10" />
        <path d="M2 12h20" />
      </svg>
      <select
        aria-label={t("Language")}
        value={language}
        onChange={({ target }) => {
          if (isLanguage(target.value)) setLanguage(target.value);
        }}
      >
        {Object.entries(languages).map(([code, name]) => (
          <option key={code} lang={code} value={code}>{name}</option>
        ))}
      </select>
    </label>
  );
}

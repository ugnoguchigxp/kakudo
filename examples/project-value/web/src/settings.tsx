import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { status as readStatus } from "./api";
import type { Judge, Language, Status } from "./contracts";

export type Translate = (ja: string, en: string) => string;
type Settings = {
  language: Language;
  setLanguage: (language: Language) => void;
  model: string;
  setModel: (model: string) => void;
  mode: Judge["mode"];
  setMode: (mode: Judge["mode"]) => void;
  status: Status | null;
  checking: boolean;
  refresh: () => void;
  t: Translate;
};
const Context = createContext<Settings | null>(null);

function read(key: string, fallback: string) {
  try {
    return localStorage.getItem("kakudo-project-value-" + key) || fallback;
  } catch {
    return fallback;
  }
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState<Language>(() => read("language", "ja") === "en" ? "en" : "ja");
  const [model, setModel] = useState(() => read("model", ""));
  const [mode, setMode] = useState<Judge["mode"]>(() => {
    const value = read("mode", "review-only");
    return value === "improvement-request" || value === "reevaluation" ? value : "review-only";
  });
  const [status, setStatus] = useState<Status | null>(null);
  const [checking, setChecking] = useState(true);
  const [check, setCheck] = useState(0);
  useEffect(() => {
    document.documentElement.lang = language;
    try {
      localStorage.setItem("kakudo-project-value-language", language);
      localStorage.setItem("kakudo-project-value-model", model);
      localStorage.setItem("kakudo-project-value-mode", mode);
    } catch {
      // The workbench still works when browser storage is unavailable.
    }
  }, [language, model, mode]);
  useEffect(() => {
    const abort = new AbortController();
    setChecking(true);
    readStatus(abort.signal).then(setStatus, () => { if (!abort.signal.aborted) setStatus(null); })
      .finally(() => { if (!abort.signal.aborted) setChecking(false); });
    return () => abort.abort();
  }, [check]);
  return <Context.Provider value={{ language, setLanguage, model, setModel, mode, setMode, status, checking,
    refresh: () => setCheck(value => value + 1), t: (ja, en) => language === "ja" ? ja : en }}>
    {children}
  </Context.Provider>;
}

export function useSettings() {
  const settings = useContext(Context);
  if (!settings) throw new Error("SettingsProvider is required.");
  return settings;
}

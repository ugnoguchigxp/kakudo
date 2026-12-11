import { createRootRoute, createRoute, createRouter, Link, RouterProvider } from "@tanstack/react-router";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { createRoot } from "react-dom/client";
import { type Judge } from "./contracts";
import { SettingsProvider, useSettings } from "./settings";
import { Workbench } from "./workbench";
import "./styles.css";
import "./layout.css";

function SettingsPage() {
  const { t, language, setLanguage, model, setModel, mode, setMode, status, checking, refresh } = useSettings();
  return <main className="demo-shell evaluator-shell value-page">
    <header className="value-page-heading">
      <h1 className="demo-title">{t("設定", "Settings")}</h1>
      <Link to="/" className="demo-button"><ArrowLeft className="icon" />{t("評価へ戻る", "Back to evaluation")}</Link>
    </header>
    <section className="evaluator-panel">
      <div className="evaluator-panel-header"><h2>Codex CLI</h2>
        <button type="button" className="demo-button variant-outline" onClick={refresh} disabled={checking}>
          <RefreshCw className="icon" />{t("接続を確認", "Check connection")}
        </button>
      </div>
      <p role="status">{checking ? t("接続を確認しています…", "Checking connection…") : !status ?
        t("ローカルアプリに接続できません。", "The local app is unavailable.") : !status.installed ?
          t("Codex CLI が見つかりません。", "Codex CLI was not found.") : status.authenticated ?
            t("Codex CLI にログイン済みです。", "Codex CLI is signed in.") :
            t("Codex CLI でログインしてください。", "Sign in to Codex CLI.")}
        {status?.version ? " · " + status.version : ""}
      </p>
      <div className="settings-grid">
        <div className="settings-field">
          <label htmlFor="value-codex-model">{t("モデル", "Model")}</label>
          <input id="value-codex-model" aria-describedby="value-codex-model-help" className="demo-input"
            value={model} maxLength={80} onChange={event => setModel(event.target.value)}
            placeholder={status?.default_model ?? t("利用可能なモデルを自動選択", "Choose an available model")} />
          <small id="value-codex-model-help">{t("空欄の場合は利用可能なモデルを自動選択します。",
            "Leave blank to select an available model.")}</small>
        </div>
        <label className="settings-field">
          <span>{t("評価モード", "Evaluation mode")}</span>
          <select value={mode} onChange={event => setMode(event.target.value as Judge["mode"])}>
            <option value="review-only">{t("評価", "Review")}</option>
            <option value="improvement-request">{t("改善案を重視", "Focus on improvements")}</option>
            <option value="reevaluation">{t("再評価を重視", "Focus on reevaluation")}</option>
          </select>
        </label>
        <label className="settings-field">
          <span>{t("表示言語", "Display language")}</span>
          <select value={language} onChange={event => setLanguage(event.target.value === "en" ? "en" : "ja")}>
            <option value="ja">日本語</option><option value="en">English</option>
          </select>
        </label>
      </div>
    </section>
  </main>;
}

const root = createRootRoute();
const router = createRouter({
  basepath: "/project-value",
  routeTree: root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: Workbench }),
    createRoute({ getParentRoute: () => root, path: "/index.html", component: Workbench }),
    createRoute({ getParentRoute: () => root, path: "/settings", component: SettingsPage }),
  ]),
});

declare module "@tanstack/react-router" {
  interface Register { router: typeof router }
}

createRoot(document.getElementById("root")!).render(<SettingsProvider><RouterProvider router={router} /></SettingsProvider>);

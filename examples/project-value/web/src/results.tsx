// The evaluation cards and activity layout are adapted from ProjectValueEvaluator.
import { BarChart3, BrainCircuit, CheckCircle2, Copy, LoaderCircle } from "lucide-react";
import { useState } from "react";
import { download } from "./api";
import { legacyAxisLabel, type Activity, type Coverage, type Evaluation, type Improvements, type UnreadReason } from "./contracts";
import { useSettings } from "./settings";

const percent = (value: number) => new Intl.NumberFormat(undefined, { style: "percent" }).format(value);
const signed = (value: number) => (value > 0 ? "+" : "") + value;

export function ActivityTimeline({ busy, events }: { busy: boolean; events: Activity[] }) {
  const { t } = useSettings();
  return <section className="evaluator-panel activity-panel">
    <div className="evaluator-panel-header">
      <h2>{t("実行の進捗", "Evaluation activity")}</h2>
      <BrainCircuit className="icon" />
    </div>
    {events.length === 0 ? <div className="empty-results compact">
      <p>{busy ? t("評価を開始しています…", "Starting evaluation…") : t("記録された進捗がありません。", "No activity recorded.")}</p>
    </div> : <div className="activity-timeline" role="log">
      {events.map(event => <article className="activity-event level-info" key={event.seq}>
        <div className="activity-event-header">
          <span className="demo-badge variant-outline">{event.phase}</span>
          <strong>{event.message}</strong>
          <small>#{event.seq} / {new Date(event.created_at).toLocaleTimeString()}</small>
        </div>
      </article>)}
    </div>}
  </section>;
}

export function EvidenceList({ title, items }: { title: string; items: string[] }) {
  return items.length > 0 && <section>
    <h3>{title}</h3>
    <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
  </section>;
}

function MaterialCoverage({ coverage }: { coverage?: Coverage }) {
  const { t } = useSettings();
  if (!coverage) return <p>{t("資料の収集状況は記録されていません。", "Material coverage was not recorded.")}</p>;
  const reasons: Record<UnreadReason, string> = {
    not_selected: t("選択外", "Not selected"),
    byte_budget: t("読取量の上限", "Read budget"),
    read_error: t("読取エラー", "Read error"),
    skip_binary: t("バイナリ", "Binary"),
    skip_link_or_special: t("対象外のファイル形式", "Unsupported file"),
    encoding: t("UTF-8 で読み取れない資料", "Unreadable as UTF-8"),
  };
  return <section aria-label={t("資料の収集範囲", "Material coverage")}>
    <h3>{t("資料の収集範囲", "Material coverage")}</h3>
    <ul>{coverage.areas.map(area => {
      const unread = Object.entries(area.unread).map(([reason, count]) => `${reasons[reason as UnreadReason]} ${count}`);
      return <li key={area.directory}>
        <b>{area.directory === "." ? t("ルート直下", "Project root") : area.directory}</b>
        {" · "}{t("候補", "Candidates")} {area.candidates}
        {" · "}{t("全文", "Full")} {area.full}
        {" · "}{t("一部", "Partial")} {area.partial}
        {" · "}{t("未取得", "Unread")} {area.candidates - area.full - area.partial}
        {unread.length > 0 && <>（{unread.join("、")}）</>}
        {area.discovered > area.candidates && <> · {t("探索済みで候補外", "Discovered outside catalog")} {area.discovered - area.candidates}</>}
        {area.unexplored && <> · {t("未探索の範囲あり", "Partially explored")}</>}
      </li>;
    })}</ul>
    {coverage.requests_outside_catalog > 0 && <p>
      {t("候補外の追加読取指定", "Read requests outside the catalog")} {coverage.requests_outside_catalog}
    </p>}
  </section>;
}

export function EvaluationResult({ evaluation, stored, selected, toggle, generate, generating, disableGenerate }: {
  evaluation: Evaluation;
  stored: boolean;
  selected: string[];
  toggle: (key: string) => void;
  generate: () => void;
  generating: boolean;
  disableGenerate: boolean;
}) {
  const { language, t } = useSettings();
  const { report, comparison, source_revision: revision, judge } = evaluation;
  const labels = new Map(report.dimensions.map(dimension => [
    dimension.key, "label" in dimension ? dimension.label : legacyAxisLabel(dimension.key, language),
  ]));
  return <>
    <dl className="kakudo-kpi-strip value-score-strip">
      <div>
        <dt>{t("総合点", "Overall score")}</dt>
        <dd>{report.overall_score == null ? t("未評価", "Unscored") : <>{report.overall_score}<small> / 100</small></>}</dd>
      </div>
      {"confidence" in report && <div>
        <dt>{t("確信度", "Confidence")}</dt>
        <dd>{percent(report.confidence)}</dd>
      </div>}
      <div>
        <dt>{t("比較元からの差", "Change from baseline")}</dt>
        <dd>{comparison?.overall_delta == null ? "—" : signed(comparison.overall_delta)}</dd>
      </div>
    </dl>
    {comparison?.changed_conditions.length ? <p className="evaluator-note blocked" role="status">
      {t("比較条件が異なります。", "Evaluation conditions differ.")} {comparison.changed_conditions.join("、")}
    </p> : null}
    <section className="evaluator-panel">
      <div className="evaluator-panel-header">
        <div><h2>{t("評価軸ごとの結果", "Dimension scores")}</h2><p>{report.summary}</p></div>
        <BarChart3 className="icon" />
      </div>
      <div className="dimension-list">
        {report.dimensions.map(dimension => {
          const label = labels.get(dimension.key) ?? dimension.key;
          const active = selected.includes(dimension.key);
          const delta = comparison?.dimension_deltas[dimension.key];
          return <div className={"dimension-row" + (active ? " selected" : "")} key={dimension.key}>
            <label className="dimension-select">
              <input type="checkbox" aria-label={t(label + "を選択", "Select " + label)} checked={active}
                onChange={() => toggle(dimension.key)} />
            </label>
            <div className="dimension-copy">
              <strong>{label}</strong>
              {"criterion" in dimension && <small className="dimension-criterion">{dimension.criterion}</small>}
              <span>{dimension.rationale}</span>
              {"metrics" in dimension && dimension.metrics.length > 0 && <ul className="dimension-indicators">
                {dimension.metrics.map((metric, index) => <li key={index}>
                  <strong>{metric.name}</strong>{" · "}{metric.value ?? t("未測定", "Unmeasured")}
                  {metric.value != null && metric.unit ? ` ${metric.unit}` : ""}
                  <small>{metric.basis}</small>
                </li>)}
              </ul>}
              {(dimension.evidence.length > 0 || dimension.concerns.length > 0) && <details className="dimension-evidence">
                <summary>{t("根拠と留意点", "Evidence and concerns")}</summary>
                <EvidenceList title={t("根拠", "Evidence")} items={dimension.evidence} />
                <EvidenceList title={t("留意点", "Concerns")} items={dimension.concerns} />
              </details>}
            </div>
            <div className="dimension-metrics">
              <b>{dimension.score ?? t("未評価", "Unscored")}</b>
              {"confidence" in dimension && <small>{percent(dimension.confidence)}</small>}
              {delta !== undefined && <small>{signed(delta)}</small>}
            </div>
          </div>;
        })}
      </div>
    </section>
    <section className="evaluator-panel evaluation-evidence">
      <div className="evaluator-panel-header">
        <h2>{t("根拠と未確認事項", "Evidence and open questions")}</h2>
        <button type="button" className="demo-button variant-outline" onClick={() => download(evaluation)}>
          {t("評価 JSON を保存", "Download evaluation JSON")}
        </button>
      </div>
      <p className="evaluation-meta">{stored ? t("記録済み", "Recorded") : t("未記録", "Not recorded")}
        {" · "}{judge.model}{" · "}{revision ?? t("コミット不明", "Commit unknown")}</p>
      <div className="evidence-grid">
        {"strengths" in report && <EvidenceList title={t("強み", "Strengths")} items={report.strengths} />}
        {"weaknesses" in report && <EvidenceList title={t("改善すべき点", "Weaknesses")} items={report.weaknesses} />}
        <EvidenceList title={t("未確認事項", "Not verified")} items={report.not_verified} />
        <EvidenceList title={t("次に集める証拠", "Next evidence")} items={report.next_evidence} />
        <EvidenceList title={t("前回から確認した変化", "Changes from baseline")} items={comparison?.observations ?? []} />
      </div>
      <details>
        <summary>{t("使った資料と評価条件", "Materials and evaluation conditions")}</summary>
        <p>{evaluation.profile.ideal}</p>
        <p>{evaluation.profile.primary_audience} / {evaluation.profile.target_workflow}</p>
        <p>{evaluation.rubric_version} / {evaluation.prompt_version} / {judge.mode}</p>
        <MaterialCoverage coverage={"coverage" in evaluation ? evaluation.coverage : undefined} />
        <ul>{evaluation.evidence.map(evidence => <li key={evidence.path}>
          {evidence.kind === "file_list" ? t("ファイル一覧", "File list") : evidence.path}
          {evidence.truncated && <> {t("（一部）", "(partial)")}</>}
          {" · "}<code title={evidence.sha256}>{evidence.sha256.slice(0, 12)}</code>
        </li>)}</ul>
      </details>
    </section>
    <section className="evaluator-panel improvement-action-panel">
      <div className="evaluator-panel-header">
        <div>
          <h2>{t("改善案を考える", "Propose improvements")}</h2>
          <p>{t("評価軸を選んで、その観点の改善案を作ります。", "Select the dimensions to improve.")}</p>
        </div>
        <BrainCircuit className="icon" />
      </div>
      <div className="improvement-action-row">
        <div className="selected-dimension-summary">
          {selected.length ? selected.map(key => labels.get(key) ?? key).join(" / ") :
            t("評価軸を選択してください。", "Select at least one dimension.")}
        </div>
        <button type="button" className="demo-button primary" onClick={generate} disabled={disableGenerate}>
          {generating ? <LoaderCircle className="icon evaluator-spin" /> : <BrainCircuit className="icon" />}
          {generating ? t("生成中…", "Generating…") : t("改善案を生成", "Generate improvements")}
        </button>
      </div>
    </section>
  </>;
}

export function ImprovementResults({ improvements, stored }: { improvements: Improvements; stored: boolean }) {
  const { language, t } = useSettings();
  const [copied, setCopied] = useState<string>();
  const [copyError, setCopyError] = useState(false);
  function axisLabel(key: string) {
    const label = "dimension_labels" in improvements ? improvements.dimension_labels[key] : undefined;
    return label && label !== key ? label : legacyAxisLabel(key, language);
  }
  async function copy(id: string, text: string) {
    setCopyError(false);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
    } catch {
      setCopyError(true);
    }
  }
  return <section className="focused-improvement-list">
    <div className="evaluator-panel-header">
      <div>
        <h2>{t("評価軸別の改善案", "Focused improvement ideas")}</h2>
        <p>{stored ? t("記録済み", "Recorded") : t("未記録", "Not recorded")}{" · "}{improvements.judge.model}</p>
      </div>
      <button type="button" className="demo-button variant-outline" onClick={() => download(improvements)}>
        {t("改善案 JSON を保存", "Download improvements JSON")}
      </button>
    </div>
    {copyError && <p role="alert">{t("依頼文をコピーできませんでした。", "Could not copy the request.")}</p>}
    {improvements.ideas.map(idea => <article className="focused-improvement-card" key={idea.id}>
      <div className="focused-improvement-card-header">
        <div>
          <div className="focused-improvement-dimensions">{idea.target_dimensions.map(key =>
            <span className="demo-badge variant-outline" key={key}>{axisLabel(key)}</span>)}</div>
          <h3>{idea.title}</h3><p>{idea.summary}</p>
        </div>
      </div>
      <section className="focused-improvement-agent-request">
        <div className="focused-improvement-section-header">
          <h4>{t("実行依頼文", "Implementation request")}</h4>
          <button type="button" className="demo-button secondary" onClick={() => void copy(idea.id, idea.agent_prompt)}>
            {copied === idea.id ? <CheckCircle2 className="icon" /> : <Copy className="icon" />}
            {copied === idea.id ? t("コピーしました", "Copied") : t("依頼文をコピー", "Copy request")}
          </button>
        </div>
        <pre>{idea.agent_prompt}</pre>
      </section>
      <div className="focused-improvement-lower">
        <div className="focused-improvement-lower-main">
          <EvidenceList title={t("実装の焦点", "Implementation focus")} items={idea.implementation_focus} />
          <EvidenceList title={t("確認項目", "Acceptance checks")} items={idea.acceptance_criteria} />
          <EvidenceList title={t("元の評価の根拠", "Evidence from evaluation")} items={idea.evidence} />
        </div>
        <section className="focused-improvement-effect">
          <h4>{t("期待される変化", "Expected outcome")}</h4>
          <p>{idea.expected_outcome}</p>
          {"score_impacts" in idea && idea.score_impacts.map(impact => <div className="focused-improvement-score-impact" key={impact.dimension_key}>
            <strong>{axisLabel(impact.dimension_key)}</strong>
            <span>{impact.current_score} → {impact.expected_score_after}</span>
            <p>{impact.rationale}</p>
          </div>)}
        </section>
      </div>
    </article>)}
  </section>;
}

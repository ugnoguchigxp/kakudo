import { AlertTriangle, BarChart3, BrainCircuit, FolderOpen, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { browse, evaluate, generate, openFile } from "./api";
import { axisLabel, defaultDimensions, evaluationVersion, improvementsVersion, labels,
  type Activity, type Dimension, type Evaluation, type Improvements, type Language, type Meta, type Panel,
  type Profile, type Selection, type Stored } from "./contracts";
import { ActivityTimeline, EvaluationResult, ImprovementResults } from "./results";
import { useSettings } from "./settings";

type View = {
  evaluation?: Evaluation;
  evaluationRecord?: Meta;
  basis?: string;
  projectId?: string | null;
  improvements?: Improvements;
  improvementRecord?: Meta;
};

function defaultProfile(name: string, language: Language): Profile {
  return {
    name,
    ideal: language === "ja" ? "利用者が対象業務を完了でき、根拠をもとに継続して改善できる。" :
      "Users can complete their main workflow and use evidence to guide improvements.",
    primary_audience: language === "ja" ? "このソフトウェアの利用者と開発者" : "Users and developers of this software",
    target_workflow: language === "ja" ? "対象業務を完了し、次の改善を判断する。" : "Complete the workflow and identify the next improvement.",
    non_goals: [],
    dimensions: [...defaultDimensions],
  };
}

function ProfileForm({ profile, update, disabled }: { profile: Profile; update: (profile: Profile) => void; disabled: boolean }) {
  const { t, language } = useSettings();
  const fields = [
    ["name", t("プロジェクト名", "Project name")], ["ideal", t("目標", "Project goal")],
    ["primary_audience", t("対象利用者", "Intended users")], ["target_workflow", t("対象業務", "Target workflow")],
  ] as const;
  const [nonGoals, setNonGoals] = useState(profile.non_goals.join("\n"));
  return <details className="value-profile">
    <summary>{t("評価条件", "Evaluation conditions")}</summary>
    <fieldset disabled={disabled}>
      {fields.map(([key, label]) => <label className="settings-field" key={key}>
        <span>{label}</span>
        <input className="demo-input" value={profile[key]} maxLength={key === "name" ? 160 : 4000}
          onChange={event => update({ ...profile, [key]: event.target.value })} />
      </label>)}
      <label className="settings-field">
        <span>{t("対象外（1 行に 1 項目）", "Out of scope (one item per line)")}</span>
        <textarea className="demo-input" rows={3} value={nonGoals} onChange={event => {
          setNonGoals(event.target.value);
          update({ ...profile, non_goals: event.target.value.split("\n").map(value => value.trim()).filter(Boolean) });
        }} />
      </label>
      <details>
        <summary>{t("評価軸", "Evaluation dimensions")} ({profile.dimensions.length})</summary>
        <ul className="value-axes">
          {(Object.keys(labels) as Dimension[]).map(key => <li key={key}>
            <label><input type="checkbox" checked={profile.dimensions.includes(key)} onChange={event => {
              const chosen = event.target.checked ? [...profile.dimensions, key] : profile.dimensions.filter(axis => axis !== key);
              update({ ...profile, dimensions: (Object.keys(labels) as Dimension[]).filter(axis => chosen.includes(axis)) });
            }} /> {axisLabel(key, language)}</label>
          </li>)}
        </ul>
      </details>
    </fieldset>
  </details>;
}

export function Workbench() {
  const settings = useSettings();
  const { t, language, model, mode, status, checking } = settings;
  const [source, setSource] = useState<Selection | null>(null);
  const [profile, setProfile] = useState(() => defaultProfile("", language));
  const [profileVersion, setProfileVersion] = useState(0);
  const [view, setView] = useState<View>({});
  const [work, setWork] = useState<"browse" | "evaluate" | "improve" | "file" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Dimension[]>([]);
  const [events, setEvents] = useState<Activity[]>([]);
  const [tab, setTab] = useState<"result" | "activity">("result");
  const [projectId, setProjectId] = useState<string | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const records = useRef<Panel | null>(null);
  const active = useRef<AbortController | null>(null);
  const opening = useRef(0);
  const current = useRef({ view, work, source });
  current.current = { view, work, source };

  function loadProfile(value: Profile) {
    setProfile(value);
    setProfileVersion(version => version + 1);
  }

  async function showRecord(artifact: Stored) {
    if (active.current) throw new Error(t("処理が完了してから記録を開いてください。", "Wait for the current operation to finish."));
    const request = ++opening.current;
    setError(null);
    setTab("result");
    setSelected([]);
    setEvents([]);
    if (artifact.payload.schema_version === evaluationVersion) {
      const evaluation = artifact.payload;
      loadProfile(evaluation.profile);
      setView({ evaluation, evaluationRecord: artifact, projectId: artifact.project_id, basis: artifact.inputs[0] });
      try {
        const response = await window.ProjectRecords.api.artifacts(artifact.project_id, "project_value_improvements");
        const linked = response.artifacts.find(item => item.inputs.includes(artifact.id));
        if (!linked || request !== opening.current) return;
        const saved = await window.ProjectRecords.api.get(linked.id);
        if (request === opening.current && saved.payload.schema_version === improvementsVersion &&
            saved.payload.evaluation_run_id === evaluation.run_id) {
          const ideas = saved.payload;
          setView(value => value.evaluation?.run_id === evaluation.run_id ?
            { ...value, improvements: ideas, improvementRecord: saved } : value);
        }
      } catch {
        if (request === opening.current) setError(t("この評価に結び付いた改善案を読み込めませんでした。",
          "Could not read improvements linked to this evaluation."));
      }
    } else {
      const ideas = artifact.payload;
      setView({ improvements: ideas, improvementRecord: artifact, projectId: artifact.project_id });
      if (!artifact.inputs[0]) return;
      try {
        const parent = await window.ProjectRecords.api.get(artifact.inputs[0]);
        if (request === opening.current && parent.payload.schema_version === evaluationVersion &&
            parent.payload.run_id === ideas.evaluation_run_id) {
          loadProfile(parent.payload.profile);
          setView({ evaluation: parent.payload, evaluationRecord: parent, basis: parent.inputs[0],
            improvements: ideas, improvementRecord: artifact, projectId: artifact.project_id });
        }
      } catch {
        if (request === opening.current) setError(t("改善案の元になった評価を読み込めませんでした。",
          "Could not read the source evaluation for these improvements."));
      }
    }
  }

  useEffect(() => {
    if (!container.current) return;
    const panel = window.ProjectRecords.mount(container.current, {
      producer: "project-value", merge: true,
      open: { kinds: ["project_value_evaluation", "project_value_improvements"],
        label: t("記録から開く", "Open from records"),
        revisionMessage: t("評価時から登録フォルダのコミットが変わっています。",
          "The registered folder's commit differs from the commit evaluated."),
        ready: () => !current.current.work,
        onOpen: showRecord },
      save: [{
        kind: "project_value_evaluation", label: t("評価を記録", "Record evaluation"),
        ready: ({ projectId: destination }) => {
          const latest = current.current;
          return !latest.work && !!latest.view.evaluation && !!destination && destination === latest.view.projectId;
        },
        build: () => {
          const { evaluation, basis } = current.current.view;
          if (!evaluation) throw new Error(t("評価がありません。", "There is no evaluation to record."));
          return { payload: evaluation, inputs: basis ? [basis] : [] };
        },
        onSaved: (meta, saved) => setView(value => value.evaluation?.run_id === saved.payload.run_id ?
          { ...value, evaluationRecord: meta } : value),
      }, {
        kind: "project_value_improvements", label: t("改善案を記録", "Record improvements"),
        ready: ({ projectId: destination }) => {
          const latest = current.current;
          const { improvements, evaluation, evaluationRecord } = latest.view;
          return !latest.work && !!evaluationRecord && destination === evaluationRecord.project_id &&
            !!improvements && improvements.evaluation_run_id === evaluation?.run_id;
        },
        build: () => {
          const { improvements, evaluationRecord } = current.current.view;
          if (!improvements || !evaluationRecord) throw new Error(t("元の評価を先に記録してください。", "Record the source evaluation first."));
          return { payload: improvements, inputs: [evaluationRecord.id] };
        },
        onSaved: (meta, saved) => setView(value => value.improvements?.run_id === saved.payload.run_id ?
          { ...value, improvementRecord: meta } : value),
      }],
      onProjectChange: (id, options) => {
        opening.current++;
        setProjectId(id);
        if (options?.merged) {
          setSource(null);
          setView({});
          setEvents([]);
          setTab("result");
        }
      },
    });
    records.current = panel;
    const chosen = current.current.source;
    if (chosen) panel.setResolved(chosen.project_record, { fromSource: true });
    return () => {
      opening.current++;
      panel.dispose();
      records.current = null;
    };
  }, [language]);
  useEffect(() => { records.current?.sync(); }, [view, work, projectId]);
  useEffect(() => () => active.current?.abort(), []);

  async function perform(kind: NonNullable<typeof work>, action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    opening.current++;
    const controller = new AbortController();
    active.current = controller;
    setWork(kind);
    setError(null);
    try {
      await action(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      active.current = null;
      setWork(null);
    }
  }

  async function chooseFolder(signal: AbortSignal) {
    const picked = await browse(signal);
    if (!picked) return;
    records.current?.clearOpened();
    records.current?.setResolved(picked.project_record, { fromSource: true });
    setSource(picked);
    setProjectId(picked.project_record?.id ?? null);
    loadProfile(defaultProfile(picked.project_record?.name ?? picked.name.slice(0, 160), language));
    setSelected([]);
    setView({});
    setEvents([]);
    setTab("result");
  }

  const judge = { model: model.trim() || undefined, mode };
  const ready = !!status?.authenticated && (judge.model ? /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(judge.model) :
    !!status.default_model);
  const formValid = !!(profile.name.trim() && profile.ideal.trim() && profile.primary_audience.trim() &&
    profile.target_workflow.trim() && profile.dimensions.length && profile.non_goals.length <= 24);
  const baseline = source?.project_record?.id && projectId === source.project_record.id &&
    view.evaluationRecord?.project_id === projectId ? view.evaluationRecord : undefined;
  function run(basis?: Meta) {
    if (!source || !ready || !formValid) return;
    const chosen = source;
    void perform("evaluate", async signal => {
      setEvents([]);
      setTab("activity");
      const evaluation = await evaluate(chosen, profile, judge, basis?.id,
        event => setEvents(log => [...log, event]), signal);
      setView({ evaluation, projectId: chosen.project_record?.id, basis: basis?.id });
      setSelected([]);
      setEvents([]);
      setTab("result");
    });
  }

  function propose() {
    const evaluation = view.evaluation;
    if (!evaluation || !selected.length || !ready) return;
    void perform("improve", async signal => {
      const ideas = await generate(evaluation, selected, judge, signal);
      setView(value => ({ ...value, improvements: ideas, improvementRecord: undefined }));
    });
  }

  function loadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void perform("file", async signal => {
      const result = await openFile(file, signal);
      records.current?.clearOpened();
      setEvents([]);
      setSelected([]);
      setTab("result");
      if (result.schema_version === evaluationVersion) {
        loadProfile(result.profile);
        setView({ evaluation: result });
      } else setView({ improvements: result });
    });
  }

  const projectName = view.evaluation?.name ?? view.improvements?.name ?? profile.name;
  const busy = !!work;
  return <main className="demo-shell evaluator-shell value-page">
    <header className="value-page-heading">
      <div>
        <h1 className="demo-title">{t("プロジェクト価値評価", "Project value evaluation")}</h1>
        {projectName && <p className="muted">{projectName}
          {baseline && <>{" · "}{t("比較元", "Baseline")} {baseline.label || baseline.id.slice(0, 8)}</>}
        </p>}
      </div>
      <div className="value-page-actions">
        <button type="button" className="demo-button primary" disabled={busy || !source || !ready || !formValid}
          onClick={() => run()}>
          {work === "evaluate" ? <LoaderCircle className="icon evaluator-spin" /> : <BrainCircuit className="icon" />}
          {t("評価する", "Evaluate")}
        </button>
        <button type="button" className="demo-button variant-outline"
          disabled={busy || !baseline || !ready || !formValid} onClick={() => run(baseline)}>
          <RefreshCw className="icon" /> {t("再評価する", "Reevaluate")}
        </button>
      </div>
    </header>
    <div className="value-grid">
      <aside className="value-controls" aria-label={t("対象と記録", "Source and records")}>
        <section className="panel value-source-panel">
          <h2>{t("評価対象", "Evaluation source")}</h2>
          <button type="button" className="demo-button variant-outline" disabled={busy}
            onClick={() => void perform("browse", chooseFolder)}>
            <FolderOpen className="icon" /> {t("フォルダを選ぶ", "Choose folder")}
          </button>
          {source && <p className="source-path" title={source.path}>{source.path}</p>}
          {source && !source.project_record && <p className="status error">
            {t("記録先を確認できません。評価結果は JSON で保存できます。", "Records are unavailable. You can download results as JSON.")}
          </p>}
          {(source || view.evaluation) && <ProfileForm key={profileVersion} profile={profile} update={setProfile} disabled={busy} />}
          <button type="button" className="demo-button" disabled={busy} onClick={() => filePicker.current?.click()}>
            {t("JSON ファイルを開く", "Open JSON file")}
          </button>
          <input type="file" hidden ref={filePicker} accept=".json,application/json" disabled={busy}
            aria-label={t("JSON ファイルを開く", "Open JSON file")} onChange={loadFile} />
        </section>
        <div ref={container} />
      </aside>
      <section className="value-results" aria-label={t("評価結果", "Evaluation results")}>
        {!ready && <p className="evaluator-note blocked" role="status">{checking ?
          t("Codex の接続を確認しています。", "Checking Codex connection.") :
          t("評価するには設定で Codex の接続とモデルを確認してください。", "Check the Codex connection and model in Settings.")}</p>}
        {error && <div className="evaluator-alert" role="alert"><AlertTriangle className="icon" />{error}</div>}
        {(view.evaluation || events.length > 0 || work === "evaluate") && <div className="result-view-switcher"
          role="group" aria-label={t("結果の表示", "Result view")}>
          <button type="button" className={tab === "result" ? "active" : ""} aria-pressed={tab === "result"}
            disabled={!view.evaluation} onClick={() => setTab("result")}>
            <BarChart3 className="icon" />{t("評価結果", "Evaluation")}
          </button>
          <button type="button" className={tab === "activity" ? "active" : ""} aria-pressed={tab === "activity"}
            onClick={() => setTab("activity")}><BrainCircuit className="icon" />{t("実行の進捗", "Activity")}</button>
        </div>}
        {tab === "activity" ? <ActivityTimeline busy={work === "evaluate"} events={events.length ? events : view.evaluation?.activity ?? []} /> : <>
          {view.evaluation && <EvaluationResult evaluation={view.evaluation} stored={!!view.evaluationRecord}
            selected={selected} toggle={key => setSelected(keys => keys.includes(key) ? keys.filter(value => value !== key) : [...keys, key])}
            generate={propose} generating={work === "improve"} disableGenerate={busy || !ready || !selected.length} />}
          {view.improvements && <ImprovementResults improvements={view.improvements} stored={!!view.improvementRecord} />}
          {!view.evaluation && !view.improvements && <div className="empty-results">
            <BrainCircuit className="icon" />
            <h2>{t("評価結果はまだありません", "No evaluation yet")}</h2>
            <p>{t("フォルダを選んで評価するか、プロジェクトの記録から開いてください。",
              "Choose a folder to evaluate or open an existing record.")}</p>
          </div>}
        </>}
      </section>
    </div>
  </main>;
}

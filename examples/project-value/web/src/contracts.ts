export const evaluationVersion = "kakudo.project-value-evaluation.v1";
export const improvementsVersion = "kakudo.project-value-improvements.v1";
export const labels = {
  conceptValue: ["コンセプト価値", "Concept value"],
  implementationCompleteness: ["実装完成度", "Implementation completeness"],
  architectureQuality: ["アーキテクチャ", "Architecture"],
  uiUx: ["UI / UX", "UI / UX"],
  testability: ["テスト容易性", "Testability"],
  operability: ["運用性", "Operability"],
  security: ["セキュリティ", "Security"],
  maintainability: ["保守性", "Maintainability"],
  extensibility: ["拡張性", "Extensibility"],
  marketCompetitiveness: ["市場競争力", "Market competitiveness"],
  ossProductValue: ["OSS としての価値", "OSS value"],
  strategicFit: ["戦略との適合", "Strategic fit"],
  documentation: ["ドキュメント", "Documentation"],
  agentUsability: ["エージェントの使いやすさ", "Agent usability"],
  reliability: ["信頼性", "Reliability"],
} as const;
export type Dimension = keyof typeof labels;
export const defaultDimensions = (Object.keys(labels) as Dimension[]).slice(0, 10);
export type Language = "ja" | "en";
export const axisLabel = (key: Dimension, language: Language) => labels[key][language === "ja" ? 0 : 1];

export type Profile = {
  name: string;
  ideal: string;
  primary_audience: string;
  target_workflow: string;
  non_goals: string[];
  dimensions: Dimension[];
};
export type Judge = { model: string; mode: "review-only" | "improvement-request" | "reevaluation" };
export type JudgeSelection = { model?: string; mode: Judge["mode"] };
export type Status = { installed: boolean; authenticated: boolean; version: string | null; default_model: string | null };
export type Activity = { seq: number; phase: string; message: string; created_at: string };
export type Evaluation = {
  schema_version: typeof evaluationVersion;
  name: string;
  run_id: string;
  created_at: string;
  profile: Profile;
  source_revision: string | null;
  evidence: { path: string; sha256: string; kind: "document" | "file_list" }[];
  evidence_scope: string;
  rubric_version: string;
  prompt_version: string;
  judge: Judge;
  report: {
    overall_score: number;
    confidence: number;
    summary: string;
    dimensions: { key: Dimension; score: number; confidence: number; rationale: string;
      evidence: string[]; concerns: string[] }[];
    strengths: string[];
    weaknesses: string[];
    not_verified: string[];
    next_evidence: string[];
  };
  comparison: {
    previous_run_id: string;
    previous_source_revision: string | null;
    changed_conditions: string[];
    overall_delta: number | null;
    dimension_deltas: Partial<Record<Dimension, number>>;
  } | null;
  activity: Activity[];
};
export type Improvements = {
  schema_version: typeof improvementsVersion;
  name: string;
  run_id: string;
  evaluation_run_id: string;
  created_at: string;
  source_revision: string | null;
  dimension_keys: Dimension[];
  prompt_version: string;
  judge: Judge;
  ideas: {
    id: string;
    title: string;
    target_dimensions: Dimension[];
    summary: string;
    agent_prompt: string;
    implementation_focus: string[];
    expected_outcome: string;
    score_impacts: {
      dimension_key: Dimension;
      current_score: number;
      expected_score_gain: number;
      expected_score_after: number;
      rationale: string;
    }[];
    evidence: string[];
    acceptance_criteria: string[];
  }[];
};
export type Result = Evaluation | Improvements;
export type Kind = "project_value_evaluation" | "project_value_improvements";
export type ProjectRecord = { id: string; name: string; matched: "new" | "existing" };
export type Selection = { source_token: string; path: string; name: string; project_record: ProjectRecord | null };
export type Meta = { id: string; project_id: string; kind: Kind; label: string | null; inputs: string[] };
export type Stored = Meta & { payload: Result; revision_status: "unknown" | "same" | "different" };
type SaveInput = { payload: Result; inputs?: string[] };
type SaveAction = {
  kind: Kind;
  label: string;
  ready: (selection: {projectId: string | null}) => boolean;
  build: () => SaveInput;
  onSaved: (meta: Meta, saved: SaveInput) => void;
};
export type Panel = {
  setResolved: (record: ProjectRecord | null, options?: {fromSource: boolean}) => void;
  sync: () => void;
  clearOpened: () => void;
  projectId: () => string | null;
  dispose: () => void;
};

declare global {
  interface Window {
    ProjectRecords: {
      mount: (element: HTMLElement, options: {
        producer: string;
        merge: boolean;
        open: { kinds: Kind[]; label: string; revisionMessage: string; ready: () => boolean;
          onOpen: (artifact: Stored) => Promise<void> };
        save: SaveAction[];
        onProjectChange: (projectId: string | null, options?: { merged: boolean }) => void;
      }) => Panel;
      api: {
        artifacts: (projectId: string, kind: Kind) => Promise<{ artifacts: Meta[] }>;
        get: (artifactId: string) => Promise<Stored>;
      };
    };
  }
}

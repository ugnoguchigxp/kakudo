const legacyEvaluationVersion = "kakudo.project-value-evaluation.v1";
const legacyImprovementsVersion = "kakudo.project-value-improvements.v1";
const previousEvaluationVersion = "kakudo.project-value-evaluation.v2";
const evaluationVersion = "kakudo.project-value-evaluation.v3";
const improvementsVersion = "kakudo.project-value-improvements.v2";
const legacyLabels: Record<string, readonly [string, string]> = {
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
};
export type Language = "ja" | "en";
export const legacyAxisLabel = (key: string, language: Language) =>
  Object.hasOwn(legacyLabels, key) ? legacyLabels[key][language === "ja" ? 0 : 1] : key;

export type Profile = {
  name: string;
  ideal: string;
  primary_audience: string;
  target_workflow: string;
  non_goals: string[];
};
export type Judge = { model: string; mode: "review-only" | "improvement-request" | "reevaluation" };
export type JudgeSelection = { model?: string; mode: Judge["mode"] };
export type Status = { installed: boolean; authenticated: boolean; version: string | null; default_model: string | null };
export type Activity = { seq: number; phase: string; message: string; created_at: string };
type DimensionResult = {
  key: string;
  score: number | null;
  rationale: string;
  evidence: string[];
  concerns: string[];
};
type Metric = {
  name: string;
  value: number | string | null;
  unit: string | null;
  basis: string;
};
type Report = {
  overall_score: number | null;
  summary: string;
  not_verified: string[];
  next_evidence: string[];
};
type Comparison = {
  previous_run_id: string;
  previous_source_revision: string | null;
  changed_conditions: string[];
  overall_delta: number | null;
  dimension_deltas: Partial<Record<string, number>>;
  observations?: string[];
};
type EvaluationRecord = {
  name: string;
  run_id: string;
  created_at: string;
  profile: Profile;
  source_revision: string | null;
  evidence: { path: string; sha256: string; kind: "document" | "file_list"; truncated?: boolean }[];
  evidence_scope: string;
  rubric_version: string;
  prompt_version: string;
  judge: Judge;
  comparison: Comparison | null;
  activity: Activity[];
};
type LegacyEvaluation = EvaluationRecord & {
  schema_version: typeof legacyEvaluationVersion;
  profile: Profile & { dimensions: string[] };
  report: Report & {
    confidence: number;
    dimensions: (DimensionResult & { confidence: number })[];
    strengths: string[];
    weaknesses: string[];
  };
};
type DocumentEvaluation = EvaluationRecord & {
  report: Report & { dimensions: (DimensionResult & { label: string; criterion: string; metrics: Metric[] })[] };
};
export type UnreadReason = "not_selected" | "byte_budget" | "read_error" | "skip_binary" | "skip_link_or_special" | "encoding";
export type Coverage = {
  areas: {
    directory: string; discovered: number; candidates: number; full: number; partial: number;
    unread: Partial<Record<UnreadReason, number>>; unexplored: boolean;
  }[];
  requests_outside_catalog: number;
};
export type Evaluation = LegacyEvaluation | (DocumentEvaluation & (
  { schema_version: typeof previousEvaluationVersion } |
  { schema_version: typeof evaluationVersion; coverage: Coverage }
));

type Idea = {
  id: string;
  title: string;
  target_dimensions: string[];
  summary: string;
  agent_prompt: string;
  implementation_focus: string[];
  expected_outcome: string;
  evidence: string[];
  acceptance_criteria: string[];
};
type ImprovementsRecord = {
  name: string;
  run_id: string;
  evaluation_run_id: string;
  created_at: string;
  source_revision: string | null;
  dimension_keys: string[];
  prompt_version: string;
  judge: Judge;
};
type LegacyImprovements = ImprovementsRecord & {
  schema_version: typeof legacyImprovementsVersion;
  ideas: (Idea & {
    score_impacts: {
      dimension_key: string;
      current_score: number;
      expected_score_gain: number;
      expected_score_after: number;
      rationale: string;
    }[];
  })[];
};
type CurrentImprovements = ImprovementsRecord & {
  schema_version: typeof improvementsVersion;
  dimension_labels: Record<string, string>;
  ideas: Idea[];
};
export type Improvements = LegacyImprovements | CurrentImprovements;
export type Result = Evaluation | Improvements;
export const isEvaluation = (result: Result): result is Evaluation =>
  result.schema_version === evaluationVersion || result.schema_version === previousEvaluationVersion ||
  result.schema_version === legacyEvaluationVersion;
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
  refresh: () => Promise<void>;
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
        onAvailabilityChange?: (available: boolean) => void;
      }) => Panel;
      api: {
        artifacts: (projectId: string, kind: Kind) => Promise<{ artifacts: Meta[] }>;
        get: (artifactId: string) => Promise<Stored>;
      };
    };
  }
}

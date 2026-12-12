import type { GridRow } from '@/calc-engine/types';

type FeatureKind = 'numeric' | 'categorical';

export type TimeSplit = {
  kind: 'time';
  time_column: string;
  label_time_column: string;
  selection_from: string;
  test_from: string;
  test_until: string;
};

export type GroupSplit = {
  kind: 'group';
  group_column: string;
  selection_groups: string[];
  test_groups: string[];
};

export type ClassificationConditions = {
  kind: 'classification';
  positive_label: string;
  batch_column: string;
  limit_per_batch: number;
  baseline_column: string;
  baseline_order: 'ascending' | 'descending';
  minimum_additional_hits: number;
};

export type RegressionConditions = {
  kind: 'regression';
  unit: string;
  baseline?: 'training_median';
  baseline_column?: string;
  minimum_mae_improvement: number;
};

export type PredictionSettings = {
  row_id_column: string;
  label_column: string;
  features: Record<string, FeatureKind>;
  split: TimeSplit | GroupSplit;
  evaluation: ClassificationConditions | RegressionConditions;
};

export type SheetEdits = { columns: string[]; rows: GridRow[] };
export type ComparisonSheet = { name: string; edits?: SheetEdits };
export type AnswerSheet = ComparisonSheet & { id_column: string; label_column: string; label_time_column?: string };

export type WorkbookComparison = {
  source: {
    kind: 'workbook';
    workbook_id: string;
    training_sheet: ComparisonSheet;
    evaluation_sheet?: ComparisonSheet;
    answer_sheet?: AnswerSheet;
    utc_offset?: string;
  };
  settings: PredictionSettings;
};

type ClassificationCounts = {
  baseline_hits: number;
  prediction_hits: number;
  additional_hits: number;
  baseline_reviewed: number;
  prediction_reviewed: number;
  positive_rows: number;
};

type RegressionErrors = { baseline: { mae: number }; prediction: { mae: number }; mae_improvement: number };
type Metric = (ClassificationConditions & ClassificationCounts) | (RegressionConditions & RegressionErrors);
type Trace = { column: string; value: string; rows: number } & (ClassificationCounts | RegressionErrors);

export type ComparisonIssue = {
  reason: string;
  field?: string;
  first_line?: number;
  columns?: string[] | Record<string, number>;
  groups?: string[];
};

export type ComparisonReport = {
  source: { sheet_name: string; name?: string; evaluation_sheet?: string; answer_sheet?: string; edited_sheets?: string[] };
  settings: PredictionSettings;
  case?: { case_version_id: string; execution_id: string; document_version_ids: string[]; recorded_at: string };
  result: {
    verdict: 'verified' | 'failed' | 'needs_input';
    missingInputs: ComparisonIssue[];
    data: null | {
      summary: {
        split?: { training_rows: number; selection_rows: number; test_rows: number };
        evaluation?: Metric;
        selection?: { algorithm: string; metric: string; candidates: { algorithm: string; status: string; score?: number }[] };
        columns?: Record<string, { missing: number; distinct: number }>;
      };
      traces?: Trace[];
    };
  };
};

export function readPredictionSettings(form: FormData): PredictionSettings {
  const text = (name: string) => String(form.get(name) ?? '').trim();
  const lines = (name: string) => text(name).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const offset = text('utc_offset');
  const split: PredictionSettings['split'] = text('split_kind') === 'time' ? {
    kind: 'time', time_column: text('time_column'), label_time_column: text('label_time_column'),
    selection_from: text('selection_from') + offset, test_from: text('test_from') + offset, test_until: text('test_until') + offset,
  } : {
    kind: 'group', group_column: text('group_column'), selection_groups: lines('selection_groups'), test_groups: lines('test_groups'),
  };
  if (split.kind === 'group' && (!split.selection_groups.length || !split.test_groups.length)) {
    throw new Error('候補選定と最終評価に使うグループを1つ以上指定してください。');
  }
  const evaluation: PredictionSettings['evaluation'] = text('evaluation_kind') === 'classification' ? {
    kind: 'classification', positive_label: text('positive_label'), batch_column: text('batch_column'),
    limit_per_batch: Number(text('limit_per_batch')), baseline_column: text('classification_baseline'),
    baseline_order: text('baseline_order') === 'descending' ? 'descending' : 'ascending',
    minimum_additional_hits: Number(text('minimum_additional_hits')),
  } : {
    kind: 'regression', unit: text('unit'), minimum_mae_improvement: Number(text('minimum_mae_improvement')),
    ...(text('regression_reference') === 'training_median' ? { baseline: 'training_median' } : { baseline_column: text('regression_baseline') }),
  };
  if (evaluation.kind === 'regression' && !(evaluation.minimum_mae_improvement > 0)) {
    throw new Error('試行に必要な誤差の減少幅は、0 より大きい値を指定してください。');
  }
  const features = Object.fromEntries(form.getAll('feature').map((entry) => {
    const name = String(entry);
    return [name, text(`feature-kind:${name}`) === 'numeric' ? 'numeric' : 'categorical'] as const;
  }));
  if (!Object.keys(features).length) throw new Error('説明変数を1列以上選んでください。');
  return { row_id_column: text('row_id_column'), label_column: text('label_column'), features, split, evaluation };
}

import type { Workbook } from './api-client';
import type { ComparisonReport, PredictionSettings } from './prediction-comparison';

export type CaseLocation = { caseId: string; checkId?: string; executionId?: string };

export type CasePredictionView = {
  case_id: string;
  case_name: string;
  case_version_id: string;
  check_id: string | null;
  checks: { id: string; document: string; execution_id: string | null }[];
  settings: PredictionSettings | null;
  historical: boolean;
  document?: { label: string; document_version_id: string };
  workbook?: Workbook;
  workbook_error?: string;
  report?: ComparisonReport;
  report_current?: boolean;
  draft?: ComparisonReport;
  history?: { execution_id: string; recorded_at: string; verdict: string }[];
};

export function caseLocation(url: URL): CaseLocation | null {
  const params = url.searchParams.has('case') ? url.searchParams : new URLSearchParams(url.hash.slice(1));
  if (!params.has('case')) return null;
  return { caseId: params.get('case') ?? '', checkId: params.get('check') || undefined, executionId: params.get('execution') || undefined };
}

export function caseLink({ caseId, checkId, executionId }: CaseLocation): string {
  const params = new URLSearchParams({ case: caseId });
  if (checkId) params.set('check', checkId);
  if (executionId) params.set('execution', executionId);
  return `/tabular-prediction/index.html?${params}`;
}

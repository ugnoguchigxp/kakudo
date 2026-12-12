import type { GridRow } from '@/calc-engine/types';
import type { BoundarySnapshot } from '@/components/boundary-explorer';
import type { ExplorationResult } from '@/components/exploration-panel';
import type { ComparisonReport, PredictionSettings, SheetEdits, WorkbookComparison } from './prediction-comparison';
import type { CasePredictionView, CaseLocation } from './prediction-case';
import type { WorkbookSheet } from './workbook-utils';

export type Workbook = { workbook_id: string; sheets: WorkbookSheet[]; comparison_defaults?: PredictionSettings | null };

const base = '/api/tabulens';
const predictionBase = '/api/tabular-prediction';

async function request<T>(path: string, init?: RequestInit, apiBase = base): Promise<T> {
  const response = await fetch(apiBase + path, init).catch((error) => {
    if (init?.signal?.aborted) throw error;
    throw new Error('Kakudo と通信できませんでした。Kakudo が起動しているか確認してください。');
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload?.error ?? payload?.detail;
    if (Array.isArray(detail)) throw new Error('入力した設定を確認してください。');
    throw new Error(typeof detail === 'string' && detail ? detail : `TabuLens の処理を完了できませんでした（HTTP ${response.status}）。`);
  }
  return payload;
}

function post<T>(path: string, value: unknown, { signal, apiBase = base }: { signal?: AbortSignal; apiBase?: string } = {}) {
  return request<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal }, apiBase);
}

export const apiClient = {
  uploadWorkbook(file: File): Promise<Workbook> {
    const body = new FormData();
    body.append('file', file);
    return request('/workbooks/upload', { method: 'POST', body });
  },
  openSample(): Promise<Workbook> {
    return request('/workbooks/sample', { method: 'POST' });
  },
  getWorkbookRows(id: string, sheet: string, offset: number, limit: number, signal?: AbortSignal) {
    const name = encodeURIComponent(sheet);
    return request<{ rows: GridRow[]; row_count: number }>(`/workbooks/${id}/sheets/${name}/rows?offset=${offset}&limit=${limit}`, { signal });
  },
  runAnalysis(payload: unknown) {
    return post<{ job_id: string; metadata: Record<string, unknown> }>('/jobs/run', payload);
  },
  runExploration(payload: unknown) {
    return post<ExplorationResult>('/explorations/run', payload);
  },
  async compareWorkbook(payload: WorkbookComparison, signal: AbortSignal) {
    const report = await post<ComparisonReport>('/evaluate', payload, { signal, apiBase: predictionBase });
    if (!report?.result) throw new Error('比較結果を読み込めませんでした。');
    return report;
  },
  openPredictionCase({ caseId, checkId, executionId }: CaseLocation, signal: AbortSignal) {
    return post<CasePredictionView>('/case', { case_id: caseId, check_id: checkId, execution_id: executionId, include_workbook: true },
      { signal, apiBase: predictionBase });
  },
  recordPredictionCase(view: CasePredictionView, requestId: string, signal: AbortSignal, edits?: SheetEdits) {
    const target = { case_id: view.case_id, case_version_id: view.case_version_id, check_id: view.check_id, request_id: requestId };
    if (edits) {
      return post<CasePredictionView>('/workbooks/record-case-comparison', { ...target, document_version_id: view.document?.document_version_id, edits }, { signal });
    }
    return post<CasePredictionView>('/run-case', { ...target, include_workbook: true }, { signal, apiBase: predictionBase });
  },
  runModelWorkflow(payload: unknown) {
    return post<{ workflow_id: string; use_case: string; rows: GridRow[] }>('/model-workflows/run', payload);
  },
  getJobRows(id: string, signal?: AbortSignal) {
    return request<GridRow[]>(`/jobs/${id}/rows`, { signal });
  },
  getJobBoundary(id: string) {
    return request<BoundarySnapshot>(`/jobs/${id}/boundary`);
  },
  getModelWorkflowBoundary(id: string) {
    return request<BoundarySnapshot>(`/model-workflows/${id}/boundary`);
  },
};

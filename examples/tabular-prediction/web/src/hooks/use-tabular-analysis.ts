import { useRef, useState } from 'react';
import type { apiClient } from '@/lib/api-client';
import { createDefaultWorkflowSettings } from '@/lib/workbook-utils';
import {
  useJobBoundary, useJobResults, useRunAnalysis, useRunExploration, useRunModelWorkflow, useWorkflowBoundary,
} from './use-tabulens';

type Prepared = Awaited<ReturnType<typeof apiClient.runAnalysis>>;
type Workflow = Awaited<ReturnType<typeof apiClient.runModelWorkflow>>;
type Exploration = Awaited<ReturnType<typeof apiClient.runExploration>>;

export function useTabularAnalysis() {
  const [analysisSettings, setAnalysisSettings] = useState({
    run_cleansing: true,
    run_feature_selection: true,
    algorithm: 'random_forest',
    preprocessing: {
      handle_missing: 'mean',
      normalization: 'minmax',
      outlier_removal: false,
      categorical_encoding: 'label',
      calculate_importance: true,
      feature_selection_threshold: 0.01,
    },
  });
  const [workflowSettings, setWorkflowSettings] = useState(() => createDefaultWorkflowSettings());

  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [workflowResult, setWorkflowResult] = useState<Workflow | null>(null);
  const [explorationResult, setExplorationResult] = useState<Exploration | null>(null);
  const request = useRef(0);
  const analysis = useRunAnalysis();
  const workflow = useRunModelWorkflow();
  const exploration = useRunExploration();
  const activeJobId = prepared?.job_id ?? null;
  const activeWorkflowId = workflowResult?.workflow_id ?? null;
  const rows = useJobResults(activeJobId);
  const { data: boundary, isLoading: boundaryLoading, error: boundaryError } = useJobBoundary(activeJobId);
  const {
    data: workflowBoundary, isLoading: workflowBoundaryLoading, error: workflowBoundaryError,
  } = useWorkflowBoundary(activeWorkflowId, Boolean(activeWorkflowId && ['classification', 'clustering'].includes(workflowResult?.use_case ?? '')));

  function prepare(payload: unknown, complete: () => void) {
    const attempt = ++request.current;
    analysis.mutate(payload, { onSuccess: data => {
      if (attempt !== request.current) return;
      setPrepared(data);
      setWorkflowResult(null);
      setExplorationResult(null);
      complete();
    } });
  }

  function train(payload: unknown, complete: () => void) {
    const attempt = ++request.current;
    workflow.mutate(payload, { onSuccess: data => {
      if (attempt !== request.current) return;
      setPrepared(null);
      setWorkflowResult(data);
      setExplorationResult(null);
      complete();
    } });
  }

  function explore(payload: unknown, complete: () => void) {
    const attempt = ++request.current;
    exploration.mutate(payload, { onSuccess: data => {
      if (attempt !== request.current) return;
      setExplorationResult(data);
      complete();
    } });
  }

  function reset() {
    request.current += 1;
    analysis.reset();
    workflow.reset();
    exploration.reset();
    setPrepared(null);
    setWorkflowResult(null);
    setExplorationResult(null);
  }

  return {
    analysisSettings, setAnalysisSettings, workflowSettings, setWorkflowSettings,
    activeJobId, activeWorkflowId, jobMetadata: prepared?.metadata, workflowResult, explorationResult,
    resultRows: rows.data, rowsError: rows.error?.message, retryRows: () => void rows.refetch(),
    boundary, boundaryLoading, boundaryError, workflowBoundary, workflowBoundaryLoading, workflowBoundaryError,
    preparing: analysis.isPending, training: workflow.isPending, exploring: exploration.isPending,
    busy: rows.isLoading || analysis.isPending || workflow.isPending || exploration.isPending,
    error: (analysis.error ?? exploration.error ?? workflow.error)?.message,
    prepare, train, explore, reset,
  };
}

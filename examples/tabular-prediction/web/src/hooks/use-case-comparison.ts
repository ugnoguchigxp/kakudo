import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { caseLink, caseLocation, type CaseLocation, type CasePredictionView } from '@/lib/prediction-case';
import type { SheetEdits } from '@/lib/prediction-comparison';

export function useCaseComparison() {
  const [initial] = useState(() => caseLocation(new URL(window.location.href)));
  const [open, setOpen] = useState(Boolean(initial));
  const [view, setView] = useState<CasePredictionView | null>(null);
  const [pending, setPending] = useState<'opening' | 'recording' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const attempt = useRef<{ key: string; requestId: string } | null>(null);

  const run = useCallback(async (
    operation: 'opening' | 'recording',
    fetchView: (signal: AbortSignal) => Promise<CasePredictionView>,
    executionId?: string,
  ) => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setPending(operation);
    setError(null);
    try {
      const result = await fetchView(controller.signal);
      if (controller.signal.aborted) return;
      if (!result?.case_id) throw new Error('案件を読み込めませんでした。');
      setView(result);
      window.history.replaceState(null, '', caseLink({
        caseId: result.case_id, checkId: result.check_id ?? undefined, executionId,
      }));
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '案件の処理を完了できませんでした。');
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setPending(null);
      }
    }
  }, []);

  const load = useCallback((target: CaseLocation) => {
    if (!target.caseId) return;
    attempt.current = null;
    setOpen(true);
    void run('opening', (signal) => apiClient.openPredictionCase(target, signal), target.executionId);
  }, [run]);

  useEffect(() => {
    if (initial?.caseId) load(initial);
    return () => inFlight.current?.abort();
  }, [initial, load]);

  function record(edits: SheetEdits | undefined, revision: number) {
    if (!view?.check_id || view.historical || inFlight.current) return;
    const key = JSON.stringify([view.case_id, view.case_version_id, view.check_id, revision]);
    if (attempt.current?.key !== key) attempt.current = { key, requestId: crypto.randomUUID() };
    const requestId = attempt.current.requestId;
    void run('recording', (signal) => apiClient.recordPredictionCase(view, requestId, signal, edits));
  }

  function clear() {
    inFlight.current?.abort();
    inFlight.current = null;
    attempt.current = null;
    setOpen(false);
    setView(null);
    setError(null);
    setPending(null);
    if (caseLocation(new URL(window.location.href))) {
      window.history.replaceState(null, '', '/tabular-prediction/index.html');
    }
  }

  return { open, setOpen, view, pending, error, load, record, clear };
}

import { useEffect, useRef, useState } from 'react';
import { apiClient, type Workbook } from '@/lib/api-client';
import type { GridRow } from '@/calc-engine/types';
import type { WorkbookSheet } from '@/lib/workbook-utils';

export function useWorkbookRows(
  workbook: Workbook | null | undefined,
  sheet: WorkbookSheet | undefined,
  load: (name: string, rows: GridRow[]) => void,
) {
  const loaded = useRef(new Set<string>());
  const active = useRef<AbortController | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const key = JSON.stringify([workbook?.workbook_id, sheet?.name]);

  useEffect(() => {
    if (!workbook || !sheet || loaded.current.has(key)) return;
    const controller = new AbortController();
    active.current = controller;
    setFailure(null);

    async function read(book: Workbook, selected: WorkbookSheet) {
      const rows: GridRow[] = [];
      const width = Math.max(1, selected.columns.length);
      const pageSize = Math.min(10_000, Math.max(1, Math.floor(100_000 / width)));
      while (rows.length < selected.row_count) {
        const page = await apiClient.getWorkbookRows(book.workbook_id, selected.name, rows.length, pageSize, controller.signal);
        if (controller.signal.aborted) return;
        if (page.row_count !== selected.row_count || rows.length + page.rows.length > selected.row_count) {
          throw new Error(`「${selected.display_name ?? selected.name}」の行数が変わりました。もう一度読み込んでください。`);
        }
        if (!page.rows.length) throw new Error(`「${selected.display_name ?? selected.name}」の行を途中までしか読み込めませんでした。`);
        rows.push(...page.rows);
      }
      if (controller.signal.aborted) return;
      loaded.current.add(key);
      load(selected.name, rows);
    }

    void read(workbook, sheet).catch(cause => {
      if (!controller.signal.aborted) {
        setFailure({ key, message: cause instanceof Error ? cause.message : 'シートを読み込めませんでした。' });
      }
    });
    return () => controller.abort();
  }, [workbook, sheet, key, load, attempt]);

  return {
    error: failure?.key === key ? failure.message : null,
    cancel: () => active.current?.abort(),
    retry: () => {
      active.current?.abort();
      loaded.current.delete(key);
      setFailure(null);
      setAttempt(value => value + 1);
    },
    clear: () => {
      active.current?.abort();
      loaded.current.clear();
      setFailure(null);
    },
  };
}

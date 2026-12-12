import { useState, useCallback, useEffect, useMemo } from 'react';
import {
  applyPredictResult, buildWorkbookState, buildWorkbookStateFromSheets, getCellAddressA1, getCellFormula,
  getCellRawInput as getWorkbookCellRawInput, getPendingPredictRequests, getSheetInputs, getSheetRows,
  manualRecalculate as manualRecalculateWorkbook, setWorkbookPredictContext, updateWorkbookCell,
} from '@/calc-engine/workbook-state';
import type { GridRow, WorkbookState } from '@/calc-engine/types';

interface ContextMenuState {
  x: number;
  y: number;
  visible: boolean;
  rowIndex: number | null;
  colId: string | null;
}

type GridRowStateUpdater = GridRow[] | ((prev: GridRow[]) => GridRow[]);

interface GridEditorOptions {
  workflowId?: string | null;
  predictResolver?: (featureValues: unknown[]) => unknown;
}

function resolvePending(workbook: WorkbookState): WorkbookState {
  let result = workbook;
  for (const { cellKey, featureValues } of getPendingPredictRequests(result)) {
    const predicted = result.predictResolver?.(featureValues) ?? '#PREDICT_ERR';
    result = applyPredictResult(result, cellKey, featureValues, predicted);
  }
  return result;
}

function replaceSheet(workbook: WorkbookState, name: string, next: GridRowStateUpdater): WorkbookState {
  const sheets = Object.fromEntries(Object.keys(workbook.sheets).map((sheet) => [sheet, getSheetInputs(workbook, sheet)]));
  sheets[name] = typeof next === 'function' ? next(sheets[name] ?? []) : next;
  const replaced = buildWorkbookStateFromSheets(sheets);
  return resolvePending(setWorkbookPredictContext(replaced, workbook.workflowId, workbook.predictResolver));
}

export function useGridEditor(initialData: GridRow[], activeSheetName = 'Sheet1', options: GridEditorOptions = {}) {
  const workflowId = options.workflowId ?? null;
  const predictResolver = options.predictResolver;
  const [workbook, setWorkbook] = useState(() => buildWorkbookState(activeSheetName, initialData));
  const [edited, setEdited] = useState<Map<string, number>>(() => new Map());
  const [columnsAdded, setColumnsAdded] = useState<Record<string, string[]>>({});
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({
    x: 0, y: 0, visible: false, rowIndex: null, colId: null,
  });
  const localRowData = useMemo(() => getSheetRows(workbook, activeSheetName), [workbook, activeSheetName]);
  const columnKeys = useMemo(() => workbook.sheets[activeSheetName]?.columns ?? [], [workbook, activeSheetName]);

  useEffect(() => {
    setWorkbook((current) => resolvePending(setWorkbookPredictContext(current, workflowId, predictResolver)));
  }, [workflowId, predictResolver]);

  const clearWorkbook = useCallback(() => {
    setWorkbook(buildWorkbookStateFromSheets({}));
    setEdited(new Map());
    setColumnsAdded({});
  }, []);

  const loadSheetRows = useCallback((name: string, rows: GridRow[]) => {
    setWorkbook((current) => replaceSheet(current, name, rows));
  }, []);

  const markEdited = useCallback(() => {
    setEdited((current) => new Map(current).set(activeSheetName, (current.get(activeSheetName) ?? 0) + 1));
  }, [activeSheetName]);

  const editRows = useCallback((next: GridRowStateUpdater) => {
    setWorkbook((current) => replaceSheet(current, activeSheetName, next));
    markEdited();
  }, [activeSheetName, markEdited]);

  const closeContextMenu = useCallback(() => {
    setContextMenu((prev) => ({ ...prev, visible: false }));
  }, []);

  const handleInsertRow = (offset: number) => {
    const index = contextMenu.rowIndex;
    if (index == null) return;
    const row = Object.fromEntries(columnKeys.map((name) => [name, null]));
    editRows((rows) => rows.toSpliced(index + offset, 0, row));
    closeContextMenu();
  };

  const handleDeleteRow = () => {
    const index = contextMenu.rowIndex;
    if (index == null) return;
    editRows((rows) => rows.toSpliced(index, 1));
    closeContextMenu();
  };

  const handleInsertColumn = () => {
    const name = prompt('列名を入力してください')?.trim();
    if (name && !columnKeys.includes(name)) {
      setColumnsAdded((current) => ({ ...current, [activeSheetName]: [...(current[activeSheetName] ?? []), name] }));
      editRows((rows) => (rows.length ? rows : [{}]).map((row) => ({ ...row, [name]: null })));
    }
    closeContextMenu();
  };

  const removeColumn = (name: string) => {
    editRows((rows) => rows.map(({ [name]: _value, ...rest }) => rest));
    setColumnsAdded((current) => ({
      ...current, [activeSheetName]: (current[activeSheetName] ?? []).filter((column) => column !== name),
    }));
  };

  const handleDeleteColumn = () => {
    if (contextMenu.colId) removeColumn(contextMenu.colId);
    closeContextMenu();
  };

  const updateCellInput = useCallback((rowIndex: number, colId: string, value: unknown) => {
    setWorkbook((current) => resolvePending(updateWorkbookCell(current, activeSheetName, rowIndex, colId, value)));
    markEdited();
  }, [activeSheetName, markEdited]);

  const handleClearCell = () => {
    if (contextMenu.rowIndex !== null && contextMenu.colId) {
      updateCellInput(contextMenu.rowIndex, contextMenu.colId, null);
    }
    closeContextMenu();
  };

  const manualRecalculate = () => {
    setWorkbook((current) => resolvePending(manualRecalculateWorkbook(current)));
    markEdited();
  };

  const getFormulaTooltip = useCallback((rowIndex: number, colId: string) => {
    const formula = getCellFormula(workbook, activeSheetName, rowIndex, colId);
    const address = getCellAddressA1(workbook, activeSheetName, rowIndex, colId);
    return formula && address ? `${address}: ${formula}` : null;
  }, [workbook, activeSheetName]);

  const getCellRawInput = useCallback((rowIndex: number, colId: string) =>
    getWorkbookCellRawInput(workbook, activeSheetName, rowIndex, colId), [workbook, activeSheetName]);

  const getCellAddress = useCallback((rowIndex: number, colId: string) =>
    getCellAddressA1(workbook, activeSheetName, rowIndex, colId), [workbook, activeSheetName]);

  const getEditedSheet = (name: string) => {
    const sheet = workbook.sheets[name];
    if (!sheet || !edited.has(name)) return undefined;
    return { columns: sheet.columns, rows: getSheetRows(workbook, name) };
  };

  return {
    localRowData, clearWorkbook, loadSheetRows, hasSheet: Object.hasOwn(workbook.sheets, activeSheetName),
    isEdited: edited.has(activeSheetName), extraColumns: columnsAdded[activeSheetName] ?? [],
    contextMenu, setContextMenu, closeContextMenu, handleInsertRow, handleDeleteRow, handleInsertColumn,
    handleDeleteColumn, removeColumn, handleClearCell, columnKeys, updateCellInput, manualRecalculate,
    getCellRawInput, getCellAddress, getFormulaTooltip, getEditedSheet, sheetRevisions: edited,
  };
}

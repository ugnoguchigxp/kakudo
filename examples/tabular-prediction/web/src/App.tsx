import { useState, useMemo, useRef, useEffect, useCallback } from 'react'
import { AgGridReact } from 'ag-grid-react'
import 'ag-grid-community/styles/ag-grid.css'
import 'ag-grid-community/styles/ag-theme-quartz.css'
import { AG_GRID_LOCALE_JP } from '@ag-grid-community/locale'
import { BarChart3, Settings2, Upload, Table as TableIcon, Plus, Trash2, Eraser, Columns, Rows, X, Sparkles, Database, Gauge, ArrowDownNarrowWide, Maximize2, Play, Search, LineChart, Scale } from 'lucide-react'
import { ModuleRegistry, AllCommunityModule } from 'ag-grid-community'

ModuleRegistry.registerModules([AllCommunityModule])

import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { apiClient } from '@/lib/api-client'
import type { Workbook } from '@/lib/api-client'
import { outputCellLabel, outputColumnLabel } from '@/lib/analysis-labels'
import { BoundaryExplorer } from '@/components/boundary-explorer'
import { WorkflowDrawer } from '@/components/workflow-drawer'
import { WorkflowPanel } from '@/components/workflow-panel'
import { ExplorationPanel } from '@/components/exploration-panel'
import { ComputedChartPanel } from '@/components/computed-chart-panel'
import { PredictionComparisonPanel } from '@/components/prediction-comparison-panel'
import { CaseComparisonPanel } from '@/components/case-comparison-panel'
import { useCaseComparison } from '@/hooks/use-case-comparison'
import { caseLink } from '@/lib/prediction-case'
import type { PredictionSettings } from '@/lib/prediction-comparison'
import {
  useUploadWorkbook,
  useRunAnalysis,
  useRunModelWorkflow,
  useRunExploration,
  useJobResults,
  useJobBoundary,
  useWorkflowBoundary,
} from '@/hooks/use-tabulens'
import { useGridEditor } from '@/hooks/use-grid-editor'
import { PrepareDrawer } from '@/components/prepare-drawer'
import { toColumnLabel } from '@/calc-engine/address'

import {
  isNumericColumn,
  suggestMapping,
  inferColumnsFromRows,
  createDefaultWorkflowSettings
} from '@/lib/workbook-utils'
import type {
  WorkbookColumn,
  WorkbookSheet,
  ColumnMapping,
  WorkflowSettings
} from '@/lib/workbook-utils'
type GridRow = Record<string, unknown>
const LOW_IMPORTANCE_THRESHOLD = 0.2
const READ_PAGE_SIZE = 10_000

function cellInput(value: unknown, current: unknown) {
  if (typeof value !== 'string') return value
  if (!value.trim()) return null
  return typeof current === 'number' && Number.isFinite(Number(value)) ? Number(value) : value
}

function mappingFromSettings(settings: PredictionSettings): ColumnMapping {
  return { id_column: settings.row_id_column, label_column: settings.label_column, feature_columns: Object.keys(settings.features) }
}

function App() {
  const [selectedSheet, setSelectedSheet] = useState<number>(0)
  const [mapping, setMapping] = useState<ColumnMapping>({ feature_columns: [], label_column: '', id_column: '' })
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  const [activeWorkflowId, setActiveWorkflowId] = useState<string | null>(null)
  const [jobMetadata, setJobMetadata] = useState<Record<string, unknown> | null>(null)
  const [workflowResult, setWorkflowResult] = useState<any | null>(null)
  const [showSettings, setShowSettings] = useState(true)
  const [showWorkflowPanel, setShowWorkflowPanel] = useState(true)
  const [showWorkflowDrawer, setShowWorkflowDrawer] = useState(false)
  const [showBoundaryModal, setShowBoundaryModal] = useState(false)
  const [showAnalysisDrawer, setShowAnalysisDrawer] = useState(false)
  const [showChartPanel, setShowChartPanel] = useState(false)
  const [comparisonPanel, setComparisonPanel] = useState<'unopened' | 'open' | 'closed'>('unopened')
  const [activeCell, setActiveCell] = useState<{ rowIndex: number | null; colId: string | null }>({ rowIndex: null, colId: null })
  const [formulaDraft, setFormulaDraft] = useState<{ cell: string; text: string } | null>(null)
  const [explorationResult, setExplorationResult] = useState<any | null>(null)
  const [manuallyDroppedFeatures, setManuallyDroppedFeatures] = useState<string[]>([])
  const [sheetError, setSheetError] = useState<string | null>(null)
  const caseWorkspace = useCaseComparison()
  const caseView = caseWorkspace.view
  const historical = Boolean(caseView?.historical)
  const showComparison = comparisonPanel === 'open' || caseWorkspace.open

  // Analysis Settings State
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
      feature_selection_threshold: 0.01
    }
  })
  const [workflowSettings, setWorkflowSettings] = useState<WorkflowSettings>(() => createDefaultWorkflowSettings())

  const fileInputRef = useRef<HTMLInputElement>(null)
  const comparisonButton = useRef<HTMLButtonElement>(null)
  const gridRef = useRef<AgGridReact>(null)
  const loadedSheets = useRef(new Set<string>())
  const sheetMappings = useRef(new Map<string, ColumnMapping>())
  const adoptedCase = useRef<{ bookId?: string; checkId: string | null; historical: boolean } | null>(null)

  const uploadMutation = useUploadWorkbook()
  const analysisMutation = useRunAnalysis()
  const workflowMutation = useRunModelWorkflow()
  const explorationMutation = useRunExploration()
  const { data: resultRows, isLoading: resultsLoading } = useJobResults(activeJobId)
  const { data: boundary, isLoading: boundaryLoading, error: boundaryError } = useJobBoundary(activeJobId)
  const {
    data: workflowBoundary,
    isLoading: workflowBoundaryLoading,
    error: workflowBoundaryError,
  } = useWorkflowBoundary(activeWorkflowId, !!activeWorkflowId && ['classification', 'clustering'].includes(workflowResult?.use_case ?? ''))

  const workbookData = caseView ? caseView.workbook : uploadMutation.data
  const activeSheet = workbookData?.sheets[selectedSheet]
  const activeSheetName = activeSheet?.name ?? 'Sheet1'
  const showResult = Boolean(activeJobId || activeWorkflowId)
  const gridSheet = activeWorkflowId ? `workflow-${activeWorkflowId}` : activeJobId ? `prepare-${activeJobId}` : activeSheetName
  const predictResolver = useCallback((featureValues: unknown[]) => {
    if (!activeWorkflowId || !Array.isArray(workflowResult?.rows)) {
      return '#PREDICT_ERR'
    }
    const targetKey = workflowResult.use_case === 'classification' ? '_predicted_class' : '_predicted_value'
    const features = mapping.feature_columns.filter((name) => name !== mapping.label_column)
    const matched = workflowResult.rows.find((row: Record<string, unknown>) => (
      features.every((featureName, index) => String(row[featureName] ?? '') === String(featureValues[index] ?? ''))
    ))
    return matched?.[targetKey] ?? '#PREDICT_ERR'
  }, [activeWorkflowId, workflowResult, mapping.feature_columns, mapping.label_column])

  const {
    localRowData,
    clearWorkbook,
    loadSheetRows,
    hasSheet,
    isEdited,
    extraColumns,
    contextMenu,
    setContextMenu,
    closeContextMenu,
    handleInsertRow,
    handleDeleteRow,
    handleInsertColumn,
    handleDeleteColumn,
    removeColumn,
    handleClearCell,
    columnKeys,
    updateCellInput,
    getCellRawInput,
    getCellAddress,
    getFormulaTooltip,
    getEditedSheet,
    sheetRevisions,
  } = useGridEditor([], gridSheet, { workflowId: activeWorkflowId, predictResolver })

  const featureImportance = jobMetadata?.feature_importance as Record<string, number> | undefined
  const allDroppedFeatures = useMemo(() => manuallyDroppedFeatures, [manuallyDroppedFeatures])
  const editedColumns = useMemo(() => isEdited || activeJobId ? inferColumnsFromRows(localRowData) : undefined,
    [isEdited, activeJobId, localRowData])
  const visibleSheetColumns = useMemo(
    () => (editedColumns ?? activeSheet?.columns ?? []).filter((column) => !manuallyDroppedFeatures.includes(column.name)),
    [activeSheet, editedColumns, manuallyDroppedFeatures]
  )
  const sourceRowCount = activeSheet?.row_count ?? 0
  const processedRowCount = activeWorkflowId
    ? Array.isArray(workflowResult?.rows)
      ? workflowResult.rows.length
      : 0
    : resultRows?.length ?? 0
  const displayedRowCount = localRowData.length
  const suggestedMapping = activeSheet ? suggestMapping(activeSheet) : null
  const selectedLabelColumn = visibleSheetColumns.find((column) => column.name === mapping.label_column) ?? null
  const selectedLabelIsCategorical = selectedLabelColumn ? !isNumericColumn(selectedLabelColumn) : false
  const boundaryFeatureCount = mapping.feature_columns.filter((feature) => feature !== mapping.label_column).length
  const boundaryReady = !!mapping.label_column && selectedLabelIsCategorical && boundaryFeatureCount >= 2
  const workflowBoundaryReady = !!activeWorkflowId && ['classification', 'clustering'].includes(workflowResult?.use_case ?? '')
  const sheetReady = hasSheet && !sheetError
  const isProcessing = resultsLoading || analysisMutation.isPending || workflowMutation.isPending || explorationMutation.isPending || Boolean(caseWorkspace.pending)
  const preparedSourceColumns = activeJobId ? editedColumns : undefined
  const preparedSourceRowCount = activeJobId ? localRowData.length : undefined
  const activeBoundary = workflowBoundaryReady ? workflowBoundary : boundary
  const activeBoundaryLoading = workflowBoundaryReady ? workflowBoundaryLoading : boundaryLoading
  const activeBoundaryError = workflowBoundaryReady ? workflowBoundaryError : boundaryError
  const rowIndices = useMemo(() => new Map(localRowData.map((row, index) => [row, index])), [localRowData])
  const error = sheetError ?? [uploadMutation.error, analysisMutation.error, explorationMutation.error, workflowMutation.error]
    .find(Boolean)?.message
  const activeCellAddress = useMemo(() => {
    if (activeCell.rowIndex == null || !activeCell.colId) return ''
    return getCellAddress(activeCell.rowIndex, activeCell.colId) ?? ''
  }, [activeCell, getCellAddress])
  const activeCellKey = activeCellAddress ? `${gridSheet}:${activeCellAddress}` : ''
  const cellValue = activeCell.rowIndex == null || !activeCell.colId ? null
    : getCellRawInput(activeCell.rowIndex, activeCell.colId)
  const formulaBarInput = formulaDraft?.cell === activeCellKey ? formulaDraft.text : String(cellValue ?? '')

  function applyFormula() {
    if (historical || isProcessing || activeCell.rowIndex == null || !activeCell.colId || formulaDraft?.cell !== activeCellKey) return
    updateCellInput(activeCell.rowIndex, activeCell.colId,
      cellInput(formulaDraft.text, localRowData[activeCell.rowIndex]?.[activeCell.colId]))
    setFormulaDraft(null)
  }

  useEffect(() => {
    if (!caseView) return
    const bookId = caseView.workbook?.workbook_id
    const previous = adoptedCase.current
    const sourceChanged = !previous || previous.bookId !== bookId || previous.historical !== caseView.historical
    if (sourceChanged) resetWorkbookEditor()
    if (sourceChanged || previous.checkId !== caseView.check_id) {
      if (caseView.settings) setMapping(mappingFromSettings(caseView.settings))
      resetAnalysis()
      setComparisonPanel('unopened')
    }
    adoptedCase.current = { bookId, checkId: caseView.check_id, historical: caseView.historical }
  }, [caseView])

  useEffect(() => {
    if (!workbookData || !activeSheet || loadedSheets.current.has(activeSheet.name)) return
    const controller = new AbortController()
    setSheetError(null)

    async function readSheet(book: Workbook, sheet: WorkbookSheet) {
      const rows: GridRow[] = []
      const width = Math.max(1, sheet.columns.length)
      const pageSize = Math.min(READ_PAGE_SIZE, Math.max(1, Math.floor(100_000 / width)))
      while (rows.length < sheet.row_count) {
        const page = await apiClient.getWorkbookRows(book.workbook_id, sheet.name, rows.length, pageSize, controller.signal)
        if (!page.rows.length) throw new Error(`「${sheet.display_name ?? sheet.name}」の行を途中までしか読み込めませんでした。`)
        rows.push(...page.rows)
      }
      if (controller.signal.aborted) return
      loadedSheets.current.add(sheet.name)
      loadSheetRows(sheet.name, rows)
    }

    void readSheet(workbookData, activeSheet).catch((cause) => {
      if (!controller.signal.aborted) setSheetError(cause instanceof Error ? cause.message : 'シートを読み込めませんでした。')
    })
    return () => controller.abort()
  }, [activeSheet, workbookData, loadSheetRows])

  useEffect(() => {
    if (activeJobId && resultRows) loadSheetRows(`prepare-${activeJobId}`, resultRows)
  }, [activeJobId, resultRows, loadSheetRows])

  useEffect(() => {
    if (activeWorkflowId && Array.isArray(workflowResult?.rows)) loadSheetRows(`workflow-${activeWorkflowId}`, workflowResult.rows)
  }, [activeWorkflowId, workflowResult, loadSheetRows])

  useEffect(() => {
    if (!activeJobId && !workflowBoundaryReady) setShowBoundaryModal(false)
  }, [activeJobId, workflowBoundaryReady])

  useEffect(() => {
    if (!showBoundaryModal) return

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowBoundaryModal(false)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [showBoundaryModal])

  function openWorkbook(file: File | null) {
    uploadMutation.mutate(file, {
      onSuccess: (data) => {
        caseWorkspace.clear()
        adoptedCase.current = null
        resetWorkbookEditor()
        const defaults = data.comparison_defaults
        setMapping(defaults ? mappingFromSettings(defaults) : suggestMapping(data.sheets[0]))
        resetAnalysis()
        setComparisonPanel('unopened')
        setShowWorkflowPanel(true)
      },
    })
  }

  function resetWorkbookEditor() {
    loadedSheets.current.clear()
    sheetMappings.current.clear()
    clearWorkbook()
    setSelectedSheet(0)
  }

  function resetAnalysis() {
    analysisMutation.reset()
    workflowMutation.reset()
    explorationMutation.reset()
    setActiveJobId(null)
    setActiveWorkflowId(null)
    setJobMetadata(null)
    setWorkflowResult(null)
    setExplorationResult(null)
    setManuallyDroppedFeatures([])
    setShowAnalysisDrawer(false)
    setShowWorkflowDrawer(false)
    setShowBoundaryModal(false)
    setActiveCell({ rowIndex: null, colId: null })
    setFormulaDraft(null)
    setSheetError(null)
  }

  function selectSheet(index: number) {
    const target = workbookData?.sheets[index]
    if (!target) return
    sheetMappings.current.set(activeSheetName, mapping)
    setSelectedSheet(index)
    setMapping(sheetMappings.current.get(target.name) ?? suggestMapping(target))
    resetAnalysis()
  }

  function effectiveMapping(value: ColumnMapping): ColumnMapping {
    if (!isEdited) return value
    const columns = new Set(columnKeys)
    return {
      ...value,
      id_column: columns.has(value.id_column) ? value.id_column : '',
      label_column: columns.has(value.label_column) ? value.label_column : '',
      feature_columns: value.feature_columns.filter((name) => columns.has(name)),
    }
  }

  function comparisonMapping(sheet: WorkbookSheet) {
    return sheet.name === activeSheetName ? effectiveMapping(mapping) : sheetMappings.current.get(sheet.name) ?? suggestMapping(sheet)
  }

  function closeComparison() {
    setComparisonPanel((panel) => panel === 'open' ? 'closed' : panel)
    caseWorkspace.setOpen(false)
  }

  function handleDropLowImportanceFeature(featureName: string) {
    const isDroppable =
      mapping.feature_columns.includes(featureName) &&
      mapping.label_column !== featureName &&
      mapping.id_column !== featureName
    if (!isDroppable) return

    removeColumn(featureName)
    setMapping((current) => ({
      ...current,
      feature_columns: current.feature_columns.filter((feature) => feature !== featureName),
    }))
    setManuallyDroppedFeatures((current) => (current.includes(featureName) ? current : [...current, featureName]))
  }

  const submitAnalysis = async (mappingToUse: ColumnMapping) => {
    if (!workbookData || !activeSheet || !sheetReady) return
    analysisMutation.mutate({
      workbook_id: workbookData.workbook_id,
      sheet_name: activeSheetName,
      mapping: effectiveMapping(mappingToUse),
      ...(isEdited ? { source_rows: localRowData } : {}),
      algorithm: analysisSettings.algorithm as any,
      preprocessing: analysisSettings.preprocessing,
      run_cleansing: analysisSettings.run_cleansing,
      run_feature_selection: analysisSettings.run_feature_selection,
      run_ml: false
    }, {
      onSuccess: (data) => {
        setActiveJobId(data.job_id)
        setActiveWorkflowId(null)
        setWorkflowResult(null)
        setExplorationResult(null)
        setActiveCell({ rowIndex: null, colId: null })
        setJobMetadata(data.metadata)
        setShowAnalysisDrawer(false)
        setShowWorkflowPanel(false)
      }
    })
  }

  const handleRunAnalysis = async () => {
    await submitAnalysis(mapping)
  }

  const handleUseSuggestedLabel = async () => {
    if (!suggestedMapping?.label_column) return
    const nextMapping: ColumnMapping = {
      ...suggestedMapping,
      id_column: suggestedMapping.id_column || mapping.id_column,
    }
    setMapping(nextMapping)
    await submitAnalysis(nextMapping)
  }

  const submitWorkflow = async () => {
    if (!workbookData || !activeSheet || !activeJobId || !sheetReady) return

    const nextMapping: ColumnMapping = {
      ...mapping,
      feature_columns: mapping.feature_columns.filter((feature) => feature !== mapping.label_column),
    }

    workflowMutation.mutate({
      workbook_id: workbookData.workbook_id,
      sheet_name: activeSheet.name,
      source_job_id: activeJobId,
      use_case: workflowSettings.use_case,
      mapping: effectiveMapping(nextMapping),
      ...(isEdited ? { source_rows: localRowData } : {}),
      algorithm: workflowSettings.algorithm,
      params: workflowSettings.params,
    }, {
      onSuccess: (data) => {
        setActiveWorkflowId(data.workflow_id)
        setWorkflowResult(data)
        setActiveJobId(null)
        setJobMetadata(null)
        setShowWorkflowDrawer(false)
        setShowWorkflowPanel(true)
        setExplorationResult(null)
        setActiveCell({ rowIndex: null, colId: null })
      },
    })
  }

  function runExploration() {
    if (!workbookData || !activeSheet || !sheetReady) return
    closeComparison()
    const selectedLabel = selectedLabelColumn
    const inferredTaskType = !selectedLabel
      ? 'auto'
      : isNumericColumn(selectedLabel)
        ? 'regression'
        : 'classification'
    explorationMutation.mutate(
      {
        workbook_id: workbookData.workbook_id,
        sheet_name: activeSheet.name,
        mapping: effectiveMapping(mapping),
        ...(isEdited || activeJobId || activeWorkflowId ? { source_rows: localRowData } : {}),
        task_type: inferredTaskType,
        preprocessing: analysisSettings.preprocessing,
      },
      {
        onSuccess: (data) => {
          setExplorationResult(data)
          setShowWorkflowPanel(false)
        },
      }
    )
  }


  function onCellContextMenu(params: any) {
    params.event.preventDefault(); params.event.stopPropagation();
    if (historical || isProcessing) return
    setContextMenu({ x: params.event.clientX, y: params.event.clientY, visible: true,
      rowIndex: rowIndices.get(params.node.data) ?? null, colId: params.colDef.field ?? null })
  }

  const closeContextMenuAndExtra = useCallback(() => closeContextMenu(), [closeContextMenu])
  useEffect(() => {
    window.addEventListener('click', closeContextMenuAndExtra)
    return () => window.removeEventListener('click', closeContextMenuAndExtra)
  }, [closeContextMenuAndExtra])


  const columnKeysList = columnKeys;

  const columnDefs = useMemo(() => {
    const baseCols: any[] = [{
      headerName: "", valueGetter: (p: any) => rowIndices.has(p.data) ? rowIndices.get(p.data)! + 1 : null,
      width: 50, pinned: "left", cellStyle: { backgroundColor: "hsl(var(--muted))", textAlign: "center", fontSize: "10px", fontWeight: "bold" },
      suppressNavigable: true, sortable: false,
    }]

    if (columnKeysList.length > 0) {
      baseCols.push(...columnKeysList.map((key: string, index: number) => {
        const columnLabel = toColumnLabel(index)
        const label = showResult ? outputColumnLabel(key) : key
        return {
          field: key, headerName: label.trim() ? `${columnLabel} (${label})` : columnLabel, headerTooltip: label, flex: 1, minWidth: 150,
          tooltipValueGetter: (params: any) => {
            const index = rowIndices.get(params.data)
            return index == null ? null : getFormulaTooltip(index, key)
          },
          cellClass: (params: any) => {
            const field = params.colDef.field;
            if (field.startsWith('norm_')) return 'bg-blue-50/30'
            if (field.startsWith('_')) return 'bg-green-50/50 font-semibold text-green-700'
            if (extraColumns.includes(field)) return 'bg-yellow-50/30'
            return ''
          }
        }
      }))
    }
    return baseCols
  }, [columnKeysList, extraColumns, getFormulaTooltip, rowIndices, showResult])

  return (
    <div className="flex h-screen flex-col bg-background overflow-hidden relative">
      {/* Context Menu */}
      {contextMenu.visible && (
        <div className="fixed z-[100] w-56 rounded-md border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in zoom-in-95" style={{ top: contextMenu.y, left: contextMenu.x }}>
          <div className="px-2 py-1.5 text-[10px] font-semibold text-muted-foreground border-b mb-1">セルの操作</div>
          <button className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-accent" onClick={() => handleInsertRow(0)}><Rows className="size-3" /> 上に行を挿入</button>
          <button className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-accent" onClick={() => handleInsertRow(1)}><Plus className="size-3" /> 下に行を挿入</button>
          <button className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-destructive hover:bg-destructive/10" onClick={handleDeleteRow}><Trash2 className="size-3" /> 行を削除</button>
          <div className="my-1 h-px bg-border" />
          <button className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-accent" onClick={handleInsertColumn}><Columns className="size-3" /> 列を追加</button>
          <button className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs text-destructive hover:bg-destructive/10" onClick={handleDeleteColumn}><Trash2 className="size-3" /> 列を削除</button>
          <div className="my-1 h-px bg-border" />
          <button className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-accent" onClick={handleClearCell}><Eraser className="size-3" /> セルの内容を消去</button>
        </div>
      )}

      {/* Prepare Drawer */}
      {showAnalysisDrawer && (
        <PrepareDrawer
          settings={analysisSettings}
          setSettings={setAnalysisSettings}
          onClose={() => setShowAnalysisDrawer(false)}
          onRun={handleRunAnalysis}
          isPending={analysisMutation.isPending}
          canRun={sheetReady && effectiveMapping(mapping).feature_columns.length > 0}
        />
      )}

      {showWorkflowDrawer && workbookData && (
        <WorkflowDrawer
          workbookData={workbookData}
          selectedSheet={selectedSheet}
          sourceColumns={preparedSourceColumns}
          sourceRowCount={preparedSourceRowCount}
          sourceLabel={activeJobId ? '前処理済みの表' : undefined}
          mapping={mapping}
          setMapping={setMapping}
          workflowSettings={workflowSettings}
          setWorkflowSettings={setWorkflowSettings}
          onClose={() => setShowWorkflowDrawer(false)}
          onRun={submitWorkflow}
          isRunning={workflowMutation.isPending}
        />
      )}

      {/* Header */}
      <header className="flex min-h-14 flex-wrap shrink-0 items-center justify-between gap-2 border-b px-4 py-2 bg-background z-50 shadow-sm">
        <div className="flex items-center gap-3">
          <a href="/" className="text-xs font-semibold text-muted-foreground hover:underline">Kakudo</a>
          <div className="flex items-center gap-2">
            <div className="rounded-lg bg-primary p-1 text-primary-foreground"><BarChart3 className="size-5" /></div>
            <h1 className="text-lg font-bold tracking-tight text-primary">TabuLens</h1>
          </div>
          <a href={caseLink({ caseId: caseView?.case_id ?? '', checkId: caseView?.check_id ?? undefined })}
            className="text-xs text-primary hover:underline" aria-expanded={caseWorkspace.open} onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              setComparisonPanel((panel) => panel === 'open' ? 'closed' : panel)
              caseWorkspace.setOpen(!caseWorkspace.open)
            }}>案件で予測を検証</a>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input type="file" ref={fileInputRef} aria-label="読み込むファイル" onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            if (file) openWorkbook(file)
            event.currentTarget.value = ''
          }} accept=".xlsx,.csv" className="hidden" />
          <Button variant="outline" size="sm" className="h-9 gap-2" disabled={isProcessing || uploadMutation.isPending}
            onClick={() => fileInputRef.current?.click()}>
            <Upload className={cn("size-4", uploadMutation.isPending && "animate-bounce text-primary")} /> ファイルを開く
          </Button>
          {workbookData && (
            <>
              <Button variant={showSettings && !showComparison ? "secondary" : "ghost"} size="icon" className="h-9 w-9" aria-label="列の割り当て"
                aria-pressed={showSettings && !showComparison} onClick={() => {
                  setShowSettings(showComparison || !showSettings)
                  closeComparison()
                }}><Settings2 className="size-5" /></Button>
              {(activeJobId || activeWorkflowId) && (
                <>
                  <Button size="sm" variant="ghost" disabled={isProcessing} onClick={() => selectSheet(selectedSheet)}>シートに戻る</Button>
                  <a className="text-xs font-semibold text-primary hover:underline"
                    href={`/api/tabulens/${activeWorkflowId ? `model-workflows/${activeWorkflowId}` : `jobs/${activeJobId}`}/export.xlsx`}>Excel に出力</a>
                </>
              )}
              {activeWorkflowId && (
                <>
                  <Button
                    variant={showWorkflowPanel ? "secondary" : "ghost"}
                    size="sm"
                    className="h-9 gap-2 px-3"
                    onClick={() => setShowWorkflowPanel(!showWorkflowPanel)}
                  >
                    <Database className="size-4" />
                    <span>学習結果</span>
                  </Button>
                  {workflowBoundaryReady && (
                    <Button
                      variant={showBoundaryModal ? "secondary" : "ghost"}
                      size="sm"
                      className="h-9 gap-2 px-3"
                      onClick={() => setShowBoundaryModal(true)}
                    >
                      <Maximize2 className="size-4" />
                      <span>境界グラフ</span>
                    </Button>
                  )}
                </>
              )}
              <Button
                className="h-9 gap-2 px-4 ml-1 shadow-sm"
                disabled={historical || !sheetReady || isProcessing || Boolean(activeJobId || activeWorkflowId)}
                onClick={() => {
                  closeComparison()
                  setShowWorkflowDrawer(false)
                  setShowAnalysisDrawer(true)
                }}
              >
                <Sparkles className="size-4" />
                <span>前処理</span>
              </Button>
              <Button
                variant="secondary"
                className="h-9 gap-2 px-4 shadow-sm"
                onClick={runExploration}
                disabled={historical || !sheetReady || effectiveMapping(mapping).feature_columns.length === 0 || isProcessing}
                title={mapping.feature_columns.length === 0 ? '探索するには説明変数を選んでください' : '探索を実行'}
              >
                <Search className="size-4" />
                <span>{explorationMutation.isPending ? '探索中…' : '探索'}</span>
              </Button>
              <Button
                variant="secondary"
                className="h-9 gap-2 px-4 shadow-sm"
                disabled={!activeJobId || !sheetReady || isProcessing}
                title={!activeJobId ? '学習の前に前処理を実行してください' : '学習設定を開く'}
                onClick={() => {
                  if (!activeJobId) return
                  setShowAnalysisDrawer(false)
                  setShowWorkflowDrawer(true)
                }}
              >
                <Play className="size-4" />
                <span>モデル学習</span>
              </Button>
              <Button
                ref={comparisonButton}
                variant={showComparison ? "secondary" : "outline"}
                className="h-9 gap-2 px-3"
                disabled={!sheetReady || isProcessing || showResult}
                aria-expanded={showComparison}
                aria-controls={showComparison ? 'prediction-comparison' : undefined}
                title={showResult ? '元のシートに戻って比較してください' : undefined}
                onClick={() => caseView ? caseWorkspace.setOpen(!caseWorkspace.open) : setComparisonPanel(showComparison ? 'closed' : 'open')}
              >
                <Scale className="size-4" />
                <span>現行ルールと比較</span>
              </Button>
              <Button
                variant={showChartPanel ? "secondary" : "ghost"}
                className="h-9 gap-2 px-3"
                onClick={() => {
                  setShowChartPanel(showComparison || !showChartPanel)
                  closeComparison()
                }}
              >
                <LineChart className="size-4" />
                <span>グラフ</span>
              </Button>
            </>
          )}
        </div>
      </header>

      {error && <p className="border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800" role="alert">{error}</p>}

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row">
        {workbookData && showSettings && !showComparison && (
          <aside className="max-h-56 w-full shrink-0 border-b bg-slate-50/30 overflow-y-auto sm:max-h-none sm:w-64 sm:border-r sm:border-b-0 lg:w-80">
            <div className="p-4 space-y-6">
              {/* Feature Importance Insight */}
              {featureImportance && (
                <div className="space-y-4 animate-in fade-in zoom-in-95 duration-500">
                  <div className="space-y-1">
                    <h3 className="text-xs font-bold flex items-center gap-2 text-primary"><Gauge className="size-3" /> 説明変数の重要度</h3>
                    <p className="text-[10px] text-muted-foreground">相対重要度が20%以下の列は、この分析から除外できます。</p>
                  </div>
                  <div className="space-y-2 bg-white p-3 rounded-lg border shadow-sm">
                    {Object.entries(featureImportance)
                      .sort(([, a], [, b]) => (b as number) - (a as number))
                      .map(([name, score]) => {
                        const normalizedScore = Number(score)
                        const canDrop = normalizedScore <= LOW_IMPORTANCE_THRESHOLD
                        const isDropped = manuallyDroppedFeatures.includes(name)
                        const isSelectedFeature = mapping.feature_columns.includes(name)
                        return (
                          <div key={name} className="space-y-1">
                            <div className="flex justify-between text-[10px] font-medium">
                              <span className="truncate max-w-[120px]">{name}</span>
                              <span>{(normalizedScore * 100).toFixed(1)}%</span>
                            </div>
                            <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                              <div className="h-full bg-primary transition-all duration-1000" style={{ width: `${normalizedScore * 100}%` }} />
                            </div>
                            {canDrop && (
                              <div className="flex justify-end">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-6 px-2 text-[10px]"
                                  onClick={() => handleDropLowImportanceFeature(name)}
                                  disabled={isDropped || !isSelectedFeature}
                                >
                                  <Trash2 className="mr-1 size-3" />
                                  {isDropped ? '除外済み' : '列を除外'}
                                </Button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    {allDroppedFeatures.length > 0 && (
                      <div className="pt-2 border-t mt-2">
                        <Badge variant="secondary" className="text-[9px] h-4 py-0 flex items-center gap-1 w-fit bg-red-50 text-red-600 border-red-100">
                          <ArrowDownNarrowWide className="size-2.5" />
                          {allDroppedFeatures.length} 列を除外
                        </Badge>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="space-y-1 pt-2 border-t border-slate-200">
                <h3 className="text-sm font-semibold flex items-center gap-2"><Settings2 className="size-4" /> 列の割り当て</h3>
              </div>
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label className="text-xs" htmlFor="id-column">ID 列</Label>
                  <select id="id-column" value={mapping.id_column} onChange={e => setMapping({...mapping, id_column: e.target.value})} className="w-full h-9 rounded-md border bg-background px-2 text-xs">
                    <option value="">指定なし</option>
                    {visibleSheetColumns.map((c: WorkbookColumn) => (
                      <option key={c.name} value={c.name}>{showResult ? outputColumnLabel(c.name) : c.name}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-2">
                  <Label className="text-xs" htmlFor="label-column">目的列</Label>
                  <select
                    id="label-column"
                    value={mapping.label_column}
                    onChange={(e) => {
                      const nextLabel = e.target.value
                      setMapping((current) => ({
                        ...current,
                        label_column: nextLabel,
                        feature_columns: current.feature_columns.filter((feature) => feature !== nextLabel),
                      }))
                    }}
                    className="w-full h-9 rounded-md border bg-background px-2 text-xs"
                  >
                    <option value="">指定なし（教師なし）</option>
                    {visibleSheetColumns.map((c: WorkbookColumn) => (
                      <option key={c.name} value={c.name}>{showResult ? outputColumnLabel(c.name) : c.name}</option>
                    ))}
                  </select>
                  {suggestedMapping?.label_column && suggestedMapping.label_column !== mapping.label_column && (
                    <div className="rounded-md border border-amber-200 bg-amber-50/80 px-3 py-2 text-[10px] leading-4 text-amber-900">
                      <div className="flex items-center justify-between gap-2">
                        <span>
                          目的列の候補 <span className="font-semibold">{suggestedMapping.label_column}</span>
                        </span>
                        <button
                          className="rounded border border-amber-300 bg-white px-2 py-1 font-semibold text-amber-900 hover:bg-amber-100"
                          onClick={() => {
                            const nextMapping: ColumnMapping = {
                              ...suggestedMapping,
                              id_column: suggestedMapping.id_column || mapping.id_column,
                            }
                            setMapping(nextMapping)
                          }}
                        >
                          選択
                        </button>
                      </div>
                    </div>
                  )}
                  <p className={cn(
                    "text-[10px] leading-4",
                    boundaryReady ? "text-emerald-700" : "text-muted-foreground"
                  )}>
                    {boundaryReady
                      ? '分類モデルの学習後に境界グラフを表示できます。'
                      : selectedLabelColumn
                        ? (selectedLabelIsCategorical
                          ? "境界グラフには2つ以上の特徴量が必要です。"
                          : `分類の境界グラフを表示するには、区分などのカテゴリを含む列を目的列に指定します。現在は数値列「${selectedLabelColumn.name}」です。`)
                        : '分類の境界グラフを表示するには、カテゴリを含む列を目的列に指定します。'}
                  </p>
                </div>
                <div className="space-y-2">
                  <Label className="text-xs">説明変数</Label>
                  <p className="text-[10px] text-muted-foreground">
                    列名をクリックして選択を切り替えます。目的列は説明変数から自動で外れます。
                  </p>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {visibleSheetColumns.map((c: WorkbookColumn) => {
                      const isSelected = mapping.feature_columns.includes(c.name)
                      const isLabel = mapping.label_column === c.name
                      return (
                        <button
                          key={c.name}
                          disabled={isLabel}
                          aria-pressed={isSelected && !isLabel}
                          onClick={() => {
                            const next = isSelected
                              ? mapping.feature_columns.filter((feature) => feature !== c.name)
                              : [...mapping.feature_columns, c.name]
                            setMapping({ ...mapping, feature_columns: next })
                          }}
                          className={cn(
                            "inline-flex items-center rounded-md border px-2 py-1 text-[10px] font-medium transition-all",
                            isLabel && "cursor-not-allowed border-amber-300 bg-amber-50 text-amber-800",
                            !isLabel && isSelected
                              ? "bg-primary text-primary-foreground border-primary shadow-sm"
                              : !isLabel && "bg-background border-slate-200 hover:border-primary/30",
                          )}
                          title={isLabel ? '目的列に指定済み' : c.name}
                        >
                          {showResult ? outputColumnLabel(c.name) : c.name}
                          {isLabel && <span className="ml-1 rounded bg-amber-100 px-1 py-0.5 text-[8px] font-bold">目的列</span>}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>

            </div>
          </aside>
        )}

        <div className="flex flex-1 min-h-0 min-w-0 flex-col xl:flex-row overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {workbookData && (
              <div className="border-b bg-slate-50/60 px-3 py-2">
                <div className="flex items-center gap-2">
                  <div className="w-20 shrink-0 rounded border bg-white px-2 py-1 text-xs font-mono text-center">
                    {activeCellAddress || '—'}
                  </div>
                  <div className="text-xs font-semibold text-muted-foreground">fx</div>
                  <input
                    value={formulaBarInput}
                    disabled={!activeCellKey || historical || isProcessing}
                    onChange={(event) => setFormulaDraft({ cell: activeCellKey, text: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') applyFormula()
                    }}
                    aria-label="セルの値または数式"
                    placeholder="セルを選び、値または数式を入力（例 =A1+B1）"
                    className="h-8 flex-1 rounded border bg-white px-2 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 px-3 text-xs"
                    disabled={historical || isProcessing || !activeCellKey || formulaDraft?.cell !== activeCellKey}
                    onClick={applyFormula}
                  >
                    適用
                  </Button>
                </div>
              </div>
            )}
            {!workbookData && !uploadMutation.isPending ? (
              <div className="flex flex-1 flex-col items-center justify-center bg-slate-50/50">
                <div className="rounded-full bg-white p-10 shadow-sm border mb-6 transition-transform hover:scale-105 duration-500"><TableIcon className="size-16 text-slate-200" /></div>
                <h2 className="text-xl font-semibold mb-2 text-slate-700 tracking-tight">表データを分析</h2>
                <p className="mb-5 px-4 text-center text-sm text-slate-600">Excel（.xlsx）または CSV を読み込み、表の編集やモデル学習を行えます。</p>
                <Button variant="outline" disabled={Boolean(caseWorkspace.pending)} onClick={() => openWorkbook(null)}>サンプルを開く</Button>
              </div>
            ) : (
              <div className="flex-1 ag-theme-quartz relative" onContextMenu={e => e.preventDefault()}>
                {(isProcessing || (workbookData && !sheetReady && !sheetError) || uploadMutation.isPending) && (
                  <div className="absolute inset-0 z-50 flex items-center justify-center bg-background/50 backdrop-blur-sm" role="status">
                    <Badge variant="secondary" className="animate-pulse gap-2 border shadow-lg"><Sparkles className="size-4" /> 処理中…</Badge>
                  </div>
                )}
                <AgGridReact
                  key={gridSheet}
                  ref={gridRef}
                  theme="legacy"
                  localeText={AG_GRID_LOCALE_JP}
                  rowData={localRowData}
                  columnDefs={columnDefs}
                  pagination={localRowData.length > 100}
                  paginationPageSize={100}
                  getRowId={({ data }) => String(rowIndices.get(data))}
                  suppressFieldDotNotation
                  stopEditingWhenCellsLoseFocus
                  // Virtualization & Performance
                  rowBuffer={20}
                  debounceVerticalScrollbar={true}
                  suppressColumnVirtualisation={false}
                  rowModelType="clientSide"
                  animateRows={false} // Performance: set to false for very large datasets
                  suppressScrollOnNewData={true}

                  onCellContextMenu={onCellContextMenu}
                  enterNavigatesVerticallyAfterEdit={true}
                  onCellFocused={(p) => {
                    const focusedColId = p.column && typeof p.column !== 'string' ? p.column.getColId() : null
                    const focusedField = focusedColId && columnKeysList.includes(focusedColId) ? focusedColId : null
                    const row = p.rowIndex == null ? undefined : p.api.getDisplayedRowAtIndex(p.rowIndex)?.data
                    const position = row == null ? null : rowIndices.get(row) ?? null
                    if (position !== activeCell.rowIndex || focusedField !== activeCell.colId) setFormulaDraft(null)
                    setActiveCell({ rowIndex: position, colId: focusedField })
                  }}
                  defaultColDef={{
                    editable: !historical && sheetReady && !isProcessing,
                    cellDataType: false,
                    sortable: true,
                    filter: true,
                    resizable: true,
                    valueSetter: (params) => {
                      const rowIndex = rowIndices.get(params.data)
                      const colId = params.colDef.field
                      if (rowIndex == null || typeof colId !== 'string') {
                        return false
                      }
                      updateCellInput(rowIndex, colId, cellInput(params.newValue, params.oldValue))
                      return false
                    },
                    valueFormatter: ({ value, colDef }) => {
                      const label = showResult && colDef.field ? outputCellLabel(colDef.field, value) : value
                      return String(label ?? '')
                    },
                    suppressMovable: false,
                  }}
                />
              </div>
            )}
          </div>

          {activeWorkflowId && showWorkflowPanel && (
            <WorkflowPanel
              workflowId={activeWorkflowId}
              useCase={workflowResult?.use_case ?? workflowSettings.use_case}
              result={workflowResult}
            />
          )}

          {!showComparison && !activeJobId && !activeWorkflowId && explorationResult && (
            <ExplorationPanel result={explorationResult} />
          )}
        </div>

        {caseWorkspace.open && (
          <CaseComparisonPanel workspace={caseWorkspace} edited={Boolean(caseView?.workbook && sheetRevisions.get(activeSheetName))}
            ready={caseView?.workbook ? sheetReady && !showResult : true}
            onRecord={() => caseWorkspace.record(getEditedSheet(activeSheetName), sheetRevisions.get(activeSheetName) ?? 0)}
            onClose={closeComparison} />
        )}
        {!caseView && comparisonPanel !== 'unopened' && workbookData && activeSheet && (
          <PredictionComparisonPanel key={workbookData.workbook_id} workbook={workbookData} activeSheet={activeSheet} open={comparisonPanel === 'open'}
            mappingFor={comparisonMapping}
            editedSheet={getEditedSheet} sheetRevisions={sheetRevisions} onClose={() => {
              closeComparison()
              comparisonButton.current?.focus()
            }} />
        )}
        {!showComparison && showChartPanel && (
          <aside className="w-full xl:w-[360px] shrink-0 border-t xl:border-t-0 xl:border-l bg-slate-50/40 overflow-y-auto p-4">
            <ComputedChartPanel rows={localRowData} showResultLabels={showResult} />
          </aside>
        )}
      </main>

      {workbookData && (
        <footer className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-t bg-slate-50 px-3 text-xs">
          <nav aria-label="シート一覧" className="flex min-w-0 items-center gap-1 overflow-x-auto py-1">
            {workbookData.sheets.map((sheet, index) => (
              <Button key={sheet.name} size="sm" variant={index === selectedSheet ? 'secondary' : 'ghost'}
                aria-pressed={index === selectedSheet} disabled={isProcessing} onClick={() => {
                  if (selectedSheet !== index) selectSheet(index)
                }} className="h-8 shrink-0 border-b-2 border-transparent aria-pressed:border-primary">
                <TableIcon className="size-3" /> {sheet.display_name ?? sheet.name}
              </Button>
            ))}
          </nav>
          <span className="shrink-0 text-muted-foreground" role="status">
            {activeJobId ? '前処理完了 · ' : activeWorkflowId ? '学習完了 · ' : explorationResult ? '探索完了 · ' : ''}
            {(activeJobId || activeWorkflowId ? processedRowCount : displayedRowCount).toLocaleString('ja-JP')} 行
            {isEdited ? ' · 編集済み' : ''}
          </span>
        </footer>
      )}

      {showBoundaryModal && (activeJobId || workflowBoundaryReady) && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/60 px-3 py-4 backdrop-blur-sm"
          onClick={() => setShowBoundaryModal(false)}
          role="dialog"
          aria-modal="true"
          aria-label="境界グラフ"
        >
          <div
            className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b bg-slate-50 px-4 py-3">
              <div>
                <h3 className="text-base font-bold text-foreground">境界グラフ</h3>
              </div>
              <Button variant="ghost" size="icon" aria-label="閉じる" className="h-9 w-9" onClick={() => setShowBoundaryModal(false)}>
                <X className="size-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <BoundaryExplorer
                boundary={activeBoundary ?? null}
                isLoading={activeBoundaryLoading}
                errorMessage={activeBoundaryError instanceof Error ? activeBoundaryError.message : activeBoundaryError ? '境界グラフを取得できませんでした。' : null}
                suggestedLabel={
                  !workflowBoundaryReady && suggestedMapping && suggestedMapping.label_column && suggestedMapping.label_column !== mapping.label_column
                    ? suggestedMapping.label_column
                    : null
                }
                onUseSuggestedLabel={
                  !workflowBoundaryReady && suggestedMapping && suggestedMapping.label_column && suggestedMapping.label_column !== mapping.label_column
                    ? handleUseSuggestedLabel
                    : undefined
                }
              />
            </div>
          </div>
        </div>
      )}

    </div>
  )
}

export default App

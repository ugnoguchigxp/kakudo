import { useEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiClient, type Workbook } from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { readPredictionSettings, type ComparisonReport, type ComparisonSheet, type WorkbookComparison } from '@/lib/prediction-comparison';
import type { ColumnMapping, WorkbookSheet } from '@/lib/workbook-utils';
import { ComparisonConditions, ComparisonField, comparisonInputClass } from './comparison-conditions';
import { ComparisonResult } from './comparison-result';

type Props = {
  workbook: Workbook;
  activeSheet: WorkbookSheet;
  mappingFor: (sheet: WorkbookSheet) => ColumnMapping;
  editedSheet: (name: string) => ComparisonSheet['edits'];
  sheetRevisions: ReadonlyMap<string, number>;
  open: boolean;
  onClose: () => void;
};

type Run = { key: string; report?: ComparisonReport; error?: string };

function SheetSelect({ label, value, sheets, onChange, optional = false }: {
  label: string;
  value: string;
  sheets: WorkbookSheet[];
  onChange: (name: string) => void;
  optional?: boolean;
}) {
  return (
    <ComparisonField label={label}>
      <select required={!optional} className={comparisonInputClass} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{optional ? '最終評価のシートの実績を使う' : 'シートを選ぶ'}</option>
        {sheets.map((sheet) => <option key={sheet.name} value={sheet.name}>{sheet.display_name ?? sheet.name}</option>)}
      </select>
    </ComparisonField>
  );
}

export function PredictionComparisonPanel({ workbook, activeSheet, mappingFor, editedSheet, sheetRevisions, open, onClose }: Props) {
  const [multiple, setMultiple] = useState(false);
  const [trainingName, setTrainingName] = useState(activeSheet.name);
  const [evaluationName, setEvaluationName] = useState('');
  const [answerName, setAnswerName] = useState('');
  const [pending, setPending] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const controller = useRef<AbortController | null>(null);
  const scrollRegion = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const training = multiple ? workbook.sheets.find((sheet) => sheet.name === trainingName) ?? activeSheet : activeSheet;
  const evaluation = multiple ? workbook.sheets.find((sheet) => sheet.name === evaluationName) : undefined;
  const answers = evaluation ? workbook.sheets.find((sheet) => sheet.name === answerName) : undefined;
  const currentKey = JSON.stringify([training, evaluation, answers].map((sheet) =>
    sheet && [sheet.name, sheetRevisions.get(sheet.name) ?? 0]));
  const defaults = workbook.comparison_defaults;

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (open) heading.current?.focus();
  }, [open]);

  function columnsFor(sheet: WorkbookSheet) {
    const edits = editedSheet(sheet.name);
    if (!edits) return sheet.columns;
    return edits.columns.map((name) => sheet.columns.find((column) => column.name === name) ?? {
      name, inferred_type: typeof edits.rows.find((row) => row[name] != null)?.[name], missing_count: 0,
    });
  }

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controller.current || (multiple && !evaluation)) return;
    const form = new FormData(event.currentTarget);
    const snapshot = (sheet: WorkbookSheet): ComparisonSheet => ({ name: sheet.name, edits: editedSheet(sheet.name) });
    const request = new AbortController();
    controller.current = request;
    setPending(true);
    setRun(null);
    try {
      const settings = readPredictionSettings(form);
      const source: WorkbookComparison['source'] = {
        kind: 'workbook', workbook_id: workbook.workbook_id, training_sheet: snapshot(training),
        evaluation_sheet: evaluation ? snapshot(evaluation) : undefined,
        answer_sheet: answers ? {
          ...snapshot(answers), id_column: String(form.get('answer_id_column') ?? ''),
          label_column: String(form.get('answer_label_column') ?? ''),
          label_time_column: String(form.get('answer_time_column') ?? '') || undefined,
        } : undefined,
        utc_offset: String(form.get('sheet_utc_offset') || form.get('utc_offset') || '') || undefined,
      };
      const report = await apiClient.compareWorkbook({ source, settings }, request.signal);
      if (!request.signal.aborted) setRun({ key: currentKey, report });
    } catch (error) {
      if (!request.signal.aborted) {
        setRun({ key: currentKey, error: error instanceof Error ? error.message : '比較を完了できませんでした。' });
      }
    } finally {
      controller.current = null;
      if (!request.signal.aborted) {
        setPending(false);
        if (scrollRegion.current) scrollRegion.current.scrollTop = 0;
      }
    }
  }

  return (
    <aside id="prediction-comparison" aria-labelledby="prediction-comparison-title"
      hidden={!open} className={cn('min-h-0 max-h-[62%] w-full shrink-0 flex-col border-t bg-slate-50 sm:max-h-none sm:w-96 sm:border-l sm:border-t-0 lg:w-[440px]',
        open ? 'flex' : 'hidden')}>
      <div className="flex shrink-0 items-center justify-between border-b bg-white px-3 py-2">
        <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold" id="prediction-comparison-title">現行ルールとの比較</h2>
        <Button type="button" size="icon" variant="ghost" className="size-8" aria-label="比較パネルを閉じる" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>
      <div ref={scrollRegion} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {run?.key === currentKey && run.report && <ComparisonResult report={run.report} trainingLabel={training.display_name ?? training.name} />}
        {run?.key === currentKey && run.error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-800">{run.error}</p>}
        {run && run.key !== currentKey && <p role="status" className="text-xs text-muted-foreground">現在のシートや編集内容で比較を実行してください。</p>}
        <form id="prediction-comparison-form" onSubmit={compare} onChange={() => setRun(null)}>
          <fieldset disabled={pending} className="space-y-3">
            {workbook.sheets.length > 1 && (
              <ComparisonField label="シートの使い方">
                <select value={multiple ? 'multiple' : 'single'} className={comparisonInputClass} onChange={(event) => {
                  const useMultiple = event.target.value === 'multiple';
                  setMultiple(useMultiple);
                  if (useMultiple) setTrainingName(activeSheet.name);
                  setEvaluationName('');
                  setAnswerName('');
                }}>
                  <option value="single">開いているシートで比較</option>
                  <option value="multiple">教師データと最終評価を別シートにする</option>
                </select>
              </ComparisonField>
            )}
            {multiple ? (
              <div className="space-y-2">
                <SheetSelect label="教師データのシート" value={training.name} sheets={workbook.sheets} onChange={(name) => {
                  setTrainingName(name);
                  if (name === evaluationName) {
                    setEvaluationName('');
                    setAnswerName('');
                  }
                  if (name === answerName) setAnswerName('');
                }} />
                <SheetSelect label="最終評価のシート" value={evaluationName}
                  sheets={workbook.sheets.filter((sheet) => sheet.name !== training.name)} onChange={(name) => {
                    setEvaluationName(name);
                    if (!name || name === answerName) setAnswerName('');
                  }} />
                {evaluation && workbook.sheets.length > 2 && <SheetSelect label="答え合わせのシート" value={answerName} optional
                  sheets={workbook.sheets.filter((sheet) => sheet.name !== training.name && sheet.name !== evaluation.name)} onChange={setAnswerName} />}
                <p className="text-xs text-muted-foreground">
                  {workbook.sheets.length > 2 ? '最終評価のシートに説明変数と現行の値を用意します。実績が別シートにある場合は、行 ID で照合します。' : '最終評価のシートに説明変数、現行の値、実績を用意します。'}
                </p>
              </div>
            ) : <p className="break-all text-xs text-muted-foreground">対象シート {activeSheet.display_name ?? activeSheet.name}</p>}
            <ComparisonConditions key={training.name} columns={columnsFor(training)} answerColumns={answers ? columnsFor(answers) : undefined}
              baselineColumns={columnsFor(evaluation ?? training)} answerSheetName={answers?.name}
              mapping={mappingFor(training)} defaults={defaults} multipleSheets={multiple} />
          </fieldset>
        </form>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t bg-white px-3 py-2">
        <Button type="submit" form="prediction-comparison-form" disabled={pending || (multiple && !evaluation)} size="sm">
          予測と現行を比較
        </Button>
        {pending && <span role="status" className="text-xs text-muted-foreground">学習と評価を実行中…</span>}
      </div>
    </aside>
  );
}

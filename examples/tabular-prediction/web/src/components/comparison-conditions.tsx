import { useState, type ReactNode } from 'react';
import { isNumericColumn, type ColumnMapping, type WorkbookColumn } from '@/lib/workbook-utils';
import type { PredictionSettings } from '@/lib/prediction-comparison';

export const comparisonInputClass = 'min-h-8 w-full min-w-0 rounded-md border bg-background px-2 py-1 text-xs';
const groupClass = 'min-w-0 space-y-2 rounded-md border p-3';
const legendClass = 'px-1 text-xs font-semibold';

export function ComparisonField({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid min-w-0 gap-1 text-xs">{label}{children}</label>;
}

type ColumnSelectProps = {
  label: string;
  name: string;
  columns: WorkbookColumn[];
  value?: string;
  initial?: string;
  required?: boolean;
  onChange?: (value: string) => void;
};

function ColumnSelect({ label, name, columns, value, initial, required = true, onChange }: ColumnSelectProps) {
  return (
    <ComparisonField label={label}>
      <select name={name} required={required} className={comparisonInputClass}
        defaultValue={value === undefined ? (columns.some((column) => column.name === initial) ? initial : '') : undefined}
        value={value} onChange={onChange ? (event) => onChange(event.target.value) : undefined}>
        <option value="">{required ? '列を選ぶ' : '指定なし'}</option>
        {columns.map(({ name: column }) => <option key={column} value={column}>{column}</option>)}
      </select>
    </ComparisonField>
  );
}

type ConditionsProps = {
  columns: WorkbookColumn[];
  baselineColumns: WorkbookColumn[];
  answerColumns?: WorkbookColumn[];
  answerSheetName?: string;
  mapping: ColumnMapping;
  defaults?: PredictionSettings | null;
  multipleSheets: boolean;
};

export function ComparisonConditions({ columns, baselineColumns, answerColumns, answerSheetName, mapping, defaults, multipleSheets }: ConditionsProps) {
  const [id, setId] = useState(mapping.id_column);
  const [label, setLabel] = useState(mapping.label_column);
  const [split, setSplit] = useState(defaults?.split.kind ?? 'group');
  const time = defaults?.split.kind === 'time' ? defaults.split : undefined;
  const groups = defaults?.split.kind === 'group' ? defaults.split : undefined;
  const [labelTime, setLabelTime] = useState(time?.label_time_column ?? '');
  const [evaluation, setEvaluation] = useState(defaults?.evaluation.kind ?? 'classification');
  const classification = defaults?.evaluation.kind === 'classification' ? defaults.evaluation : undefined;
  const regression = defaults?.evaluation.kind === 'regression' ? defaults.evaluation : undefined;
  const [reference, setReference] = useState(regression?.baseline ?? 'column');
  const featureColumns = columns.filter(({ name }) => name !== id && name !== label && (split !== 'time' || name !== labelTime));
  const initialOffset = time?.selection_from.match(/[+-]\d\d:\d\d$/)?.[0] ?? '+09:00';

  return (
    <>
      <fieldset className={groupClass}>
        <legend className={legendClass}>予測に使う列</legend>
        <div className="grid grid-cols-2 gap-2">
          <ColumnSelect label="行を識別する列" name="row_id_column" columns={columns} value={id} onChange={setId} />
          <ColumnSelect label="結果が記録された列" name="label_column" columns={columns} value={label} onChange={setLabel} />
        </div>
        <details open>
          <summary className="cursor-pointer text-xs font-medium">説明変数</summary>
          <p className="my-1 text-xs text-muted-foreground">判断する時点で分かる列を選んでください。</p>
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {featureColumns.map((column) => (
              <div className="flex items-center justify-between gap-2" key={column.name}>
                <label className="flex min-w-0 items-center gap-2 text-xs">
                  <input type="checkbox" name="feature" value={column.name}
                    defaultChecked={mapping.feature_columns.includes(column.name)} />
                  <span className="break-all">{column.name}</span>
                </label>
                <select name={`feature-kind:${column.name}`} aria-label={`${column.name} のデータ型`}
                  defaultValue={defaults?.features[column.name] ?? (isNumericColumn(column) ? 'numeric' : 'categorical')}
                  className="h-7 shrink-0 rounded-md border bg-background px-1 text-xs">
                  <option value="numeric">数値</option><option value="categorical">カテゴリ</option>
                </select>
              </div>
            ))}
            {!featureColumns.length && <p className="text-xs text-muted-foreground">説明変数に使える列がありません。</p>}
          </div>
        </details>
      </fieldset>

      <fieldset className={groupClass}>
        <legend className={legendClass}>学習と評価の分け方</legend>
        <ComparisonField label="データの分け方">
          <select name="split_kind" value={split} onChange={(event) => setSplit(event.target.value as 'time' | 'group')} className={comparisonInputClass}>
            <option value="group">グループで分ける</option><option value="time">時期で分ける</option>
          </select>
        </ComparisonField>
        {multipleSheets && <p className="text-xs text-muted-foreground">教師データから学習用と候補選定用を分け、最終評価のシート全体が評価に入るよう指定します。</p>}
        {split === 'time' ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <ColumnSelect label="判断時刻の列" name="time_column" columns={columns} initial={time?.time_column} />
              <ColumnSelect label="結果の確定時刻の列" name="label_time_column" columns={columns} value={labelTime} onChange={setLabelTime} />
            </div>
            <ComparisonField label="候補選定の開始">
              <input type="datetime-local" step="1" name="selection_from" defaultValue={time?.selection_from.slice(0, 19)} required className={comparisonInputClass} />
            </ComparisonField>
            <ComparisonField label="最終評価の開始">
              <input type="datetime-local" step="1" name="test_from" defaultValue={time?.test_from.slice(0, 19)} required className={comparisonInputClass} />
            </ComparisonField>
            <ComparisonField label="最終評価の終了（この時刻の直前まで）">
              <input type="datetime-local" step="1" name="test_until" defaultValue={time?.test_until.slice(0, 19)} required className={comparisonInputClass} />
            </ComparisonField>
            <ComparisonField label="期間指定の UTC 時差">
              <input name="utc_offset" defaultValue={initialOffset} pattern="[+\-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00)"
                title="±HH:MM 形式。例 +09:00" required className={comparisonInputClass} />
            </ComparisonField>
            <details>
              <summary className="cursor-pointer text-xs font-medium">Excel の日時の時差</summary>
              <ComparisonField label="シートの UTC 時差">
                <input name="sheet_utc_offset" placeholder="空欄なら期間指定と同じ" pattern="[+\-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00)"
                  title="±HH:MM 形式。例 +09:00" className={comparisonInputClass} />
              </ComparisonField>
            </details>
          </>
        ) : (
          <>
            <ColumnSelect label="グループを識別する列" name="group_column" columns={columns} initial={groups?.group_column} />
            <p className="text-xs text-muted-foreground">グループ名を1行に1つ入力します。残りは学習用です。</p>
            <ComparisonField label="候補選定に使うグループ">
              <textarea name="selection_groups" rows={2} defaultValue={groups?.selection_groups.join('\n')} required className={comparisonInputClass} />
            </ComparisonField>
            <ComparisonField label="最終評価に使うグループ">
              <textarea name="test_groups" rows={2} defaultValue={groups?.test_groups.join('\n')} required className={comparisonInputClass} />
            </ComparisonField>
          </>
        )}
      </fieldset>

      {answerColumns && (
        <fieldset key={answerSheetName} className={groupClass}>
          <legend className={legendClass}>答え合わせで使う列</legend>
          <ColumnSelect key={`id:${id}`} label="答え合わせの行 ID 列" name="answer_id_column" columns={answerColumns} initial={id} />
          <ColumnSelect key={`label:${label}`} label="答え合わせの結果列" name="answer_label_column" columns={answerColumns} initial={label} />
          {split === 'time' && <ColumnSelect key={`time:${labelTime}`} label="答え合わせの確定時刻の列" name="answer_time_column"
            columns={answerColumns} initial={labelTime} required={false} />}
        </fieldset>
      )}

      <fieldset className={groupClass}>
        <legend className={legendClass}>現行ルールと比べる条件</legend>
        <ComparisonField label="評価方法">
          <select name="evaluation_kind" value={evaluation} onChange={(event) => setEvaluation(event.target.value as 'classification' | 'regression')}
            className={comparisonInputClass}>
            <option value="classification">分類 · 確認枠で拾えた件数</option>
            <option value="regression">回帰 · 平均絶対誤差（MAE）</option>
          </select>
        </ComparisonField>
        {evaluation === 'classification' ? (
          <>
            <ComparisonField label="拾いたい結果の値">
              <input name="positive_label" maxLength={160} required placeholder="例 1" defaultValue={classification?.positive_label} className={comparisonInputClass} />
            </ComparisonField>
            <ColumnSelect label="日や便など確認枠の単位の列" name="batch_column" columns={columns} initial={classification?.batch_column} />
            <ComparisonField label="1枠あたりの確認件数">
              <input name="limit_per_batch" type="number" min="1" step="1" required defaultValue={classification?.limit_per_batch} className={comparisonInputClass} />
            </ComparisonField>
            <ColumnSelect label="現行の優先順位を示す列" name="classification_baseline" columns={baselineColumns} initial={classification?.baseline_column} />
            <ComparisonField label="現行の優先順">
              <select name="baseline_order" defaultValue={classification?.baseline_order ?? 'ascending'} className={comparisonInputClass}>
                <option value="ascending">値が小さい順</option><option value="descending">値が大きい順</option>
              </select>
            </ComparisonField>
            <ComparisonField label="試行に必要な追加検出件数">
              <input name="minimum_additional_hits" type="number" min="1" step="1" required
                defaultValue={classification?.minimum_additional_hits} className={comparisonInputClass} />
            </ComparisonField>
          </>
        ) : (
          <>
            <ComparisonField label="誤差の単位">
              <input name="unit" maxLength={160} required placeholder="例 分" defaultValue={regression?.unit} className={comparisonInputClass} />
            </ComparisonField>
            <ComparisonField label="比較対象">
              <select name="regression_reference" value={reference} onChange={(event) => setReference(event.target.value as 'column' | 'training_median')}
                className={comparisonInputClass}>
                <option value="column">現行の見積もり列</option><option value="training_median">学習データの中央値</option>
              </select>
            </ComparisonField>
            {reference === 'column' && <ColumnSelect label="現行の見積もり列" name="regression_baseline" columns={baselineColumns} initial={regression?.baseline_column} />}
            <ComparisonField label="試行に必要な誤差の減少幅">
              <input name="minimum_mae_improvement" type="number" step="any" required
                defaultValue={regression?.minimum_mae_improvement} className={comparisonInputClass} />
            </ComparisonField>
          </>
        )}
      </fieldset>
    </>
  );
}

import type { ComparisonIssue, ComparisonReport } from '@/lib/prediction-comparison';
import { algorithmLabel } from '@/lib/analysis-labels';

const fmt = new Intl.NumberFormat('ja-JP', { maximumSignificantDigits: 6 }).format;
const signed = (value: number) => `${value > 0 ? '+' : ''}${fmt(value)}`;

const issueMessages: Record<string, string> = {
  source_replaced: '検証条件が参照している資料が更新されています。案件側で検証条件を確認してください。',
  missing_cached_formula_values: '計算結果が保存されていない数式があります。元の Excel で再計算して保存してください。',
  spreadsheet_cell_errors: '検証に使う列に Excel のエラー値があります。',
  evaluation_sheet_mismatch: '指定した期間またはグループに最終評価のシート全体が入るようにしてください。教師データの行は学習と候補選定に使います。',
  missing_row_ids: '行 ID が空欄です。',
  duplicate_row_ids: '行 ID が重複しています。',
  missing_csv_columns: '検証に必要な列がありません。',
  invalid_timestamp: '日時の値と UTC 時差を確認してください。',
  missing_decision_times: '判断時刻が空欄です。',
  outcome_before_decision: '結果の確定時刻が判断時刻より前です。',
  missing_groups: 'グループ名が空欄です。',
  unknown_split_groups: '指定したグループがシートにありません。',
  review_batch_crosses_split: '同じ確認枠が学習・候補選定・最終評価をまたいでいます。',
  missing_review_batches: '確認枠の列が空欄です。',
  missing_test_outcomes: '最終評価に使う行で結果や確定時刻が欠けています。',
  insufficient_split_rows: '学習・候補選定・最終評価のいずれかに使える行が不足しています。',
  binary_labels_required: '学習に使う結果には、指定した値を含む2種類の値が必要です。',
  incompatible_or_insufficient_classes: '学習・候補選定・最終評価の各区間に、同じ2種類の結果が必要です。',
  missing_test_baseline: '最終評価に使う行で現行の値が欠けています。',
  invalid_numeric_values: '数値として扱えない値があります。',
  non_finite_baseline: '現行値が計算できる範囲を超えています。',
  non_finite_errors: '予測誤差が計算できる範囲を超えています。',
};

function issueText(issue: ComparisonIssue) {
  const scope = [
    issue.field && !['split', 'document_id', 'evaluation'].includes(issue.field) ? `列 ${issue.field}` : '',
    issue.groups?.join('、'),
    issue.columns && (Array.isArray(issue.columns) ? issue.columns : Object.keys(issue.columns)).join('、'),
  ].filter(Boolean).join(' · ');
  const message = issueMessages[issue.reason] ?? '検証条件と対象シートの値を確認してください。';
  return `${message}${scope ? `（${scope}）` : ''}`;
}

function downloadReport(report: ComparisonReport) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'tabulens-result.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ComparisonResult({ report, trainingLabel }: { report: ComparisonReport; trainingLabel: string }) {
  const { result, source } = report;
  const split = result.data?.summary.split;
  const selection = result.data?.summary.selection;
  const columns = result.data?.summary.columns;
  const metric = result.data?.summary.evaluation;
  const traces = result.data?.traces ?? [];
  const editedSheets = source.edited_sheets ?? [];
  const verified = result.verdict === 'verified';
  const classification = metric?.kind === 'classification';
  const items = metric?.kind === 'classification' ? [
    ['現行で拾えた件数', `${fmt(metric.baseline_hits)}件`, `${fmt(metric.baseline_reviewed)}件を確認`],
    ['予測で拾えた件数', `${fmt(metric.prediction_hits)}件`, `${fmt(metric.prediction_reviewed)}件を確認`],
    ['拾えた件数の差', `${signed(metric.additional_hits)}件`, `対象は全${fmt(metric.positive_rows)}件`],
  ] : metric ? [
    ['現行の平均絶対誤差', `${fmt(metric.baseline.mae)} ${metric.unit}`],
    ['予測の平均絶対誤差', `${fmt(metric.prediction.mae)} ${metric.unit}`],
    ['予測による誤差の減少', `${signed(metric.mae_improvement)} ${metric.unit}`],
  ] : [];

  return (
    <section aria-label="比較結果" aria-live="polite" className="space-y-3 rounded-lg border bg-white p-3">
      <h3 className="text-sm font-semibold">比較結果</h3>
      <p className="break-all text-xs text-muted-foreground">
        {source.evaluation_sheet ? `教師データ ${trainingLabel} · 最終評価 ${source.evaluation_sheet}` : trainingLabel}
        {source.answer_sheet && ` · 答え合わせ ${source.answer_sheet}`}
      </p>
      {editedSheets.length > 0 && (
        <p className="text-xs text-muted-foreground">表で編集した値を使用（{editedSheets.join('、')}）</p>
      )}
      <p className={verified ? 'text-sm font-semibold text-emerald-800' : 'text-sm font-semibold text-amber-800'}>
        {metric ? (verified ? '試行条件を満たしました' : '試行条件に届きませんでした') : '検証に必要な情報があります'}
      </p>
      {result.missingInputs.length > 0 && (
        <ul className="list-disc space-y-1 pl-4 text-xs text-amber-900">
          {result.missingInputs.map((issue, index) => <li key={`${issue.reason}-${index}`}>{issueText(issue)}</li>)}
        </ul>
      )}
      {split && (
        <p className="text-xs text-muted-foreground">
          学習 {fmt(split.training_rows)}行 · 候補選定 {fmt(split.selection_rows)}行 · 最終評価 {fmt(split.test_rows)}行
        </p>
      )}
      {metric && (
        <>
          <dl className="grid grid-cols-3 gap-2">
            {items.map(([label, value, detail]) => (
              <div key={label} className="min-w-0 rounded-md border bg-slate-50 p-2">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="text-base font-semibold tabular-nums">{value}</dd>
                {detail && <dd className="text-xs text-muted-foreground">{detail}</dd>}
              </div>
            ))}
          </dl>
          <p className="text-xs text-muted-foreground">
            {metric.kind === 'classification'
              ? `試行条件は現行より${fmt(metric.minimum_additional_hits)}件以上多く拾えることです。`
              : `試行条件は平均絶対誤差が${fmt(metric.minimum_mae_improvement)} ${metric.unit}以上減ることです。`}
          </p>
        </>
      )}
      {traces.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs font-medium">日・グループ別の成績</summary>
          <div tabIndex={0} className="mt-2 max-h-60 overflow-auto" role="region" aria-label="日・グループ別の成績の表">
            <table className="w-full text-left text-xs">
              <thead><tr className="border-b">
                <th scope="col" className="p-1">日・グループ</th>
                <th scope="col" className="p-1">評価行数</th>
                <th scope="col" className="p-1">{classification ? '現行で検出' : '現行の誤差'}</th>
                <th scope="col" className="p-1">{classification ? '予測で検出' : '予測の誤差'}</th>
                <th scope="col" className="p-1">改善</th>
              </tr></thead>
              <tbody>
                {traces.map((row) => {
                  const values = 'baseline_hits' in row
                    ? [fmt(row.baseline_hits), fmt(row.prediction_hits), signed(row.additional_hits)]
                    : [fmt(row.baseline.mae), fmt(row.prediction.mae), signed(row.mae_improvement)];
                  return (
                    <tr key={JSON.stringify([row.column, row.value])} className="border-b">
                      <th scope="row" className="break-all p-1 font-normal">{row.column === 'decision_date' ? '判断日' : row.column} {row.value}</th>
                      <td className="p-1 tabular-nums">{fmt(row.rows)}</td>
                      {values.map((value, index) => <td key={index} className="p-1 tabular-nums">{value}</td>)}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {(selection || columns) && (
        <details className="text-xs">
          <summary className="cursor-pointer font-medium">候補モデルと使用列の診断</summary>
          {selection && <ul className="mt-2 space-y-1">
            {selection.candidates.map((candidate) => <li key={candidate.algorithm}>
              {algorithmLabel(candidate.algorithm)} · {candidate.score == null ? '評価できませんでした' : fmt(candidate.score)}
              {selection.algorithm === candidate.algorithm && '（採用）'}
            </li>)}
          </ul>}
          {columns && <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
            {Object.entries(columns).map(([name, column]) => <li key={name} className="break-all">
              {name} · 欠損 {fmt(column.missing)}件 · 値の種類 {fmt(column.distinct)}
            </li>)}
          </ul>}
        </details>
      )}
      {report.case && (
        <dl className="space-y-1 break-all border-t pt-2 text-xs" aria-label="案件への保存記録">
          <div><dt className="text-muted-foreground">実行 ID</dt><dd>{report.case.execution_id}</dd></div>
          <div><dt className="text-muted-foreground">実行時の案件版</dt><dd>{report.case.case_version_id}</dd></div>
          <div><dt className="text-muted-foreground">資料版</dt><dd>{report.case.document_version_ids.join('、')}</dd></div>
        </dl>
      )}
      <button type="button" onClick={() => downloadReport(report)} className="text-xs font-medium text-primary hover:underline">結果を JSON で保存</button>
    </section>
  );
}

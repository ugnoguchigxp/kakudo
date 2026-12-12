import { useEffect, useRef, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { useCaseComparison } from '@/hooks/use-case-comparison';
import { caseLink, type CasePredictionView } from '@/lib/prediction-case';
import { ComparisonField, comparisonInputClass } from './comparison-conditions';
import { ComparisonResult } from './comparison-result';

function CaseConditions({ view }: { view: CasePredictionView }) {
  const settings = view.settings;
  if (!settings) return null;
  const { split, evaluation } = settings;
  const period = split.kind === 'time' ? `${split.test_from} ～ ${split.test_until}` : split.test_groups.join('、');
  return (
    <details open={!view.report} className="rounded-md border bg-white p-3 text-xs">
      <summary className="cursor-pointer font-semibold">登録済みの検証条件</summary>
      <dl className="mt-2 space-y-2">
        <div><dt className="text-muted-foreground">目的列</dt><dd>{settings.label_column}</dd></div>
        <div><dt className="text-muted-foreground">説明変数</dt><dd className="break-all">{Object.keys(settings.features).join('、')}</dd></div>
        <div><dt className="text-muted-foreground">最終評価の{split.kind === 'time' ? '期間' : 'グループ'}</dt><dd className="break-all">{period}</dd></div>
        <div><dt className="text-muted-foreground">比較対象</dt><dd>{evaluation.baseline_column ?? '学習データの中央値'}</dd></div>
        <div><dt className="text-muted-foreground">試行条件</dt><dd>{evaluation.kind === 'classification'
          ? `各枠で${evaluation.limit_per_batch}件を確認し、現行より${evaluation.minimum_additional_hits}件以上多く「${evaluation.positive_label}」を拾う`
          : `平均絶対誤差が ${evaluation.minimum_mae_improvement} ${evaluation.unit} 以上減る`}</dd></div>
      </dl>
    </details>
  );
}

const timestamp = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
const verdictLabels: Record<string, string> = { verified: '試行条件を満たした', failed: '試行条件に届かなかった', needs_input: '入力の確認が必要' };

export function CaseComparisonPanel({ workspace, edited, ready, onRecord, onClose }: {
  workspace: ReturnType<typeof useCaseComparison>;
  edited: boolean;
  ready: boolean;
  onRecord: () => void;
  onClose: () => void;
}) {
  const { view, pending, error, load } = workspace;
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const report = view?.draft ?? (edited ? undefined : view?.report);
  const alreadyRecorded = Boolean(view?.report_current && !edited);
  const canRecord = Boolean(view?.settings && !view.historical && !pending && ready && !alreadyRecorded);

  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => { if (body.current) body.current.scrollTop = 0; }, [view, error]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const caseId = String(new FormData(event.currentTarget).get('case_id') ?? '').trim();
    if (caseId) load({ caseId });
  }

  return (
    <aside id="case-comparison" aria-labelledby="case-comparison-title"
      className="flex min-h-0 max-h-[62%] w-full shrink-0 flex-col border-t bg-slate-50 sm:max-h-none sm:w-96 sm:border-l sm:border-t-0 lg:w-[440px]">
      <div className="flex shrink-0 items-center justify-between border-b bg-white px-3 py-2">
        <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold" id="case-comparison-title">案件の予測検証</h2>
        <Button size="icon" variant="ghost" className="size-8" aria-label="案件パネルを閉じる" onClick={onClose}><X /></Button>
      </div>
      <div ref={body} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-800">{error}</p>}
        {view && (
          <div className="space-y-2">
            <h3 className="break-all text-sm font-semibold">{view.case_name}</h3>
            {view.document && <p className="break-all text-xs text-muted-foreground">登録資料 {view.document.label}</p>}
            {(view.checks.length > 1 || (!view.settings && view.checks.length > 0)) && (
              <ComparisonField label="案件の検証">
                <select value={view.check_id ?? ''} className={comparisonInputClass} disabled={Boolean(pending)}
                  onChange={(event) => load({ caseId: view.case_id, checkId: event.target.value || undefined })}>
                  {!view.settings && <option value="">検証を選ぶ</option>}
                  {view.checks.map((check) => <option value={check.id} key={check.id}>{check.id} · {check.document}</option>)}
                </select>
              </ComparisonField>
            )}
            {view.historical ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-white p-2 text-xs">
                <span>実行時の資料と保存結果を表示しています。</span>
                <button type="button" className="text-primary hover:underline" disabled={Boolean(pending)}
                  onClick={() => load({ caseId: view.case_id, checkId: view.check_id ?? undefined })}>最新の案件を開く</button>
              </div>
            ) : !view.checks.length ? (
              <p className="text-xs text-muted-foreground">この案件には予測検証が登録されていません。</p>
            ) : !view.settings ? (
              <p className="text-xs text-muted-foreground">指定した検証が見つかりません。案件の検証を選んでください。</p>
            ) : edited ? (
              <p className="text-xs text-muted-foreground">編集中の表を登録済みの条件で検証し、使った表と結果を同じ案件に保存します。</p>
            ) : (
              <p className="text-xs text-muted-foreground">{view.report_current ? '案件に保存された結果を表示しています。'
                : view.report ? '実行時の結果を表示しています。現在の環境で再検証できます。' : '現在の案件版で実行できる検証です。'}</p>
            )}
            {view.workbook_error && <p role="alert" className="text-xs text-red-800">{view.workbook_error}</p>}
          </div>
        )}
        <details open={!view} key={view?.case_id ?? 'unselected'}>
          <summary className="cursor-pointer text-xs font-semibold">{view ? '別の案件を開く' : '案件を開く'}</summary>
          <form className="mt-2 space-y-2" onSubmit={submit}>
            <ComparisonField label="案件 ID">
              <input className={comparisonInputClass} name="case_id" required maxLength={36} defaultValue={view?.case_id}
                autoComplete="off" spellCheck={false} disabled={Boolean(pending)} />
            </ComparisonField>
            <Button type="submit" size="sm" variant="outline" disabled={Boolean(pending)}>案件を開く</Button>
          </form>
        </details>
        {report && <ComparisonResult report={report} trainingLabel={view?.document?.label ?? ''} />}
        {view && <CaseConditions view={view} />}
        {view?.history && view.history.length > 0 && (
          <details open={!view.report} className="rounded-md border bg-white p-3 text-xs">
            <summary className="cursor-pointer font-semibold">保存した検証結果</summary>
            <ul className="mt-2 space-y-2">
              {view.history.map((entry) => (
                <li key={entry.execution_id}>
                  <a className="text-primary hover:underline" href={caseLink({ caseId: view.case_id, checkId: view.check_id ?? undefined, executionId: entry.execution_id })}>
                    {timestamp.format(new Date(entry.recorded_at))} · {verdictLabels[entry.verdict] ?? '検証結果'}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      {(canRecord || pending) && (
        <div className="flex shrink-0 items-center gap-2 border-t bg-white px-3 py-2">
          {view?.settings && !view.historical && <Button type="button" size="sm" onClick={onRecord} disabled={!canRecord}>検証して案件に記録</Button>}
          {pending && <span role="status" className="text-xs text-muted-foreground">{pending === 'opening' ? '案件を読み込み中…' : '検証して案件に記録中…'}</span>}
        </div>
      )}
    </aside>
  );
}

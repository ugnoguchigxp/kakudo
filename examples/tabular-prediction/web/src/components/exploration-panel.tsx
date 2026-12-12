import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Sparkles, AlertTriangle } from 'lucide-react'
import { algorithmLabel, explorationLabel, metricLabel, taskLabel } from '@/lib/analysis-labels'

export type ExplorationResult = {
  data_profile: {
    row_count: number
    column_count: number
    missing_rate_overall: number
    columns: Array<{
      name: string
      warning_flags: string[]
    }>
  }
  target_feasibility: {
    target_kind: string
    feasibility: string
    warnings: string[]
    baseline_metrics: Record<string, number>
  }
  model_sweep: {
    task_type: string
    best_algorithm: string | null
    items: Array<{
      algorithm: string
      status: string
      primary_metric: number | null
      gap: number | null
      warnings: string[]
      failure_reason: string | null
    }>
  }
  evaluation?: {
    signal_strength: 'none' | 'weak' | 'medium' | 'strong' | 'unknown'
    model_viability: 'not_useful' | 'unclear' | 'promising' | 'strong' | 'unknown'
    overall_verdict: 'try_more' | 'usable_signal' | 'needs_better_features' | 'needs_better_target' | 'not_enough_data'
    confidence: number
    reasons: string[]
    risk_flags: string[]
    decision: {
      primary_message: string
      recommended_path: 'run_workflow' | 'adjust_features' | 'change_target' | 'collect_more_data' | 'inspect_data_quality' | 'use_baseline'
      primary_blocker: string | null
    }
    next_actions: Array<{
      action: string
      reason: string
      priority: 'high' | 'medium' | 'low'
      affected_columns: string[]
    }>
  }
}

type Props = {
  result: ExplorationResult | null
}

function pct(value: number) {
  return `${(value * 100).toFixed(1)}%`
}

export function ExplorationPanel({ result }: Props) {
  if (!result) return null

  const riskyColumns = result.data_profile.columns.filter((c) => c.warning_flags.length > 0)
  const successfulModels = result.model_sweep.items.filter((i) => i.status === 'success')
  const evaluation = result.evaluation

  return (
    <aside className="w-[360px] shrink-0 border-l bg-slate-50/40 overflow-y-auto">
      <div className="p-4 space-y-4">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold flex items-center gap-2"><Sparkles className="size-4" /> 探索結果</h3>
        </div>

        <Card>
          <CardContent className="p-3 space-y-2 text-xs">
            <div className="flex justify-between"><span>行数</span><span className="font-mono">{result.data_profile.row_count}</span></div>
            <div className="flex justify-between"><span>列数</span><span className="font-mono">{result.data_profile.column_count}</span></div>
            <div className="flex justify-between"><span>全体の欠損率</span><span className="font-mono">{pct(result.data_profile.missing_rate_overall)}</span></div>
            <div className="flex justify-between"><span>注意が必要な列</span><span className="font-mono">{riskyColumns.length}</span></div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-3 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span>分析の種類</span>
              <Badge variant="outline">{taskLabel(result.target_feasibility.target_kind)}</Badge>
            </div>
            <div className="flex items-center justify-between">
              <span>目的列の適性</span>
              <Badge variant="secondary">{explorationLabel(result.target_feasibility.feasibility)}</Badge>
            </div>
            {Object.entries(result.target_feasibility.baseline_metrics).map(([k, v]) => (
              <div key={k} className="flex justify-between">
                <span>{metricLabel(k)}</span>
                <span className="font-mono">{Number(v).toFixed(4)}</span>
              </div>
            ))}
            {result.target_feasibility.warnings.length > 0 && (
              <div className="pt-1 space-y-1">
                {result.target_feasibility.warnings.map((warning) => (
                  <div key={warning} className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] text-amber-800 mr-1">
                    <AlertTriangle className="size-3" />
                    {explorationLabel(warning)}
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-3 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span>候補モデルの比較</span>
              <Badge>{taskLabel(result.model_sweep.task_type)}</Badge>
            </div>
            <div className="text-[11px]">
              最も成績がよいモデル <span className="font-semibold">{algorithmLabel(result.model_sweep.best_algorithm)}</span>
            </div>
            {successfulModels.map((item) => (
              <div key={item.algorithm} className="rounded border bg-white px-2 py-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium">{algorithmLabel(item.algorithm)}</span>
                  <span className="font-mono">{item.primary_metric == null ? '-' : item.primary_metric.toFixed(4)}</span>
                </div>
                <div className="text-[10px] text-muted-foreground">
                  学習時と評価時の差 {item.gap == null ? '—' : item.gap.toFixed(4)}
                </div>
              </div>
            ))}
            {result.model_sweep.items.filter((i) => i.status === 'failed').map((item) => (
              <div key={item.algorithm} className="rounded border border-red-200 bg-red-50 px-2 py-1.5 text-[10px] text-red-700">
                {algorithmLabel(item.algorithm)} · {item.failure_reason ?? '評価できませんでした。'}
              </div>
            ))}
          </CardContent>
        </Card>

        {evaluation && (
          <Card>
            <CardContent className="p-3 space-y-3 text-xs">
              <div className="space-y-1 rounded border bg-white px-2 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold text-muted-foreground">推奨する対応</span>
                  <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                    {explorationLabel(evaluation.decision.recommended_path)}
                  </Badge>
                </div>
                <p className="text-[11px] font-medium">{evaluation.decision.primary_message}</p>
                {evaluation.decision.primary_blocker && (
                  <p className="text-[10px] text-muted-foreground">
                    見直す点 <span>{explorationLabel(evaluation.decision.primary_blocker)}</span>
                  </p>
                )}
              </div>
              <div className="flex items-center justify-between">
                <span>評価</span>
                <Badge variant="outline">{explorationLabel(evaluation.overall_verdict)}</Badge>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded border bg-white px-2 py-1">
                  <p className="text-[10px] text-muted-foreground">予測に使える傾向</p>
                  <p className="font-semibold">{explorationLabel(evaluation.signal_strength)}</p>
                </div>
                <div className="rounded border bg-white px-2 py-1">
                  <p className="text-[10px] text-muted-foreground">モデルの見込み</p>
                  <p className="font-semibold">{explorationLabel(evaluation.model_viability)}</p>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span>判定の確信度</span>
                <span className="font-mono">{pct(evaluation.confidence)}</span>
              </div>

              {evaluation.reasons.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold text-muted-foreground">判定の根拠</p>
                  <div className="space-y-1">
                    {evaluation.reasons.map((reason, index) => (
                      <p key={`${reason}-${index}`} className="rounded border bg-white px-2 py-1 text-[10px]">
                        {reason}
                      </p>
                    ))}
                  </div>
                </div>
              )}

              {evaluation.risk_flags.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold text-muted-foreground">注意点</p>
                  <div>
                    {evaluation.risk_flags.map((flag) => (
                      <span key={flag} className="mr-1 inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] text-amber-800">
                        <AlertTriangle className="size-3" />
                        {explorationLabel(flag)}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {evaluation.next_actions.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold text-muted-foreground">次に確認すること</p>
                  <div className="space-y-1">
                    {evaluation.next_actions.map((action) => (
                      <div key={action.action} className="rounded border bg-white px-2 py-1 text-[10px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold">{explorationLabel(action.action)}</span>
                          <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                            優先度 {explorationLabel(action.priority)}
                          </Badge>
                        </div>
                        <p className="mt-1 text-muted-foreground">{action.reason}</p>
                        {action.affected_columns.length > 0 && (
                          <p className="mt-1 text-muted-foreground">
                            対象列 <span className="font-mono">{action.affected_columns.join('、')}</span>
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </aside>
  )
}

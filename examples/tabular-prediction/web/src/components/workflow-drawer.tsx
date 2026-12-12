import { type Dispatch, type SetStateAction } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { algorithmLabel, outputColumnLabel, taskLabel } from '@/lib/analysis-labels';
import { cn } from '@/lib/utils';
import { Bot, Database, Filter, Sparkles, X } from 'lucide-react';
import { useWorkflowSettings, type ColumnLike, type MappingLike, type WorkflowSettingsLike } from '@/hooks/use-workflow-settings';

type WorkbookLike = {
  sheets: {
    name: string;
    display_name?: string | null;
    row_count?: number;
    columns: ColumnLike[];
  }[];
};

type WorkflowDrawerProps = {
  workbookData: WorkbookLike | undefined;
  selectedSheet: number;
  sourceColumns?: ColumnLike[];
  sourceRowCount?: number;
  sourceLabel?: string;
  mapping: MappingLike;
  setMapping: Dispatch<SetStateAction<MappingLike>>;
  workflowSettings: WorkflowSettingsLike;
  setWorkflowSettings: Dispatch<SetStateAction<WorkflowSettingsLike>>;
  onClose: () => void;
  onRun: () => void;
  isRunning: boolean;
};

const USE_CASE_ALGORITHMS: Record<string, string[]> = {
  classification: ['random_forest', 'gradient_boosting', 'svm', 'logistic_regression'],
  prediction: ['random_forest', 'gradient_boosting', 'svm', 'linear_regression'],
  anomaly_detection: ['isolation_forest', 'one_class_svm', 'local_outlier_factor'],
  clustering: ['kmeans', 'dbscan'],
};

function isNumericColumn(column: ColumnLike) {
  return /(int|float|double|number|numeric|decimal|real)/i.test(column.inferred_type ?? '');
}

function getCurrentColumns(workbookData: WorkbookLike | undefined, selectedSheet: number) {
  return workbookData?.sheets[selectedSheet]?.columns ?? [];
}

export function WorkflowDrawer({
  workbookData,
  selectedSheet,
  sourceColumns,
  sourceRowCount,
  sourceLabel,
  mapping,
  setMapping,
  workflowSettings,
  setWorkflowSettings,
  onClose,
  onRun,
  isRunning,
}: WorkflowDrawerProps) {
  const activeSheet = workbookData?.sheets[selectedSheet];
  const columns = sourceColumns?.length ? sourceColumns : getCurrentColumns(workbookData, selectedSheet);
  const rowCount = sourceRowCount ?? activeSheet?.row_count ?? 0;

  const {
    handleUseCaseChange,
    handleAlgorithmChange,
    handleParamChange,
    handleSplitModeChange,
    handleIdColumnChange,
    handleLabelColumnChange,
    toggleFeatureColumn,
  } = useWorkflowSettings(mapping, setMapping, workflowSettings, setWorkflowSettings, rowCount);

  const useCase = workflowSettings.use_case || 'classification';
  const splitMode = (workflowSettings.params.split_mode ?? 'ratio') as 'ratio' | 'count';
  const algorithms = USE_CASE_ALGORITHMS[useCase] ?? USE_CASE_ALGORITHMS.classification;
  const labelColumn = columns.find((column) => column.name === mapping.label_column) ?? null;
  const labelIsCategorical = labelColumn ? !isNumericColumn(labelColumn) : false;
  const columnLabel = (name: string) => sourceColumns ? outputColumnLabel(name) : name;

  return (
    <div className="fixed inset-0 z-[120] flex justify-end bg-background/45 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="w-[460px] max-w-full bg-background border-l shadow-2xl h-full flex flex-col animate-in slide-in-from-right duration-300">
        <div className="flex items-center justify-between p-6 border-b">
          <div className="flex items-center gap-3">
            <div className="bg-primary/10 p-2 rounded-full">
              <Database className="size-6 text-primary" />
            </div>
            <div>
              <h2 className="text-xl font-bold">モデル学習の設定</h2>
            </div>
          </div>
          <Button variant="ghost" size="icon" aria-label="閉じる" onClick={onClose}>
            <X className="size-5" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          <Card className="border-slate-200 shadow-sm">
            <CardContent className="space-y-4 p-4">
              <div className="space-y-2">
                <Label htmlFor="use-case-select" className="text-xs">分析方法</Label>
                <select
                  id="use-case-select"
                  value={useCase}
                  onChange={(event) => handleUseCaseChange(event.target.value as any)}
                  className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs"
                >
                  {Object.keys(USE_CASE_ALGORITHMS).map((code) => (
                    <option key={code} value={code}>{taskLabel(code)}</option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="algorithm-select" className="text-xs">アルゴリズム</Label>
                <select
                  id="algorithm-select"
                  value={workflowSettings.algorithm}
                  onChange={(event) => handleAlgorithmChange(event.target.value)}
                  className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs"
                >
                  {algorithms.map((code) => (
                    <option key={code} value={code}>{algorithmLabel(code)}</option>
                  ))}
                </select>
              </div>
            </CardContent>
          </Card>

          <Card className="border-slate-200 shadow-sm">
            <CardContent className="space-y-4 p-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-muted-foreground">列の割り当て</p>
                </div>
                <Badge variant="outline" className="text-[10px]">
                  {sourceLabel ?? activeSheet?.display_name ?? activeSheet?.name ?? 'シート'}
                </Badge>
              </div>

              <div className="space-y-2">
                <Label htmlFor="id-column-select" className="text-xs">ID 列</Label>
                <select
                  id="id-column-select"
                  value={mapping.id_column}
                  onChange={(event) => handleIdColumnChange(event.target.value)}
                  className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs"
                >
                  <option value="">指定なし</option>
                  {columns.map((column) => (
                    <option key={column.name} value={column.name}>
                      {columnLabel(column.name)}
                    </option>
                  ))}
                </select>
              </div>

              {(useCase === 'classification' || useCase === 'prediction' || useCase === 'clustering' || useCase === 'anomaly_detection') && (
                <div className="space-y-2">
                  <Label className="text-xs">説明変数</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {columns.map((column) => {
                      const isLabel = mapping.label_column === column.name;
                      const isSelected = mapping.feature_columns.includes(column.name);
                      return (
                        <button
                          key={column.name}
                          disabled={isLabel}
                          onClick={() => toggleFeatureColumn(column.name)}
                          className={cn(
                            'inline-flex items-center rounded-md border px-2 py-1 text-[10px] font-medium transition-all',
                            isLabel && 'cursor-not-allowed border-amber-300 bg-amber-50 text-amber-800',
                            !isLabel && isSelected
                              ? 'bg-primary text-primary-foreground border-primary shadow-sm'
                              : !isLabel && 'bg-background border-slate-200 hover:border-primary/30',
                          )}
                        >
                          {columnLabel(column.name)}
                          {isNumericColumn(column) && <span className="ml-1 text-[8px] opacity-70">数値</span>}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[10px] text-muted-foreground">目的列、ID 列、処理で追加した管理用の列は自動で除外されます。</p>
                </div>
              )}

              {(useCase === 'classification' || useCase === 'prediction') && (
                <div className="space-y-2">
                  <Label htmlFor="label-column-select" className="text-xs">目的列</Label>
                  <select
                    id="label-column-select"
                    value={mapping.label_column}
                    onChange={(event) => handleLabelColumnChange(event.target.value)}
                    className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs"
                  >
                    <option value="">指定なし</option>
                    {columns.map((column) => (
                      <option key={column.name} value={column.name}>
                        {columnLabel(column.name)}
                      </option>
                    ))}
                  </select>
                  <p className="text-[10px] text-muted-foreground">
                    {useCase === 'classification'
                      ? labelColumn && !labelIsCategorical
                        ? `数値列「${labelColumn.name}」を選択しています。分類では値ごとに別のクラスとして扱います。`
                        : '分類したい区分が入った列を選びます。'
                      : '予測したい数値が入った列を選びます。'}
                  </p>
                </div>
              )}

            </CardContent>
          </Card>

          <Card className="border-emerald-200 bg-emerald-50/60 shadow-sm">
            <CardContent className="space-y-2 p-4">
              <div className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-emerald-800">
                <Filter className="size-4" />
                学習に使う表
              </div>
              <p className="text-xs leading-5 text-emerald-900">
                前処理済みの表を使います。入力を整え直す場合はシートに戻り、前処理を実行してください。
              </p>
            </CardContent>
          </Card>

          <Card className="border-slate-200 shadow-sm">
            <CardContent className="space-y-4 p-4">
              <div className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                <Sparkles className="size-4" />
                学習条件
              </div>

              {(useCase === 'classification' || useCase === 'prediction') && (
                <>
                  {useCase === 'classification' ? (
                    <div className="rounded-md border bg-blue-50 px-3 py-2 text-xs text-blue-900">
                      予測したクラスと確信度、正誤、評価データでの成績を出力します。
                    </div>
                  ) : (
                    <div className="rounded-md border bg-slate-50 px-3 py-2 text-xs text-muted-foreground">
                      予測値、実測値との差、評価データでの誤差を出力します。
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-3">
                    <NumberInput
                      label={splitMode === 'count' ? '学習行数' : '学習データの割合'}
                      value={Number(workflowSettings.params.train_size ?? 0.8)}
                      step={splitMode === 'count' ? 1 : 0.05}
                      min={splitMode === 'count' ? 1 : 0.05}
                      max={splitMode === 'count' ? Math.max(2, rowCount || 2) : 0.95}
                      onChange={(value) => handleParamChange('train_size', value)}
                    />
                    <NumberInput
                      label={splitMode === 'count' ? '評価行数' : '評価データの割合'}
                      value={Number(workflowSettings.params.test_size ?? 0.2)}
                      step={splitMode === 'count' ? 1 : 0.05}
                      min={splitMode === 'count' ? 1 : 0.05}
                      max={splitMode === 'count' ? Math.max(2, rowCount || 2) : 0.95}
                      onChange={(value) => handleParamChange('test_size', value)}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <NumberInput
                      label="乱数シード"
                      value={Number(workflowSettings.params.random_state ?? 42)}
                      step={1}
                      min={0}
                      onChange={(value) => handleParamChange('random_state', value)}
                    />
                    <div className="space-y-2">
                      <Label htmlFor="split-mode-select" className="text-xs">分割方法</Label>
                      <select
                        id="split-mode-select"
                        value={splitMode}
                        onChange={(event) => handleSplitModeChange(event.target.value as any)}
                        className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs"
                      >
                        <option value="ratio">割合で分割</option>
                        <option value="count">行数で分割</option>
                      </select>
                    </div>
                  </div>
                </>
              )}

              {useCase === 'anomaly_detection' && (
                <div className="grid grid-cols-2 gap-3">
                  <NumberInput
                    label="想定する異常の割合"
                    value={Number(workflowSettings.params.contamination ?? 0.1)}
                    step={0.01}
                    min={0.01}
                    max={0.5}
                    onChange={(value) => handleParamChange('contamination', value)}
                  />
                  <NumberInput
                    label="近傍点の数（LOF）"
                    value={Number(workflowSettings.params.n_neighbors ?? 10)}
                    step={1}
                    min={2}
                    onChange={(value) => handleParamChange('n_neighbors', value)}
                  />
                </div>
              )}

              {useCase === 'clustering' && (
                <div className="grid grid-cols-3 gap-3">
                  <NumberInput
                    label="クラスタ数"
                    value={Number(workflowSettings.params.cluster_count ?? 3)}
                    step={1}
                    min={1}
                    onChange={(value) => handleParamChange('cluster_count', value)}
                  />
                  <NumberInput
                    label="近傍の半径（DBSCAN）"
                    value={Number(workflowSettings.params.eps ?? 0.8)}
                    step={0.05}
                    min={0.05}
                    onChange={(value) => handleParamChange('eps', value)}
                  />
                  <NumberInput
                    label="近傍に必要な点数"
                    value={Number(workflowSettings.params.min_samples ?? 5)}
                    step={1}
                    min={2}
                    onChange={(value) => handleParamChange('min_samples', value)}
                  />
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="border-t bg-slate-50 p-4">
          <div className="flex items-center gap-3">
            <Button className="flex-1 gap-2" onClick={onRun} disabled={isRunning || !activeSheet}>
              <Bot className="size-4" />
              {isRunning ? '学習中…' : '学習を実行'}
            </Button>
            <Button variant="outline" onClick={onClose}>
              キャンセル
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function NumberInput({
  label,
  value,
  step,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  step: number;
  min?: number;
  max?: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={`number-input-${label.replace(/\s+/g, '-').toLowerCase()}`} className="text-xs">{label}</Label>
      <input
        id={`number-input-${label.replace(/\s+/g, '-').toLowerCase()}`}
        type="number"
        value={Number.isFinite(value) ? value : 0}
        step={step}
        min={min}
        max={max}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs"
      />
    </div>
  );
}

import { X, Wand2, Database, CheckSquare, Square, Filter, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

interface PrepareSettings {
  run_cleansing: boolean
  run_feature_selection: boolean
  algorithm: string
  preprocessing: {
    handle_missing: string
    normalization: string
    outlier_removal: boolean
    categorical_encoding: string
    calculate_importance: boolean
    feature_selection_threshold: number
  }
}

interface PrepareDrawerProps {
  settings: PrepareSettings
  setSettings: (settings: PrepareSettings) => void
  onClose: () => void
  onRun: () => void
  isPending: boolean
  canRun: boolean
}

export function PrepareDrawer({
  settings,
  setSettings,
  onClose,
  onRun,
  isPending,
  canRun
}: PrepareDrawerProps) {
  return (
    <div className="fixed inset-0 z-[110] flex justify-end bg-background/40 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="w-[450px] max-w-full bg-background border-l shadow-2xl h-full flex flex-col animate-in slide-in-from-right duration-300">
        <div className="flex items-center justify-between p-6 border-b">
          <div className="flex items-center gap-3">
            <div className="bg-primary/10 p-2 rounded-full"><Wand2 className="size-6 text-primary" /></div>
            <div>
              <h2 className="text-xl font-bold">前処理の設定</h2>
            </div>
          </div>
          <Button variant="ghost" size="icon" aria-label="閉じる" onClick={onClose}><X className="size-5" /></Button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-8">
          {/* Data Cleansing Section */}
          <section className={cn("space-y-4 transition-opacity", !settings.run_cleansing && "opacity-50")}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                <Database className="size-4" /> データの整形
              </div>
              <button
                onClick={() => setSettings({...settings, run_cleansing: !settings.run_cleansing})}
                aria-label="データの整形"
                aria-pressed={settings.run_cleansing}
                className="flex items-center gap-1.5 text-[10px] font-bold uppercase text-primary hover:bg-primary/5 px-2 py-1 rounded"
              >
                {settings.run_cleansing ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
                {settings.run_cleansing ? '有効' : '無効'}
              </button>
            </div>
            <Card className="border-slate-200 shadow-sm overflow-hidden">
              <CardContent className="p-4 space-y-4">
                <div className="space-y-2">
                  <Label className="text-xs" htmlFor="prepare-missing">欠損値の扱い</Label>
                  <select
                    id="prepare-missing"
                    disabled={!settings.run_cleansing}
                    value={settings.preprocessing.handle_missing}
                    onChange={e => setSettings({...settings, preprocessing: {...settings.preprocessing, handle_missing: e.target.value}})}
                    className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs focus:ring-2 focus:ring-primary/20 transition-all disabled:opacity-50"
                  >
                    <option value="mean">平均値で補う（数値）</option>
                    <option value="median">中央値で補う</option>
                    <option value="zero">ゼロまたは固定値で補う</option>
                    <option value="drop">欠損がある行を除外</option>
                  </select>
                </div>

                <div className="space-y-2">
                  <Label className="text-xs" htmlFor="prepare-scaling">説明変数の尺度</Label>
                  <select
                    id="prepare-scaling"
                    disabled={!settings.run_cleansing}
                    value={settings.preprocessing.normalization}
                    onChange={e => setSettings({...settings, preprocessing: {...settings.preprocessing, normalization: e.target.value}})}
                    className="w-full h-9 rounded-md border bg-slate-50 px-3 text-xs focus:ring-2 focus:ring-primary/20 transition-all disabled:opacity-50"
                  >
                    <option value="minmax">0〜1 に正規化</option>
                    <option value="standard">平均0・標準偏差1に標準化</option>
                    <option value="none">元の尺度を使う</option>
                  </select>
                </div>
              </CardContent>
            </Card>
          </section>

          {/* Feature Importance Section */}
          <section className={cn("space-y-4 transition-opacity", !settings.run_feature_selection && "opacity-50")}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
                <Filter className="size-4" /> 説明変数の重要度
              </div>
              <button
                onClick={() => setSettings({...settings, run_feature_selection: !settings.run_feature_selection})}
                aria-label="説明変数の重要度"
                aria-pressed={settings.run_feature_selection}
                className="flex items-center gap-1.5 text-[10px] font-bold uppercase text-primary hover:bg-primary/5 px-2 py-1 rounded"
              >
                {settings.run_feature_selection ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
                {settings.run_feature_selection ? '有効' : '無効'}
              </button>
            </div>
            <Card className="border-slate-200 shadow-sm">
              <CardContent className="p-4">
                <p className="text-[11px] text-muted-foreground">
                  各列の相対重要度を計算します。結果を見て、重要度の低い列を除外できます。
                </p>
              </CardContent>
            </Card>
          </section>
        </div>

        <div className="p-6 border-t bg-slate-50">
          <Button
            className="w-full h-12 text-lg gap-3 shadow-lg"
            onClick={onRun}
            disabled={isPending || !canRun}
          >
            {isPending ? '前処理中…' : (
              <>
                <Sparkles className="size-5" />
                前処理を実行
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  )
}

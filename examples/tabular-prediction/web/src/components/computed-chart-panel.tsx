import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { outputColumnLabel } from '@/lib/analysis-labels';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

type GridRow = Record<string, unknown>;

interface ComputedChartPanelProps {
  rows: GridRow[];
  showResultLabels?: boolean;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function numericColumns(rows: GridRow[]): string[] {
  if (rows.length === 0) return [];
  return Object.keys(rows[0]).filter((key) => rows.some((row) => isFiniteNumber(row[key])));
}

function toChartData(rows: GridRow[], xKey: string, yKey: string) {
  const points = [];
  for (const [index, row] of rows.entries()) {
    const x = row[xKey];
    const y = row[yKey];
    if (isFiniteNumber(x) && isFiniteNumber(y)) points.push({ row: index + 1, x, y });
  }
  return points;
}

export function ComputedChartPanel({ rows, showResultLabels }: ComputedChartPanelProps) {
  const columns = useMemo(() => numericColumns(rows), [rows]);
  const xKey = columns[0] ?? null;
  const yKey = columns[1] ?? columns[0] ?? null;
  const data = useMemo(() => {
    if (!xKey || !yKey) return [];
    return toChartData(rows, xKey, yKey);
  }, [rows, xKey, yKey]);

  if (!xKey || !yKey || data.length === 0) {
    const message = columns.length === 0 ? 'グラフに使える数値列がありません。' : '同じ行にグラフに使える数値がそろっていません。';
    return (
      <Card className="shadow-sm">
        <CardContent className="p-4 text-sm text-muted-foreground">{message}</CardContent>
      </Card>
    );
  }

  const xLabel = showResultLabels ? outputColumnLabel(xKey) : xKey;
  const yLabel = showResultLabels ? outputColumnLabel(yKey) : yKey;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Badge variant="secondary">グラフに使う列</Badge>
        <span className="text-xs text-muted-foreground">{xLabel} / {yLabel}</span>
      </div>

      <Card className="shadow-sm">
        <CardContent className="p-3">
          <div className="h-48 w-full">
            <ResponsiveContainer>
              <LineChart data={data}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="row" />
                <YAxis />
                <Tooltip labelFormatter={(row) => `${row} 行目`} />
                <Legend />
                <Line type="monotone" dataKey="y" stroke="#0f766e" dot={false} name={yLabel} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      <Card className="shadow-sm">
        <CardContent className="p-3">
          <div className="h-48 w-full">
            <ResponsiveContainer>
              <BarChart data={data}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="row" />
                <YAxis />
                <Tooltip labelFormatter={(row) => `${row} 行目`} />
                <Bar dataKey="y" fill="#2563eb" name={yLabel} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>

      <Card className="shadow-sm">
        <CardContent className="p-3">
          <div className="h-48 w-full">
            <ResponsiveContainer>
              <ScatterChart>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="x" name={xLabel} />
                <YAxis dataKey="y" name={yLabel} />
                <Tooltip cursor={{ strokeDasharray: '3 3' }} />
                <Scatter data={data} fill="#7c3aed" name={`${xLabel} と ${yLabel} の散布図`} />
              </ScatterChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

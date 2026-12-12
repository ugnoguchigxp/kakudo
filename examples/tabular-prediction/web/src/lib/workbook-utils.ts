import type { GridRow } from '@/calc-engine/types';
import { getUseCaseDefaults, type MappingLike, type WorkflowSettingsLike } from '@/hooks/use-workflow-settings';

export type WorkbookColumn = { name: string; inferred_type: string; missing_count: number };
export type WorkbookSheet = { name: string; display_name?: string | null; row_count: number; columns: WorkbookColumn[]; preview_rows: GridRow[] };
export type ColumnMapping = MappingLike;
export type WorkflowSettings = WorkflowSettingsLike;

export function isNumericColumn(column: Pick<WorkbookColumn, 'inferred_type'>) {
  return /int|float|double|number|numeric|decimal|real/i.test(column.inferred_type);
}

export function suggestMapping(sheet: WorkbookSheet): ColumnMapping {
  const names = sheet.columns.map(({ name }) => name);
  const id = names.find((name) => /(^|_)id$/i.test(name)) ?? '';
  const label = names.find((name) => /^(label|target|outcome|class|response|実績|結果|正解)$/i.test(name)) ?? '';
  return { id_column: id, label_column: label, feature_columns: names.filter((name) => name !== id && name !== label) };
}

export function inferColumnsFromRows(rows: GridRow[]): WorkbookColumn[] {
  return Object.keys(rows[0] ?? {}).map((name) => {
    const observed = rows.map((row) => row[name]).filter((value) => value != null && value !== '');
    const numeric = observed.length > 0 && observed.every((value) => typeof value === 'number');
    return { name, inferred_type: numeric ? 'numeric' : 'text', missing_count: rows.length - observed.length };
  });
}

export function createDefaultWorkflowSettings(): WorkflowSettings {
  return { use_case: 'classification', ...getUseCaseDefaults('classification') };
}

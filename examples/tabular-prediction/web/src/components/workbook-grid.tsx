import { AG_GRID_LOCALE_JP } from '@ag-grid-community/locale';
import { AllCommunityModule, ModuleRegistry } from 'ag-grid-community';
import { AgGridReact, type AgGridReactProps } from 'ag-grid-react';
import 'ag-grid-community/styles/ag-grid.css';
import 'ag-grid-community/styles/ag-theme-quartz.css';
import type { GridRow } from '@/calc-engine/types';

ModuleRegistry.registerModules([AllCommunityModule]);

export default function WorkbookGrid(props: AgGridReactProps<GridRow>) {
  return <AgGridReact {...props} theme="legacy" localeText={AG_GRID_LOCALE_JP} />;
}

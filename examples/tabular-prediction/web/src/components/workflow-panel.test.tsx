import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowPanel } from './workflow-panel';

describe('WorkflowPanel', () => {
  it('renders metrics and rows', () => {
    render(
      <WorkflowPanel
        workflowId="wf-1"
        useCase="classification"
        result={{
          rows: [{ a: 1, _predicted_class: 'ready', _split_role: 'test' }],
          metrics: { values: { accuracy: 0.9 } },
          metadata: { source_kind: 'prepare_job' },
        }}
      />,
    );

    expect(screen.getAllByText('分類').length).toBeGreaterThan(0);
    expect(screen.getByText('wf-1')).toBeInTheDocument();
    expect(screen.getByText('正解率')).toBeInTheDocument();
    expect(screen.getByText('0.900')).toBeInTheDocument();
    expect(screen.getByText('予測クラス')).toBeInTheDocument();
    expect(screen.getByText('ready')).toBeInTheDocument();
    expect(screen.getByText('評価用')).toBeInTheDocument();
  });

  it('supports refresh action', () => {
    const onRefresh = vi.fn();
    render(
      <WorkflowPanel workflowId="wf-2" useCase="prediction" result={{ rows: [], metrics: {}, metadata: {} }} onRefresh={onRefresh} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

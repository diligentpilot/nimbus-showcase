import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EmptyState } from './EmptyState';
import { ErrorState } from './ErrorState';
import { Skeleton } from '@/components/ui/skeleton';

describe('shared states', () => {
  it('EmptyState shows title, hint and action', () => {
    render(<EmptyState title="No agents yet" action={<button>Add</button>}>An agent has one job.</EmptyState>);
    expect(screen.getByRole('heading', { name: 'No agents yet' })).toBeInTheDocument();
    expect(screen.getByText('An agent has one job.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
  });
  it('ErrorState announces the problem and retries', async () => {
    const retry = vi.fn();
    render(<ErrorState title="Agents could not load" onRetry={retry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Agents could not load');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
  it('Skeleton is hidden from assistive tech', () => {
    const { container } = render(<Skeleton className="h-4" />);
    expect(container.firstChild).toHaveAttribute('aria-hidden', 'true');
  });
});

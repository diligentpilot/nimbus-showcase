import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import { ActivityPanel } from './ActivityMenu';

// Unit 6.7: Nimbus's open jobs show in plain words in the Activity popover (and under its name on Home).
describe('job line in the Activity popover', () => {
  it('shows an open job with its step and what it is waiting for, and hides finished jobs', async () => {
    const client = createMockClient({ latencyMs: 0, persist: false, chunkDelayMs: 0 });
    client.chat.jobs = async () => [
      { id: 'job_1', goal: 'Send hi to Prakhar', status: 'waiting_on_owner', line: 'Working on: Send hi to Prakhar · step 2 of 3 · waiting for you: confirm who already knows you', step: 2, steps: 3, waiting: 'confirm who already knows you', updatedAt: '2026-11-26T10:00:00Z' },
      { id: 'job_2', goal: 'Old job', status: 'done', line: 'Done: Old job', step: 1, steps: 1, waiting: null, updatedAt: '2026-11-26T09:00:00Z' },
    ];
    render(<ApiProvider client={client}><ActivityPanel checked="checked 2 min ago" /></ApiProvider>);
    expect(await screen.findByText(/Working on: Send hi to Prakhar · step 2 of 3 · waiting for you: confirm who already knows you/)).toBeInTheDocument();
    expect(screen.queryByText(/Old job/)).not.toBeInTheDocument();
  });
});

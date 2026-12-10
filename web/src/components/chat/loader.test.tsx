import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Working } from './Thread';
import { ToolRow } from './ToolRow';
import type { UIMessage } from '@/api/chat-types';

const streaming = (parts: UIMessage['parts']): UIMessage => ({ id: 'a1', role: 'assistant', createdAt: new Date().toISOString(), status: 'streaming', parts });

describe('one loader (unit 6.11)', () => {
  it('shows exactly one status loader before anything has happened, with the step in words', () => {
    const { container } = render(<Working raw={streaming([])} />);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByTestId('working')).toHaveTextContent(/Nimbus is working/);
    expect(screen.getByTestId('working')).toHaveTextContent(/Thinking it through/);
    expect(container.querySelector('i')).toBeNull(); // no three-dot typing indicator
  });
  it('names the tool that is running', () => {
    render(<Working raw={streaming([{ type: 'tool', toolCallId: 't', toolName: 'launch_agent', label: 'Checking if this will work', access: 'read', state: 'running' }])} />);
    expect(screen.getByTestId('working')).toHaveTextContent(/Checking if this will work/);
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });
  it('a running tool row shows a still marker, not a second spinner (the working line is the one loader)', () => {
    const { container } = render(<ToolRow {...({ toolCallId: 't', toolName: 'find_prospects', args: {}, argsText: '', result: undefined, isError: false, status: { type: 'running' }, artifact: { label: 'Find prospects', access: 'write' } } as any)} />);
    expect(screen.getByTestId('tool-running')).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).toBeNull();
  });
  it('a whole running turn has exactly one spinning element', () => {
    const { container } = render(<><ToolRow {...({ toolCallId: 't', toolName: 'find_prospects', args: {}, argsText: '', result: undefined, isError: false, status: { type: 'running' }, artifact: { label: 'Find prospects', access: 'write' } } as any)} /><Working raw={streaming([{ type: 'tool', toolCallId: 't', toolName: 'find_prospects', label: 'Find prospects', access: 'write', state: 'running' }])} /></>);
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);
  });
});

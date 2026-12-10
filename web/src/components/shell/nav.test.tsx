import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, Navigate } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { ThemeProvider } from './theme';
import { TooltipProvider } from '@/components/ui/tooltip';
import { routes } from '@/routes';
import { NAV, routeTitle } from './nav';
import { Sidebar } from './Sidebar';
import { BottomNav } from './BottomNav';

describe('nav', () => {
  it('has Nimbus, Agents, People, Calls, Inbox, Integrations in order', () => {
    expect(NAV.map((n) => n.label)).toEqual(['Nimbus', 'Agents', 'People', 'Calls', 'Inbox', 'Integrations']);
    expect(NAV.map((n) => n.to)).toEqual(['/', '/agents', '/people', '/calls', '/inbox', '/integrations']);
    expect(new Set(NAV.map((n) => n.shortcut)).size).toBe(NAV.length);
  });
  it('titles come from the route', () => {
    expect(routeTitle('/')).toBe('Nimbus');
    expect(routeTitle('/people')).toBe('People');
    expect(routeTitle('/agents/abc')).toBe('Agent');
    expect(routeTitle('/integrations/')).toBe('Integrations');
  });
  const wrap = (ui: React.ReactNode) => render(<ThemeProvider><ApiProvider><TooltipProvider><MemoryRouter initialEntries={['/agents']}>{ui}</MemoryRouter></TooltipProvider></ApiProvider></ThemeProvider>);
  it('the phone bar keeps every menu item in one row, with no fixed column count', () => {
    wrap(<BottomNav />);
    const list = within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('list');
    expect(list).toHaveClass('flex');
    expect(list.className).not.toMatch(/grid-cols|flex-wrap/);
    expect(within(list).getAllByRole('listitem')).toHaveLength(NAV.length);
  });
  it('sidebar and bottom bar render the same links and mark the current page', async () => {
    wrap(<><Sidebar showAsk onAsk={() => {}} /><BottomNav /></>);
    for (const region of ['Main', 'Primary']) {
      const links = within(screen.getByRole('navigation', { name: region })).getAllByRole('link');
      expect(links.map((l) => l.getAttribute('href'))).toEqual(NAV.map((n) => n.to));
      expect(links[1]).toHaveAttribute('aria-current', 'page');
    }
    expect(screen.queryByText(/approvals/i)).toBeNull();
  });
});

describe('route table', () => {
  const shell = routes.find((r) => r.children)!.children!.find((r) => r.children)!.children!;
  const byPath = (p: string) => shell.find((r) => r.path === p);
  it('has the new pages and no Approvals or Settings page', () => {
    expect(byPath('people')).toBeTruthy();
    expect(byPath('integrations')).toBeTruthy();
    for (const old of ['approvals', 'contacts', 'settings/*']) expect((byPath(old)!.element as { type: unknown }).type).toBe(Navigate);
  });
});

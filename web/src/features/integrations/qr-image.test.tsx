import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { ApiProvider } from '@/api/provider';
import { createMockClient } from '@/api/mock/client';
import type { ApiClient } from '@/api/client';
import type { ChannelsState } from '@/api/types';
import { WhatsAppDrawer, svgDataUrl } from './drawers';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 33"><path fill="#ffffff" d="M0 0h33v33H0z"/><path stroke="#000000" d="M2 2.5h7"/></svg>';
const real = (): ApiClient => ({ ...createMockClient({ latencyMs: 0, persist: false, now: Date.now(), chunkDelayMs: 0 }), mode: 'real' });
const wa = (over: Partial<ChannelsState['whatsapp']>): ChannelsState['whatsapp'] => ({ status: 'waiting', mode: 'qr', webhookUrl: '', qr: 'fake-qr-1', ...over });
const show = (state: ChannelsState['whatsapp']) => render(<ApiProvider client={real()}><WhatsAppDrawer open onClose={() => undefined} state={state} /></ApiProvider>);

describe('WhatsApp drawer QR image (real mode)', () => {
  it('draws the server-made SVG as an image from a data URL, never as inline markup', async () => {
    show(wa({ qrSvg: SVG }));
    const dlg = await screen.findByRole('dialog');
    const img = within(dlg).getByRole('img', { name: /WhatsApp pairing QR code/ });
    expect(img.tagName).toBe('IMG');
    expect(img.getAttribute('src')).toBe(svgDataUrl(SVG));
    expect(decodeURIComponent(img.getAttribute('src')!.replace('data:image/svg+xml;charset=utf-8,', ''))).toBe(SVG);
    expect(dlg.querySelector('svg[viewBox="0 0 33 33"]')).toBeNull(); // not injected into the page
    expect(within(dlg).getByText('Waiting for you to scan')).toBeInTheDocument();
    expect(within(dlg).getByRole('button', { name: 'I scanned it' })).toBeInTheDocument();
    expect(within(dlg).queryByText(/cannot draw it/)).toBeNull();
  });

  it('shows no code to people who are not admins, and none once connected', async () => {
    const { unmount } = show(wa({ qr: null, qrSvg: null }));
    expect(within(await screen.findByRole('dialog')).queryByRole('img')).toBeNull();
    expect(screen.getByText(/only shown to workspace admins/)).toBeInTheDocument();
    unmount();
    show(wa({ status: 'connected', qr: null, qrSvg: null, number: '••••3210' }));
    expect(within(await screen.findByRole('dialog')).queryByRole('img')).toBeNull();
  });
});

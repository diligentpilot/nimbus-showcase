import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Mail, MessageCircle, Phone, Plug } from 'lucide-react';
import { useChannels } from '@/api/hooks';
import { EmptyState } from '@/components/shell/EmptyState';
import { ErrorState } from '@/components/shell/ErrorState';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Skeleton } from '@/components/ui/skeleton';
import { Pill } from '@/features/agents/parts';
import { EmailDrawer, VoiceDrawer, WhatsAppDrawer } from './drawers';
import { tileFacts, type IntegrationId } from './logic';
import { SocialCard } from './SocialCard';
import './ig.css';

const ICON = { whatsapp: MessageCircle, email: Mail, voice: Phone } as const;

// Owner: features/integrations. Grid of channel tiles; WhatsApp and Email open connect drawers, Voice is read-only ("Managed by us"). Mock data only.
export default function IntegrationsPage() {
  const channels = useChannels();
  const [params, setParams] = useSearchParams();
  const wanted = params.get('open');
  const fromUrl = (wanted === 'whatsapp' || wanted === 'email' || wanted === 'voice' ? wanted : null) as IntegrationId | null;
  const [open, setOpen] = useState<IntegrationId | null>(fromUrl);
  // /app/integrations?open=whatsapp|email|voice (a button in a Nimbus card) opens that drawer, also when the page is already showing.
  useEffect(() => { if (fromUrl) setOpen(fromUrl); }, [fromUrl]);
  const close = () => { setOpen(null); if (params.has('open')) { const n = new URLSearchParams(params); n.delete('open'); setParams(n, { replace: true }); } };
  return (
    <Page>
      <PageHeader title="Integrations" description="Connect the channels Nimbus uses to reach your customers. WhatsApp, Email, Instagram and Facebook are yours to connect. Voice calls are set up for you." />
      {channels.isError ? <ErrorState title="Integrations could not load" onRetry={() => void channels.refetch()} retrying={channels.isRefetching} />
        : channels.isLoading ? <div className="ig-grid" role="status" aria-label="Loading">{[0, 1, 2].map((i) => <div key={i} className="tile ig-tile"><Skeleton className="h-8 w-40" /><Skeleton className="h-10 w-full" /><Skeleton className="h-16 w-full" /></div>)}</div>
        : !channels.data ? <EmptyState icon={Plug} title="No channels yet">WhatsApp, Email and Voice show up here as tiles you can connect.</EmptyState>
        : (
          <>
            <div className="ig-grid">
              {tileFacts(channels.data).map((t) => {
                const Icon = ICON[t.id];
                return (
                  <section key={t.id} className="tile ig-tile" aria-label={t.name}>
                    <header><span className="ig-ico" aria-hidden><Icon size={18} /></span><h2>{t.name}</h2><Pill tone={t.tone} dot>{t.chip}</Pill></header>
                    <p className="ig-blurb">{t.blurb}</p>
                    <div className="ig-facts">{t.facts.map(([k, v]) => <div className="ag-kv" key={k}><span>{k}</span><b>{v}</b></div>)}</div>
                    {t.note && <p className="ig-blurb" data-testid={`${t.id}-capacity`}>{t.note}</p>}
                    <div className="ig-foot"><button type="button" className={`ag-btn${t.action === 'View details' || t.action === 'Manage' || t.action === 'Ask our team' ? '' : ' p'}`} onClick={() => setOpen(t.id)}>{t.action}</button></div>
                  </section>
                );
              })}
              <SocialCard platform="instagram" />
              <SocialCard platform="facebook" />
            </div>
            <WhatsAppDrawer key={open === 'whatsapp' ? 'open' : 'closed'} open={open === 'whatsapp'} onClose={close} state={channels.data.whatsapp} />
            <EmailDrawer key={open === 'email' ? 'open' : 'closed'} open={open === 'email'} onClose={close} state={channels.data.email} />
            <VoiceDrawer key={open === 'voice' ? 'open' : 'closed'} open={open === 'voice'} onClose={close} state={channels.data.voice} />
          </>
        )}
    </Page>
  );
}

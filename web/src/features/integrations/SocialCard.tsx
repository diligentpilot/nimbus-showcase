import { useState } from 'react';
import { Camera, ThumbsUp } from 'lucide-react';
import type { SocialKind } from '@/api/types';
import { useSocial, useSocialActions } from '@/api/hooks';
import { useApi } from '@/api/provider';
import { toast } from '@/components/ui/sonner';
import { Pill } from '@/features/agents/parts';

const CARD = { instagram: { name: 'Instagram', icon: Camera }, facebook: { name: 'Facebook', icon: ThumbsUp } } as const;
const said = (e: unknown) => (e instanceof Error && e.message ? e.message : 'That did not work. Try again.');

/** One channel tile, laid out like the others. The business signs in to its own account; there are no keys. */
export function SocialCard({ platform }: { platform: SocialKind }) {
  const social = useSocial(platform);
  const act = useSocialActions();
  const demo = useApi().mode === 'mock';
  const [error, setError] = useState('');
  const s = social.data;
  const { name, icon: Icon } = CARD[platform];
  const signIn = () => { setError(''); act.signIn.mutate(platform, { onSuccess: (r) => { if (r.url) window.location.assign(r.url); }, onError: (e) => setError(said(e)) }); };
  const disconnect = () => { setError(''); act.disconnect.mutate(platform, { onSuccess: () => toast(`${name} disconnected.`), onError: (e) => setError(said(e)) }); };
  const facts: [string, string][] = !s ? [['Account', 'Checking']] : !s.available ? [['Status', 'Not switched on yet']] : [
    ['Account', s.accounts.length ? s.accounts.map((a) => `@${a.username}`).join(', ') : 'Not set'],
    ['Health', !s.connected ? 'No data' : s.accounts.every((a) => a.active) ? 'Good' : 'Needs reconnecting'],
  ];
  return (
    <section className="tile ig-tile" aria-label={name}>
      <header><span className="ig-ico" aria-hidden><Icon size={18} /></span><h2>{name}</h2>{s && <Pill tone={s.connected ? 'ok' : ''} dot>{s.connected ? 'Connected' : 'Not connected'}</Pill>}</header>
      <p className="ig-blurb">Answer direct messages and comments on your {name} account.</p>
      <div className="ig-facts">{facts.map(([k, v]) => <div className="ag-kv" key={k}><span>{k}</span><b>{v}</b></div>)}</div>
      {s?.connected && <p className="ig-blurb">Nothing is answered until your responder includes {name}.</p>}
      {social.isError && <p role="alert" className="ag-err">This could not load. <button type="button" className="ag-btn" onClick={() => void social.refetch()}>Try again</button></p>}
      {(error || s?.problem) && <p role="alert" className="ag-err">{error || s?.problem}</p>}
      {s?.available && (
        <div className="ig-foot" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {s.connected
            ? <><button type="button" className="ag-btn" disabled={act.signIn.isPending} onClick={signIn}>Add or reconnect</button><button type="button" className="ag-btn danger" disabled={act.disconnect.isPending} onClick={disconnect}>Disconnect</button></>
            : <button type="button" className="ag-btn p" disabled={act.signIn.isPending} onClick={signIn}>Connect</button>}
        </div>
      )}
      {demo && <p className="ig-note">Demo build: no real account is connected.</p>}
    </section>
  );
}

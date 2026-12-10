import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { ChannelsState, MxDetectResult } from '@/api/types';
import { useChannelActions } from '@/api/hooks';
import { useApi, useWorkspaceId } from '@/api/provider';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { toast } from '@/components/ui/sonner';
import { Pill } from '@/features/agents/parts';
import { ApiError } from '@/api/http/errors';
import { announceSetupDone } from '@/lib/setup-events';
import { voiceLive, voiceConnectedLine, WA_STATUS_LABEL, WA_STATUS_TONE, checkPhoneNumberId, checkToken, emailErrors, qrCells, type EmailErrors } from './logic';
import { WhatsAppSending } from './WhatsAppSending';

type Wa = ChannelsState['whatsapp'];
type Em = ChannelsState['email'];
type Vo = ChannelsState['voice'];

function Drawer({ open, onClose, title, description, status, children, footer }: { open: boolean; onClose: () => void; title: string; description: string; status?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="ig-dr">
        <header className="ig-dr-hd"><div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}><SheetTitle asChild><h2>{title}</h2></SheetTitle>{status}</div><SheetDescription>{description}</SheetDescription></header>
        <div className="ig-dr-body">{children}</div>
        {footer && <footer className="ig-dr-foot">{footer}</footer>}
      </SheetContent>
    </Sheet>
  );
}

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return <div className="ig-fld"><label htmlFor={id}>{label}{hint && <small>{hint}</small>}</label>{children}{error && <span id={`${id}-err`} role="alert" className="err">{error}</span>}</div>;
}
const inputProps = (id: string, error?: string) => ({ id, className: 'ag-in', 'aria-invalid': !!error, 'aria-describedby': error ? `${id}-err` : undefined });

/* ---------- WhatsApp ---------- */
export function WhatsAppDrawer({ open, onClose, state }: { open: boolean; onClose: () => void; state: Wa }) {
  const connected = state.status === 'connected';
  const [mode, setMode] = useState<'qr' | 'api'>('qr');
  const act = useChannelActions();
  // The moment WhatsApp turns connected (QR scanned, or the Business API saved) the drawer closes with a short confirmation, and Nimbus is told.
  const was = useRef(state.status);
  useEffect(() => {
    if (was.current !== 'connected' && state.status === 'connected') { toast('WhatsApp is connected.'); announceSetupDone('whatsapp'); onClose(); }
    was.current = state.status;
  }, [state.status, onClose]);
  const disconnect = () => act.disconnect.mutate('whatsapp', { onSuccess: () => { toast('WhatsApp disconnected. Agents will not use it until you connect it again.'); onClose(); } });
  return (
    <Drawer open={open} onClose={onClose} title={connected ? 'Manage WhatsApp' : 'Connect WhatsApp'} description="Pair a phone with a QR code, or use the WhatsApp Business API from Meta."
      status={<Pill tone={WA_STATUS_TONE[state.status]} dot>{WA_STATUS_LABEL[state.status]}</Pill>}
      footer={connected ? <><button type="button" className="ag-btn danger" onClick={disconnect} disabled={act.disconnect.isPending}>Disconnect</button><button type="button" className="ag-btn p" onClick={onClose}>Done</button></> : undefined}>
      <div className="ag-seg" role="group" aria-label="Connection method" style={{ alignSelf: 'flex-start' }}>
        <button type="button" aria-pressed={mode === 'qr'} onClick={() => setMode('qr')}>Scan QR</button>
        <button type="button" aria-pressed={mode === 'api'} onClick={() => setMode('api')}>Business API</button>
      </div>
      {mode === 'qr' ? <QrPane state={state} /> : <ApiPane state={state} />}
      <WhatsAppSending connected={connected} />
    </Drawer>
  );
}

/** An SVG string as a data URL for an <img> (the CSP allows img-src data:). */
export const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

function QrPane({ state }: { state: Wa }) {
  const act = useChannelActions();
  const qc = useQueryClient(); const wid = useWorkspaceId();
  // The code is replaced every few seconds while waiting: keep it fresh, and notice the scan (real backend only).
  const live = useApi().mode === 'real' && state.status === 'waiting';
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { void qc.invalidateQueries({ queryKey: [wid, 'channels'] }); }, 4000);
    return () => clearInterval(t);
  }, [live, qc, wid]);
  const demo = useApi().mode === 'mock';
  const { status } = state;
  return (
    <>
      {status === 'connected' ? (
        <p className="ig-note" role="status">Connected{state.number ? ` as ${state.number}` : ''}. Keep that phone online so messages keep flowing.</p>
      ) : (
        <ol className="ig-steps">
          <li>Open WhatsApp on your phone.</li>
          <li>Go to Settings, then Linked devices, then Link a device.</li>
          <li>Point the camera at this code.</li>
        </ol>
      )}
      {demo ? (
        <div className="ig-qr" role="img" aria-label="QR code placeholder (demo, not a real code)" data-state={status === 'waiting' ? 'live' : status === 'connected' ? 'done' : 'idle'}>
          {qrCells().map((on, i) => <i key={i} className={on ? 'on' : ''} />)}
        </div>
      ) : status === 'waiting' && (state.qrSvg ? (
        // Drawn by the server (no client QR library, no external request); shown as an image so nothing in it can run.
        <img className="ig-qr-img" src={svgDataUrl(state.qrSvg)} alt="WhatsApp pairing QR code. Scan it from Linked devices on your phone." width={192} height={192} />
      ) : (
        <p className="ig-note" role="status">The pairing code is only shown to workspace admins. Ask an admin to connect WhatsApp.</p>
      ))}
      <p className="ig-status" role="status">{status === 'not_connected' ? 'Not connected' : status === 'waiting' ? 'Waiting for you to scan' : 'Connected'}</p>
      {status === 'not_connected' && <div style={{ display: 'flex', justifyContent: 'center' }}><button type="button" className="ag-btn p" disabled={act.startPairing.isPending} onClick={() => act.startPairing.mutate()}>Show QR code</button></div>}
      {status === 'waiting' && <div style={{ display: 'flex', justifyContent: 'center' }}><button type="button" className="ag-btn" disabled={act.confirmPairing.isPending} onClick={() => act.confirmPairing.mutate()}>{demo ? 'Simulate scan (demo)' : 'I scanned it'}</button></div>}
      {demo && <p className="ig-note" style={{ textAlign: 'center' }}>Demo build: this code is a placeholder and nothing real is paired.</p>}
    </>
  );
}

function ApiPane({ state }: { state: Wa }) {
  const act = useChannelActions();
  const demo = useApi().mode === 'mock';
  const [id, setId] = useState(state.phoneNumberId ?? ''); const [token, setToken] = useState('');
  const [errs, setErrs] = useState<{ id?: string; token?: string }>({});
  const copy = () => { void navigator.clipboard?.writeText(state.webhookUrl).catch(() => undefined); toast('Webhook address copied.'); };
  const save = () => {
    const e = { id: checkPhoneNumberId(id), token: checkToken(token, state.tokenSaved) };
    setErrs({ id: e.id || undefined, token: e.token || undefined });
    if (e.id || e.token) return;
    act.connectApi.mutate({ phoneNumberId: id.trim(), token: token.trim() }, { onSuccess: () => { setToken(''); } });
  };
  return (
    <>
      <Field id="wa-id" label="Phone number ID" hint="from Meta" error={errs.id}><input {...inputProps('wa-id', errs.id)} inputMode="numeric" autoComplete="off" value={id} onChange={(e) => setId(e.target.value)} /></Field>
      <Field id="wa-token" label="Access token" hint="kept secret" error={errs.token}>
        <input {...inputProps('wa-token', errs.token)} type="password" autoComplete="off" value={token} placeholder={state.tokenSaved ? 'Saved. Leave blank to keep it.' : ''} onChange={(e) => setToken(e.target.value)} />
        <span className="hint">The token is never shown again after you save it.</span>
      </Field>
      <div className="ig-fld"><label>Webhook address<small>paste this into Meta</small></label><div className="ig-cpy"><span>{state.webhookUrl}</span><button type="button" className="ag-btn sm" onClick={copy}>Copy</button></div></div>
      <button type="button" className="ag-btn p" disabled={act.connectApi.isPending} onClick={save}>Save and connect</button>
      {demo && <p className="ig-note">Demo build: nothing you type here is sent anywhere.</p>}
    </>
  );
}

/* ---------- Email ---------- */
/** Which form field a server error belongs to (the rest show as one line above the button). */
const EA_FIELD_BY_CODE: Record<string, 'secret' | 'inboxName'> = { invalid_key: 'secret', email_unverified: 'secret', missing_permission: 'secret', username_taken: 'inboxName', username_reserved: 'inboxName' };
const MB_FIELD_BY_CODE: Record<string, 'secret' | 'fromEmail'> = { bad_credentials: 'secret', app_password_required: 'secret', admin_blocked: 'secret' };
const EA_DASHBOARD = 'https://mail.yble.in/app';

export function EmailDrawer({ open, onClose, state }: { open: boolean; onClose: () => void; state: Em }) {
  const act = useChannelActions();
  const api = useApi();
  const demo = api.mode === 'mock';
  // Google is the default service for a new connection (Resend is hidden for new connections); a connected workspace keeps what it has.
  const [provider, setProvider] = useState<Em['provider']>(state.connected ? state.provider : 'google');
  const [manualProvider, setManualProvider] = useState(false);
  const [mx, setMx] = useState<MxDetectResult | null>(null);
  const [f, setF] = useState({ host: state.host ?? '', port: state.port ?? '587', username: state.username ?? '', secret: '', inboxName: '', fromName: state.fromName ?? '', fromEmail: state.fromEmail ?? '', replyTo: state.replyTo ?? '' });
  const [errs, setErrs] = useState<EmailErrors>({});
  const [formErr, setFormErr] = useState('');
  const [to, setTo] = useState(''); const [testErr, setTestErr] = useState('');
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF((p) => ({ ...p, [k]: e.target.value }));
  const ea = provider === 'emailingagents';
  const mb = provider === 'google' || provider === 'zoho';
  const smtp = provider === 'smtp';
  const eaConnected = state.connected && state.provider === 'emailingagents' && ea;

  const checkMx = async () => {
    const addr = f.fromEmail.trim();
    if (!addr.includes('@') || state.connected) { setMx(null); return; }
    try {
      const res = await api.channels.detectEmailProvider(addr);
      setMx(res);
      if (!manualProvider && (res.provider === 'google' || res.provider === 'zoho')) {
        setProvider(res.provider);
      }
    } catch {
      setMx(null);
    }
  };

  const save = () => {
    setFormErr('');
    const input = { provider, host: f.host, port: f.port, username: f.username, secret: f.secret, inboxName: f.inboxName, fromName: ea ? '' : f.fromName, fromEmail: ea ? '' : f.fromEmail, replyTo: f.replyTo };
    const e = emailErrors(input, ea ? false : state.secretSaved); setErrs(e);
    if (Object.keys(e).length) return;
    act.saveEmail.mutate(input, {
      onSuccess: (r) => {
        setF((p) => ({ ...p, secret: '' }));
        if (ea) { toast(`Email is connected. Your emails are sent from ${r.email.fromEmail ?? 'your new address'}.`); announceSetupDone('email'); onClose(); return; }
        if (state.connected) { toast('Saved.'); return; }
        toast('Email is connected.'); announceSetupDone('email'); onClose();
      },
      onError: (err) => {
        const code = err instanceof ApiError ? err.code : '';
        const msg = err instanceof Error ? err.message : 'Email could not be connected. Try again.';
        const field = ea ? EA_FIELD_BY_CODE[code] : mb ? MB_FIELD_BY_CODE[code] : undefined;
        if (field) setErrs({ [field]: msg }); else setFormErr(msg);
      },
    });
  };
  const sendTest = () => {
    setTestErr('');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to.trim())) return setTestErr('Enter the address to send the test to');
    act.sendTest.mutate(to.trim(), { onSuccess: (r) => (r.recorded ? toast(`Test email not sent: email is not live yet, so nothing left.`) : toast(`Test email sent to ${to.trim()}.`)), onError: (e) => setTestErr(e instanceof Error ? e.message : 'The test could not be sent') });
  };
  const disconnect = () => act.disconnect.mutate('email', { onSuccess: () => { toast('Email disconnected.'); onClose(); } });
  const footer = eaConnected
    ? <><button type="button" className="ag-btn danger" disabled={act.disconnect.isPending} onClick={disconnect}>Disconnect</button><button type="button" className="ag-btn p" onClick={onClose}>Done</button></>
    : state.connected
      ? <><button type="button" className="ag-btn danger" disabled={act.disconnect.isPending} onClick={disconnect}>Disconnect</button><button type="button" className="ag-btn p" onClick={save} disabled={act.saveEmail.isPending}>Save</button></>
      : <button type="button" className="ag-btn p" style={{ marginLeft: 'auto' }} onClick={save} disabled={act.saveEmail.isPending}>{ea ? (act.saveEmail.isPending ? 'Connecting…' : 'Connect email') : act.saveEmail.isPending ? 'Checking…' : 'Save and connect'}</button>;
  const pillLabel = !state.connected ? 'Not connected' : state.status === 'paused' ? 'Paused' : state.status === 'waiting' ? 'Almost ready' : 'Connected';
  const pillTone = !state.connected ? '' : state.status === 'paused' || state.status === 'waiting' ? 'warn' : 'ok';
  return (
    <Drawer open={open} onClose={onClose} title={state.connected ? 'Manage Email' : 'Connect Email'} description="Choose how your emails are sent and which address customers see."
      status={<Pill tone={pillTone} dot>{pillLabel}</Pill>}
      footer={footer}>
      {!state.connected && (
        <Field id="em-provider" label="Service">
          <select id="em-provider" className="ag-in" value={provider} onChange={(e) => { setManualProvider(true); setProvider(e.target.value as Em['provider']); setErrs({}); setFormErr(''); }}>
            <option value="google">Google</option>
            <option value="zoho">Zoho</option>
            <option value="emailingagents">EmailingAgents</option>
          </select>
        </Field>
      )}
      {eaConnected ? (
        <>
          <p className="ig-note" role="status">Your emails are sent from <b>{state.fromEmail}</b>, and replies come back to your Inbox.</p>
          {state.status === 'waiting' && <p className="ig-note" role="status">Replies are not set up yet, so you can send but not receive. Disconnect and connect again to finish.</p>}
        </>
      ) : ea ? (
        <>
          <Field id="em-secret" label="API key" hint="used once, not stored" error={errs.secret}>
            <input {...inputProps('em-secret', errs.secret)} type="password" autoComplete="off" value={f.secret} onChange={set('secret')} />
            <span className="hint">Create it in your EmailingAgents account under API keys (choose an organization key with full access). <a href={EA_DASHBOARD} target="_blank" rel="noreferrer noopener">Open EmailingAgents</a></span>
          </Field>
          <Field id="em-inbox" label="Inbox name" hint="optional" error={errs.inboxName}>
            <input {...inputProps('em-inbox', errs.inboxName)} placeholder="hello" autoComplete="off" value={f.inboxName} onChange={set('inboxName')} />
            <span className="hint">The part before the @ in your sending address. We pick one from your business name if you leave it empty.</span>
          </Field>
          {state.problem && <p className="ig-note" role="status">{state.problem}</p>}
          {formErr && <span role="alert" className="err">{formErr}</span>}
        </>
      ) : mb ? (
        <>
          {state.problem && <p className="ig-note" role="status">{state.problem}</p>}
          <Field id="em-from" label="Email address" error={errs.fromEmail}>
            <input {...inputProps('em-from', errs.fromEmail)} type="email" placeholder={provider === 'google' ? 'you@yourcompany.com' : 'you@yourcompany.in'} value={f.fromEmail} onChange={set('fromEmail')} onBlur={() => { void checkMx(); }} />
          </Field>
          {mx?.provider === 'none' && !state.connected && (
            <p className="ig-note" role="status">
              This domain has no mail records yet. Set up Google Workspace or Zoho Mail for your domain, or{' '}
              <button type="button" className="ag-link" onClick={() => { setManualProvider(true); setProvider('emailingagents'); setErrs({}); setFormErr(''); }}>
                use EmailingAgents instead
              </button>.
            </p>
          )}
          <Field id="em-secret" label="App password" hint="kept secret" error={errs.secret}>
            <input {...inputProps('em-secret', errs.secret)} type="password" autoComplete="off" value={f.secret} placeholder={state.secretSaved ? 'Saved. Leave blank to keep it.' : ''} onChange={set('secret')} />
            <span className="hint">
              {provider === 'google'
                ? 'In Google Account → Security, turn on 2-Step Verification, then open App passwords and create one for Mail.'
                : 'In Zoho Accounts → Security, turn on Two-Factor Authentication, then create an App-Specific Password under App Passwords.'}
            </span>
          </Field>
          <Field id="em-name" label="Sender name" error={errs.fromName}>
            <input {...inputProps('em-name', errs.fromName)} placeholder="Sharma Cooling" value={f.fromName} onChange={set('fromName')} />
          </Field>
          <p className="ig-note">Nimbus can read all incoming mail in this mailbox. Mail from real people is stored in Nimbus.</p>
          {state.responderWarnsAll && (
            <p className="ig-note" role="status">
              Nimbus will also answer new people who write to this mailbox, including personal mail.{' '}
              <Link to="/agents">Change responder settings</Link>
            </p>
          )}
          {formErr && <span role="alert" className="err">{formErr}</span>}
        </>
      ) : (
        <>
          {smtp && (
            <>
              <div className="ig-row2">
                <Field id="em-host" label="SMTP server" error={errs.host}><input {...inputProps('em-host', errs.host)} placeholder="smtp.example.com" autoComplete="off" value={f.host} onChange={set('host')} /></Field>
                <Field id="em-port" label="Port" error={errs.port}><input {...inputProps('em-port', errs.port)} inputMode="numeric" value={f.port} onChange={set('port')} /></Field>
              </div>
              <Field id="em-user" label="Username" error={errs.username}><input {...inputProps('em-user', errs.username)} autoComplete="off" value={f.username} onChange={set('username')} /></Field>
            </>
          )}
          <Field id="em-secret" label={smtp ? 'Password' : 'API key'} hint="kept secret" error={errs.secret}>
            <input {...inputProps('em-secret', errs.secret)} type="password" autoComplete="off" value={f.secret} placeholder={state.secretSaved ? 'Saved. Leave blank to keep it.' : ''} onChange={set('secret')} />
          </Field>
          <Field id="em-name" label="Sender name" error={errs.fromName}><input {...inputProps('em-name', errs.fromName)} placeholder="Sharma Cooling" value={f.fromName} onChange={set('fromName')} /></Field>
          <Field id="em-from" label="From address" error={errs.fromEmail}><input {...inputProps('em-from', errs.fromEmail)} type="email" placeholder="hello@yourbusiness.com" value={f.fromEmail} onChange={set('fromEmail')} /></Field>
          <Field id="em-reply" label="Reply-to address" hint="optional" error={errs.replyTo}><input {...inputProps('em-reply', errs.replyTo)} type="email" value={f.replyTo} onChange={set('replyTo')} /></Field>
          {formErr && <span role="alert" className="err">{formErr}</span>}
        </>
      )}
      <Field id="em-test" label="Send a test email" error={testErr}>
        <div className="ig-send">
          <input {...inputProps('em-test', testErr)} type="email" placeholder="you@example.com" value={to} onChange={(e) => setTo(e.target.value)} />
          <button type="button" className="ag-btn" disabled={!state.connected || act.sendTest.isPending} onClick={sendTest}>Send test email</button>
        </div>
        {!state.connected && <span className="hint">Connect first, then send a test.</span>}
      </Field>
      {demo && <p className="ig-note">Demo build: nothing you type here is sent anywhere.</p>}
    </Drawer>
  );
}

/* ---------- Voice (read-only) ---------- */
const SUPPORT_EMAIL = (import.meta.env?.VITE_SUPPORT_EMAIL as string | undefined) ?? '';
export function VoiceDrawer({ open, onClose, state }: { open: boolean; onClose: () => void; state: Vo }) {
  const demo = useApi().mode === 'mock';
  const live = voiceLive(state);
  const connected = voiceConnectedLine(state);
  const ask = () => { if (demo) { toast('Message sent to the team. Demo build: nothing was sent.'); onClose(); } };
  // Real backend with voice agents set up by our team: list them read only, with "Ask our team" for any change.
  if (connected || state.state === 'incomplete') {
    const askLink = SUPPORT_EMAIL ? <a className="ag-btn p" style={{ marginLeft: 'auto' }} href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(connected ? 'A change to our voice calls' : 'Finish setting up voice calls')}`}>Ask our team</a>
      : <button type="button" className="ag-btn p" style={{ marginLeft: 'auto' }} onClick={onClose}>Done</button>;
    return (
      <Drawer open={open} onClose={onClose} title="Voice calls" description="AI voice calls to your customers." status={<Pill tone={connected ? 'ok' : 'warn'} dot>{connected ? 'Connected' : 'Almost ready'}</Pill>} footer={askLink}>
        {connected ? (
          <>
            <p className="ig-note" role="status">{connected}</p>
            <div>{[['Calls today', String(state.callsToday)], ['Last call', state.lastCall ? new Date(state.lastCall).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : 'None yet'], ['Last problem', state.lastFailure ? state.lastFailure.reason : 'None']].map(([k, v]) => <div className="ag-kv" key={k}><span>{k}</span><b>{v}</b></div>)}</div>
            <ul className="ig-list" aria-label="Voice agents">
              {(state.profiles ?? []).map((p) => <li key={p.name}><b>{p.name}</b> · {p.number}{p.isDefault ? ' · Default' : ''}{p.purpose.length ? ` · ${p.purpose.join(', ')}` : ''}</li>)}
            </ul>
            <p className="ig-note">Our team sets this up and looks after it. To use a different voice agent for one of your agents, just tell Nimbus ("use the Hindi reminder agent"). Want another number, voice or calling hours? Ask our team.</p>
          </>
        ) : <p className="ig-note" role="status">Set up, but our team is still finishing it. No calls are placed until then.</p>}
      </Drawer>
    );
  }
  return (
    <Drawer open={open} onClose={onClose} title="Voice calls" description="AI voice calls to your customers." status={<Pill tone="info" dot>Managed by us</Pill>}
      footer={live ? <button type="button" className="ag-btn p" style={{ marginLeft: 'auto' }} onClick={() => { if (demo) toast('Message sent to the team. Demo build: nothing was sent.'); onClose(); }}>{demo ? 'Message our team' : 'Done'}</button>
        : demo ? <button type="button" className="ag-btn p" style={{ marginLeft: 'auto' }} onClick={ask}>Ask our team</button>
        : SUPPORT_EMAIL ? <a className="ag-btn p" style={{ marginLeft: 'auto' }} href={`mailto:${SUPPORT_EMAIL}?subject=Please%20enable%20voice%20calls`}>Ask our team</a>
        : <button type="button" className="ag-btn p" style={{ marginLeft: 'auto' }} onClick={onClose}>Done</button>}>
      {live ? (
        <>
          <div>{[['Number', state.number ?? 'Not set'], ['Calls today', String(state.callsToday)], ['Health', state.status]].map(([k, v]) => <div className="ag-kv" key={k}><span>{k}</span><b>{v}</b></div>)}</div>
          <p className="ig-note">Our team sets this up and looks after it, so there is nothing for you to configure. Want a different number, voice or calling hours? Message our team and we will change it for you.</p>
        </>
      ) : (
        <p className="ig-note" role="status">Not set up yet. Our team will enable it for you, so there is nothing to connect on your side. No calls are placed until then.</p>
      )}
    </Drawer>
  );
}

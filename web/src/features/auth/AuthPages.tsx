import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '@/api/provider';
import { SkyBackground } from '@/components/SkyBackground';
import { Nimbus } from '@/components/shell/Nimbus';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/sonner';
import { useSession, useSignOut } from './session';
import { clearReturnTo, readReturnTo, rememberReturnTo, safeNext } from './return-to';
import { readString, writeString } from '@/lib/storage';

const LAST_EMAIL = 'gtm.lastEmail';
const lastEmail = () => { try { return readString(LAST_EMAIL, ''); } catch { return ''; } };
import { checkConfirm, checkEmail, checkName, checkPassword, checkSignInPassword, compact, strength, type Errors } from './validation';

// Auth screens live outside the app shell: the same sky and one floating tile. Mock only: nothing real is checked or sent.
function Frame({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) {
  return (
    <div className="relative isolate flex min-h-dvh items-center justify-center px-4 py-8">
      <SkyBackground variant="work" />
      <main className="tile w-full max-w-[380px] p-6 max-[420px]:p-5">
        <div className="mb-3 flex items-center gap-2.5"><Nimbus width={34} /><span className="text-[15px] font-semibold">Nimbus</span></div>
        <h1 className="text-[20px] font-semibold leading-tight tracking-tight">{title}</h1>
        {sub && <p className="mb-4 mt-1 text-[13px] text-muted-foreground">{sub}</p>}
        {children}
      </main>
    </div>
  );
}

function Field({ id, label, error, hint, ...props }: { id: string; label: string; error?: string; hint?: ReactNode } & React.ComponentProps<'input'>) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} aria-invalid={!!error} aria-describedby={error ? `${id}-err` : hint ? `${id}-hint` : undefined} {...props} />
      {error ? <p id={`${id}-err`} role="alert" className="text-xs text-danger">{error}</p> : hint ? <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
const linkCls = 'font-medium text-primary underline underline-offset-2';
const message = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Try again.');

/** Shared form state: field values, per-field errors shown after the first submit, and a submit wrapper that reports failures. */
function useAuthForm<K extends string>(initial: Record<K, string>, validate: (v: Record<K, string>) => Errors<K>) {
  const [v, setV] = useState(initial);
  const [errors, setErrors] = useState<Errors<K>>({});
  const [submitted, setSubmitted] = useState(false);
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const bind = (k: K) => ({
    id: k, name: k, value: v[k], error: errors[k],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => { const next = { ...v, [k]: e.target.value }; setV(next); setFormError(''); if (submitted) setErrors(compact(validate(next))); },
  });
  const submit = (run: (v: Record<K, string>) => Promise<void>) => async (e: FormEvent) => {
    e.preventDefault(); setSubmitted(true);
    const errs = compact(validate(v)); setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true); setFormError('');
    try { await run(v); } catch (err) { setFormError(message(err)); } finally { setBusy(false); }
  };
  return { v, bind, submit, formError, busy };
}
const FormError = ({ text }: { text: string }) => (text ? <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger-soft-foreground">{text}</p> : null);

export function SignInPage() {
  const api = useApi(); const nav = useNavigate(); const qc = useQueryClient();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next')) ?? readReturnTo();
  const nextQ = next ? `?next=${encodeURIComponent(next)}` : '';
  const f = useAuthForm({ email: lastEmail() || (api.mode === 'mock' ? 'priya@sharmacooling.example' : ''), password: '' }, (v) => ({ email: checkEmail(v.email), password: checkSignInPassword(v.password) }));
  return (
    <Frame title="Welcome back" sub={next?.startsWith('/accept-invite') ? 'Sign in with the email address your invite was sent to.' : 'Sign in to pick up where you left off.'}>
      <form noValidate className="space-y-3" onSubmit={f.submit(async (v) => { qc.setQueryData(['session'], await api.session.login(v.email.trim(), v.password)); try { writeString(LAST_EMAIL, v.email.trim()); } catch { /* optional */ } clearReturnTo(); nav(next ?? '/'); })}>
        <Field {...f.bind('email')} label="Email" type="email" autoComplete="username" autoFocus={!f.v.email} />
        <Field {...f.bind('password')} label="Password" type="password" autoComplete="current-password" />
        <FormError text={f.formError} />
        <Button type="submit" className="w-full" disabled={f.busy}>Sign in</Button>
        <p className="text-center text-xs"><Link className={linkCls} to="/forgot">Forgot your password?</Link></p>
        <p className="text-center text-xs text-muted-foreground">{api.mode === 'mock' && 'Demo build: any email and password work. '}New here? <Link className={linkCls} to={`/signup${nextQ}`}>Create an account</Link></p>
      </form>
    </Frame>
  );
}

export function SignUpPage() {
  const api = useApi(); const nav = useNavigate(); const qc = useQueryClient(); const [verify, setVerify] = useState('');
  const [params] = useSearchParams();
  const next = safeNext(params.get('next')) ?? undefined;
  const nextQ = next ? `?next=${encodeURIComponent(next)}` : '';
  const joining = !!next?.startsWith('/accept-invite'); // joining an existing business: no business name to ask for
  const f = useAuthForm({ name: '', business: '', email: '', password: '' }, (v) => ({ name: checkName(v.name), business: joining ? undefined : checkName(v.business, 'your business name'), email: checkEmail(v.email), password: checkPassword(v.password) }));
  const s = f.v.password ? strength(f.v.password) : null;
  if (verify) {
    return (
      <Frame title="Check your email" sub={`We sent a link to ${verify}. Open it to verify your address, then sign in ${joining ? 'to join the team' : 'to get started'}.`}>
        <Button asChild className="w-full"><Link to={`/signin${nextQ}`}>Go to sign in</Link></Button>
      </Frame>
    );
  }
  return (
    <Frame title="Create your account" sub={joining ? 'Use the email address your invite was sent to.' : 'It takes about two minutes.'}>
      <form noValidate className="space-y-3" onSubmit={f.submit(async (v) => { const s = await api.session.signup({ name: v.name.trim(), business: v.business.trim(), email: v.email.trim(), password: v.password }); if (!s) { if (next) rememberReturnTo(next); setVerify(v.email.trim()); return; } qc.setQueryData(['session'], s); nav(joining ? next! : '/'); })}>
        <Field {...f.bind('name')} label="Your name" autoComplete="name" />
        {!joining && <Field {...f.bind('business')} label="Business name" autoComplete="organization" />}
        <Field {...f.bind('email')} label="Email" type="email" autoComplete="email" />
        <Field {...f.bind('password')} label="Password" type="password" autoComplete="new-password" hint={s ? `Password strength: ${s}. Use 8 or more characters with a number.` : 'Use 8 or more characters with a number.'} />
        <FormError text={f.formError} />
        <Button type="submit" className="w-full" disabled={f.busy}>{joining ? 'Create account' : 'Get started'}</Button>
        <p className="text-center text-xs text-muted-foreground">Already have one? <Link className={linkCls} to={`/signin${nextQ}`}>Sign in</Link></p>
      </form>
    </Frame>
  );
}

export function ForgotPage() {
  const api = useApi(); const [sent, setSent] = useState('');
  const f = useAuthForm({ email: '' }, (v) => ({ email: checkEmail(v.email) }));
  if (sent) {
    return (
      <Frame title="Check your email" sub={`If ${sent} has an account, a reset link is on its way.${api.mode === 'mock' ? ' Demo build: no email is sent.' : ''}`}>
        <div className="space-y-3">
          {api.mode === 'mock' && <Button asChild className="w-full"><Link to="/reset?token=demo">Open the reset link (demo)</Link></Button>}
          <p className="text-center text-xs"><Link className={linkCls} to="/signin">Back to sign in</Link></p>
        </div>
      </Frame>
    );
  }
  return (
    <Frame title="Reset your password" sub="Enter your email and we will send you a link.">
      <form noValidate className="space-y-3" onSubmit={f.submit(async (v) => { await api.session.forgot(v.email.trim()); setSent(v.email.trim()); })}>
        <Field {...f.bind('email')} label="Email" type="email" autoComplete="username" autoFocus={!f.v.email} />
        <FormError text={f.formError} />
        <Button type="submit" className="w-full" disabled={f.busy}>Send reset link</Button>
        <p className="text-center text-xs"><Link className={linkCls} to="/signin">Back to sign in</Link></p>
      </form>
    </Frame>
  );
}

export function ResetPage() {
  const api = useApi(); const nav = useNavigate(); const [params] = useSearchParams();
  const token = params.get('token') ?? (api.mode === 'mock' ? 'demo' : '');
  const f = useAuthForm({ password: '', confirm: '' }, (v) => ({ password: checkPassword(v.password), confirm: checkConfirm(v.password, v.confirm) }));
  return (
    <Frame title="Choose a new password" sub="Pick something you have not used here before.">
      <form noValidate className="space-y-3" onSubmit={f.submit(async (v) => { await api.session.reset(token, v.password); toast('Password updated. Sign in with the new one.'); nav('/signin'); })}>
        <Field {...f.bind('password')} label="New password" type="password" autoComplete="new-password" hint="Use 8 or more characters with a number." />
        <Field {...f.bind('confirm')} label="Confirm new password" type="password" autoComplete="new-password" />
        <FormError text={f.formError} />
        <Button type="submit" className="w-full" disabled={f.busy}>Update password</Button>
        <p className="text-center text-xs"><Link className={linkCls} to="/forgot">Ask for a new link</Link></p>
      </form>
    </Frame>
  );
}

/** Landing page for the link in the verification email (/app/verify-email?token=, served under the /app basename). */
export function VerifyEmailPage() {
  const api = useApi(); const [params] = useSearchParams(); const token = params.get('token') ?? '';
  const check = useQuery({ queryKey: ['verify-email', token], queryFn: async () => { await api.session.verifyEmail(token); return true; }, /* react-query rejects undefined */ retry: false, staleTime: Infinity, enabled: !!token });
  if (!token || check.isError) {
    return (
      <Frame title="This link cannot be used" sub={token ? message(check.error) : 'The verification link is incomplete. Open the link from your email again.'}>
        <Button asChild className="w-full"><Link to="/signin">Go to sign in</Link></Button>
      </Frame>
    );
  }
  if (check.isLoading) return <Frame title="Verifying your email"><div role="status" aria-label="Loading"><Skeleton className="h-9 w-full" /></div></Frame>;
  return (
    <Frame title="Email verified" sub="Your address is confirmed. Sign in to continue.">
      <Button asChild className="w-full"><Link to="/signin">Sign in</Link></Button>
    </Frame>
  );
}

export function InvitePage() {
  const api = useApi();
  return api.mode === 'real' ? <JoinInvitePage /> : <MockInvitePage />;
}

/** Real backend: there is no invite preview, so the person signs in (or up) with the invited address, then accepts. */
function JoinInvitePage() {
  const api = useApi(); const nav = useNavigate(); const qc = useQueryClient();
  const [search] = useSearchParams();
  const { token: pathToken } = useParams();
  const token = pathToken ?? search.get('token') ?? '';
  const session = useSession();
  const signOut = useSignOut();
  const back = `/accept-invite?token=${encodeURIComponent(token)}`;
  const q = `?next=${encodeURIComponent(back)}`;
  const join = useMutation({
    mutationFn: () => api.session.joinWithInvite(token),
    onSuccess: (s) => { qc.setQueryData(['session'], s); void qc.invalidateQueries({ queryKey: ['workspaces'] }); clearReturnTo(); toast('You have joined the team.'); nav('/'); },
  });
  const signedOut = !session.isLoading && !session.data;
  useEffect(() => { if (signedOut && token) rememberReturnTo(back); }, [signedOut, token, back]);
  if (!token) return <Frame title="This invite cannot be used" sub="The invite link is incomplete. Open the link from your email again."><Button asChild className="w-full"><Link to="/signin">Go to sign in</Link></Button></Frame>;
  if (session.isLoading) return <Frame title="Opening your invite"><div role="status" aria-label="Loading"><Skeleton className="h-9 w-full" /><Skeleton className="mt-3 h-9 w-full" /></div></Frame>;
  if (!session.data) {
    return (
      <Frame title="You have been invited" sub="Sign in, or create an account, with the email address the invite was sent to. We will bring you back here to join.">
        <div className="space-y-2">
          <Button asChild className="w-full"><Link to={`/signin${q}`}>Sign in</Link></Button>
          <Button asChild variant="outline" className="w-full"><Link to={`/signup${q}`}>Create an account</Link></Button>
        </div>
      </Frame>
    );
  }
  const code = join.error && typeof join.error === 'object' && 'code' in join.error ? String((join.error as { code: unknown }).code) : '';
  const other = async () => { await signOut(); nav(`/signin${q}`); };
  return (
    <Frame title="Join a team" sub={`You are signed in as ${session.data.user.email}. The invite must have been sent to this address.`}>
      <div className="space-y-3">
        {join.isError && (
          <div role="alert" className="space-y-1 rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger-soft-foreground">
            <p>{code === 'invalid_token' ? 'This invite link is no longer valid. Ask the person who invited you to send a new one.' : message(join.error)}</p>
            {code === 'email_mismatch' && <p>Sign out and sign in with the address the invite was sent to, or ask for a new invite to {session.data.user.email}.</p>}
          </div>
        )}
        {code !== 'invalid_token' && <Button className="w-full" disabled={join.isPending} onClick={() => join.mutate()}>Accept invite</Button>}
        <Button variant="outline" className="w-full" onClick={() => void other()}>Use a different account</Button>
        <p className="text-center text-xs"><Link className={linkCls} to="/">Go to Nimbus</Link></p>
      </div>
    </Frame>
  );
}

function MockInvitePage() {
  const api = useApi(); const nav = useNavigate(); const qc = useQueryClient();
  const [search] = useSearchParams();
  const { token: pathToken } = useParams();
  const token = pathToken ?? search.get('token') ?? ''; // /invite/:token (app) or /accept-invite?token= (backend email link)
  const invite = useQuery({ queryKey: ['invite', token], queryFn: () => api.session.invite(token), retry: false });
  const f = useAuthForm({ name: '', password: '' }, (v) => ({ name: checkName(v.name), password: checkPassword(v.password) }));
  if (invite.isLoading) return <Frame title="Opening your invite"><div role="status" aria-label="Loading"><Skeleton className="h-9 w-full" /><Skeleton className="mt-3 h-9 w-full" /></div></Frame>;
  if (invite.isError || !invite.data) {
    return (
      <Frame title="This invite cannot be used" sub={message(invite.error)}>
        <Button asChild className="w-full"><Link to="/signin">Go to sign in</Link></Button>
      </Frame>
    );
  }
  const inv = invite.data;
  return (
    <Frame title={`Join ${inv.workspaceName}`} sub={`${inv.inviter} invited you as ${inv.role === 'admin' ? 'an' : 'a'} ${inv.role}. Set up your account to get started.`}>
      <form noValidate className="space-y-3" onSubmit={f.submit(async (v) => { qc.setQueryData(['session'], await api.session.acceptInvite(token, { name: v.name.trim(), password: v.password })); nav('/'); })}>
        <div className="space-y-1.5"><Label htmlFor="invite-email">Email</Label><Input id="invite-email" value={inv.email} readOnly /></div>
        <Field {...f.bind('name')} label="Your name" autoComplete="name" />
        <Field {...f.bind('password')} label="Password" type="password" autoComplete="new-password" hint="Use 8 or more characters with a number." />
        <FormError text={f.formError} />
        <Button type="submit" className="w-full" disabled={f.busy}>Join team</Button>
        <p className="text-center text-xs text-muted-foreground">Already have an account? <Link className={linkCls} to="/signin">Sign in</Link></p>
      </form>
    </Frame>
  );
}

/** Signed in but no workspace yet: ask for the business name (and nothing else), then create the first workspace. */
export function FirstRunPage() {
  const api = useApi(); const nav = useNavigate(); const qc = useQueryClient();
  const session = useSession(); const created = useRef(false);
  const f = useAuthForm({ business: api.session.suggestedBusinessName() }, (v) => ({ business: checkName(v.business, 'your business name') }));
  if (session.data?.workspaceId && !created.current) return <Navigate to="/" replace />; // already has a workspace
  return (
    <Frame title="Name your business" sub="It is how Nimbus will introduce you. You can change it later.">
      <form noValidate className="space-y-3" onSubmit={f.submit(async (v) => {
        created.current = true;
        const w = await api.workspaces.create(v.business.trim()).catch((e) => { created.current = false; throw e; });
        await api.workspaces.switchTo(w.id);
        const s = await api.session.current();
        qc.setQueryData(['session'], s);
        void qc.invalidateQueries({ queryKey: ['workspaces'] });
        nav('/', { replace: true });
      })}>
        <Field {...f.bind('business')} label="Business name" autoComplete="organization" autoFocus />
        <FormError text={f.formError} />
        <Button type="submit" className="w-full" disabled={f.busy}>Get started</Button>
      </form>
    </Frame>
  );
}

/** Old route: the first-run path now lands straight on Nimbus, which asks what to do first. */
export function OnboardingPage() { return <Navigate to="/" replace />; }

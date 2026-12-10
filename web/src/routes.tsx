import { Suspense, lazy } from 'react';
import { Link, Navigate, Outlet, createBrowserRouter, useLocation } from 'react-router-dom';
import { AppShell, PageSkeleton } from '@/components/shell/AppShell';
import { useSession } from '@/features/auth/session';
import { EmptyState } from '@/components/shell/EmptyState';
import { Button } from '@/components/ui/button';

// Feature screens are lazy so the shell and chat load first. Each feature folder owns its route component.
const HomePage = lazy(() => import('@/features/home/HomePage'));
const AgentsPage = lazy(() => import('@/features/agents/AgentsPage'));
const AgentDetailPage = lazy(() => import('@/features/agents/AgentDetailPage'));
const AgentNewPage = lazy(() => import('@/features/agents/AgentNewPage'));
const InboxPage = lazy(() => import('@/features/inbox/InboxPage'));
const PeoplePage = lazy(() => import('@/features/people/PeoplePage'));
const CallsPage = lazy(() => import('@/features/calls/CallsPage'));
const MissionPage = lazy(() => import('@/features/missions/MissionPage'));
const CreditsPage = lazy(() => import('@/features/credits/CreditsPage'));
const IntegrationsPage = lazy(() => import('@/features/integrations/IntegrationsPage'));
const auth = <K extends string>(k: K) => lazy(() => import('@/features/auth/AuthPages').then((m) => ({ default: m[k as 'SignInPage'] })));
const SignInPage = auth('SignInPage');
const SignUpPage = auth('SignUpPage');
const ForgotPage = auth('ForgotPage');
const ResetPage = auth('ResetPage');
const InvitePage = auth('InvitePage');
const VerifyEmailPage = auth('VerifyEmailPage');
const OnboardingPage = auth('OnboardingPage');
const FirstRunPage = auth('FirstRunPage');
const DesignPage = lazy(() => import('@/features/design/DesignPage'));

function Lazy({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={<PageSkeleton />}>{children}</Suspense>;
}

function RequireAuth() {
  const { data, isLoading } = useSession();
  const loc = useLocation();
  if (isLoading) return <PageSkeleton />;
  if (!data) return <Navigate to="/signin" state={{ from: loc.pathname }} replace />;
  // Signed in but no workspace yet (first sign-in after sign-up): ask for the business name first.
  if (!data.workspaceId && loc.pathname !== '/first-run') return <Navigate to="/first-run" replace />;
  return <Outlet />;
}

function NotFound() {
  return <div className="px-4 py-16"><EmptyState title="That page does not exist" action={<Button asChild><Link to="/">Go to Nimbus</Link></Button>}>The link may be old, or typed a little differently.</EmptyState></div>;
}

export const routes = [
  // Auth screens sit outside the shell (same sky, one tile). /login stays as an old alias.
  { path: '/signin', element: <Lazy><SignInPage /></Lazy> },
  { path: '/signup', element: <Lazy><SignUpPage /></Lazy> },
  { path: '/forgot', element: <Lazy><ForgotPage /></Lazy> },
  { path: '/reset', element: <Lazy><ResetPage /></Lazy> },
  { path: '/invite/:token', element: <Lazy><InvitePage /></Lazy> },
  // The router runs under basename /app, so the links in backend emails (/app/verify-email?token=, /app/reset-password?token=,
  // /app/forgot-password, /app/accept-invite?token=) match these paths.
  { path: '/verify-email', element: <Lazy><VerifyEmailPage /></Lazy> },
  { path: '/reset-password', element: <Lazy><ResetPage /></Lazy> },
  { path: '/forgot-password', element: <Navigate to="/forgot" replace /> },
  { path: '/accept-invite', element: <Lazy><InvitePage /></Lazy> },
  { path: '/login', element: <Navigate to="/signin" replace /> },
  {
    element: <RequireAuth />,
    children: [
      { path: '/first-run', element: <Lazy><FirstRunPage /></Lazy> },
      { path: '/onboarding', element: <Lazy><OnboardingPage /></Lazy> },
      {
        element: <AppShell />,
        children: [
          { index: true, element: <HomePage /> },
          { path: 'agents', element: <AgentsPage /> },
          { path: 'agents/new', element: <AgentNewPage /> },
          { path: 'agents/:id', element: <AgentDetailPage /> },
          { path: 'missions/:id', element: <MissionPage /> },
          { path: 'inbox', element: <InboxPage /> },
          { path: 'inbox/:threadId', element: <InboxPage /> },
          { path: 'people', element: <PeoplePage /> },
          { path: 'calls', element: <CallsPage /> },
          { path: 'credits', element: <CreditsPage /> },
          { path: 'integrations', element: <IntegrationsPage /> },
          // Old URLs: Contacts became People, Settings became Integrations, Approvals no longer exists (Nimbus raises them inline).
          { path: 'contacts', element: <Navigate to="/people" replace /> },
          { path: 'settings/*', element: <Navigate to="/integrations" replace /> },
          { path: 'approvals', element: <Navigate to="/" replace /> },
          // The old /chat page is gone: Nimbus Home is the one continuous thread.
          { path: 'chat', element: <Navigate to="/" replace /> },
          { path: 'design', element: <DesignPage /> },
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
];
/** The app is served under /app/ (Vite `base`), so the router basename follows BASE_URL ('/app/' -> '/app'; '/' in tests -> none). */
export const routerBasename = () => import.meta.env.BASE_URL.replace(/\/+$/, '') || undefined;
export const createRouter = () => createBrowserRouter(routes, { basename: routerBasename() });

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

interface Props { children: ReactNode; /** Change this value to reset (for example the route path). */ resetKey?: string }
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('UI error', error, info.componentStack); }
  componentDidUpdate(prev: Props) { if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null }); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="mx-auto mt-16 max-w-md rounded-xl border bg-card p-6 text-center shadow-card">
        <h2 className="text-lg font-semibold">That page tripped over something</h2>
        <p className="mt-1 text-sm text-muted-foreground">Nothing was lost. Try again, and if it keeps happening, tell us what you were doing.</p>
        <div className="mt-4 flex justify-center gap-2">
          <Button onClick={() => this.setState({ error: null })}>Try again</Button>
          <Button variant="outline" onClick={() => window.location.assign(import.meta.env.BASE_URL)}>Go home</Button>
        </div>
      </div>
    );
  }
}

import { Link, useInRouterContext } from 'react-router-dom';
import type { CardAction as Action } from '@/api/chat-types';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { safeAppPath } from '@/lib/safe-href';
import { markFromNimbus } from '@/lib/setup-events';
import { useChatActions } from '../actions';

/** A card button: opens a same-app page (href, validated) or sends its prompt. An href that is not a known app path is never followed. */
export function CardActionButton({ action, variant = 'default', className }: { action: Action; variant?: 'default' | 'outline' | 'ghost'; className?: string }) {
  const { sendText } = useChatActions();
  const inRouter = useInRouterContext();
  const cls = cn(buttonVariants({ size: 'sm', variant }), 'rounded-xl', className);
  const path = action.href !== undefined ? safeAppPath(action.href) : null;
  if (path && inRouter) return <Link to={path} className={cls} onClick={markFromNimbus}>{action.label}</Link>;
  if (action.prompt) return <button type="button" className={cls} onClick={() => sendText(action.prompt!)}>{action.label}</button>;
  return null; // an unsafe or unusable action shows no button rather than a dead or dangerous one
}

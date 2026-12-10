import { Search } from 'lucide-react';
import type { Ref } from 'react';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';

/** Top row of tiles: [workspace avatar on phones] [page title] [search with Ctrl K] [optional page action slot]. */
export function TopTiles({ title, onSearch, actionsRef }: { title: string; onSearch: () => void; actionsRef: Ref<HTMLDivElement> }) {
  return (
    <div className="mb-3.5 flex items-center gap-2.5 max-[860px]:mb-2.5 max-[860px]:gap-2">
      <div className="min-[861px]:hidden"><WorkspaceSwitcher compact /></div>
      <div className="tile flex h-10 min-w-0 items-center rounded-[14px] px-4 max-[860px]:h-10 max-[860px]:flex-1 max-[860px]:px-3.5">
        <p aria-hidden className="truncate text-[15px] font-semibold">{title}</p>
      </div>
      <span className="flex-1 max-[860px]:hidden" />
      <button type="button" onClick={onSearch} aria-label="Search or jump to anything" aria-keyshortcuts="Control+K Meta+K"
        className="tile tile-lift flex h-10 w-80 items-center gap-2 rounded-[14px] px-3 text-left text-[13px] text-muted-foreground max-[860px]:w-10 max-[860px]:justify-center max-[860px]:px-0 max-[1100px]:min-[861px]:w-56">
        <Search aria-hidden className="size-4 shrink-0" />
        <span className="flex-1 truncate max-[860px]:hidden">Search people, agents, replies</span>
        <kbd className="font-sans text-[11px] font-semibold max-[860px]:hidden">Ctrl K</kbd>
      </button>
      <div ref={actionsRef} className="flex items-center gap-2 empty:hidden [&>button]:h-10 [&>button]:rounded-[14px] [&>a]:h-10 [&>a]:rounded-[14px]" />
    </div>
  );
}

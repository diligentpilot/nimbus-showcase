import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** First-screen code must never import the chat engine statically (it loads on first interaction). See components/chat/store-context.tsx. */
const root = join(__dirname, '..');
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const FIRST_PAINT = [
  ...walk(join(root, 'components/shell')), ...walk(join(root, 'features/home')), join(root, 'routes.tsx'), join(root, 'App.tsx'),
  join(root, 'components/chat/store-context.tsx'), join(root, 'components/chat/panel-context.tsx'), join(root, 'components/chat/chat-store.ts'),
].filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f));
const HEAVY = /from '(@assistant-ui\/|react-markdown|remark-gfm)|from '@\/components\/chat'|chat\/(runtime|Thread|AssistantPanel|HomeConversation|blocks)'|from '\.\/(runtime|Thread|blocks)'/;

describe('bundle guard', () => {
  it('first-paint modules do not statically import the chat engine', () => {
    const offenders = FIRST_PAINT.filter((f) => HEAVY.test(readFileSync(f, 'utf8')) && !/import\('/.test(readFileSync(f, 'utf8').split('\n').filter((l) => HEAVY.test(l)).join('\n')));
    expect(offenders.map((f) => f.replace(root, ''))).toEqual([]);
  });
  it('the chat engine is reached only through dynamic imports', () => {
    expect(readFileSync(join(root, 'features/home/HomePage.tsx'), 'utf8')).toMatch(/import\('@\/components\/chat\/HomeConversation'\)/);
    expect(readFileSync(join(root, 'components/shell/AppShell.tsx'), 'utf8')).toMatch(/import\('@\/components\/chat\/AssistantPanel'\)/);
  });
});

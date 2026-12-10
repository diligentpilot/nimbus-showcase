import { z } from 'zod';
import { findGroups } from './catalog.js';
import { defineTool, type ToolDef } from './registry.js';

// find_tools (unit 13): Nimbus's way to load a specialised group the request did not obviously ask for.

const find_tools = defineTool({
  name: 'find_tools', pack: 'utility', risk: 'read', needsApproval: false, minRole: 'viewer',
  description: 'Some tools are loaded only when a request calls for them, such as finding new businesses. If you need one you cannot see (including one named in your notes), call this with what you need BEFORE saying you cannot. The tools are there on your next step.',
  input: z.object({ need: z.string().trim().min(2).max(300) }),
  summarize: () => 'Load more tools',
  summarizeResult: () => 'Tools loaded',
  async execute(a) {
    return {
      loaded: findGroups(a.need).map((g) => ({ what: g.what, tools: g.tools, needs: g.needs, costs: g.costs })),
      note: 'These tools are available from your next step. If none of them, and none you already have, can do what the owner asked, say so plainly, call report_gap once and carry on with the rest.',
    };
  },
});

export const FIND_TOOLS: ToolDef[] = [find_tools];

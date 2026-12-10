// The tool catalogue (unit 13). Tools are offered on every turn unless they are listed here: a listed group is offered only when the
// request is about it, or after Nimbus asks with find_tools. Choosing is by plain word matching: cheap and predictable, but it misses
// phrasings, so only a large specialised set is worth listing (smaller ones cost less than the miss).

export interface ToolGroup {
  id: string;
  what: string;
  words: RegExp;
  /** What has to be in place before these work, in plain words. */
  needs: string;
  costs: string;
  tools: string[];
}

export const ON_DEMAND: ToolGroup[] = [
  {
    id: 'find_businesses', what: 'Find new businesses to contact, narrow the results and add them to the list.',
    words: /\b(find|found|search(ing)? for|prospects?|business(es)?|compan(y|ies)|clinics?|shops?|stores?|restaurants?|vendors?|suppliers?|near|new (leads|customers|clients)|narrow|filter|rating|reviews?|drop the|keep the|start over)\b/i,
    needs: 'nothing to connect', costs: 'uses search credits',
    tools: ['find_prospects', 'refine_prospects', 'list_prospect_candidates', 'add_prospects'],
  },
  {
    id: 'research_web', what: 'Search the web, read public pages and feeds, check a company, and collect a sourced list.',
    words: /\b(research(ing)?|search(ing)? (the )?(web|internet|online)|web ?search|on the (web|internet)|internet|online|google|look(ing)? (it |them |this |that )?up online|find out (more )?about|websites?|web ?pages?|urls?|rss|feeds?|sitemaps?|news|articles?|blogs?|check (the |a |this |that )?compan(y|ies))\b/i,
    needs: 'nothing to connect', costs: 'uses credits for each search and page read',
    tools: ['search_web', 'read_page', 'read_feed', 'extract_list', 'check_company', 'research_results'],
  },
];

const BY_TOOL = new Map(ON_DEMAND.flatMap((g) => g.tools.map((t) => [t, g.id] as const)));
/** The on-demand group of a tool, or undefined for a tool that is always offered. */
export const groupOf = (tool: string) => BY_TOOL.get(tool);

/** The groups these texts are about. */
export const groupsFor = (texts: string[]) => new Set(ON_DEMAND.filter((g) => texts.some((t) => g.words.test(t))).map((g) => g.id));

/** For find_tools: the matching groups, or every group when nothing matches (better to offer too much than to claim it cannot be done). */
export function findGroups(need: string): ToolGroup[] {
  const hit = ON_DEMAND.filter((g) => g.words.test(need));
  return hit.length ? hit : ON_DEMAND;
}

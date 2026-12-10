import { ROLE_RANK, atLeast, type Role } from '../tenancy/scope.js';

export type { Role };
export { atLeast };

/** Minimum role per action. One table so route handlers and later modules never hand-roll role comparisons. */
export const ACTION_MIN_ROLE = {
  'workspace.read': 'viewer',
  'workspace.update': 'admin',
  'members.read': 'viewer',
  'members.manage': 'admin',
  'invites.manage': 'admin',
  'apikeys.manage': 'admin',
  'audit.read': 'admin',
  'webhookkey.rotate': 'admin',
  'data.read': 'viewer',
  'data.write': 'member',
  'settings.write': 'admin',
  'workspace.pause': 'admin',
  'agents.delete': 'admin',
  'credits.read': 'admin',
} as const satisfies Record<string, Role>;

export type Action = keyof typeof ACTION_MIN_ROLE;

/** Unknown roles or actions are always denied. */
export function can(role: Role | string | null | undefined, action: Action): boolean {
  const min = ACTION_MIN_ROLE[action];
  if (!min || !role || !(role in ROLE_RANK)) return false;
  return atLeast(role as Role, min);
}

/** Only owners may grant or change admin/owner privileges; admins may manage member and viewer. */
export function canAssign(actor: Role, target: Role): boolean {
  if (actor === 'owner') return true;
  return actor === 'admin' && (target === 'member' || target === 'viewer');
}

import { isWireId } from './ids.ts';

/**
 * Who a request is for, as `authenticate` returns it from the token: the
 * internal user ID, the tenant the request runs in, the caller's roles in that
 * tenant and the token's scopes. IDs are in wire form, as tokens carry them.
 */
export interface Caller {
  userId: string;
  tenantId: string;
  /** Every role name the token lists for the tenant, whatever it looks like. The runner drops the ones the schema doesn't declare. */
  roles: readonly string[];
  scopes: readonly string[];
}

/** The GraphQL context property every surface puts the caller in. */
export const CALLER_KEY = 'caller';

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** Why `value` isn't a usable caller, or undefined if it is one. */
export function callerProblem(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return 'no caller in the GraphQL context';
  const c = value as Partial<Caller>;
  if (!isWireId(c.userId)) return 'the caller has no wire-form userId';
  if (!isWireId(c.tenantId)) return 'the caller has no wire-form tenantId';
  // Only the list itself must be there. What is in it is not a reason to refuse: an entry the schema doesn't declare is dropped.
  if (!Array.isArray(c.roles)) return 'the caller has no roles list';
  if (!isStringList(c.scopes)) return 'the caller has no scopes list';
  return undefined;
}

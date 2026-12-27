import { InvalidCallerError } from './errors.ts';
import { decodeId, isWireId } from './ids.ts';

/** A caller's own copy, ready to use: IDs as lower-case UUIDs, and only the roles that count, in schema order, each once. */
export interface CheckedCaller {
  readonly userId: string;
  readonly tenantId: string;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
}

/** What of a service decides which of a caller's roles count. */
export interface RolesThatCount {
  /** The schema's roles, in order. `chat` says whether one counts without the admin scope. */
  readonly roles: readonly { readonly name: string; readonly chat: boolean }[];
  readonly scopes: { readonly admin: string };
}

/** `value` copied, when it is a list of strings. Every entry is read once, so nothing can change between the check and the use. */
function copyOfStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const copy: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry: unknown = value[i];
    if (typeof entry !== 'string') return undefined;
    copy.push(entry);
  }
  return copy;
}

/**
 * Checks the form of a request's `caller` and takes a copy of it. Throws an
 * `InvalidCallerError` whose code names the first part that is wrong. A part
 * that throws when it is read counts as wrong.
 */
export function checkCaller(request: { readonly caller?: unknown }, { roles: declared, scopes: { admin } }: RolesThatCount): CheckedCaller {
  const part = <T>(code: string, read: () => T | undefined): T => {
    let found: T | undefined;
    try {
      found = read();
    } catch {
      found = undefined;
    }
    if (found === undefined) throw new InvalidCallerError(code);
    return found;
  };
  const caller = part('ERR_CALLER_MISSING', () => {
    const given = request.caller;
    return given !== null && typeof given === 'object' ? (given as Record<string, unknown>) : undefined;
  });
  const id = (wire: unknown) => (isWireId(wire) ? decodeId(wire) : undefined);
  const userId = part('ERR_CALLER_USER_ID', () => id(caller['userId']));
  const tenantId = part('ERR_CALLER_TENANT_ID', () => id(caller['tenantId']));
  const roles = part('ERR_CALLER_ROLES', () => copyOfStrings(caller['roles']));
  const scopes = part('ERR_CALLER_SCOPES', () => copyOfStrings(caller['scopes']));
  // The one place that decides which roles count. The admin scope only lets a listed role count; it adds none.
  const counts = declared.filter(({ name, chat }) => roles.includes(name) && (chat || scopes.includes(admin)));
  return { userId, tenantId, roles: counts.map(({ name }) => name), scopes };
}

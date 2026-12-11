import type { AdapterLoginState } from '../types.js';

/**
 * The login state of the Claude Code bridge (M1-3).
 *
 * The bridge is the only side that knows which identity Claude Code uses, so
 * the state is asked and never assumed. ACP carries it in two ways, and the
 * adapter uses both:
 *
 * - the `auth/status` request, which answers with the state and the
 *   accounts the agent acts for;
 * - the `_auth/status_update` notification, which the agent pushes when the
 *   identity changes (a sign-in in another terminal, a logout).
 *
 * The two shapes are mapped onto one state here. "Unknown" stays unknown: a
 * bridge that does not answer the request and does not push anything has not
 * said that it is logged out, and refusing a session on that basis would be
 * a guess.
 */

/** The kind of identity the harness acts with. */
export type AuthStatusKind = 'account' | 'api_key' | 'gateway' | 'external' | 'none';

/** The identity the bridge reported. */
export interface ClaudeCodeAuthStatus {
  kind: AuthStatusKind;
  label: string;
  detail?: string;
  account?: {
    email?: string;
    organization?: string;
  };
}

/** The answer of the ACP `auth/status` request. */
interface AcpAuthStatus {
  state?: string;
  accounts?: Array<{
    label?: string;
    active?: boolean;
    email?: string;
    description?: string;
  }>;
}

/**
 * Maps the answer of the `auth/status` request onto the login state.
 *
 * The agent answers with the state it knows: unknown, unauthenticated or
 * authenticated. The account that goes with an authenticated state is the one
 * that is marked active.
 */
export function loginStateFromAcpStatus(raw: unknown): AdapterLoginState {
  const status = raw as AcpAuthStatus | null | undefined;
  if (!status || typeof status !== 'object') return { state: 'unknown' };
  const state = typeof status.state === 'string' ? status.state.toLowerCase() : '';
  if (state === 'unauthenticated') return { state: 'unauthenticated' };
  if (state === 'unknown') return { state: 'unknown' };
  if (state !== 'authenticated') return { state: 'unknown' };
  const accounts = Array.isArray(status.accounts) ? status.accounts : [];
  const account = accounts.find((entry) => entry.active !== false) ?? accounts[0];
  const result: {
    state: 'authenticated';
    label?: string;
    detail?: string;
    account?: { email?: string; organization?: string };
  } = { state: 'authenticated' };
  if (account?.label) result.label = account.label;
  if (account?.description) result.detail = account.description;
  if (account?.email) result.account = { ...(result.account ?? {}), email: account.email };
  return result;
}

/**
 * Maps the `_auth/status_update` push onto the login state.
 *
 * The push names the identity directly. The kind "none" is the logged out
 * case; every other kind is an identity the harness can work with.
 */
export function loginStateFromAuthStatus(raw: unknown): AdapterLoginState {
  if (!raw || typeof raw !== 'object') return { state: 'unknown' };
  const status = (raw as { authStatus?: ClaudeCodeAuthStatus }).authStatus;
  if (!status || typeof status !== 'object') return { state: 'unknown' };
  if (status.kind === 'none') return { state: 'unauthenticated' };
  const result: {
    state: 'authenticated';
    label?: string;
    detail?: string;
    account?: { email?: string; organization?: string };
  } = { state: 'authenticated' };
  if (status.label) result.label = status.label;
  if (status.detail) result.detail = status.detail;
  if (status.account?.email || status.account?.organization) {
    result.account = {
      ...(status.account.email ? { email: status.account.email } : {}),
      ...(status.account.organization ? { organization: status.account.organization } : {}),
    };
  }
  return result;
}

/**
 * The ids of the login methods the bridge offers.
 *
 * The bridge answers with the methods a client may run to sign in, for
 * example a terminal login. The hub shows them when it asks the user to sign
 * in, so the id and the name are both kept.
 */
export function authMethodIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      ids.push(entry);
      continue;
    }
    if (entry && typeof entry === 'object') {
      const method = entry as { id?: unknown; name?: unknown };
      if (typeof method.id === 'string' && method.id !== '') ids.push(method.id);
      else if (typeof method.name === 'string' && method.name !== '') ids.push(method.name);
    }
  }
  return ids;
}

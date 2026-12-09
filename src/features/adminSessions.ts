// Per-repeater admin auth state, plus a pending-request map keyed by the u32
// tag the firmware echoes in RESP_SENT after we issue a mesh-side request
// (login, ACL list, neighbours, owner info). PUSH_BINARY_RESPONSE /
// PUSH_LOGIN_SUCCESS / PUSH_LOGIN_FAIL frames carry the same tag back to us;
// we use it to wake the original caller's awaiter.

import type { AclRole } from '../protocol/repeater';

export type AdminMode = 'local' | 'remote';
/** The ACL role a repeater / sensor login was granted: the low 2 bits of the
 *  login reply's ACL permissions byte (firmware helpers/ClientACL.h
 *  PERM_ACL_GUEST / READ_ONLY / READ_WRITE / ADMIN). Firmware ≥ 1.19 grants
 *  `'readOnly'` to an `ro.password` login. Same values as `AclRole`. */
export type AdminRole = AclRole;

export interface AdminSessionState {
  contactKey: string;
  publicKeyHex: string;
  mode: AdminMode;
  /** The role the login was granted (`LoginSuccess.role`). */
  role: AdminRole;
  permissionsBits: number;
  aclPermissionsBits: number | null;
  firmwareVerLevel: number | null;
  loggedInAt: number;
}

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** Which push a tag awaiter waits for. The companion reuses u32 tags across
 *  opcodes (PUSH_BINARY_RESPONSE and PUSH_TRACE_DATA), and a trace tag is
 *  caller-chosen, so awaiters are keyed by kind: a binary response can never
 *  resolve a trace awaiter, or the reverse. */
export type TagKind = 'binary' | 'trace';

export class AdminSessionStore {
  private readonly sessions = new Map<string, AdminSessionState>();
  // Pending awaiters keyed by `tagHex` (4-byte u32 LE in lowercase hex). Login
  // responses don't carry the tag directly — they carry the pubkey prefix —
  // so we also key login waits by `login:<pubKeyPrefixHex>`.
  private readonly pending = new Map<string, Pending<unknown>>();

  getSession(contactKey: string): AdminSessionState | null {
    return this.sessions.get(contactKey) ?? null;
  }

  listSessions(): AdminSessionState[] {
    return [...this.sessions.values()];
  }

  setSession(state: AdminSessionState): void {
    this.sessions.set(state.contactKey, state);
  }

  clearSession(contactKey: string): void {
    this.sessions.delete(contactKey);
  }

  /** Park an awaiter for a future PUSH_BINARY_RESPONSE / login push. The
   *  resolver gets the parsed payload when the matching tag arrives. */
  awaitTag<T>(tagHex: string, timeoutMs = DEFAULT_TIMEOUT_MS, kind: TagKind = 'binary'): Promise<T> {
    return this.awaitKey<T>(tagKey(tagHex, kind), timeoutMs);
  }

  awaitLogin<T>(pubKeyPrefixHex: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    return this.awaitKey<T>(`login:${pubKeyPrefixHex.toLowerCase()}`, timeoutMs);
  }

  /** Like awaitLogin, plus a `reject` bound to THIS awaiter: it is a no-op
   *  once the awaiter has settled or been superseded by a newer login to the
   *  same node, so a late failure of one login can't fail the next. */
  awaitLoginHandle<T>(
    pubKeyPrefixHex: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): { promise: Promise<T>; reject: (err: Error) => boolean } {
    const key = `login:${pubKeyPrefixHex.toLowerCase()}`;
    const promise = this.awaitKey<T>(key, timeoutMs);
    const mine = this.pending.get(key);
    return {
      promise,
      reject: (err) => {
        if (!mine || this.pending.get(key) !== mine) return false;
        return this.rejectKey(key, err);
      },
    };
  }

  private awaitKey<T>(key: string, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const existing = this.pending.get(key);
      if (existing) {
        clearTimeout(existing.timer);
        existing.reject(new Error(`superseded by newer request (${key})`));
      }
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`admin request ${key} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(key, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
    });
  }

  resolveTag(tagHex: string, value: unknown, kind: TagKind = 'binary'): boolean {
    return this.resolveKey(tagKey(tagHex, kind), value);
  }

  resolveLogin(pubKeyPrefixHex: string, value: unknown): boolean {
    return this.resolveKey(`login:${pubKeyPrefixHex.toLowerCase()}`, value);
  }

  /** Reject and drop a pending tag awaiter, so a late reply carrying the tag
   *  finds nothing to wake. Returns false when no awaiter holds the tag. */
  rejectTag(tagHex: string, err: Error, kind: TagKind = 'binary'): boolean {
    return this.rejectKey(tagKey(tagHex, kind), err);
  }

  rejectLogin(pubKeyPrefixHex: string, err: Error): boolean {
    return this.rejectKey(`login:${pubKeyPrefixHex.toLowerCase()}`, err);
  }

  private rejectKey(key: string, err: Error): boolean {
    const entry = this.pending.get(key);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    entry.reject(err);
    return true;
  }

  private resolveKey(key: string, value: unknown): boolean {
    const entry = this.pending.get(key);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(key);
    entry.resolve(value);
    return true;
  }

  /** Drop everything — used on transport disconnect so awaiters don't hang. */
  reset(reason: string): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    this.sessions.clear();
  }
}

function tagKey(tagHex: string, kind: TagKind): string {
  return kind === 'binary' ? `tag:${tagHex.toLowerCase()}` : `tag:${kind}:${tagHex.toLowerCase()}`;
}

// Active per-tab unlocked key holder for the web client's lock screen.
// The random 256-bit data encryption key (DEK) is kept in module memory and mirrored into this
// tab's sessionStorage while unlocked so same-tab refreshes (F5) stay unlocked, while closing the
// tab, opening a new tab, locking manually, or timing out clears it immediately.

import {
  decodeKeyBase64Url,
  encodeKeyBase64Url,
  equalBytes,
  isLockedEnvelope,
  openJsonValue,
  sealJsonValue,
  type LockCryptoBackend,
  type LockedEnvelope,
} from './lock-crypto'

export const WEB_LOCK_HEADER_KEY = 'webLock'
export const SESSION_DEK_KEY = 'kettu.webLock.sessionKey'

export interface LockSessionSnapshot {
  readonly state: 'disabled' | 'unlocked' | 'locked'
  readonly key: Uint8Array | null
  readonly generation: number
}

let activeKey: Uint8Array | null = null
let sessionState: 'disabled' | 'unlocked' | 'locked' = 'disabled'
let vaultGeneration = 0

function defaultSessionStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null
  } catch {
    return null
  }
}

export function getActiveLockKey(): Uint8Array | null {
  return activeKey
}

export function setActiveLockKey(
  key: Uint8Array | null,
  session: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = defaultSessionStorage(),
): void {
  if (key !== null) {
    if (sessionState === 'disabled' || (activeKey !== null && !equalBytes(activeKey, key))) {
      vaultGeneration++
    }
    activeKey?.fill(0)
    activeKey = key.slice()
    sessionState = 'unlocked'
  } else {
    if (sessionState !== 'disabled') {
      vaultGeneration++
    }
    activeKey?.fill(0)
    activeKey = null
    sessionState = 'disabled'
  }
  try {
    if (!session) return
    if (activeKey) {
      session.setItem(SESSION_DEK_KEY, encodeKeyBase64Url(activeKey))
    } else {
      session.removeItem(SESSION_DEK_KEY)
    }
  } catch {
    // Private browsing or blocked storage keeps the key in memory alone.
  }
}

/** Drops the in-memory DEK while keeping the vault locked (vaultGeneration unchanged). */
export function lockActiveSession(
  session: Pick<Storage, 'removeItem'> | null = defaultSessionStorage(),
): void {
  activeKey?.fill(0)
  activeKey = null
  sessionState = 'locked'
  try {
    session?.removeItem(SESSION_DEK_KEY)
  } catch {
    // Ignore restricted storage errors.
  }
}

export function captureLockSession(): LockSessionSnapshot {
  return {
    state: sessionState,
    key: activeKey ? activeKey.slice() : null,
    generation: vaultGeneration,
  }
}

export function getLockVaultGeneration(): number {
  return vaultGeneration
}

export function readSessionLockKey(
  session: Pick<Storage, 'getItem'> | null = defaultSessionStorage(),
): Uint8Array | null {
  try {
    const raw = session?.getItem(SESSION_DEK_KEY)
    return raw ? decodeKeyBase64Url(raw) : null
  } catch {
    return null
  }
}

/**
 * Encrypts `value` into a `LockedEnvelope` when unlocked, returns `value` untouched when disabled,
 * and throws when locked so protected records are never written as plaintext while locked.
 */
export async function sealIfLocked<T>(
  value: T,
  backend?: LockCryptoBackend,
): Promise<T | LockedEnvelope> {
  if (sessionState === 'locked') {
    throw new Error('Browser lock is locked; unlock before saving protected records.')
  }
  if (!activeKey) return value
  const key = activeKey.slice()
  try {
    return await sealJsonValue(key, value, backend)
  } finally {
    key.fill(0)
  }
}

/**
 * Transparently decrypts a `LockedEnvelope` using the active unlocked key.
 * Fails closed (`undefined`) if an encrypted record is read while no active key is unlocked or
 * authentication fails.
 */
export async function openIfLocked(value: unknown, backend?: LockCryptoBackend): Promise<unknown> {
  if (!isLockedEnvelope(value)) return value
  if (!activeKey) return undefined
  try {
    return await openJsonValue(activeKey, value, backend)
  } catch {
    return undefined
  }
}

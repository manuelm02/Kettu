// What the web client keeps in IndexedDB: its device key and paired host metadata, plus the
// hosted build's sign-in and per-account host lists. Non-extractable X25519 CryptoKeys are stored
// directly when IndexedDB round-trips them, or sealed under a non-extractable AES-256-GCM
// CryptoKey when it cannot (WebKit bugs #312279 / #328001).

import { randomId } from '@shared/random-id'
import { generateKeyPair, type KeyPair } from '@shared/remote/noise'
import {
  currentPrimitives,
  webCryptoPrimitives,
  type RawPrivateKey,
  type WebCryptoKey,
} from '@shared/remote/primitives'
import { equalBytes, isLockedEnvelope, sealJsonValue, type LockedEnvelope } from './lock-crypto'
import {
  WEB_LOCK_HEADER_KEY,
  captureLockSession,
  getLockVaultGeneration,
  openIfLocked,
} from './lock-session'

export interface PairedHost {
  /** The host's X25519 public key, which every handshake is encrypted to. */
  hostKey: Uint8Array
  /** The host's name and this browser's name there, as the last welcome said. */
  name: string
  deviceName: string
}

export interface WebDevice {
  key: KeyPair
  host: PairedHost | null
}

/** X25519 private key sealed under a non-extractable AES-256-GCM CryptoKey. */
export interface WrappedDeviceKey {
  __kettuWrappedX25519: 1
  wrappingKey: WebCryptoKey
  iv: Uint8Array
  ciphertext: Uint8Array
  publicKey: Uint8Array
}

export type StoredDeviceKey = KeyPair | WrappedDeviceKey

/** Stored representation of `WebDevice` where `host` may be sealed under the browser lock key. */
export interface StoredWebDevice {
  key: StoredDeviceKey
  host: PairedHost | LockedEnvelope | null
}

/** Snapshot of all lock-protected records in IndexedDB for atomic migration. */
export interface ProtectedStorageSnapshot {
  device: StoredWebDevice | null
  account: unknown
  hosts: Array<{ key: string; value: unknown }>
}

/** Atomic write batch across device and hosted object stores. */
export interface ProtectedStorageBatch {
  device?: StoredWebDevice
  hostedPuts?: Array<{ key: string; value: unknown }>
  hostedDeletes?: string[]
}

const DATABASE = 'kettu'
const STORE = 'device'
/** The hosted build's: its sign-in, and the hosts of each account. */
export const HOSTED_STORE = 'hosted'
const STORES = [STORE, HOSTED_STORE]
const RECORD = 'this'
const X25519_PROBE_PREFIX = '__x25519_probe_'
const WRAP_IV_BYTES = 12
const WRAP_KEY_BYTES = 32
const WRAP_AAD = new TextEncoder().encode('kettu-web-device-x25519-v1')

let x25519PersistProbe: Promise<boolean> | null = null
let clearEpoch = 0
let wrappedByPrivateKey = new WeakMap<WebCryptoKey, WrappedDeviceKey>()
let directPersistedKeys = new WeakSet<WebCryptoKey>()

const asBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => bytes as Uint8Array<ArrayBuffer>

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 2)
    request.onupgradeneeded = () => {
      for (const name of STORES) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function run<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
  name = STORE,
): Promise<T> {
  const db = await database()
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(name, mode)
      let request: IDBRequest<T>
      try {
        request = work(transaction.objectStore(name))
      } catch (error) {
        transaction.abort()
        reject(error)
        return
      }
      const fail = (): void => {
        reject(request.error ?? transaction.error ?? new Error('IndexedDB transaction failed'))
      }
      request.onerror = fail
      transaction.oncomplete = () => resolve(request.result)
      transaction.onerror = fail
      transaction.onabort = fail
    })
  } finally {
    db.close()
  }
}

function isPairedHost(value: unknown): value is PairedHost {
  const paired = value as Partial<PairedHost> | null | undefined
  return (
    paired?.hostKey instanceof Uint8Array &&
    typeof paired.name === 'string' &&
    typeof paired.deviceName === 'string'
  )
}

function isWebCryptoKey(value: unknown): value is WebCryptoKey {
  return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey
}

function isWebCryptoX25519PrivateKey(value: unknown): value is WebCryptoKey {
  return (
    isWebCryptoKey(value) &&
    value.type === 'private' &&
    value.algorithm.name === 'X25519' &&
    Array.isArray(value.usages) &&
    value.usages.includes('deriveBits')
  )
}

function isRawPrivateKey(value: unknown): value is RawPrivateKey {
  if (typeof value !== 'object' || value === null) return false
  const raw = (value as Partial<RawPrivateKey>).x25519
  return raw instanceof Uint8Array && raw.length === WRAP_KEY_BYTES
}

function isValidStoredKeyPair(value: unknown): value is KeyPair {
  if (typeof value !== 'object' || value === null) return false
  const pair = value as Partial<KeyPair>
  if (!(pair.publicKey instanceof Uint8Array) || pair.publicKey.length !== WRAP_KEY_BYTES) {
    return false
  }
  return isWebCryptoX25519PrivateKey(pair.privateKey) || isRawPrivateKey(pair.privateKey)
}

function isValidKeyPair(value: unknown): value is KeyPair {
  return isValidStoredKeyPair(value) && currentPrimitives().isPrivateKey(value.privateKey)
}

export function isWrappedDeviceKey(value: unknown): value is WrappedDeviceKey {
  if (typeof value !== 'object' || value === null) return false
  const wrapped = value as Partial<WrappedDeviceKey>
  const alg = isWebCryptoKey(wrapped.wrappingKey)
    ? (wrapped.wrappingKey.algorithm as { name?: unknown; length?: unknown })
    : null
  return (
    wrapped.__kettuWrappedX25519 === 1 &&
    isWebCryptoKey(wrapped.wrappingKey) &&
    wrapped.wrappingKey.type === 'secret' &&
    alg?.name === 'AES-GCM' &&
    alg.length === 256 &&
    Array.isArray(wrapped.wrappingKey.usages) &&
    wrapped.wrappingKey.usages.includes('decrypt') &&
    !wrapped.wrappingKey.extractable &&
    wrapped.iv instanceof Uint8Array &&
    wrapped.iv.length === WRAP_IV_BYTES &&
    wrapped.ciphertext instanceof Uint8Array &&
    wrapped.ciphertext.length === WRAP_KEY_BYTES + 16 &&
    wrapped.publicKey instanceof Uint8Array &&
    wrapped.publicKey.length === WRAP_KEY_BYTES
  )
}

function hasValidStoredKey(value: unknown): value is { key: StoredDeviceKey; host?: unknown } {
  if (typeof value !== 'object' || value === null) return false
  const { key } = value as Record<string, unknown>
  return isValidStoredKeyPair(key) || isWrappedDeviceKey(key)
}

function usesWebCrypto(): boolean {
  return Boolean(globalThis.crypto?.subtle) && currentPrimitives() === webCryptoPrimitives
}

function isDataCloneError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'DataCloneError'
}

// Each probe uses a unique key so concurrent tabs never delete each other's record.
// Only deterministic X25519 incompatibility returns false; transient IDB errors reject so callers retry.
async function probeX25519CryptoKeyPersistence(): Promise<boolean> {
  const startClearEpoch = clearEpoch
  const probeKey = `${X25519_PROBE_PREFIX}${randomId()}`
  const probe = await webCryptoPrimitives.generateKeyPair(false)
  let wroteProbe = false
  try {
    try {
      await run('readwrite', (store) => store.put(probe, probeKey))
      wroteProbe = true
    } catch (error) {
      if (isDataCloneError(error)) return false
      throw error
    }
    if (clearEpoch !== startClearEpoch) {
      throw new Error('IndexedDB was cleared during X25519 probe.')
    }
    let readBack: Partial<KeyPair> | undefined
    try {
      readBack = (await run('readonly', (store) => store.get(probeKey))) as
        Partial<KeyPair> | undefined
    } catch (error) {
      if (isDataCloneError(error)) return false
      throw error
    }
    if (clearEpoch !== startClearEpoch) {
      throw new Error('IndexedDB was cleared during X25519 probe.')
    }
    if (
      !readBack ||
      !isWebCryptoX25519PrivateKey(readBack.privateKey) ||
      readBack.privateKey.extractable ||
      !(readBack.publicKey instanceof Uint8Array) ||
      !equalBytes(readBack.publicKey, probe.publicKey)
    ) {
      return false
    }
    try {
      const shared = await webCryptoPrimitives.dh(readBack.privateKey, probe.publicKey)
      return shared.length === WRAP_KEY_BYTES
    } catch {
      return false
    }
  } finally {
    if (wroteProbe && clearEpoch === startClearEpoch) {
      await run('readwrite', (store) => store.delete(probeKey)).catch(() => {})
    }
  }
}

async function canPersistX25519CryptoKey(): Promise<boolean> {
  if (!usesWebCrypto()) return true
  if (!x25519PersistProbe) {
    const pending = probeX25519CryptoKeyPersistence()
    x25519PersistProbe = pending
    void pending.catch(() => {
      if (x25519PersistProbe === pending) x25519PersistProbe = null
    })
  }
  return x25519PersistProbe
}

async function wrapRawX25519Key(raw: Uint8Array, publicKey: Uint8Array): Promise<WrappedDeviceKey> {
  const wrappingKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ])
  const iv = crypto.getRandomValues(new Uint8Array(WRAP_IV_BYTES))
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(WRAP_AAD) },
      wrappingKey,
      asBuffer(raw),
    ),
  )
  return {
    __kettuWrappedX25519: 1,
    wrappingKey,
    iv,
    ciphertext,
    publicKey: publicKey.slice(),
  }
}

async function unwrapDeviceKey(wrapped: WrappedDeviceKey): Promise<KeyPair | null> {
  if (!usesWebCrypto()) return null
  let raw: Uint8Array | null = null
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBuffer(wrapped.iv), additionalData: asBuffer(WRAP_AAD) },
      wrapped.wrappingKey,
      asBuffer(wrapped.ciphertext),
    )
    raw = new Uint8Array(decrypted)
    if (raw.length !== WRAP_KEY_BYTES) return null
    const pair = await webCryptoPrimitives.importKeyPair(raw, false)
    if (!equalBytes(pair.publicKey, wrapped.publicKey)) return null
    if (isWebCryptoKey(pair.privateKey)) {
      wrappedByPrivateKey.set(pair.privateKey, wrapped)
    }
    return pair
  } catch {
    return null
  } finally {
    raw?.fill(0)
  }
}

async function resolveStoredKey(key: KeyPair): Promise<StoredDeviceKey> {
  if (!isValidKeyPair(key)) throw new Error('Invalid X25519 device key pair')
  if (!isWebCryptoKey(key.privateKey)) return key
  const cached = wrappedByPrivateKey.get(key.privateKey)
  if (cached) return cached
  if (directPersistedKeys.has(key.privateKey)) return key
  if (await canPersistX25519CryptoKey()) {
    directPersistedKeys.add(key.privateKey)
    return key
  }
  throw new Error('Non-extractable X25519 device key must be created with generateDeviceKey()')
}

/** Generates a persistable device X25519 key pair, falling back to AES-GCM wrapping when needed. */
export async function generateDeviceKey(): Promise<KeyPair> {
  if (!usesWebCrypto() || (await canPersistX25519CryptoKey())) {
    const pair = await generateKeyPair()
    if (isWebCryptoX25519PrivateKey(pair.privateKey)) {
      directPersistedKeys.add(pair.privateKey)
    }
    return pair
  }
  const raw = crypto.getRandomValues(new Uint8Array(WRAP_KEY_BYTES))
  try {
    const pair = await webCryptoPrimitives.importKeyPair(raw, false)
    const wrapped = await wrapRawX25519Key(raw, pair.publicKey)
    if (isWebCryptoKey(pair.privateKey)) {
      wrappedByPrivateKey.set(pair.privateKey, wrapped)
    }
    return pair
  } finally {
    raw.fill(0)
  }
}

/** Clears memoized persistence probe and key caches, for tests simulating reloads. */
export function resetDeviceKeyCache(): void {
  x25519PersistProbe = null
  wrappedByPrivateKey = new WeakMap()
  directPersistedKeys = new WeakSet()
}

/** The device as this browser keeps it, or null before it ever paired or once it was cleared. */
export async function loadDevice(): Promise<WebDevice | null> {
  const value = await run('readonly', (store) => store.get(RECORD))
  if (!hasValidStoredKey(value)) return null
  if (!isWrappedDeviceKey(value.key) && !currentPrimitives().isPrivateKey(value.key.privateKey)) {
    return null
  }
  let host: PairedHost | null
  if (value.host === null) {
    host = null
  } else if (isLockedEnvelope(value.host)) {
    const opened = await openIfLocked(value.host)
    if (!isPairedHost(opened)) return null
    host = opened
  } else if (isPairedHost(value.host)) {
    host = value.host
  } else {
    return null
  }
  if (isWrappedDeviceKey(value.key)) {
    const key = await unwrapDeviceKey(value.key)
    return key ? { key, host } : null
  }
  if (isWebCryptoX25519PrivateKey(value.key.privateKey)) {
    directPersistedKeys.add(value.key.privateKey)
  }
  return { key: value.key, host }
}

async function writeDeviceWithLockCheck(
  stored: StoredWebDevice,
  expectedGeneration: number,
): Promise<void> {
  const db = await database()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE, HOSTED_STORE], 'readwrite')
      const deviceStore = tx.objectStore(STORE)
      const hostedStore = tx.objectStore(HOSTED_STORE)
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
      if (getLockVaultGeneration() !== expectedGeneration) {
        reject(new Error('Browser lock state changed while saving device.'))
        return
      }
      if (stored.host === null || isLockedEnvelope(stored.host)) {
        deviceStore.put(stored, RECORD)
      } else {
        const countReq = hostedStore.count(WEB_LOCK_HEADER_KEY)
        countReq.onerror = () =>
          reject(countReq.error ?? tx.error ?? new Error('IndexedDB transaction failed'))
        countReq.onsuccess = () => {
          if (getLockVaultGeneration() !== expectedGeneration) {
            reject(new Error('Browser lock state changed while saving device.'))
            return
          }
          if (countReq.result > 0) {
            reject(
              new Error('Browser lock is enabled in IndexedDB; refusing plaintext host write.'),
            )
            return
          }
          deviceStore.put(stored, RECORD)
        }
      }
      tx.oncomplete = () => resolve()
    })
  } finally {
    db.close()
  }
}

export async function saveDevice(device: WebDevice): Promise<void> {
  // Capture and seal synchronously before resolving the key; never retry across vault generation changes.
  const snapshot = captureLockSession()
  try {
    if (device.host !== null && snapshot.state === 'locked') {
      throw new Error('Browser lock is locked; unlock before saving device host.')
    }
    const sealedHost =
      device.host === null
        ? null
        : snapshot.key
          ? await sealJsonValue(snapshot.key, device.host)
          : device.host
    let storedKey: StoredDeviceKey
    try {
      storedKey = await resolveStoredKey(device.key)
    } catch (error) {
      if (getLockVaultGeneration() !== snapshot.generation) {
        throw new Error('Browser lock state changed while saving device.', { cause: error })
      }
      throw error
    }
    if (getLockVaultGeneration() !== snapshot.generation) {
      throw new Error('Browser lock state changed while saving device.')
    }
    await writeDeviceWithLockCheck({ key: storedKey, host: sealedHost }, snapshot.generation)
  } finally {
    snapshot.key?.fill(0)
  }
}

/**
 * Reads all lock-protected IndexedDB records (`device.host`, `hosted.account`, `hosted.hosts:*`)
 * in a single readonly transaction so encryption/decryption can run outside the IDB transaction.
 */
export async function readProtectedSnapshot(): Promise<ProtectedStorageSnapshot> {
  const db = await database()
  try {
    return await new Promise<ProtectedStorageSnapshot>((resolve, reject) => {
      const tx = db.transaction([STORE, HOSTED_STORE], 'readonly')
      const deviceStore = tx.objectStore(STORE)
      const hostedStore = tx.objectStore(HOSTED_STORE)
      let rawDevice: unknown
      let account: unknown
      const hosts: Array<{ key: string; value: unknown }> = []

      const devReq = deviceStore.get(RECORD)
      devReq.onsuccess = () => {
        rawDevice = devReq.result
      }

      const cursorReq = hostedStore.openCursor()
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor) return
        const key = String(cursor.key)
        if (key === 'account') {
          account = cursor.value
        } else if (key.startsWith('hosts:')) {
          hosts.push({ key, value: cursor.value })
        }
        cursor.continue()
      }

      tx.oncomplete = () => {
        if (rawDevice === undefined) {
          resolve({ device: null, account, hosts })
          return
        }
        if (
          hasValidStoredKey(rawDevice) &&
          (rawDevice.host === null ||
            isLockedEnvelope(rawDevice.host) ||
            isPairedHost(rawDevice.host))
        ) {
          resolve({
            device: { key: rawDevice.key, host: rawDevice.host },
            account,
            hosts,
          })
          return
        }
        if (
          typeof rawDevice === 'object' &&
          rawDevice !== null &&
          (rawDevice as { host?: unknown }).host === null
        ) {
          resolve({ device: null, account, hosts })
          return
        }
        reject(new Error('Corrupted device record in IndexedDB blocks lock migration.'))
      }
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Atomically writes persisted protected records and lock metadata in one readwrite transaction. */
export async function applyProtectedSnapshot(batch: ProtectedStorageBatch): Promise<void> {
  const db = await database()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE, HOSTED_STORE], 'readwrite')
      const deviceStore = tx.objectStore(STORE)
      const hostedStore = tx.objectStore(HOSTED_STORE)
      if (batch.device) {
        deviceStore.put(batch.device, RECORD)
      }
      for (const entry of batch.hostedPuts ?? []) {
        hostedStore.put(entry.value, entry.key)
      }
      for (const key of batch.hostedDeletes ?? []) {
        hostedStore.delete(key)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** Deletes everything the web client keeps in this browser's IndexedDB. */
export function clearAll(): Promise<void> {
  clearEpoch++
  x25519PersistProbe = null
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    // Another tab holds the database open; it closes it after each use, so the delete goes on.
    request.onblocked = () => {}
  })
}

/**
 * Asks the browser not to clear this site's storage on its own, as Safari does for a site not
 * opened in seven days; a browser may say no, and the client then just pairs again.
 */
export async function keepStorage(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false
  } catch {
    return false
  }
}

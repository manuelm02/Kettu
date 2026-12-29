import { afterEach, describe, expect, it, vi } from 'vitest'
import { Handshake, generateKeyPair, type KeyPair } from '@shared/remote/noise'
import { noblePrimitives } from '@shared/remote/noble-primitives'
import { setPrimitives, webCryptoPrimitives } from '@shared/remote/primitives'
import { isLockedEnvelope } from './lock-crypto'
import { setActiveLockKey } from './lock-session'
import {
  WEB_LOCK_HEADER_KEY,
  WEB_LOCK_META_KEY,
  WebLockManager,
  type WebLockAttemptMeta,
  type WebLockEnv,
  type WebLockHeader,
} from './lock'
import {
  HOSTED_STORE,
  applyProtectedSnapshot,
  clearAll,
  generateDeviceKey,
  isWrappedDeviceKey,
  loadDevice,
  readProtectedSnapshot,
  resetDeviceKeyCache,
  run,
  saveDevice,
  type PairedHost,
  type StoredWebDevice,
  type WrappedDeviceKey,
} from './storage'

type X25519BugMode = 'ok' | 'null-record' | 'null-key' | 'sync-clone-error' | 'async-clone-error'

function isX25519CryptoKey(value: unknown): boolean {
  return (
    typeof CryptoKey !== 'undefined' &&
    value instanceof CryptoKey &&
    value.algorithm.name === 'X25519'
  )
}

function containsX25519CryptoKey(value: unknown, seen = new Set<unknown>()): boolean {
  if (isX25519CryptoKey(value)) return true
  if (typeof value !== 'object' || value === null) return false
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return false
  if (typeof CryptoKey !== 'undefined' && value instanceof CryptoKey) return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some((item) => containsX25519CryptoKey(item, seen))
  return Object.values(value).some((item) => containsX25519CryptoKey(item, seen))
}

function stripX25519CryptoKeys(value: unknown): unknown {
  if (isX25519CryptoKey(value)) return null
  if (typeof value !== 'object' || value === null) return value
  if (value instanceof Uint8Array) return value.slice()
  if (typeof CryptoKey !== 'undefined' && value instanceof CryptoKey) return value
  if (Array.isArray(value)) return value.map((item) => stripX25519CryptoKeys(item))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = stripX25519CryptoKeys(v)
  return out
}

interface FakeRequest<T = unknown> {
  result: T
  error: Error | null
  onsuccess: ((ev: Event) => void) | null
  onerror: ((ev: Event) => void) | null
}

function makeRequest<T = unknown>(): FakeRequest<T> {
  return { result: undefined as T, error: null, onsuccess: null, onerror: null }
}

function createFakeIndexedDB(mode: X25519BugMode = 'ok') {
  const databases = new Map<string, Map<string, Map<string, unknown>>>()
  const versions = new Map<string, number>()
  let remainingFailures = 0
  let onPut: ((storeName: string, key: string) => Promise<void> | void) | null = null

  function getStores(name: string): Map<string, Map<string, unknown>> {
    let stores = databases.get(name)
    if (!stores) {
      stores = new Map()
      databases.set(name, stores)
    }
    return stores
  }

  function makeTransaction(stores: Map<string, Map<string, unknown>>, storeNames: string[]) {
    let pending = 0
    let scheduled = false
    let failed = false

    const fail = (req: FakeRequest<unknown>, err: Error): void => {
      req.error = err
      // Match IndexedDB bubbling: transaction.error can still be null during onerror before onabort.
      tx.error = null
      failed = true
      req.onerror?.({} as Event)
      tx.onerror?.({} as Event)
      tx.error = err
      tx.onabort?.({} as Event)
    }

    const tx = {
      oncomplete: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onabort: null as ((ev: Event) => void) | null,
      error: null as Error | null,
      abort() {
        failed = true
        tx.error = new DOMException('Transaction aborted', 'AbortError')
        tx.onabort?.({} as Event)
      },
      objectStore(storeName: string) {
        if (!storeNames.includes(storeName)) {
          throw new Error(`Object store not in transaction: ${storeName}`)
        }
        const map = stores.get(storeName)
        if (!map) throw new Error(`Missing object store: ${storeName}`)
        return {
          get(key: string) {
            const req = makeRequest<unknown>()
            enqueue(() => {
              if (remainingFailures > 0) {
                remainingFailures -= 1
                fail(req, new DOMException('Transient read error', 'UnknownError'))
                return
              }
              const raw = map.get(key)
              if (raw === undefined) {
                req.result = undefined
              } else if (mode === 'null-record' && containsX25519CryptoKey(raw)) {
                req.result = null
              } else if (mode === 'null-key' && containsX25519CryptoKey(raw)) {
                req.result = stripX25519CryptoKeys(raw)
              } else {
                req.result = structuredClone(raw)
              }
              req.onsuccess?.({} as Event)
            })
            return req
          },
          count(key?: string) {
            const req = makeRequest<number>()
            enqueue(() => {
              req.result = key === undefined ? map.size : map.has(key) ? 1 : 0
              req.onsuccess?.({} as Event)
            })
            return req
          },
          put(value: unknown, key: string) {
            if (mode === 'sync-clone-error' && containsX25519CryptoKey(value)) {
              throw new DOMException('Failed to clone X25519 CryptoKey', 'DataCloneError')
            }
            const req = makeRequest<string>()
            enqueue(async () => {
              if (onPut) await onPut(storeName, key)
              if (remainingFailures > 0) {
                remainingFailures -= 1
                fail(req, new DOMException('Transient write error', 'UnknownError'))
                return
              }
              if (mode === 'async-clone-error' && containsX25519CryptoKey(value)) {
                fail(req, new DOMException('Failed to clone X25519 CryptoKey', 'DataCloneError'))
                return
              }
              map.set(key, structuredClone(value))
              req.result = key
              req.onsuccess?.({} as Event)
            })
            return req
          },
          delete(key: string) {
            const req = makeRequest<undefined>()
            enqueue(() => {
              map.delete(key)
              req.result = undefined
              req.onsuccess?.({} as Event)
            })
            return req
          },
          openCursor() {
            const req = makeRequest<unknown>()
            const entries = [...map.entries()]
            let index = 0
            const step = (): void => {
              if (index >= entries.length) {
                req.result = null
                req.onsuccess?.({} as Event)
                return
              }
              const [key, raw] = entries[index++]!
              const cursor = {
                key,
                value:
                  mode === 'null-record' && containsX25519CryptoKey(raw)
                    ? null
                    : mode === 'null-key' && containsX25519CryptoKey(raw)
                      ? stripX25519CryptoKeys(raw)
                      : structuredClone(raw),
                continue() {
                  enqueue(step)
                },
              }
              req.result = cursor
              req.onsuccess?.({} as Event)
            }
            enqueue(step)
            return req
          },
        }
      },
    }

    function maybeComplete(): void {
      if (scheduled || pending > 0 || failed) return
      scheduled = true
      queueMicrotask(() => {
        if (pending > 0 || failed) {
          scheduled = false
          return
        }
        tx.oncomplete?.({} as Event)
      })
    }

    function enqueue(work: () => Promise<void> | void): void {
      pending += 1
      queueMicrotask(() => {
        void Promise.resolve()
          .then(() => {
            if (!failed) return work()
            return undefined
          })
          .finally(() => {
            pending -= 1
            maybeComplete()
          })
      })
    }

    maybeComplete()
    return tx
  }

  const factory = {
    open(name: string, version = 1) {
      const req = makeRequest<unknown>()
      queueMicrotask(() => {
        const previousVersion = versions.get(name) ?? 0
        const stores = getStores(name)
        const db = {
          objectStoreNames: {
            contains: (storeName: string) => stores.has(storeName),
          },
          createObjectStore(storeName: string) {
            if (!stores.has(storeName)) stores.set(storeName, new Map())
          },
          transaction(names: string | string[]) {
            const list = Array.isArray(names) ? names : [names]
            return makeTransaction(stores, list)
          },
          close() {},
        }
        req.result = db
        if (version > previousVersion) {
          versions.set(name, version)
          ;(
            req as FakeRequest<unknown> & { onupgradeneeded?: ((ev: Event) => void) | null }
          ).onupgradeneeded?.({} as Event)
        }
        req.onsuccess?.({} as Event)
      })
      return req
    },
    deleteDatabase(name: string) {
      const req = makeRequest<undefined>()
      queueMicrotask(() => {
        databases.delete(name)
        versions.delete(name)
        req.onsuccess?.({} as Event)
      })
      return req
    },
  }

  return {
    factory,
    failNext(count: number) {
      remainingFailures = count
    },
    setOnPut(hook: ((storeName: string, key: string) => Promise<void> | void) | null) {
      onPut = hook
    },
    keys(storeName: string, dbName = 'kettu'): string[] {
      return [...(databases.get(dbName)?.get(storeName)?.keys() ?? [])]
    },
    rawGet(storeName: string, key: string, dbName = 'kettu'): unknown {
      return databases.get(dbName)?.get(storeName)?.get(key)
    },
    rawPut(storeName: string, key: string, value: unknown, dbName = 'kettu'): void {
      const stores = getStores(dbName)
      let map = stores.get(storeName)
      if (!map) {
        map = new Map()
        stores.set(storeName, map)
      }
      map.set(key, structuredClone(value))
    },
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.get(key) ?? null
    },
    key(index: number) {
      return [...map.keys()][index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

function sampleHost(name = 'Studio Mac'): PairedHost {
  return {
    hostKey: new Uint8Array(32).fill(5),
    name,
    deviceName: 'Safari - iPhone',
  }
}

async function verifyNoiseHandshake(deviceKey: KeyPair, hostKey: KeyPair): Promise<void> {
  const initiator = await Handshake.create({
    role: 'initiator',
    pattern: 'IK',
    staticKey: deviceKey,
    remoteStaticKey: hostKey.publicKey,
  })
  const responder = await Handshake.create({
    role: 'responder',
    pattern: 'IK',
    staticKey: hostKey,
    accept: (pub) => pub.every((b, i) => b === deviceKey.publicKey[i]),
  })
  await responder.readMessage(await initiator.writeMessage())
  await initiator.readMessage(await responder.writeMessage())
  expect(initiator.handshakeHash).toEqual(responder.handshakeHash)
}

function createIdbLockEnv(session = createMemoryStorage()): WebLockEnv {
  return {
    async readHeader() {
      const raw = await run('readonly', (store) => store.get(WEB_LOCK_HEADER_KEY), HOSTED_STORE)
      return (raw as WebLockHeader | undefined) ?? null
    },
    async writeHeader(header) {
      await run('readwrite', (store) => store.put(header, WEB_LOCK_HEADER_KEY), HOSTED_STORE)
    },
    async readMeta() {
      const raw = await run('readonly', (store) => store.get(WEB_LOCK_META_KEY), HOSTED_STORE)
      return (raw as WebLockAttemptMeta | undefined) ?? { attempts: 0, lockedUntil: 0 }
    },
    async writeMeta(meta) {
      await run('readwrite', (store) => store.put(meta, WEB_LOCK_META_KEY), HOSTED_STORE)
    },
    readSnapshot: readProtectedSnapshot,
    applySnapshot: applyProtectedSnapshot,
    session,
    local: createMemoryStorage(),
    iterations: 1_000,
    clearEverything: () => clearAll(),
  }
}

afterEach(() => {
  resetDeviceKeyCache()
  setActiveLockKey(null, null)
  setPrimitives(webCryptoPrimitives)
  vi.unstubAllGlobals()
})

describe('web device storage', () => {
  it('stores a bare non-extractable X25519 CryptoKey on capable browsers and loads legacy records', async () => {
    const idb = createFakeIndexedDB('ok')
    vi.stubGlobal('indexedDB', idb.factory)

    const hostKey = await generateKeyPair()
    const key = await generateDeviceKey()
    const host = sampleHost('Desktop')
    await saveDevice({ key, host })

    expect(idb.keys('device').filter((k) => k.startsWith('__x25519_probe_'))).toEqual([])
    const raw = idb.rawGet('device', 'this') as StoredWebDevice
    expect(isWrappedDeviceKey(raw.key)).toBe(false)
    const storedPair = raw.key as KeyPair
    expect(storedPair.privateKey).toBeInstanceOf(CryptoKey)
    expect((storedPair.privateKey as CryptoKey).extractable).toBe(false)

    resetDeviceKeyCache()
    const loaded = await loadDevice()
    expect(loaded).not.toBeNull()
    expect(loaded!.host).toEqual(host)
    expect(loaded!.key.publicKey).toEqual(key.publicKey)
    await verifyNoiseHandshake(loaded!.key, hostKey)

    const legacyKey = await generateKeyPair()
    idb.rawPut('device', 'this', { key: legacyKey, host })
    resetDeviceKeyCache()
    const legacyLoaded = await loadDevice()
    expect(legacyLoaded?.key.publicKey).toEqual(legacyKey.publicKey)
    await verifyNoiseHandshake(legacyLoaded!.key, hostKey)
  })

  it.each(['null-record', 'null-key', 'sync-clone-error', 'async-clone-error'] as const)(
    'falls back to non-extractable AES-GCM wrapping when IndexedDB fails with %s',
    async (mode) => {
      const idb = createFakeIndexedDB(mode)
      vi.stubGlobal('indexedDB', idb.factory)

      const peer = await generateKeyPair()
      const key = await generateDeviceKey()
      expect(key.privateKey).toBeInstanceOf(CryptoKey)
      expect((key.privateKey as CryptoKey).extractable).toBe(false)
      expect(idb.keys('device').filter((k) => k.startsWith('__x25519_probe_'))).toEqual([])

      const host = sampleHost()
      await saveDevice({ key, host })

      const raw = idb.rawGet('device', 'this') as StoredWebDevice
      expect(isWrappedDeviceKey(raw.key)).toBe(true)
      const wrapped = raw.key as WrappedDeviceKey
      expect(wrapped.wrappingKey.type).toBe('secret')
      expect(wrapped.wrappingKey.algorithm.name).toBe('AES-GCM')
      expect(wrapped.wrappingKey.extractable).toBe(false)
      expect(wrapped.iv).toHaveLength(12)
      expect(wrapped.ciphertext).toHaveLength(48)
      expect(wrapped.publicKey).toEqual(key.publicKey)

      const expectedShared = await webCryptoPrimitives.dh(key.privateKey, peer.publicKey)

      resetDeviceKeyCache()
      const loaded = await loadDevice()
      expect(loaded).not.toBeNull()
      expect(loaded!.host).toEqual(host)
      expect(loaded!.key.publicKey).toEqual(key.publicKey)
      expect(loaded!.key.privateKey).toBeInstanceOf(CryptoKey)
      expect((loaded!.key.privateKey as CryptoKey).extractable).toBe(false)
      expect(await webCryptoPrimitives.dh(loaded!.key.privateKey, peer.publicKey)).toEqual(
        expectedShared,
      )
      await verifyNoiseHandshake(loaded!.key, peer)

      const renamed = sampleHost('Renamed Mac')
      await saveDevice({ key: loaded!.key, host: renamed })
      resetDeviceKeyCache()
      const afterRename = await loadDevice()
      expect(afterRename?.host).toEqual(renamed)
      expect(afterRename?.key.publicKey).toEqual(key.publicKey)

      await saveDevice({ key: afterRename!.key, host: null })
      resetDeviceKeyCache()
      const afterForget = await loadDevice()
      expect(afterForget?.host).toBeNull()
      expect(afterForget?.key.publicKey).toEqual(key.publicKey)
      const storedAfterForget = idb.rawGet('device', 'this') as StoredWebDevice
      expect(isWrappedDeviceKey(storedAfterForget.key)).toBe(true)
    },
  )

  it('uses unique probe keys, does not cache transient IDB errors, and preserves loaded bare keys', async () => {
    const idb = createFakeIndexedDB('ok')
    vi.stubGlobal('indexedDB', idb.factory)

    // Simulate two concurrent tabs probing at the same time.
    const seenKeys: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    idb.setOnPut(async (_storeName, key) => {
      if (!key.startsWith('__x25519_probe_')) return
      seenKeys.push(key)
      if (seenKeys.length === 2) release()
      await gate
    })

    const tabA = generateDeviceKey()
    await vi.waitFor(() => expect(seenKeys).toHaveLength(1))
    resetDeviceKeyCache()
    const tabB = generateDeviceKey()
    const [keyA, keyB] = await Promise.all([tabA, tabB])
    expect(seenKeys).toHaveLength(2)
    expect(seenKeys[0]).not.toBe(seenKeys[1])
    expect(idb.keys('device').filter((k) => k.startsWith('__x25519_probe_'))).toEqual([])
    expect(keyA.publicKey).toHaveLength(32)
    expect(keyB.publicKey).toHaveLength(32)

    // Transient IDB error during probe rejects without caching false.
    idb.setOnPut(null)
    resetDeviceKeyCache()
    idb.failNext(1)
    await expect(generateDeviceKey()).rejects.toThrow('Transient')

    const recovered = await generateDeviceKey()
    await saveDevice({ key: recovered, host: sampleHost('Recovered') })
    const rawRecovered = idb.rawGet('device', 'this') as StoredWebDevice
    expect(isWrappedDeviceKey(rawRecovered.key)).toBe(false)

    // Loaded bare key updates/clears host without running another probe.
    resetDeviceKeyCache()
    const loaded = await loadDevice()
    expect(loaded).not.toBeNull()
    idb.setOnPut((_storeName, key) => {
      if (key.startsWith('__x25519_probe_')) {
        throw new Error('Unexpected probe for loaded bare key')
      }
    })
    const updated = sampleHost('Updated Bare')
    await saveDevice({ key: loaded!.key, host: updated })
    expect((idb.rawGet('device', 'this') as StoredWebDevice).host).toEqual(updated)
    await saveDevice({ key: loaded!.key, host: null })
    expect((idb.rawGet('device', 'this') as StoredWebDevice).host).toBeNull()
  })

  it('keeps noble raw keys unwrapped when running without WebCrypto primitives', async () => {
    const idb = createFakeIndexedDB('null-record')
    vi.stubGlobal('indexedDB', idb.factory)
    setPrimitives(noblePrimitives)

    const key = await generateDeviceKey()
    const host = sampleHost('LAN Host')
    await saveDevice({ key, host })

    const raw = idb.rawGet('device', 'this') as StoredWebDevice
    expect(isWrappedDeviceKey(raw.key)).toBe(false)

    resetDeviceKeyCache()
    const loaded = await loadDevice()
    expect(loaded?.key.publicKey).toEqual(key.publicKey)
    expect(loaded?.host).toEqual(host)
  })

  it('rejects saving an uncached non-extractable X25519 key on broken WebKit', async () => {
    const idb = createFakeIndexedDB('null-record')
    vi.stubGlobal('indexedDB', idb.factory)

    const unmanaged = await generateKeyPair()
    await expect(saveDevice({ key: unmanaged, host: sampleHost() })).rejects.toThrow(
      'generateDeviceKey()',
    )
  })

  it('keeps host encrypted when lockNow() fires during saveDevice() and rejects locked saves', async () => {
    const idb = createFakeIndexedDB('ok')
    vi.stubGlobal('indexedDB', idb.factory)

    const initialHost = sampleHost('Initial Locked Host')
    const manager = new WebLockManager(createIdbLockEnv(createMemoryStorage()))
    await manager.enable('pin-2026', 15)

    // Save with an unmanaged key so resolveStoredKey() awaits a probe while lockNow() runs.
    const pendingKey = await generateKeyPair()
    let lockedDuringProbe = false
    idb.setOnPut((_storeName, key) => {
      if (!lockedDuringProbe && key.startsWith('__x25519_probe_')) {
        lockedDuringProbe = true
        manager.lockNow()
      }
    })

    await saveDevice({ key: pendingKey, host: initialHost })
    expect(lockedDuringProbe).toBe(true)

    const storedAfterRace = idb.rawGet('device', 'this') as StoredWebDevice
    expect(isLockedEnvelope(storedAfterRace.host)).toBe(true)

    // Saving a new host while locked fails closed and leaves the sealed record untouched.
    await expect(saveDevice({ key: pendingKey, host: sampleHost('Should Fail') })).rejects.toThrow(
      'locked',
    )
    expect(idb.rawGet('device', 'this')).toEqual(storedAfterRace)

    await manager.unlock('pin-2026')
    const unlocked = await loadDevice()
    expect(unlocked?.host).toEqual(initialHost)
    manager.dispose()
  })

  it('rejects in-flight saveDevice() after lockNow() and clearBrowserAndReset() without recreating device/this', async () => {
    const idb = createFakeIndexedDB('ok')
    vi.stubGlobal('indexedDB', idb.factory)

    const manager = new WebLockManager(createIdbLockEnv(createMemoryStorage()))
    await manager.enable('pin-2026', 15)

    // Host save in flight during lockNow() + clearBrowserAndReset().
    const pendingKey = await generateKeyPair()
    let resetPromise: Promise<void> | null = null
    idb.setOnPut((_storeName, key) => {
      if (!resetPromise && key.startsWith('__x25519_probe_')) {
        manager.lockNow()
        resetPromise = manager.clearBrowserAndReset()
      }
    })

    await expect(saveDevice({ key: pendingKey, host: sampleHost('Stale Host') })).rejects.toThrow(
      'Browser lock state changed while saving device.',
    )
    await resetPromise
    expect(idb.rawGet('device', 'this')).toBeUndefined()

    // host: null save in flight during enable() + clearBrowserAndReset().
    const nullHostKey = await generateKeyPair()
    resetPromise = null
    idb.setOnPut((_storeName, key) => {
      if (!resetPromise && key.startsWith('__x25519_probe_')) {
        setActiveLockKey(new Uint8Array(32).fill(1), null)
        resetPromise = manager.clearBrowserAndReset()
      }
    })
    await expect(saveDevice({ key: nullHostKey, host: null })).rejects.toThrow(
      'Browser lock state changed while saving device.',
    )
    await resetPromise
    expect(idb.rawGet('device', 'this')).toBeUndefined()
    manager.dispose()
  })

  it('preserves WrappedDeviceKey across WebLockManager enable, locked reload, unlock, and disable', async () => {
    const idb = createFakeIndexedDB('null-record')
    vi.stubGlobal('indexedDB', idb.factory)

    const peer = await generateKeyPair()
    const key = await generateDeviceKey()
    const host = sampleHost('Locked Host')
    await saveDevice({ key, host })
    idb.rawPut('hosted', 'account', {
      refreshToken: 'rt_test',
      profile: { id: 'u1', email: 'a@example.com', name: 'A', avatarUrl: null },
      subscription: 'free',
      plan: null,
      usage: null,
    })
    idb.rawPut('hosted', 'hosts:u1', { hosts: [], current: null })

    const manager = new WebLockManager(createIdbLockEnv(createMemoryStorage()))
    await manager.enable('pin-2026', 15)

    const encrypted = idb.rawGet('device', 'this') as StoredWebDevice
    expect(isWrappedDeviceKey(encrypted.key)).toBe(true)
    expect(isLockedEnvelope(encrypted.host)).toBe(true)
    expect(isLockedEnvelope(idb.rawGet('hosted', 'account'))).toBe(true)
    expect(isLockedEnvelope(idb.rawGet('hosted', 'hosts:u1'))).toBe(true)

    resetDeviceKeyCache()
    setActiveLockKey(null, null)
    const freshTab = new WebLockManager(createIdbLockEnv(createMemoryStorage()))
    expect(await freshTab.checkBootState()).toBe('locked')
    expect(await loadDevice()).toBeNull()

    await freshTab.unlock('pin-2026')
    const unlocked = await loadDevice()
    expect(unlocked).not.toBeNull()
    expect(unlocked!.host).toEqual(host)
    expect(unlocked!.key.publicKey).toEqual(key.publicKey)
    await verifyNoiseHandshake(unlocked!.key, peer)

    await freshTab.disable('pin-2026')
    const disabled = idb.rawGet('device', 'this') as StoredWebDevice
    expect(isWrappedDeviceKey(disabled.key)).toBe(true)
    expect(disabled.host).toEqual(host)

    manager.dispose()
    freshTab.dispose()
  })

  it('blocks lock migration when a corrupted device record still holds host metadata', async () => {
    const idb = createFakeIndexedDB('ok')
    vi.stubGlobal('indexedDB', idb.factory)

    const host = sampleHost('Protected Host')
    const manager = new WebLockManager(createIdbLockEnv(createMemoryStorage()))

    // Absent device record and broken key with host: null both migrate cleanly.
    expect((await readProtectedSnapshot()).device).toBeNull()
    idb.rawPut('device', 'this', {
      key: { privateKey: null, publicKey: new Uint8Array(32).fill(4) },
      host: null,
    })
    expect((await readProtectedSnapshot()).device).toBeNull()

    // Broken key with plaintext host refuses lock enable instead of leaving plaintext behind.
    idb.rawPut('device', 'this', {
      key: { privateKey: null, publicKey: new Uint8Array(32).fill(4) },
      host,
    })
    await expect(readProtectedSnapshot()).rejects.toThrow('Corrupted device record')
    await expect(manager.enable('pin-2026', 15)).rejects.toThrow('Corrupted device record')
    expect(idb.rawGet('hosted', WEB_LOCK_HEADER_KEY)).toBeUndefined()

    // Valid record enables lock; corrupting only its key then refuses lock disable.
    const validKey = await generateDeviceKey()
    await saveDevice({ key: validKey, host })
    await manager.enable('pin-2026', 15)
    const sealed = idb.rawGet('device', 'this') as StoredWebDevice
    expect(isLockedEnvelope(sealed.host)).toBe(true)

    idb.rawPut('device', 'this', {
      key: { privateKey: null, publicKey: new Uint8Array(32).fill(4) },
      host: sealed.host,
    })
    await expect(readProtectedSnapshot()).rejects.toThrow('Corrupted device record')
    await expect(manager.disable('pin-2026')).rejects.toThrow('Corrupted device record')
    expect(idb.rawGet('hosted', WEB_LOCK_HEADER_KEY)).toBeDefined()
    manager.dispose()
  })

  it('rejects invalid bare keys and mismatched primitives on loadDevice()', async () => {
    const idb = createFakeIndexedDB('ok')
    vi.stubGlobal('indexedDB', idb.factory)

    const host = sampleHost()
    const pub = new Uint8Array(32).fill(6)

    // AES-GCM secret key is not an X25519 private key.
    const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
    idb.rawPut('device', 'this', { key: { privateKey: aesKey, publicKey: pub }, host })
    expect(await loadDevice()).toBeNull()

    // X25519 public key is rejected.
    const pair = await crypto.subtle.generateKey('X25519', false, ['deriveBits'])
    if (!('publicKey' in pair)) throw new Error('Expected X25519 key pair')
    idb.rawPut('device', 'this', { key: { privateKey: pair.publicKey, publicKey: pub }, host })
    expect(await loadDevice()).toBeNull()

    // Real X25519 private key lacking deriveBits usage is rejected.
    const deriveKeyOnly = await crypto.subtle.generateKey('X25519', false, ['deriveKey'])
    if (!('privateKey' in deriveKeyOnly)) throw new Error('Expected X25519 key pair')
    idb.rawPut('device', 'this', {
      key: { privateKey: deriveKeyOnly.privateKey, publicKey: pub },
      host,
    })
    expect(await loadDevice()).toBeNull()

    // Wrapped key with wrong AES-GCM length or missing decrypt usage is rejected.
    const iv = new Uint8Array(12).fill(1)
    const ciphertext = new Uint8Array(48).fill(2)
    const aes128 = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, [
      'encrypt',
      'decrypt',
    ])
    const encryptOnly256 = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    )
    for (const wrappingKey of [aes128, encryptOnly256]) {
      const badWrapped = { __kettuWrappedX25519: 1, wrappingKey, iv, ciphertext, publicKey: pub }
      expect(isWrappedDeviceKey(badWrapped)).toBe(false)
      idb.rawPut('device', 'this', { key: badWrapped, host })
      expect(await loadDevice()).toBeNull()
    }

    // WebCrypto key is rejected under noble primitives.
    const webKey = await generateKeyPair()
    idb.rawPut('device', 'this', { key: webKey, host })
    setPrimitives(noblePrimitives)
    expect(await loadDevice()).toBeNull()
  })

  it('returns null for pre-fix broken and tampered wrapped records without throwing', async () => {
    const idb = createFakeIndexedDB('null-record')
    vi.stubGlobal('indexedDB', idb.factory)

    const host = sampleHost()
    idb.rawPut('device', 'this', {
      key: { privateKey: null, publicKey: new Uint8Array(32).fill(4) },
      host,
    })
    expect(await loadDevice()).toBeNull()

    const repaired = await generateDeviceKey()
    await saveDevice({ key: repaired, host })
    resetDeviceKeyCache()
    expect((await loadDevice())?.key.publicKey).toEqual(repaired.publicKey)

    const valid = idb.rawGet('device', 'this') as StoredWebDevice
    const validWrapped = valid.key as WrappedDeviceKey

    const badCipher = validWrapped.ciphertext.slice()
    badCipher[0]! ^= 0xff
    idb.rawPut('device', 'this', { key: { ...validWrapped, ciphertext: badCipher }, host })
    expect(await loadDevice()).toBeNull()

    const badIv = validWrapped.iv.slice()
    badIv[0]! ^= 0xff
    idb.rawPut('device', 'this', { key: { ...validWrapped, iv: badIv }, host })
    expect(await loadDevice()).toBeNull()

    const badPub = validWrapped.publicKey.slice()
    badPub[0]! ^= 0xff
    idb.rawPut('device', 'this', { key: { ...validWrapped, publicKey: badPub }, host })
    expect(await loadDevice()).toBeNull()

    idb.rawPut('device', 'this', { key: validWrapped, host: { invalid: true } })
    expect(await loadDevice()).toBeNull()
  })
})

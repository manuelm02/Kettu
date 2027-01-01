// Multi-host Zustand store for non-blocking Agent inbox messages (`agentInbox.*`).
// Fetches open + done messages from the local host and every connected remote host,
// applies live `agentInbox.changed` events, and performs optimistic updates for actions.

import { create } from 'zustand'
import {
  AGENT_INBOX_ARCHIVED_LABEL,
  AGENT_INBOX_DEFAULT_LATER_MS,
  AGENT_INBOX_LIMITS,
  defaultAgentInboxAnswerLabel,
  resolveSubItemAnswerLabel,
  sameAgentInboxSender,
  type AgentInboxAnswer,
  type AgentInboxArchiveReportsParams,
  type AgentInboxItem,
  type AgentInboxSender,
} from '@shared/agent-inbox'
import { cutText } from '@shared/whole-text'
import {
  agentInboxHostGuardError,
  agentInboxHostKey,
  AgentInboxPageLoad,
  applyAgentInboxArchiveReports,
  applyAgentInboxEvent,
  applyAgentInboxMarkAllRead,
  applyGuardedAgentInboxMutationResult,
  createEmptyAgentInboxState,
  isAgentInboxItemOwnedByHost,
  removeAgentInboxHost,
  resolveExpectedAgentInboxHost,
  rollbackAgentInboxArchiveReports,
  rollbackGuardedAgentInboxMutation,
  type AgentInboxArchiveHostFailure,
  type AgentInboxArchiveReportsResult,
  type AgentInboxChangedPayload,
  type AgentInboxStoreState,
  type OverviewLoadResult,
} from '@shared/home-inbox'
import { errorCode, errorMessage, hostAt, learnAgentInboxHost } from '@renderer/lib/host'
import { sessionArchived, useSessionsStore } from '@renderer/stores/sessions'

const UNSUPPORTED_RPC_RE = /\bunknown method\b|\bnot implemented\b|\bmethod not found\b/i

function isUnsupportedRemoteInboxRpc(error: unknown, message: string): boolean {
  const code = errorCode(error)
  return code === 'unknown_method' || code === 'not_implemented' || UNSUPPORTED_RPC_RE.test(message)
}

interface HostLoad {
  pages: AgentInboxPageLoad
  done: Promise<OverviewLoadResult>
}

/** The load each host is in, which a later one of the host takes over from. */
const loads = new Map<string | null, HostLoad>()

/** Monotonic close generation per remote host so pre-disconnect mutations never write back after reconnect. */
const hostCloseGeneration = new Map<string, number>()

interface InFlightItemEntry {
  latestSeq: number
  hostId: string | null
  inFlightCount: number
  /** Confirmed state captured before the first overlapping optimistic mutation in the chain. */
  confirmedBaseline: AgentInboxItem | null
  /** Bumped whenever an authoritative server push/snapshot updates this item on `hostId`. */
  serverEventVersion: number
}

/** Monotonic per-item mutation tracker; entries are removed as soon as `inFlightCount` reaches 0. */
let itemMutationSeq = 0
const inFlightItemMutations = new Map<string, InFlightItemEntry>()

function hostGenerationOf(hostId: string | null): number {
  return hostId === null ? 0 : (hostCloseGeneration.get(hostId) ?? 0)
}

function recordServerItemForInFlight(hostId: string | null, item: AgentInboxItem): void {
  const entry = inFlightItemMutations.get(item.id)
  if (!entry) return
  if (entry.hostId !== hostId) {
    inFlightItemMutations.delete(item.id)
    return
  }
  entry.serverEventVersion += 1
  entry.confirmedBaseline = item
}

function beginItemMutation(id: string, hostId: string | null, prev: AgentInboxItem | undefined) {
  const seq = ++itemMutationSeq
  const hostGen = hostGenerationOf(hostId)
  const existing = inFlightItemMutations.get(id)
  let entry: InFlightItemEntry
  if (existing && existing.hostId === hostId && existing.inFlightCount > 0) {
    existing.latestSeq = seq
    existing.inFlightCount += 1
    entry = existing
  } else {
    entry = {
      latestSeq: seq,
      hostId,
      inFlightCount: 1,
      confirmedBaseline: prev ?? null,
      serverEventVersion: 0,
    }
    inFlightItemMutations.set(id, entry)
  }
  const startServerVersion = entry.serverEventVersion
  const isHostLive = () => hostGenerationOf(hostId) === hostGen
  const isLatest = () => {
    const active = inFlightItemMutations.get(id)
    return active === entry && active.latestSeq === seq && active.hostId === hostId
  }
  return {
    isStillCurrent(state: AgentInboxStoreState, optimistic: AgentInboxItem | null): boolean {
      if (!isHostLive() || !isLatest()) return false
      if (!isAgentInboxItemOwnedByHost(state, id, hostId)) return false
      return optimistic === null || state.byId[id] === optimistic
    },
    canWriteResult(state: AgentInboxStoreState, item: AgentInboxItem): boolean {
      if (!isHostLive() || !isLatest() || !isAgentInboxItemOwnedByHost(state, id, hostId)) {
        return false
      }
      if (entry.serverEventVersion !== startServerVersion) {
        const current = state.byId[id]
        if (current && current.updatedAt >= item.updatedAt) return false
      }
      return true
    },
    recordConfirmed(item: AgentInboxItem): void {
      const active = inFlightItemMutations.get(id)
      if (!isHostLive() || active !== entry || active.hostId !== hostId) return
      if (
        active.confirmedBaseline === null ||
        item.updatedAt >= active.confirmedBaseline.updatedAt
      ) {
        active.confirmedBaseline = item
      }
    },
    rollbackTarget(fallback: AgentInboxItem): AgentInboxItem {
      const active = inFlightItemMutations.get(id)
      if (active === entry && active.confirmedBaseline !== null) {
        return active.confirmedBaseline
      }
      return fallback
    },
    finish(): void {
      const active = inFlightItemMutations.get(id)
      if (active !== entry) return
      active.inFlightCount = Math.max(0, active.inFlightCount - 1)
      if (active.inFlightCount === 0) {
        inFlightItemMutations.delete(id)
      }
    },
  }
}

interface AgentInboxStore extends AgentInboxStoreState {
  /** Local host completed initial load (even if empty or unsupported). */
  loaded: boolean
  error: string | null
  /** Last load error per remote host id (cleared on success or host close). */
  remoteErrors: Record<string, string>
  /** Hosts that returned `muted` in `agentInbox.list` (support finished reports, mute, remove). */
  supportsV2ByHost: Record<string, boolean>
  load(hostId?: string | null): Promise<OverviewLoadResult>
  receive(event: AgentInboxChangedPayload, hostId: string | null): void
  hostClosed(hostId: string): void
  answer(
    id: string,
    answer: AgentInboxAnswer,
    label?: string,
    options?: { expectedHostId?: string | null },
  ): Promise<AgentInboxItem>
  markRead(id: string, unread?: boolean): Promise<void>
  markAllRead(): Promise<void>
  later(
    id: string,
    until?: number,
    options?: { expectedHostId?: string | null },
  ): Promise<AgentInboxItem>
  reopen(id: string): Promise<AgentInboxItem>
  archive(id: string): Promise<AgentInboxItem>
  muteSender(hostId: string | null, sender: AgentInboxSender, muted: boolean): Promise<void>
  removeSender(
    hostId: string | null,
    sender: AgentInboxSender,
    fallbackItemIds?: readonly string[],
  ): Promise<{ undoUntil: number; removedIds: string[]; usedFallback: boolean }>
  restoreSender(hostId: string | null, sender: AgentInboxSender): Promise<void>
  archiveReports(
    options?: AgentInboxArchiveReportsParams & {
      hostId?: string | null
      hostIds?: ReadonlyArray<string | null>
    },
  ): Promise<AgentInboxArchiveReportsResult>
}

export const useAgentInboxStore = create<AgentInboxStore>()((set, get) => ({
  ...createEmptyAgentInboxState(),
  loaded: false,
  error: null,
  remoteErrors: {},
  supportsV2ByHost: {},

  load(hostId = null) {
    const pages = new AgentInboxPageLoad(hostId)
    const load: HostLoad = { pages, done: Promise.resolve({ ok: true }) }
    loads.set(hostId, load)
    const taken = () => loads.get(hostId) !== load
    // A later load of the host goes on instead; after the host closed there is none.
    const other = () => loads.get(hostId)?.done ?? { ok: true as const }

    const read = async (): Promise<OverviewLoadResult> => {
      try {
        let cursor: string | undefined
        const hKey = agentInboxHostKey(hostId)
        do {
          const result = await hostAt(hostId, 'agentInbox.list', {
            status: 'all',
            page: AGENT_INBOX_LIMITS.pageItems,
            finished: true,
            ...(cursor !== undefined ? { cursor } : {}),
          })
          if (taken()) return other()
          cursor = result.nextCursor
          for (const item of result.items) {
            learnAgentInboxHost(item.id, hostId)
            recordServerItemForInFlight(hostId, item)
          }
          // The first page shows at once, and the rest fills in below it.
          set((state) => {
            const next = pages.page(state, result.items, cursor === undefined)
            const supportsV2 = result.muted !== undefined
            const supportsV2ByHost =
              supportsV2 || !(hKey in state.supportsV2ByHost)
                ? { ...state.supportsV2ByHost, [hKey]: supportsV2 }
                : state.supportsV2ByHost
            const mutedByHost =
              result.muted !== undefined
                ? { ...(next.mutedByHost ?? {}), [hKey]: result.muted }
                : next.mutedByHost
            if (hostId === null) {
              return { ...next, mutedByHost, supportsV2ByHost, loaded: true, error: null }
            }
            if (!(hostId in state.remoteErrors)) {
              return { ...next, mutedByHost, supportsV2ByHost }
            }
            const remoteErrors = { ...state.remoteErrors }
            delete remoteErrors[hostId]
            return { ...next, mutedByHost, supportsV2ByHost, remoteErrors }
          })
        } while (cursor !== undefined)
      } catch (caught) {
        if (taken()) return other()
        loads.delete(hostId)
        const message = errorMessage(caught)
        // Older remote hosts may not expose `agentInbox.list`; ignore unknown-method errors
        // while propagating real transport or runtime failures.
        if (hostId !== null && isUnsupportedRemoteInboxRpc(caught, message)) {
          set((state) => {
            if (!(hostId in state.remoteErrors)) return state
            const remoteErrors = { ...state.remoteErrors }
            delete remoteErrors[hostId]
            return { ...state, remoteErrors }
          })
          return { ok: true }
        }
        if (hostId === null) {
          set((state) => ({
            ...state,
            loaded: true,
            error: message,
          }))
        } else {
          set((state) => ({
            ...state,
            remoteErrors: { ...state.remoteErrors, [hostId]: message },
          }))
        }
        return { ok: false, error: message }
      }
      loads.delete(hostId)
      return pages.stale ? get().load(hostId) : { ok: true }
    }
    load.done = read()
    return load.done
  },

  receive(event, hostId) {
    loads.get(hostId)?.pages.event(event)
    if (event.removedId) {
      inFlightItemMutations.delete(event.removedId)
    } else if (event.allRead) {
      for (const entry of inFlightItemMutations.values()) {
        if (entry.hostId !== hostId) continue
        entry.serverEventVersion += 1
        if (entry.confirmedBaseline?.unread) {
          entry.confirmedBaseline = { ...entry.confirmedBaseline, unread: false }
        }
      }
    } else if (event.item) {
      learnAgentInboxHost(event.item.id, hostId)
      recordServerItemForInFlight(hostId, event.item)
    }
    set((state) => applyAgentInboxEvent(state, hostId, event))
  },

  hostClosed(hostId) {
    loads.delete(hostId)
    hostCloseGeneration.set(hostId, (hostCloseGeneration.get(hostId) ?? 0) + 1)
    for (const [id, entry] of inFlightItemMutations) {
      if (entry.hostId === hostId) inFlightItemMutations.delete(id)
    }
    set((state) => {
      const next = removeAgentInboxHost(state, hostId)
      const hKey = agentInboxHostKey(hostId)
      const supportsV2ByHost = { ...state.supportsV2ByHost }
      delete supportsV2ByHost[hKey]
      if (!(hostId in state.remoteErrors)) return { ...next, supportsV2ByHost }
      const remoteErrors = { ...state.remoteErrors }
      delete remoteErrors[hostId]
      return { ...next, supportsV2ByHost, remoteErrors }
    })
  },

  async answer(id, answer, label, options) {
    const hostCheck = resolveExpectedAgentInboxHost(get().hosts, id, options?.expectedHostId)
    if (!hostCheck.ok) {
      throw agentInboxHostGuardError(hostCheck.reason)
    }
    const prev = get().byId[id]
    const hostId = hostCheck.hostId
    const hadHostEntry = isAgentInboxItemOwnedByHost(get(), id, hostId)
    const guard = beginItemMutation(id, hostId, prev)
    const trimmedLabel = label?.trim()
    const wireLabel = trimmedLabel
      ? trimmedLabel.length > AGENT_INBOX_LIMITS.maxLabelChars
        ? `${cutText(trimmedLabel, AGENT_INBOX_LIMITS.maxLabelChars - 1)}…`
        : trimmedLabel
      : undefined
    const isSubstantive = typeof answer === 'object'
    const sessionIsArchived = Boolean(
      prev &&
      (sessionArchived(useSessionsStore.getState().byId, prev.sessionId) ||
        prev.sessionArchived === true),
    )
    let optimistic: AgentInboxItem | null = null
    if (prev) {
      const at = Date.now()
      if (typeof answer === 'object' && answer.items && answer.items.length > 0 && prev.items) {
        const answersById = new Map(answer.items.map((entry) => [entry.itemId, entry]))
        const nextItems = prev.items.map((sub) => {
          const entry = answersById.get(sub.id)
          if (!entry) return sub
          const text = entry.text?.trim()
          return {
            ...sub,
            answered: {
              ...(entry.choiceId !== undefined ? { choiceId: entry.choiceId } : {}),
              ...(text ? { text } : {}),
              label: resolveSubItemAnswerLabel(sub, entry),
              at,
            },
          }
        })
        const allAnswered = nextItems.every((sub) => sub.answered !== undefined)
        optimistic = allAnswered
          ? {
              ...prev,
              items: nextItems,
              status: 'done',
              unread: false,
              laterAt: undefined,
              ...(isSubstantive && sessionIsArchived ? { sessionArchived: undefined } : {}),
              updatedAt: at,
              done: {
                answer,
                at,
                label: wireLabel ?? defaultAgentInboxAnswerLabel(prev, answer),
                ...(prev.artifacts && prev.artifacts.length > 0
                  ? { artifacts: prev.artifacts }
                  : {}),
              },
            }
          : {
              ...prev,
              items: nextItems,
              unread: false,
              laterAt: undefined,
              ...(isSubstantive && sessionIsArchived ? { sessionArchived: undefined } : {}),
              updatedAt: at,
            }
      } else {
        optimistic = {
          ...prev,
          status: 'done',
          unread: false,
          laterAt: undefined,
          ...(isSubstantive && sessionIsArchived ? { sessionArchived: undefined } : {}),
          updatedAt: at,
          done: {
            answer,
            at,
            label: wireLabel ?? defaultAgentInboxAnswerLabel(prev, answer),
            ...(prev.artifacts && prev.artifacts.length > 0 ? { artifacts: prev.artifacts } : {}),
          },
        }
      }
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic! }))
    }
    const callAnswer = () =>
      hostAt(hostId, 'agentInbox.answer', {
        id,
        answer,
        ...(wireLabel ? { label: wireLabel } : {}),
      })
    try {
      let item: AgentInboxItem
      try {
        ;({ item } = await callAnswer())
      } catch (firstErr) {
        const code = errorCode(firstErr)
        const msg = errorMessage(firstErr)
        const sessionMissing =
          prev !== undefined && !useSessionsStore.getState().byId[prev.sessionId]
        const legacyArchivedRefusal =
          isSubstantive &&
          (sessionIsArchived || sessionMissing) &&
          prev !== undefined &&
          code === 'unavailable' &&
          /no longer available/i.test(msg)
        if (!legacyArchivedRefusal || !guard.isStillCurrent(get(), optimistic)) throw firstErr
        // Older host without auto-unarchive in `agentInbox.answer`: restore first, then retry.
        // If unarchive fails (e.g. session was genuinely deleted), surface the original error.
        try {
          await hostAt(hostId, 'sessions.unarchive', { sessionId: prev.sessionId })
        } catch {
          throw firstErr
        }
        if (!guard.isStillCurrent(get(), optimistic)) throw firstErr
        ;({ item } = await callAnswer())
      }
      guard.recordConfirmed(item)
      if (
        hadHostEntry
          ? guard.canWriteResult(get(), item)
          : !Object.prototype.hasOwnProperty.call(get().hosts, item.id)
      ) {
        learnAgentInboxHost(item.id, hostId)
        set((state) =>
          hadHostEntry
            ? guard.canWriteResult(state, item)
              ? applyGuardedAgentInboxMutationResult(state, hostId, item, optimistic)
              : state
            : !Object.prototype.hasOwnProperty.call(state.hosts, item.id)
              ? applyAgentInboxEvent(state, hostId, { item })
              : state,
        )
      }
      return item
    } catch (caught) {
      if (prev && optimistic) {
        const baseline = guard.rollbackTarget(prev)
        set((state) =>
          guard.isStillCurrent(state, optimistic)
            ? rollbackGuardedAgentInboxMutation(state, id, hostId, optimistic, baseline)
            : state,
        )
      }
      throw caught
    } finally {
      guard.finish()
    }
  },

  async markRead(id, unread = false) {
    const snapshot = get()
    const prev = snapshot.byId[id]
    if (!prev || prev.unread === unread) return
    const hasHostEntry = Object.prototype.hasOwnProperty.call(snapshot.hosts, id)
    const hostId = hasHostEntry ? (snapshot.hosts[id] ?? null) : null
    const guard = beginItemMutation(id, hostId, prev)
    const optimistic: AgentInboxItem = { ...prev, unread }
    set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    try {
      const { item } = await hostAt(hostId, 'agentInbox.markRead', { id, unread })
      guard.recordConfirmed(item)
      if (guard.canWriteResult(get(), item)) {
        learnAgentInboxHost(item.id, hostId)
        set((state) =>
          guard.canWriteResult(state, item)
            ? applyGuardedAgentInboxMutationResult(state, hostId, item, optimistic)
            : state,
        )
      }
    } catch {
      const baseline = guard.rollbackTarget(prev)
      set((state) =>
        guard.isStillCurrent(state, optimistic)
          ? rollbackGuardedAgentInboxMutation(state, id, hostId, optimistic, baseline)
          : state,
      )
    } finally {
      guard.finish()
    }
  },

  async markAllRead() {
    const snapshot = get()
    const { state: optimistic, affectedHosts } = applyAgentInboxMarkAllRead(snapshot)
    if (affectedHosts.length === 0) return
    set(optimistic)
    const results = await Promise.allSettled(
      affectedHosts.map((hostId) => hostAt(hostId, 'agentInbox.markAllRead', {})),
    )
    const anyFailed = results.some((r) => r.status === 'rejected')
    if (anyFailed) {
      await Promise.allSettled(affectedHosts.map((hostId) => get().load(hostId)))
    }
  },

  async later(id, until, options) {
    const hostCheck = resolveExpectedAgentInboxHost(get().hosts, id, options?.expectedHostId)
    if (!hostCheck.ok) {
      throw agentInboxHostGuardError(hostCheck.reason)
    }
    const prev = get().byId[id]
    const hostId = hostCheck.hostId
    const hadHostEntry = isAgentInboxItemOwnedByHost(get(), id, hostId)
    const guard = beginItemMutation(id, hostId, prev)
    const targetUntil = until ?? Date.now() + AGENT_INBOX_DEFAULT_LATER_MS
    const optimistic: AgentInboxItem | null = prev
      ? {
          ...prev,
          unread: false,
          laterAt: targetUntil,
          updatedAt: Date.now(),
        }
      : null
    if (optimistic) {
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.later', {
        id,
        ...(until !== undefined ? { until } : {}),
      })
      guard.recordConfirmed(item)
      if (
        hadHostEntry
          ? guard.canWriteResult(get(), item)
          : !Object.prototype.hasOwnProperty.call(get().hosts, item.id)
      ) {
        learnAgentInboxHost(item.id, hostId)
        set((state) =>
          hadHostEntry
            ? guard.canWriteResult(state, item)
              ? applyGuardedAgentInboxMutationResult(state, hostId, item, optimistic)
              : state
            : !Object.prototype.hasOwnProperty.call(state.hosts, item.id)
              ? applyAgentInboxEvent(state, hostId, { item })
              : state,
        )
      }
      return item
    } catch (caught) {
      if (prev && optimistic) {
        const baseline = guard.rollbackTarget(prev)
        set((state) =>
          guard.isStillCurrent(state, optimistic)
            ? rollbackGuardedAgentInboxMutation(state, id, hostId, optimistic, baseline)
            : state,
        )
      }
      throw caught
    } finally {
      guard.finish()
    }
  },

  async reopen(id) {
    const prev = get().byId[id]
    const hostId = get().hosts[id] ?? null
    const optimistic: AgentInboxItem | null = prev
      ? {
          ...prev,
          status: 'open',
          done: undefined,
          laterAt: undefined,
          updatedAt: Date.now(),
        }
      : null
    if (optimistic) {
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.reopen', { id })
      learnAgentInboxHost(item.id, hostId)
      set((state) => applyAgentInboxEvent(state, hostId, { item }))
      return item
    } catch (caught) {
      if (prev && optimistic) {
        set((state) =>
          state.byId[id] === optimistic
            ? applyAgentInboxEvent(state, hostId, { item: prev })
            : state,
        )
      }
      throw caught
    }
  },

  async muteSender(hostId, sender, muted) {
    const hKey = agentInboxHostKey(hostId)
    const prevList = get().mutedByHost?.[hKey] ?? []
    const matches = (entry: AgentInboxSender) => sameAgentInboxSender(entry, sender)
    const optimistic = muted
      ? prevList.some(matches)
        ? prevList
        : [...prevList, sender]
      : prevList.filter((entry) => !matches(entry))
    set((state) => ({
      ...state,
      mutedByHost: { ...(state.mutedByHost ?? {}), [hKey]: optimistic },
    }))
    try {
      const result = await hostAt(hostId, 'agentInbox.mute', {
        sender,
        muted,
      })
      set((state) => ({
        ...state,
        supportsV2ByHost: { ...state.supportsV2ByHost, [hKey]: true },
        mutedByHost: { ...(state.mutedByHost ?? {}), [hKey]: result.muted },
      }))
    } catch (caught) {
      set((state) => ({
        ...state,
        mutedByHost: { ...(state.mutedByHost ?? {}), [hKey]: prevList },
      }))
      throw caught
    }
  },

  async removeSender(hostId, sender, fallbackItemIds = []) {
    const hKey = agentInboxHostKey(hostId)
    const supportsV2 = get().supportsV2ByHost[hKey] === true
    if (supportsV2) {
      const snapshot = get()
      const removedItems: AgentInboxItem[] = []
      const byId = { ...snapshot.byId }
      const hosts = { ...snapshot.hosts }
      for (const id of fallbackItemIds) {
        const existing = byId[id]
        if (existing) {
          removedItems.push(existing)
          delete byId[id]
          delete hosts[id]
        }
      }
      set({ byId, hosts })
      try {
        const result = await hostAt(hostId, 'agentInbox.removeSender', { sender })
        if (result.removedIds.length > 0) {
          set((state) => {
            const nextById = { ...state.byId }
            const nextHosts = { ...state.hosts }
            for (const id of result.removedIds) {
              delete nextById[id]
              delete nextHosts[id]
            }
            return { byId: nextById, hosts: nextHosts }
          })
        }
        return {
          undoUntil: result.undoUntil,
          removedIds: result.removedIds,
          usedFallback: false,
        }
      } catch (caught) {
        if (removedItems.length > 0) {
          set((state) => {
            const nextById = { ...state.byId }
            const nextHosts = { ...state.hosts }
            for (const item of removedItems) {
              nextById[item.id] = item
              nextHosts[item.id] = hostId
            }
            return { byId: nextById, hosts: nextHosts }
          })
        }
        const message = errorMessage(caught)
        if (!isUnsupportedRemoteInboxRpc(caught, message)) throw caught
      }
    }
    // Older host without `agentInbox.removeSender`: archive its open messages locally.
    const removedIds: string[] = []
    for (const id of fallbackItemIds) {
      const item = get().byId[id]
      if (!item || item.status !== 'open') continue
      await get().archive(id)
      removedIds.push(id)
    }
    return { undoUntil: Date.now() + 6_000, removedIds, usedFallback: true }
  },

  async restoreSender(hostId, sender) {
    const result = await hostAt(hostId, 'agentInbox.restoreSender', { sender })
    for (const item of result.items) learnAgentInboxHost(item.id, hostId)
    set((state) => {
      let next: AgentInboxStoreState = state
      for (const item of result.items) {
        next = applyAgentInboxEvent(next, hostId, { item })
      }
      return next
    })
  },

  async archive(id) {
    const prev = get().byId[id]
    const hostId = get().hosts[id] ?? null
    if (prev) {
      const at = Date.now()
      const optimistic: AgentInboxItem = {
        ...prev,
        status: 'done',
        unread: false,
        laterAt: undefined,
        updatedAt: at,
        done: {
          answer: 'archive',
          at,
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: AGENT_INBOX_ARCHIVED_LABEL,
          ...(prev.artifacts && prev.artifacts.length > 0 ? { artifacts: prev.artifacts } : {}),
        },
      }
      set((state) => applyAgentInboxEvent(state, hostId, { item: optimistic }))
    }
    try {
      const { item } = await hostAt(hostId, 'agentInbox.archive', { id })
      learnAgentInboxHost(item.id, hostId)
      set((state) => applyAgentInboxEvent(state, hostId, { item }))
      return item
    } catch (caught) {
      if (prev) {
        set((state) => applyAgentInboxEvent(state, hostId, { item: prev }))
      }
      throw caught
    }
  },

  async archiveReports(options = {}) {
    const snapshot = get()
    const {
      state: optimistic,
      affectedHosts,
      changes,
    } = applyAgentInboxArchiveReports(snapshot, {
      autoGeneratedOnly: options.autoGeneratedOnly,
      ...(options.hostId !== undefined ? { hostId: options.hostId } : {}),
      ...(options.hostIds !== undefined ? { hostIds: options.hostIds } : {}),
    })
    if (affectedHosts.length === 0) {
      return { status: 'ok', archived: 0, succeededHosts: [], failedHosts: [] }
    }
    set(optimistic)
    const params: AgentInboxArchiveReportsParams =
      options.autoGeneratedOnly !== undefined
        ? { autoGeneratedOnly: options.autoGeneratedOnly }
        : {}
    const results = await Promise.allSettled(
      affectedHosts.map(async (hostId) => hostAt(hostId, 'agentInbox.archiveReports', params)),
    )
    let archived = 0
    const succeededHosts: Array<string | null> = []
    const failedEntries: Array<{ hostId: string | null; error: string }> = []
    results.forEach((result, index) => {
      const hostId = affectedHosts[index]!
      if (result.status === 'fulfilled') {
        archived += result.value.count
        succeededHosts.push(hostId)
      } else {
        failedEntries.push({ hostId, error: errorMessage(result.reason).trim() })
      }
    })
    if (failedEntries.length === 0) {
      return { status: 'ok', archived, succeededHosts, failedHosts: [] }
    }

    const reloadResults = await Promise.allSettled(
      failedEntries.map(async (entry) => get().load(entry.hostId)),
    )
    const failedHostSet = new Set<string | null>(failedEntries.map((entry) => entry.hostId))
    let rolledBackByHost = new Map<string | null, number>()
    set((state) => {
      const rolled = rollbackAgentInboxArchiveReports(state, changes, failedHostSet)
      rolledBackByHost = rolled.rolledBackByHost
      return rolled.state
    })

    const failedHosts: AgentInboxArchiveHostFailure[] = failedEntries.map((entry, index) => {
      const reloadOutcome = reloadResults[index]!
      const reloadFailed = reloadOutcome.status === 'rejected' || !reloadOutcome.value.ok
      return {
        hostId: entry.hostId,
        error: entry.error,
        reloadFailed,
        rolledBackCount: rolledBackByHost.get(entry.hostId) ?? 0,
      }
    })

    return {
      status: succeededHosts.length > 0 ? 'partial' : 'failed',
      archived,
      succeededHosts,
      failedHosts,
    }
  },
}))

/** A connection to another host opened: read its non-blocking inbox messages. */
export function agentInboxHostOpened(hostId: string): void {
  void useAgentInboxStore.getState().load(hostId)
}

/** The connection to another host ended: drop its cached inbox messages. */
export function agentInboxHostClosed(hostId: string): void {
  useAgentInboxStore.getState().hostClosed(hostId)
}

/** Exposes active in-flight per-item mutation map size for lifecycle-cleanup tests. */
export function _getInFlightItemMutationCountForTests(): number {
  return inFlightItemMutations.size
}

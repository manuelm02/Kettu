// Pure grouping and featured-item selection rules for Inbox v2:
// - Four groups: todo (hand_off, failed, multi-item, due reminder, pending Bot delivery),
//   news (unread non-todo, plus the currently viewed message while the user stays on it),
//   later (snoozed items), and seen (everything else).
// - When a sender has multiple unhandled items, its row stays in `todo` showing the newest
//   unhandled one; finishing it naturally surfaces the next unhandled one from the same sender.

import type { SessionSummary } from './agent-host'
import {
  isAgentInboxActionRequired,
  type AgentInboxItem,
  type AgentInboxSenderKind,
} from './agent-inbox'
import { botChatOfSession, botChats, resolveShownBotChatSession, type Bot } from './bots'
import { isAgentInboxDeferred } from './home-inbox'
import { hostOfSessionKey, rawSessionId } from './session-keys'

export type InboxGroupId = 'todo' | 'news' | 'later' | 'seen'

export type InboxVisualKind = 'items' | 'fail' | 'hand' | 'chosen' | 'report' | 'bot' | 'reminder'

export interface SenderDisplayInput {
  senderKind: AgentInboxSenderKind
  /** All visible items for this sender, sorted newest `createdAt` first. */
  items: readonly AgentInboxItem[]
  hasDueReminder: boolean
  dueReminderAt: number
  hasPendingDelivery: boolean
  isMuted: boolean
  botUnread: boolean
  /** Optional check for whether an item's session belongs to one of the Bot's own chats. */
  isItemFromBotChat?: (sessionId: string) => boolean
  now: number
}

export interface SenderDisplayState {
  /** Base group before applying the currently-viewed `news` hold. */
  baseGroup: InboxGroupId
  /** Featured message shown on the row and in the reading view. */
  primary: AgentInboxItem | null
  /** Remaining messages from this sender (excluding `primary`), newest first. */
  earlier: AgentInboxItem[]
  /** Unhandled non-snoozed todo items for this sender, newest first. */
  activeTodos: AgentInboxItem[]
  /** Snoozed open items for this sender, earliest `laterAt` first. */
  snoozed: AgentInboxItem[]
  /** Earliest active snooze timestamp when in `later`, else null. */
  laterAt: number | null
  /** Whether the sender has any active unhandled todo (drives `todo` group and badge). */
  hasTodo: boolean
  /** Whether the sender has unread non-muted news. */
  isUnread: boolean
  /** Visual row icon kind. */
  visualKind: InboxVisualKind
  /** True when the row represents a completed todo now sitting in `seen`. */
  isSettledTodo: boolean
}

export function isTodoInboxItem(
  item: Pick<AgentInboxItem, 'status' | 'kind' | 'items' | 'laterAt'>,
  now: number,
): boolean {
  return isAgentInboxActionRequired(item) && !isAgentInboxDeferred(item, now)
}

export function isSnoozedInboxItem(
  item: Pick<AgentInboxItem, 'status' | 'laterAt'>,
  now: number,
): boolean {
  return item.status === 'open' && isAgentInboxDeferred(item, now)
}

export function visualKindOfInboxItem(
  item: Pick<AgentInboxItem, 'kind' | 'items'> | null,
  senderKind: AgentInboxSenderKind,
  hasDueReminder: boolean,
): InboxVisualKind {
  if (senderKind === 'bot') return 'bot'
  if (item) {
    if (item.items && item.items.length > 0) return 'items'
    if (item.kind === 'failed') return 'fail'
    if (item.kind === 'hand_off') return 'hand'
    if (item.kind === 'default_chosen') return 'chosen'
    return 'report'
  }
  return hasDueReminder ? 'reminder' : 'report'
}

/**
 * Resolves the featured item, remaining earlier items, visual kind, and base group for one sender.
 * When a sender has unhandled todo items, the newest unhandled item always leads so handling one
 * advances directly to the next unhandled item from the same sender.
 */
export function resolveSenderDisplayState(input: SenderDisplayInput): SenderDisplayState {
  const {
    senderKind,
    items,
    hasDueReminder,
    dueReminderAt,
    hasPendingDelivery,
    isMuted,
    botUnread,
    isItemFromBotChat,
    now,
  } = input

  const activeTodos = items.filter((item) => isTodoInboxItem(item, now))
  const snoozed = items
    .filter((item) => isSnoozedInboxItem(item, now))
    .sort((a, b) => (a.laterAt ?? 0) - (b.laterAt ?? 0) || b.createdAt - a.createdAt)
  const nonSnoozedUnread = items.filter((item) => item.unread && !isSnoozedInboxItem(item, now))
  const openInteractiveBotCards =
    senderKind === 'bot' ? items.filter((item) => isActiveOpenInteractiveCard(item, now)) : []
  const openWorkReportCards =
    senderKind === 'bot'
      ? items.filter(
          (item) =>
            !isInteractiveInboxCardItem(item) &&
            isActiveOpenInboxCard(
              item,
              isItemFromBotChat ? isItemFromBotChat(item.sessionId) : true,
              now,
            ),
        )
      : []

  const hasTodo = activeTodos.length > 0 || hasDueReminder || hasPendingDelivery
  const isUnread = !isMuted && (nonSnoozedUnread.length > 0 || (senderKind === 'bot' && botUnread))

  let baseGroup: InboxGroupId
  let primary: AgentInboxItem | null
  if (hasTodo) {
    baseGroup = 'todo'
    primary =
      activeTodos[0] ?? openInteractiveBotCards[0] ?? openWorkReportCards[0] ?? items[0] ?? null
  } else if (isUnread) {
    baseGroup = 'news'
    // Keep Bot primary selection independent of `unread` so marking the featured open card read
    // never rotates `primary` to another open card in `earlier` and triggers cascading auto-reads.
    primary =
      openInteractiveBotCards[0] ??
      openWorkReportCards[0] ??
      nonSnoozedUnread[0] ??
      items[0] ??
      null
  } else if (snoozed.length > 0) {
    baseGroup = 'later'
    primary = openInteractiveBotCards[0] ?? snoozed[0]!
  } else {
    baseGroup = 'seen'
    primary = openInteractiveBotCards[0] ?? openWorkReportCards[0] ?? items[0] ?? null
  }

  const earlier = primary ? items.filter((item) => item.id !== primary.id) : [...items]

  const laterAt = baseGroup === 'later' ? (snoozed[0]?.laterAt ?? null) : null
  const reminderLeads =
    hasDueReminder &&
    activeTodos.length === 0 &&
    (primary === null || primary.status === 'done' || dueReminderAt > primary.createdAt)

  const visualKind = reminderLeads
    ? senderKind === 'bot'
      ? 'bot'
      : 'reminder'
    : visualKindOfInboxItem(primary, senderKind, hasDueReminder)

  const isSettledTodo =
    baseGroup === 'seen' &&
    primary !== null &&
    primary.status === 'done' &&
    (primary.kind === 'hand_off' ||
      primary.kind === 'failed' ||
      Boolean(primary.items && primary.items.length > 0))

  return {
    baseGroup,
    primary,
    earlier,
    activeTodos,
    snoozed,
    laterAt,
    hasTodo,
    isUnread,
    visualKind,
    isSettledTodo,
  }
}

export interface GroupableSender {
  key: string
  baseGroup: InboxGroupId
  latestAt: number
  laterAt: number | null
}

export interface GroupedInboxSenders<T extends GroupableSender> {
  todo: T[]
  news: T[]
  later: T[]
  seen: T[]
  /** Flat display order matching the four groups top to bottom (omitting collapsed `seen` if requested). */
  ordered: T[]
}

/**
 * Splits senders into the four Inbox groups.
 * A sender whose key is in `heldNewsKey` (currently open after being clicked in `news`) stays in
 * `news` until the user navigates away, preventing the clicked row from jumping out from under them.
 */
export function partitionInboxSenders<T extends GroupableSender>(
  senders: readonly T[],
  options: { heldNewsKey?: string | null; seenCollapsed?: boolean } = {},
): GroupedInboxSenders<T> {
  const { heldNewsKey = null, seenCollapsed = false } = options
  const todo: T[] = []
  const news: T[] = []
  const later: T[] = []
  const seen: T[] = []

  for (const sender of senders) {
    let group = sender.baseGroup
    if (group === 'seen' && heldNewsKey !== null && sender.key === heldNewsKey) {
      group = 'news'
    }
    if (group === 'todo') todo.push(sender)
    else if (group === 'news') news.push(sender)
    else if (group === 'later') later.push(sender)
    else seen.push(sender)
  }

  const byNewest = (a: T, b: T) => b.latestAt - a.latestAt || a.key.localeCompare(b.key)
  todo.sort(byNewest)
  news.sort(byNewest)
  later.sort((a, b) => (a.laterAt ?? 0) - (b.laterAt ?? 0) || byNewest(a, b))
  seen.sort(byNewest)

  const ordered = seenCollapsed
    ? [...todo, ...news, ...later]
    : [...todo, ...news, ...later, ...seen]
  return { todo, news, later, seen, ordered }
}

type BotChatRef = Pick<Bot, 'id' | 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'>

function sameSessionIdOnHost(
  a: string | null | undefined,
  b: string | null | undefined,
  expectedHostId?: string | null,
): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const hostA = hostOfSessionKey(a)
  const hostB = hostOfSessionKey(b)
  // Explicitly scoped keys from different hosts must never collide on bare IDs.
  if (hostA !== null && hostB !== null && hostA !== hostB) return false
  // Allow bare-vs-scoped matching only when the caller confirmed they belong to the same remote host.
  if (hostA !== hostB) {
    if (expectedHostId === undefined || expectedHostId === null) return false
    const scopedHost = hostA ?? hostB
    if (scopedHost !== expectedHostId) return false
  }
  return rawSessionId(a) === rawSessionId(b)
}

/**
 * Whether `sessionId` belongs to one of `bot`'s own chat sessions (`bot_main`).
 * Prefers full host-qualified equality and falls back to bare-ID matching only when `expectedHostId`
 * confirms both sides belong to the same host.
 */
export function isBotChatSessionId(
  bot: Pick<Bot, 'chats' | 'mainSessionId' | 'defaultChatId' | 'createdAt'> | null | undefined,
  sessionId: string | null | undefined,
  expectedHostId?: string | null,
): boolean {
  if (!bot || !sessionId) return false
  if (botChatOfSession(bot, sessionId) !== null) return true
  if (sameSessionIdOnHost(bot.mainSessionId, sessionId, expectedHostId)) return true
  return botChats(bot).some((chat) =>
    sameSessionIdOnHost(chat.sessionId, sessionId, expectedHostId),
  )
}

/**
 * Whether an Inbox item carries interactive or structured decision UI (`failed`, `hand_off`,
 * `default_chosen`, clickable `options`, multi-`items`, or non-`report` `renderKind`).
 * Strictly outranks plain `bot_work` reports during Bot primary-item selection so an open
 * interactive card is never demoted into the read-only `earlier` accordion.
 */
export function isInteractiveInboxCardItem(
  item: Pick<AgentInboxItem, 'kind' | 'renderKind' | 'options' | 'items'>,
): boolean {
  if (item.kind === 'failed' || item.kind === 'hand_off' || item.kind === 'default_chosen') {
    return true
  }
  if (item.options && item.options.length > 0) return true
  if (item.items && item.items.length > 0) return true
  return item.renderKind !== 'report'
}

/**
 * Whether an Inbox item carries its own card UI (`isInteractiveInboxCardItem`, or a plain `report`
 * posted outside the Bot's own chats such as a `bot_work` webhook session) and must render through
 * `InboxMessageView` instead of embedding the Bot's live chat.
 */
export function isInboxCardItem(
  item: Pick<AgentInboxItem, 'kind' | 'renderKind' | 'options' | 'items'>,
  isFromBotChat: boolean,
): boolean {
  return isInteractiveInboxCardItem(item) || !isFromBotChat
}

export type BotInboxCardCandidate = Pick<
  AgentInboxItem,
  'kind' | 'renderKind' | 'status' | 'sessionId' | 'options' | 'items' | 'laterAt'
>

/** Whether `item` is an open, non-snoozed interactive card. */
export function isActiveOpenInteractiveCard(item: BotInboxCardCandidate, now: number): boolean {
  return (
    item.status === 'open' && !isSnoozedInboxItem(item, now) && isInteractiveInboxCardItem(item)
  )
}

/** Whether `item` is an open, non-snoozed Inbox card (interactive or non-chat `bot_work` report). */
export function isActiveOpenInboxCard(
  item: BotInboxCardCandidate,
  isFromBotChat: boolean,
  now: number,
): boolean {
  return (
    item.status === 'open' && !isSnoozedInboxItem(item, now) && isInboxCardItem(item, isFromBotChat)
  )
}

export interface BotInboxReaderInput {
  senderKind: AgentInboxSenderKind
  hasBot: boolean
  latest: BotInboxCardCandidate | null
  /**
   * Full visible item list for the sender (already including `latest` when present), scanned once
   * without re-prepending `latest`. When omitted, falls back to `[latest]`.
   */
  items?: readonly BotInboxCardCandidate[]
  hasPendingDelivery: boolean
  botUnread: boolean
  /** Checks whether an item's session belongs to one of the Bot's own chat sessions (`bot_main`). */
  isItemFromBotChat: (sessionId: string) => boolean
  /**
   * True when the reading pane is already holding Bot live chat for the current sender so clearing
   * `botUnread` on open does not snap back to an older settled or snoozed card.
   */
  keepBotChatOpen?: boolean
  /** Current timestamp used to exclude active snoozed items (`laterAt > now`). */
  now?: number
}

/**
 * Decides whether a Bot sender in Inbox should embed the Bot's live chat (`SessionView` /
 * `BotWorkbench`) or render `InboxMessageView`:
 * - Renders `InboxMessageView` whenever any open, non-snoozed item on the sender is a structured
 *   card (`isActiveOpenInboxCard`).
 * - Embeds Bot chat when there is no card, when `latest` is a plain report from the Bot's own
 *   chat, or when a settled or snoozed card is superseded by a pending delivery, unread Bot chat,
 *   or an active chat hold for the same selection.
 */
export function shouldEmbedBotChatInInbox(input: BotInboxReaderInput): boolean {
  if (input.senderKind !== 'bot' || !input.hasBot) return false
  const {
    latest,
    items,
    hasPendingDelivery,
    botUnread,
    isItemFromBotChat,
    keepBotChatOpen = false,
    now = Date.now(),
  } = input
  const candidates = items !== undefined ? items : latest ? [latest] : []
  for (const item of candidates) {
    if (isActiveOpenInboxCard(item, isItemFromBotChat(item.sessionId), now)) {
      return false
    }
  }
  if (!latest) return true
  if (!isInboxCardItem(latest, isItemFromBotChat(latest.sessionId))) return true
  if (
    (latest.status !== 'open' || isSnoozedInboxItem(latest, now)) &&
    (hasPendingDelivery || botUnread || keepBotChatOpen)
  ) {
    return true
  }
  return false
}

export type AutoReadCandidateItem = Pick<
  AgentInboxItem,
  'id' | 'kind' | 'renderKind' | 'status' | 'sessionId' | 'unread' | 'options' | 'items' | 'laterAt'
>

export interface AutoReadPlanInput {
  senderKind: AgentInboxSenderKind
  hostId: string | null
  latest: AutoReadCandidateItem | null
  earlier: readonly AutoReadCandidateItem[]
  embedsBotChat: boolean
  senderSessionId: string | null
  shownBotChatSessionId: string | null
  isItemFromBotChat: (sessionId: string) => boolean
  isSessionUnread: (sessionId: string) => boolean
}

export interface AutoReadPlan {
  itemIds: string[]
  sessionId: string | null
}

function isOpenCardForAutoRead(
  senderKind: AgentInboxSenderKind,
  item: AutoReadCandidateItem,
  isItemFromBotChat: (sessionId: string) => boolean,
): boolean {
  if (item.status !== 'open') return false
  return senderKind === 'bot'
    ? isInboxCardItem(item, isItemFromBotChat(item.sessionId))
    : isInteractiveInboxCardItem(item)
}

/**
 * Computes which Inbox items and session may be marked read when viewing an Inbox sender:
 * - Never calls `markSessionUnread` while any unshown open card (or unread same-session Bot item)
 *   remains hidden, since the host's `markReadForSession` clears unread across all items on that
 *   session.
 * - When rendering `InboxMessageView` for a Bot sender, auto-read is strictly scoped to `latest`
 *   (the displayed card) so unshown cards and plain reports from other parallel chats stay unread.
 * - When embedding Bot live chat, marks read only plain non-card unread items and unread state
 *   belonging to the actually displayed chat (`shownBotChatSessionId`).
 */
export function resolveAutoReadPlan(input: AutoReadPlanInput): AutoReadPlan {
  const {
    senderKind,
    hostId,
    latest,
    earlier,
    embedsBotChat,
    senderSessionId,
    shownBotChatSessionId,
    isItemFromBotChat,
    isSessionUnread,
  } = input

  if (embedsBotChat) {
    const allItems = latest ? [latest, ...earlier] : earlier
    const hasHiddenOpenCard = allItems.some((m) =>
      isOpenCardForAutoRead(senderKind, m, isItemFromBotChat),
    )
    if (!shownBotChatSessionId) {
      return { itemIds: [], sessionId: null }
    }
    const itemIds = allItems
      .filter(
        (m) =>
          m.unread &&
          !isOpenCardForAutoRead(senderKind, m, isItemFromBotChat) &&
          sameSessionIdOnHost(m.sessionId, shownBotChatSessionId, hostId),
      )
      .map((m) => m.id)
    const sessionId =
      !hasHiddenOpenCard && (itemIds.length > 0 || isSessionUnread(shownBotChatSessionId))
        ? shownBotChatSessionId
        : null
    return { itemIds, sessionId }
  }

  const hasHiddenOpenCard = earlier.some((m) =>
    isOpenCardForAutoRead(senderKind, m, isItemFromBotChat),
  )
  const hasHiddenSameSessionUnread =
    senderKind === 'bot' &&
    senderSessionId !== null &&
    earlier.some((m) => m.unread && sameSessionIdOnHost(m.sessionId, senderSessionId, hostId))
  const itemIds =
    senderKind === 'bot'
      ? latest?.unread
        ? [latest.id]
        : []
      : [
          ...(latest?.unread ? [latest.id] : []),
          ...earlier
            .filter((m) => m.unread && !isOpenCardForAutoRead(senderKind, m, isItemFromBotChat))
            .map((m) => m.id),
        ]
  const sessionId =
    !hasHiddenOpenCard &&
    !hasHiddenSameSessionUnread &&
    senderSessionId !== null &&
    (itemIds.length > 0 || isSessionUnread(senderSessionId))
      ? senderSessionId
      : null
  return { itemIds, sessionId }
}

/**
 * Whether `sessionId` on `hostId` still has another open Inbox card besides `excludeItemId`, in
 * which case post-action callers must skip `markSessionUnread(sessionId, false)` so the host's
 * `markReadForSession` does not clear unread state on unshown or newly arrived cards.
 */
export function sessionHasOtherOpenInboxCard(input: {
  byId: Readonly<Record<string, AgentInboxItem>>
  hosts: Readonly<Record<string, string | null>>
  sessionId: string
  hostId: string | null
  excludeItemId?: string | null
  isItemFromBotChat?: (item: AgentInboxItem) => boolean
}): boolean {
  const { byId, hosts, sessionId, hostId, excludeItemId, isItemFromBotChat } = input
  for (const item of Object.values(byId)) {
    if (excludeItemId && item.id === excludeItemId) continue
    if (item.status !== 'open') continue
    const itemHostId = Object.prototype.hasOwnProperty.call(hosts, item.id)
      ? (hosts[item.id] ?? null)
      : null
    if (itemHostId !== hostId) continue
    if (!sameSessionIdOnHost(item.sessionId, sessionId, hostId)) continue
    if (item.botId || item.sender?.kind === 'bot') {
      const fromBotChat = isItemFromBotChat ? isItemFromBotChat(item) : false
      if (isInboxCardItem(item, fromBotChat)) return true
    } else if (isInteractiveInboxCardItem(item)) {
      return true
    }
  }
  return false
}

/**
 * Computes the next held Bot chat sender key so clearing `bot.unread` while reading a Bot's
 * embedded chat never snaps back to a previously settled or snoozed card, while releasing the hold
 * on sender switches, pane close, or arrival of an open structured Inbox card.
 */
export function nextHeldBotChatSenderKey(input: {
  readingVisible: boolean
  senderKey: string | null
  embedsBotChat: boolean
}): string | null {
  if (!input.readingVisible || !input.senderKey || !input.embedsBotChat) return null
  return input.senderKey
}

/**
 * Walks up `parentId` to the highest loaded non-archived ancestor in `sessionsById`, matching the
 * session tree's root resolution. Returns `null` when the starting session or any loaded ancestor
 * is archived, or when `requirePresent` is true and `sessionId` itself is absent from
 * `sessionsById` (a missing ancestor above a loaded session stops at the highest loaded node).
 */
export function resolveActiveRootSessionId(
  sessionId: string,
  sessionsById: Readonly<Record<string, Pick<SessionSummary, 'id' | 'parentId' | 'archivedAt'>>>,
  options?: { requirePresent?: boolean },
): string | null {
  const start = sessionsById[sessionId]
  if (!start) return options?.requirePresent ? null : sessionId
  if (start.archivedAt != null) return null
  let cur = sessionId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const parentId = sessionsById[cur]?.parentId
    if (!parentId) break
    const parent = sessionsById[parentId]
    if (!parent) break
    if (parent.archivedAt != null) return null
    cur = parentId
  }
  return cur
}

export interface BotInboxTargetSessionInput {
  sessionId: string | null
  latest?: BotInboxCardCandidate | null
  hasPendingDelivery?: boolean
  /** Currently shown open chat session for `bot` (from `resolveShownBotChatSession`), if known. */
  shownChatSessionId?: string | null
  bot: BotChatRef | null
  sessionsById: Readonly<Record<string, Pick<SessionSummary, 'id' | 'parentId' | 'archivedAt'>>>
  /** Optional check for whether an item's session belongs to one of the Bot's own chats. */
  isItemFromBotChat?: (sessionId: string) => boolean
  /** Current timestamp used to exclude active snoozed items (`laterAt > now`). */
  now?: number
}

/**
 * Resolves the single canonical non-archived root session ID owning a Bot Inbox sender in
 * Overview and Inbox waiting projections (or `null` when it should keep its `inbox:` key):
 * - When an active (open, non-snoozed) Inbox card drives the sender, only that card's session root
 *   owns it, never other `bot_main` chats of the same Bot.
 * - When pending worktree deliveries drive the wait with no active card taking priority (including
 *   alongside a settled/snoozed card or an open plain `bot_main` report), binds to the Bot's
 *   single displayed chat session (`resolveShownBotChatSession`).
 */
export function resolveBotInboxTargetSessionId(input: BotInboxTargetSessionInput): string | null {
  const {
    sessionId,
    latest,
    hasPendingDelivery = false,
    shownChatSessionId,
    bot,
    sessionsById,
    isItemFromBotChat,
    now = Date.now(),
  } = input
  const latestIsActiveCard =
    latest != null &&
    isActiveOpenInboxCard(
      latest,
      isItemFromBotChat
        ? isItemFromBotChat(latest.sessionId)
        : isBotChatSessionId(bot, latest.sessionId),
      now,
    )
  const useBotChatTarget =
    latest !== undefined
      ? latest === null || (hasPendingDelivery && !latestIsActiveCard)
      : sessionId === null
  const candidate = useBotChatTarget
    ? shownChatSessionId !== undefined
      ? shownChatSessionId
      : bot
        ? resolveShownBotChatSession(bot, undefined)
        : null
    : (latest?.sessionId ?? sessionId)
  if (!candidate) return null
  return resolveActiveRootSessionId(candidate, sessionsById, { requirePresent: true })
}

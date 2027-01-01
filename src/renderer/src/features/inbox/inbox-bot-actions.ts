// Shared Inbox action helpers: host-verified delayed commits and sender navigation.

import type { AgentInboxAnswer } from '@shared/agent-inbox'
import { isBotChatSessionId, sessionHasOtherOpenInboxCard } from '@shared/inbox-groups'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { routineKey } from '@renderer/lib/host'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { markSessionUnread, useSessionsStore } from '@renderer/stores/sessions'
import { openBot, openRoutine, openSession, openTask } from '@renderer/stores/view'
import { resolveHostScopedBot, type InboxSenderRow } from './senders-model'

/** Submits an Inbox answer only if `itemId` is still owned by `expectedHostId`. */
export async function commitInboxAnswer(
  itemId: string,
  answer: AgentInboxAnswer,
  expectedHostId: string | null,
  label?: string,
): Promise<void> {
  await useAgentInboxStore.getState().answer(itemId, answer, label, { expectedHostId })
}

/** Snoozes an Inbox item only if `itemId` is still owned by `expectedHostId`. */
export async function commitInboxLater(
  itemId: string,
  until: number,
  expectedHostId: string | null,
): Promise<void> {
  await useAgentInboxStore.getState().later(itemId, until, { expectedHostId })
}

/**
 * Marks `sessionId` read after an Inbox action only when no other open Inbox card currently
 * exists for that session in `useAgentInboxStore` (so Host `markReadForSession` never clears
 * unread state on unshown or newly arrived cards).
 */
export async function markInboxSessionReadIfSafe(
  sessionId: string | null | undefined,
  hostId: string | null,
  excludeItemId?: string | null,
): Promise<void> {
  if (!sessionId) return
  const { byId, hosts } = useAgentInboxStore.getState()
  const sessionsById = useSessionsStore.getState().byId
  const botsById = useBotsStore.getState().byId
  const hasOtherOpenCard = sessionHasOtherOpenInboxCard({
    byId,
    hosts,
    sessionId,
    hostId,
    excludeItemId,
    isItemFromBotChat: (item) => {
      const session = sessionsById[item.sessionId]
      if (session?.origin === 'bot_work') return false
      if (session?.origin === 'bot_main') return true
      const candidateBotId = item.botId ?? (item.sender?.kind === 'bot' ? item.sender.id : null)
      const bot = candidateBotId
        ? resolveHostScopedBot(botsById, hostId, [candidateBotId]).bot
        : null
      return isBotChatSessionId(bot, item.sessionId, hostId)
    },
  })
  if (hasOtherOpenCard) return
  await markSessionUnread(sessionId, false).catch(() => {})
}

/** Navigates from an Inbox sender to its originating session, Bot chat, routine, or workflow task. */
export function openSenderTarget(sender: InboxSenderRow): void {
  const latest = sender.latest
  if (sender.sender.kind === 'routine') {
    if (sender.sessionId && (sender.session || latest?.projectPath)) {
      openSession(sender.sessionId, sender.session?.projectPath ?? latest?.projectPath ?? '')
    } else {
      openRoutine(sender.routine?.id ?? routineKey(sender.hostId, sender.sender.id))
    }
    return
  }
  if (sender.sender.kind === 'task') {
    openTask(sender.task?.id ?? sender.sender.id)
    return
  }
  if (sender.sender.kind === 'bot' && sender.bot) {
    if (
      sender.sessionId &&
      (sender.session?.origin === 'bot_main' ||
        (sender.session?.origin !== 'bot_work' &&
          isBotChatSessionId(sender.bot, sender.sessionId, sender.hostId)))
    ) {
      openBotChat(sender.bot.id, sender.sessionId, null)
      return
    }
    if (sender.sessionId) {
      openSession(sender.sessionId, sender.session?.projectPath ?? latest?.projectPath ?? '')
      return
    }
    openBot(sender.bot.id)
    return
  }
  if (sender.sessionId) {
    openSession(sender.sessionId, sender.session?.projectPath ?? latest?.projectPath ?? '')
  }
}

import { describe, expect, it } from 'vitest'
import type { AgentInboxItem } from './agent-inbox'
import {
  isActiveOpenInboxCard,
  isActiveOpenInteractiveCard,
  isBotChatSessionId,
  isInboxCardItem,
  isInteractiveInboxCardItem,
  isSnoozedInboxItem,
  isTodoInboxItem,
  nextHeldBotChatSenderKey,
  partitionInboxSenders,
  resolveActiveRootSessionId,
  resolveAutoReadPlan,
  resolveBotInboxTargetSessionId,
  resolveSenderDisplayState,
  sessionHasOtherOpenInboxCard,
  shouldEmbedBotChatInInbox,
  visualKindOfInboxItem,
} from './inbox-groups'

function makeItem(overrides: Partial<AgentInboxItem> = {}): AgentInboxItem {
  return {
    id: overrides.id ?? 'ibx-1',
    sessionId: overrides.sessionId ?? 's1',
    kind: overrides.kind ?? 'report',
    renderKind: overrides.renderKind ?? 'report',
    title: overrides.title ?? 'Title',
    taskTitle: overrides.taskTitle ?? 'Task',
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
    unread: overrides.unread ?? false,
    status: overrides.status ?? 'open',
    ...overrides,
  }
}

describe('inbox-groups', () => {
  const now = 10_000

  it('classifies todo, snoozed, and visual kinds accurately', () => {
    const hand = makeItem({ kind: 'hand_off' })
    const fail = makeItem({ kind: 'failed' })
    const multi = makeItem({
      kind: 'report',
      items: [{ id: 'a', title: 'Q1', choices: [{ id: 'y', title: 'Yes' }] }],
    })
    const snoozed = makeItem({ kind: 'hand_off', laterAt: now + 60_000 })
    const dueLater = makeItem({ kind: 'hand_off', laterAt: now - 1 })
    const doneHand = makeItem({ kind: 'hand_off', status: 'done' })
    const chosen = makeItem({ kind: 'default_chosen' })
    const report = makeItem({ kind: 'report' })

    expect(isTodoInboxItem(hand, now)).toBe(true)
    expect(isTodoInboxItem(fail, now)).toBe(true)
    expect(isTodoInboxItem(multi, now)).toBe(true)
    expect(isTodoInboxItem(snoozed, now)).toBe(false)
    expect(isSnoozedInboxItem(snoozed, now)).toBe(true)
    expect(isTodoInboxItem(dueLater, now)).toBe(true)
    expect(isTodoInboxItem(doneHand, now)).toBe(false)
    expect(isTodoInboxItem(chosen, now)).toBe(false)
    expect(isTodoInboxItem(report, now)).toBe(false)

    expect(visualKindOfInboxItem(multi, 'session', false)).toBe('items')
    expect(visualKindOfInboxItem(fail, 'routine', false)).toBe('fail')
    expect(visualKindOfInboxItem(hand, 'routine', false)).toBe('hand')
    expect(visualKindOfInboxItem(chosen, 'session', false)).toBe('chosen')
    expect(visualKindOfInboxItem(report, 'session', false)).toBe('report')
    expect(visualKindOfInboxItem(report, 'bot', false)).toBe('bot')
    expect(visualKindOfInboxItem(null, 'session', true)).toBe('reminder')
  })

  it('keeps a sender in todo with its newest unhandled item, advancing to the next unhandled item after completion', () => {
    const olderTodo = makeItem({
      id: 'todo-1',
      kind: 'hand_off',
      title: 'Rotate token',
      createdAt: 2_000,
    })
    const newerTodo = makeItem({
      id: 'todo-2',
      kind: 'failed',
      title: 'Login expired',
      createdAt: 4_000,
    })
    const newestReport = makeItem({
      id: 'rep-3',
      kind: 'report',
      title: 'Weekly digest',
      createdAt: 5_000,
      unread: true,
    })

    // Unhandled todo beats a newer report and features the newest unhandled todo.
    const first = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [newestReport, newerTodo, olderTodo],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(first.baseGroup).toBe('todo')
    expect(first.primary?.id).toBe('todo-2')
    expect(first.activeTodos.map((i) => i.id)).toEqual(['todo-2', 'todo-1'])
    expect(first.earlier.map((i) => i.id)).toEqual(['rep-3', 'todo-1'])

    // Once todo-2 is marked done, the sender stays in todo and surfaces todo-1 next.
    const second = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [newestReport, { ...newerTodo, status: 'done' }, olderTodo],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(second.baseGroup).toBe('todo')
    expect(second.primary?.id).toBe('todo-1')
    expect(second.activeTodos.map((i) => i.id)).toEqual(['todo-1'])

    // Once both todos are done, the unread report moves the sender to news.
    const third = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [newestReport, { ...newerTodo, status: 'done' }, { ...olderTodo, status: 'done' }],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(third.baseGroup).toBe('news')
    expect(third.primary?.id).toBe('rep-3')
  })

  it('assigns snoozed items to later, settled todos to seen with isSettledTodo, and partitions with heldNewsKey & seenCollapsed', () => {
    const snoozed = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [makeItem({ id: 'snoozed-1', kind: 'hand_off', laterAt: now + 3_600_000 })],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(snoozed.baseGroup).toBe('later')
    expect(snoozed.laterAt).toBe(now + 3_600_000)

    const settled = resolveSenderDisplayState({
      senderKind: 'routine',
      items: [makeItem({ id: 'done-1', kind: 'hand_off', status: 'done', unread: false })],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      now,
    })
    expect(settled.baseGroup).toBe('seen')
    expect(settled.isSettledTodo).toBe(true)

    const rows = [
      { key: 'seen-held', baseGroup: 'seen' as const, latestAt: 500, laterAt: null },
      { key: 'seen-old', baseGroup: 'seen' as const, latestAt: 300, laterAt: null },
      { key: 'news-1', baseGroup: 'news' as const, latestAt: 400, laterAt: null },
      { key: 'later-late', baseGroup: 'later' as const, latestAt: 100, laterAt: now + 7_200_000 },
      { key: 'later-soon', baseGroup: 'later' as const, latestAt: 100, laterAt: now + 1_800_000 },
      { key: 'todo-1', baseGroup: 'todo' as const, latestAt: 200, laterAt: null },
    ]

    // Currently viewed news item marked read (`baseGroup: 'seen'`) stays in `news` while held.
    const withHold = partitionInboxSenders(rows, {
      heldNewsKey: 'seen-held',
      seenCollapsed: false,
    })
    expect(withHold.todo.map((r) => r.key)).toEqual(['todo-1'])
    expect(withHold.news.map((r) => r.key)).toEqual(['seen-held', 'news-1'])
    expect(withHold.later.map((r) => r.key)).toEqual(['later-soon', 'later-late'])
    expect(withHold.seen.map((r) => r.key)).toEqual(['seen-old'])
    expect(withHold.ordered.map((r) => r.key)).toEqual([
      'todo-1',
      'seen-held',
      'news-1',
      'later-soon',
      'later-late',
      'seen-old',
    ])

    // Leaving clears hold and collapsing seen omits seen rows from `ordered`.
    const collapsed = partitionInboxSenders(rows, {
      heldNewsKey: null,
      seenCollapsed: true,
    })
    expect(collapsed.news.map((r) => r.key)).toEqual(['news-1'])
    expect(collapsed.seen.map((r) => r.key)).toEqual(['seen-held', 'seen-old'])
    expect(collapsed.ordered.map((r) => r.key)).toEqual([
      'todo-1',
      'news-1',
      'later-soon',
      'later-late',
    ])
  })

  it('routes Bot Inbox cards to InboxMessageView, isolates cross-host session IDs, prioritizes mixed open cards, and holds chat across unread clear', () => {
    const bot = {
      id: 'bot-ops',
      mainSessionId: 's-main',
      defaultChatId: 'main',
      createdAt: 1_000,
      chats: [
        {
          id: 'main',
          kind: 'main' as const,
          sessionId: 's-main',
          title: '',
          archived: false,
          createdAt: 1_000,
          updatedAt: 1_000,
        },
        {
          id: 'tracker',
          kind: 'user' as const,
          sessionId: 's-tracker',
          title: 'Release Tracker',
          archived: false,
          createdAt: 2_000,
          updatedAt: 2_000,
        },
      ],
    }

    // Exact matches succeed; cross-host bare-ID collisions are strictly rejected.
    expect(isBotChatSessionId(bot, 's-main')).toBe(true)
    expect(isBotChatSessionId(bot, 's-tracker')).toBe(true)
    expect(isBotChatSessionId(bot, 's-webhook-work')).toBe(false)
    expect(isBotChatSessionId(null, 's-main')).toBe(false)
    expect(isBotChatSessionId(bot, 'kettu-host:host-b:s-main')).toBe(false)
    expect(isBotChatSessionId(bot, 'kettu-host:host-b:s-main', null)).toBe(false)
    expect(isBotChatSessionId(bot, 'kettu-host:host-b:s-main', 'host-a')).toBe(false)
    expect(isBotChatSessionId(bot, 'kettu-host:host-a:s-main', 'host-a')).toBe(true)

    const remoteBot = {
      ...bot,
      id: 'kettu-host:host-a:bot-ops',
      mainSessionId: 'kettu-host:host-a:s-main',
      chats: [{ ...bot.chats[0]!, sessionId: 'kettu-host:host-a:s-main' }],
    }
    expect(isBotChatSessionId(remoteBot, 'kettu-host:host-a:s-main', 'host-a')).toBe(true)
    expect(isBotChatSessionId(remoteBot, 'kettu-host:host-b:s-main', 'host-a')).toBe(false)
    expect(isBotChatSessionId(remoteBot, 'kettu-host:host-b:s-main', 'host-b')).toBe(false)
    expect(isBotChatSessionId(remoteBot, 's-main', 'host-a')).toBe(true)
    expect(isBotChatSessionId(remoteBot, 's-main', 'host-b')).toBe(false)
    expect(isBotChatSessionId(remoteBot, 's-main', null)).toBe(false)

    const isFromChat = (sid: string) => isBotChatSessionId(bot, sid, null)

    const webhookFailed = makeItem({
      id: 'ibx-webhook-fail',
      kind: 'failed',
      renderKind: 'decision',
      sessionId: 's-webhook-work',
      options: [
        { id: 'fix', title: 'Investigate and fix' },
        { id: 'ignore', title: 'Ignore' },
      ],
    })
    const mainHandOff = makeItem({
      id: 'ibx-main-ho',
      kind: 'hand_off',
      renderKind: 'question',
      sessionId: 's-main',
    })
    const mainChosen = makeItem({
      id: 'ibx-main-chosen',
      kind: 'default_chosen',
      renderKind: 'pick',
      sessionId: 's-main',
    })
    const reportWithOptions = makeItem({
      id: 'ibx-rep-opts',
      kind: 'report',
      renderKind: 'decision',
      sessionId: 's-main',
      createdAt: 2_000,
      options: [{ id: 'a', title: 'Option A' }],
    })
    const reportWithItems = makeItem({
      id: 'ibx-rep-items',
      kind: 'report',
      renderKind: 'report',
      sessionId: 's-main',
      items: [{ id: 'q1', title: 'Pick', choices: [{ id: 'y', title: 'Yes' }] }],
    })
    const workPlainReport = makeItem({
      id: 'ibx-work-rep',
      kind: 'report',
      renderKind: 'report',
      sessionId: 's-webhook-work',
      createdAt: 2_500,
    })
    const mainPlainReport = makeItem({
      id: 'ibx-main-rep',
      kind: 'report',
      renderKind: 'report',
      sessionId: 's-main',
      createdAt: 4_000,
      unread: true,
    })

    expect(isInboxCardItem(webhookFailed, false)).toBe(true)
    expect(isInboxCardItem(mainHandOff, true)).toBe(true)
    expect(isInboxCardItem(mainChosen, true)).toBe(true)
    expect(isInboxCardItem(reportWithOptions, true)).toBe(true)
    expect(isInboxCardItem(reportWithItems, true)).toBe(true)
    expect(isInboxCardItem(workPlainReport, false)).toBe(true)
    expect(isInboxCardItem(mainPlainReport, true)).toBe(false)

    // Webhook failed card -> InboxMessageView even with pending deliveries or unread chat.
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: webhookFailed,
        hasPendingDelivery: true,
        botUnread: true,
        isItemFromBotChat: isFromChat,
      }),
    ).toBe(false)

    // Open structured cards from bot_main -> InboxMessageView.
    for (const item of [mainHandOff, mainChosen, reportWithOptions, reportWithItems]) {
      expect(
        shouldEmbedBotChatInInbox({
          senderKind: 'bot',
          hasBot: true,
          latest: item,
          hasPendingDelivery: false,
          botUnread: false,
          isItemFromBotChat: isFromChat,
        }),
      ).toBe(false)
    }

    // Plain report from bot_work -> InboxMessageView; plain report from bot_main -> Bot live chat.
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: workPlainReport,
        hasPendingDelivery: false,
        botUnread: false,
        isItemFromBotChat: isFromChat,
      }),
    ).toBe(false)
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: mainPlainReport,
        hasPendingDelivery: false,
        botUnread: false,
        isItemFromBotChat: isFromChat,
      }),
    ).toBe(true)

    // Mixed messages: a newer plain bot_main report must NEVER swallow an older open interactive
    // card (`report` with options, `default_chosen`, or `bot_work` report).
    for (const openCard of [reportWithOptions, mainChosen, workPlainReport]) {
      const display = resolveSenderDisplayState({
        senderKind: 'bot',
        items: [mainPlainReport, openCard],
        hasDueReminder: false,
        dueReminderAt: 0,
        hasPendingDelivery: false,
        isMuted: false,
        botUnread: false,
        isItemFromBotChat: isFromChat,
        now,
      })
      expect(display.primary?.id).toBe(openCard.id)
      // Even if a caller passes the plain report as `latest` while `openCard` is in `items`,
      // Bot chat is still suppressed so the open interactive card stays reachable.
      expect(
        shouldEmbedBotChatInInbox({
          senderKind: 'bot',
          hasBot: true,
          latest: mainPlainReport,
          items: [mainPlainReport, openCard],
          hasPendingDelivery: false,
          botUnread: false,
          isItemFromBotChat: isFromChat,
        }),
      ).toBe(false)
    }

    // Pending worktree delivery with no Inbox card -> embeds Bot live chat.
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: null,
        hasPendingDelivery: true,
        botUnread: false,
        isItemFromBotChat: isFromChat,
      }),
    ).toBe(true)

    // Continuous state transition: settled card + botUnread opens Bot chat and holds it open when
    // clearing botUnread on view; a newly arriving open card immediately switches back to the card,
    // and leaving + returning to the settled card shows InboxMessageView.
    const settledFailed = { ...webhookFailed, status: 'done' as const }
    const senderKey = 'local:bot:bot-ops'
    const step1Embeds = shouldEmbedBotChatInInbox({
      senderKind: 'bot',
      hasBot: true,
      latest: settledFailed,
      hasPendingDelivery: false,
      botUnread: true,
      isItemFromBotChat: isFromChat,
      keepBotChatOpen: false,
    })
    expect(step1Embeds).toBe(true)
    const heldAfterOpen = nextHeldBotChatSenderKey({
      readingVisible: true,
      senderKey,
      embedsBotChat: step1Embeds,
    })
    expect(heldAfterOpen).toBe(senderKey)

    // `botUnread` clears to false while staying on the same sender -> stays in Bot live chat.
    const step2Embeds = shouldEmbedBotChatInInbox({
      senderKind: 'bot',
      hasBot: true,
      latest: settledFailed,
      hasPendingDelivery: false,
      botUnread: false,
      isItemFromBotChat: isFromChat,
      keepBotChatOpen: heldAfterOpen === senderKey,
    })
    expect(step2Embeds).toBe(true)

    // A new open card arrives while chat is held -> switches immediately to InboxMessageView and
    // releases the chat hold.
    const step3Embeds = shouldEmbedBotChatInInbox({
      senderKind: 'bot',
      hasBot: true,
      latest: webhookFailed,
      items: [webhookFailed, settledFailed],
      hasPendingDelivery: false,
      botUnread: false,
      isItemFromBotChat: isFromChat,
      keepBotChatOpen: heldAfterOpen === senderKey,
    })
    expect(step3Embeds).toBe(false)
    expect(
      nextHeldBotChatSenderKey({
        readingVisible: true,
        senderKey,
        embedsBotChat: step3Embeds,
      }),
    ).toBeNull()

    // Switching away releases the hold, so returning later to the settled card shows InboxMessageView.
    const heldAfterLeave = nextHeldBotChatSenderKey({
      readingVisible: false,
      senderKey,
      embedsBotChat: true,
    })
    expect(heldAfterLeave).toBeNull()
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: settledFailed,
        hasPendingDelivery: false,
        botUnread: false,
        isItemFromBotChat: isFromChat,
        keepBotChatOpen: heldAfterLeave === senderKey,
      }),
    ).toBe(false)

    // Settled card + pending delivery embeds Bot live chat.
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: settledFailed,
        hasPendingDelivery: true,
        botUnread: false,
        isItemFromBotChat: isFromChat,
      }),
    ).toBe(true)

    // Non-bot senders never embed Bot chat.
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'session',
        hasBot: true,
        latest: null,
        hasPendingDelivery: false,
        botUnread: false,
        isItemFromBotChat: isFromChat,
      }),
    ).toBe(false)
  })

  it('resolves active root sessions with ancestor archive checks and binds each Bot sender to at most one consistent target', () => {
    const bot = {
      id: 'bot-ops',
      mainSessionId: 's-main',
      defaultChatId: 'main',
      createdAt: 1_000,
      chats: [
        {
          id: 'main',
          kind: 'main' as const,
          sessionId: 's-main',
          title: '',
          archived: false,
          createdAt: 1_000,
          updatedAt: 1_000,
        },
        {
          id: 'tracker',
          kind: 'user' as const,
          sessionId: 's-tracker',
          title: 'Release Tracker',
          archived: false,
          createdAt: 2_000,
          updatedAt: 2_000,
        },
      ],
    }
    const sessionsById = {
      's-main': { id: 's-main', parentId: null, archivedAt: null },
      's-tracker': { id: 's-tracker', parentId: null, archivedAt: null },
      's-webhook': { id: 's-webhook', parentId: null, archivedAt: null },
      's-webhook-child': { id: 's-webhook-child', parentId: 's-webhook', archivedAt: null },
      's-archived-root': { id: 's-archived-root', parentId: null, archivedAt: 5_000 },
      's-child-of-archived': {
        id: 's-child-of-archived',
        parentId: 's-archived-root',
        archivedAt: null,
      },
      's-grandchild-of-archived': {
        id: 's-grandchild-of-archived',
        parentId: 's-child-of-archived',
        archivedAt: null,
      },
    }

    // Active root resolution walks active chains and returns null if any ancestor is archived.
    expect(resolveActiveRootSessionId('s-webhook-child', sessionsById)).toBe('s-webhook')
    expect(resolveActiveRootSessionId('s-archived-root', sessionsById)).toBeNull()
    expect(resolveActiveRootSessionId('s-child-of-archived', sessionsById)).toBeNull()
    expect(resolveActiveRootSessionId('s-grandchild-of-archived', sessionsById)).toBeNull()
    expect(
      resolveActiveRootSessionId('s-missing', sessionsById, { requirePresent: true }),
    ).toBeNull()
    expect(resolveActiveRootSessionId('s-missing', sessionsById)).toBe('s-missing')

    // Open webhook bot_work card binds strictly to itself (never s-main or s-tracker).
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-webhook',
        latest: makeItem({
          kind: 'failed',
          renderKind: 'decision',
          status: 'open',
          sessionId: 's-webhook',
        }),
        hasPendingDelivery: false,
        bot,
        sessionsById,
      }),
    ).toBe('s-webhook')
    // Child session under active root rolls up to that root; archived ancestor returns null.
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-webhook-child',
        latest: makeItem({
          kind: 'failed',
          renderKind: 'decision',
          status: 'open',
          sessionId: 's-webhook-child',
        }),
        bot,
        sessionsById,
      }),
    ).toBe('s-webhook')
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-grandchild-of-archived',
        latest: makeItem({
          kind: 'failed',
          renderKind: 'decision',
          status: 'open',
          sessionId: 's-grandchild-of-archived',
        }),
        bot,
        sessionsById,
      }),
    ).toBeNull()
    // Missing ancestor above a loaded session stops at the highest loaded non-archived node,
    // matching the session tree's root resolution even when requirePresent is true.
    const orphanSessions = {
      ...sessionsById,
      's-orphan-child': { id: 's-orphan-child', parentId: 's-missing-parent', archivedAt: null },
    }
    expect(
      resolveActiveRootSessionId('s-orphan-child', orphanSessions, { requirePresent: true }),
    ).toBe('s-orphan-child')
    // Parallel bot_main chat binds strictly to itself (not s-main).
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-tracker',
        latest: makeItem({
          kind: 'report',
          renderKind: 'report',
          status: 'open',
          sessionId: 's-tracker',
        }),
        bot,
        sessionsById,
      }),
    ).toBe('s-tracker')
    // Missing or archived sessionId stays on its own `inbox:` key (null), never leaking onto s-main.
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-unloaded',
        latest: makeItem({
          kind: 'failed',
          renderKind: 'decision',
          status: 'open',
          sessionId: 's-unloaded',
        }),
        bot,
        sessionsById,
      }),
    ).toBeNull()
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-archived-root',
        latest: makeItem({
          kind: 'failed',
          renderKind: 'decision',
          status: 'open',
          sessionId: 's-archived-root',
        }),
        bot,
        sessionsById,
      }),
    ).toBeNull()
    // Settled historical webhook card + new pending delivery ignores the stale webhook session and
    // binds consistently to the Bot's displayed chat session.
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-webhook',
        latest: makeItem({
          kind: 'failed',
          renderKind: 'decision',
          status: 'done',
          sessionId: 's-webhook',
        }),
        hasPendingDelivery: true,
        shownChatSessionId: 's-tracker',
        bot,
        sessionsById,
      }),
    ).toBe('s-tracker')
    // Open plain bot_main report + pending delivery binds to the shown Bot chat (s-tracker),
    // never hijacked by the plain report's own sessionId (s-main).
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-main',
        latest: makeItem({
          kind: 'report',
          renderKind: 'report',
          status: 'open',
          sessionId: 's-main',
        }),
        hasPendingDelivery: true,
        shownChatSessionId: 's-tracker',
        bot,
        sessionsById,
        isItemFromBotChat: (sid) => sid === 's-main' || sid === 's-tracker',
        now: 10_000,
      }),
    ).toBe('s-tracker')
    // Snoozed old decision card + pending delivery also binds to the shown Bot chat (s-tracker).
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: 's-webhook',
        latest: makeItem({
          kind: 'failed',
          renderKind: 'decision',
          status: 'open',
          laterAt: 50_000,
          sessionId: 's-webhook',
        }),
        hasPendingDelivery: true,
        shownChatSessionId: 's-tracker',
        bot,
        sessionsById,
        isItemFromBotChat: (sid) => sid === 's-main' || sid === 's-tracker',
        now: 10_000,
      }),
    ).toBe('s-tracker')
    // Pure pending delivery (no Inbox item) binds to the Bot's single default/shown chat.
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: null,
        latest: null,
        hasPendingDelivery: true,
        bot,
        sessionsById,
      }),
    ).toBe('s-main')
  })

  it('strictly prioritizes open interactive cards over plain bot_work reports and excludes active snoozes', () => {
    const now = 20_000
    const isFromChat = (sid: string) => sid === 's-main'
    const openInteractive = makeItem({
      id: 'interactive-opt',
      sessionId: 's-main',
      kind: 'report',
      renderKind: 'decision',
      status: 'open',
      unread: false,
      createdAt: 1_000,
      options: [{ id: 'ship', title: 'Ship' }],
    })
    const newerWorkReport = makeItem({
      id: 'work-report',
      sessionId: 's-work',
      kind: 'report',
      renderKind: 'report',
      status: 'open',
      unread: true,
      createdAt: 5_000,
    })

    expect(isInteractiveInboxCardItem(openInteractive)).toBe(true)
    expect(isInteractiveInboxCardItem(newerWorkReport)).toBe(false)
    expect(isActiveOpenInteractiveCard(openInteractive, now)).toBe(true)
    expect(isActiveOpenInboxCard(newerWorkReport, false, now)).toBe(true)

    // Newer unread plain bot_work report must NOT push an open interactive card into read-only earlier.
    const mixedNews = resolveSenderDisplayState({
      senderKind: 'bot',
      items: [newerWorkReport, openInteractive],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      isItemFromBotChat: isFromChat,
      now,
    })
    expect(mixedNews.baseGroup).toBe('news')
    expect(mixedNews.primary?.id).toBe('interactive-opt')
    expect(mixedNews.earlier.map((m) => m.id)).toEqual(['work-report'])

    // Snoozed old decision card (laterAt > now) does NOT block embedding Bot chat on new botUnread
    // or pending delivery, while still rendering as a card when opened directly without them.
    const snoozedDecision = makeItem({
      id: 'snoozed-dec',
      sessionId: 's-work',
      kind: 'failed',
      renderKind: 'decision',
      status: 'open',
      laterAt: now + 60_000,
      options: [{ id: 'retry', title: 'Retry' }],
    })
    expect(isActiveOpenInboxCard(snoozedDecision, false, now)).toBe(false)
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: snoozedDecision,
        items: [snoozedDecision],
        hasPendingDelivery: false,
        botUnread: true,
        isItemFromBotChat: isFromChat,
        now,
      }),
    ).toBe(true)
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: snoozedDecision,
        items: [snoozedDecision],
        hasPendingDelivery: true,
        botUnread: false,
        isItemFromBotChat: isFromChat,
        now,
      }),
    ).toBe(true)
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: snoozedDecision,
        items: [snoozedDecision],
        hasPendingDelivery: false,
        botUnread: false,
        isItemFromBotChat: isFromChat,
        now,
      }),
    ).toBe(false)
  })

  it('suppresses markSessionUnread while unshown open cards remain and scopes embedded chat auto-read to shown chat', () => {
    const isFromChat = (sid: string) => sid === 's-main' || sid === 's-tracker'
    const cardA = makeItem({
      id: 'card-a',
      sessionId: 's-work',
      kind: 'failed',
      renderKind: 'decision',
      status: 'open',
      unread: true,
    })
    const cardB = makeItem({
      id: 'card-b',
      sessionId: 's-work',
      kind: 'hand_off',
      renderKind: 'question',
      status: 'open',
      unread: true,
    })
    const settledPlain = makeItem({
      id: 'plain-done',
      sessionId: 's-work',
      kind: 'report',
      renderKind: 'report',
      status: 'done',
      unread: true,
    })

    // Hidden open card in earlier -> Bot card reader marks only primary, suppresses markSessionUnread.
    const withHiddenOpen = resolveAutoReadPlan({
      senderKind: 'bot',
      hostId: null,
      latest: cardA,
      earlier: [cardB, settledPlain],
      embedsBotChat: false,
      senderSessionId: 's-work',
      shownBotChatSessionId: null,
      isItemFromBotChat: isFromChat,
      isSessionUnread: () => true,
    })
    expect(withHiddenOpen).toEqual({ itemIds: ['card-a'], sessionId: null })

    // Even without open cards in earlier, an unread item on the same session suppresses markSessionUnread;
    // when earlier only has already-read items, both primary and session are marked read.
    const withUnreadEarlierSameSession = resolveAutoReadPlan({
      senderKind: 'bot',
      hostId: null,
      latest: cardA,
      earlier: [settledPlain],
      embedsBotChat: false,
      senderSessionId: 's-work',
      shownBotChatSessionId: null,
      isItemFromBotChat: isFromChat,
      isSessionUnread: () => true,
    })
    expect(withUnreadEarlierSameSession).toEqual({ itemIds: ['card-a'], sessionId: null })

    const withoutHiddenUnread = resolveAutoReadPlan({
      senderKind: 'bot',
      hostId: null,
      latest: cardA,
      earlier: [{ ...settledPlain, unread: false }],
      embedsBotChat: false,
      senderSessionId: 's-work',
      shownBotChatSessionId: null,
      isItemFromBotChat: isFromChat,
      isSessionUnread: () => true,
    })
    expect(withoutHiddenUnread).toEqual({ itemIds: ['card-a'], sessionId: 's-work' })

    // Embedded Bot chat showing s-tracker must NOT mark unread plain report on s-main read.
    const mainPlain = makeItem({
      id: 'main-plain',
      sessionId: 's-main',
      kind: 'report',
      renderKind: 'report',
      status: 'open',
      unread: true,
    })
    const trackerPlain = makeItem({
      id: 'tracker-plain',
      sessionId: 's-tracker',
      kind: 'report',
      renderKind: 'report',
      status: 'open',
      unread: true,
    })
    const embeddedPlan = resolveAutoReadPlan({
      senderKind: 'bot',
      hostId: null,
      latest: mainPlain,
      earlier: [trackerPlain],
      embedsBotChat: true,
      senderSessionId: 's-main',
      shownBotChatSessionId: 's-tracker',
      isItemFromBotChat: isFromChat,
      isSessionUnread: (sid) => sid === 's-tracker',
    })
    expect(embeddedPlan).toEqual({ itemIds: ['tracker-plain'], sessionId: 's-tracker' })
  })

  it('keeps featured open interactive Bot card stable across auto-read without cascading to earlier cards or other chats', () => {
    const now = 30_000
    const isFromChat = (sid: string) => sid === 's-main'
    const i2 = makeItem({
      id: 'opt-2',
      sessionId: 's-work-2',
      kind: 'report',
      renderKind: 'decision',
      status: 'open',
      unread: true,
      createdAt: 2_000,
      options: [{ id: 'a', title: 'Option A' }],
    })
    const i1 = makeItem({
      id: 'opt-1',
      sessionId: 's-work-1',
      kind: 'report',
      renderKind: 'decision',
      status: 'open',
      unread: true,
      createdAt: 1_000,
      options: [{ id: 'b', title: 'Option B' }],
    })
    const mainPlain = makeItem({
      id: 'main-report',
      sessionId: 's-main',
      kind: 'report',
      renderKind: 'report',
      status: 'open',
      unread: true,
      createdAt: 3_000,
    })

    // Step 1: initial open picks i2 (newest open interactive) and marks ONLY i2 read.
    const step1 = resolveSenderDisplayState({
      senderKind: 'bot',
      items: [mainPlain, i2, i1],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      isItemFromBotChat: isFromChat,
      now,
    })
    expect(step1.primary?.id).toBe('opt-2')
    expect(
      resolveAutoReadPlan({
        senderKind: 'bot',
        hostId: null,
        latest: step1.primary,
        earlier: step1.earlier,
        embedsBotChat: false,
        senderSessionId: step1.primary?.sessionId ?? null,
        shownBotChatSessionId: null,
        isItemFromBotChat: isFromChat,
        isSessionUnread: () => true,
      }),
    ).toEqual({ itemIds: ['opt-2'], sessionId: null })

    // Step 2: after i2 becomes read, primary stays i2 (no rotation to i1, no cascading auto-read).
    const i2Read = { ...i2, unread: false }
    const step2 = resolveSenderDisplayState({
      senderKind: 'bot',
      items: [mainPlain, i2Read, i1],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      isItemFromBotChat: isFromChat,
      now,
    })
    expect(step2.primary?.id).toBe('opt-2')
    expect(step2.baseGroup).toBe('news')
    expect(
      resolveAutoReadPlan({
        senderKind: 'bot',
        hostId: null,
        latest: step2.primary,
        earlier: step2.earlier,
        embedsBotChat: false,
        senderSessionId: step2.primary?.sessionId ?? null,
        shownBotChatSessionId: null,
        isItemFromBotChat: isFromChat,
        isSessionUnread: () => true,
      }),
    ).toEqual({ itemIds: [], sessionId: null })

    // Step 3: settling i2 advances primary to i1 (still unread) without touching mainPlain.
    const step3 = resolveSenderDisplayState({
      senderKind: 'bot',
      items: [mainPlain, { ...i2Read, status: 'done' }, i1],
      hasDueReminder: false,
      dueReminderAt: 0,
      hasPendingDelivery: false,
      isMuted: false,
      botUnread: false,
      isItemFromBotChat: isFromChat,
      now,
    })
    expect(step3.primary?.id).toBe('opt-1')
    expect(
      resolveAutoReadPlan({
        senderKind: 'bot',
        hostId: null,
        latest: step3.primary,
        earlier: step3.earlier,
        embedsBotChat: false,
        senderSessionId: step3.primary?.sessionId ?? null,
        shownBotChatSessionId: null,
        isItemFromBotChat: isFromChat,
        isSessionUnread: () => true,
      }),
    ).toEqual({ itemIds: ['opt-1'], sessionId: 's-work-1' })
  })

  it('detects other open Inbox cards on the same session and aligns snooze wake-up across reader and target binding', () => {
    const isFromChat = (sid: string) => sid === 's-main'
    const card1 = makeItem({
      id: 'c1',
      sessionId: 's-work',
      botId: 'bot-ops',
      sender: { kind: 'bot', id: 'bot-ops' },
      kind: 'failed',
      renderKind: 'decision',
      status: 'open',
    })
    const card2 = makeItem({
      id: 'c2',
      sessionId: 's-work',
      botId: 'bot-ops',
      sender: { kind: 'bot', id: 'bot-ops' },
      kind: 'hand_off',
      renderKind: 'question',
      status: 'open',
    })
    const plainMain = makeItem({
      id: 'r-main',
      sessionId: 's-main',
      botId: 'bot-ops',
      sender: { kind: 'bot', id: 'bot-ops' },
      kind: 'report',
      renderKind: 'report',
      status: 'open',
    })
    expect(
      sessionHasOtherOpenInboxCard({
        byId: { c1: card1, c2: card2 },
        hosts: { c1: null, c2: null },
        sessionId: 's-work',
        hostId: null,
        excludeItemId: 'c1',
        isItemFromBotChat: (item) => isFromChat(item.sessionId),
      }),
    ).toBe(true)
    expect(
      sessionHasOtherOpenInboxCard({
        byId: { c1: card1, c2: { ...card2, status: 'done' }, 'r-main': plainMain },
        hosts: { c1: null, c2: null, 'r-main': null },
        sessionId: 's-work',
        hostId: null,
        excludeItemId: 'c1',
        isItemFromBotChat: (item) => isFromChat(item.sessionId),
      }),
    ).toBe(false)
    // Different host with the same raw sessionId must not match.
    expect(
      sessionHasOtherOpenInboxCard({
        byId: { c2: card2 },
        hosts: { c2: 'host-other' },
        sessionId: 's-work',
        hostId: null,
        excludeItemId: 'c1',
        isItemFromBotChat: (item) => isFromChat(item.sessionId),
      }),
    ).toBe(false)

    // Snooze expiration boundary: at wakeAt - 1 both reader and target use Bot chat; at wakeAt
    // both switch simultaneously to the unsnoozed bot_work card.
    const wakeAt = 40_000
    const snoozed = { ...card1, laterAt: wakeAt }
    const bot = {
      id: 'bot-ops',
      mainSessionId: 's-main',
      defaultChatId: 'main',
      createdAt: 1_000,
      chats: [
        {
          id: 'main',
          kind: 'main' as const,
          sessionId: 's-main',
          title: '',
          archived: false,
          createdAt: 1_000,
          updatedAt: 1_000,
        },
      ],
    }
    const sessionsById = {
      's-main': { id: 's-main', parentId: null, archivedAt: null },
      's-work': { id: 's-work', parentId: null, archivedAt: null },
    }
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: snoozed,
        items: [snoozed],
        hasPendingDelivery: true,
        botUnread: false,
        isItemFromBotChat: isFromChat,
        now: wakeAt - 1,
      }),
    ).toBe(true)
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: snoozed.sessionId,
        latest: snoozed,
        hasPendingDelivery: true,
        shownChatSessionId: 's-main',
        bot,
        sessionsById,
        isItemFromBotChat: isFromChat,
        now: wakeAt - 1,
      }),
    ).toBe('s-main')
    expect(
      shouldEmbedBotChatInInbox({
        senderKind: 'bot',
        hasBot: true,
        latest: snoozed,
        items: [snoozed],
        hasPendingDelivery: true,
        botUnread: false,
        isItemFromBotChat: isFromChat,
        now: wakeAt,
      }),
    ).toBe(false)
    expect(
      resolveBotInboxTargetSessionId({
        sessionId: snoozed.sessionId,
        latest: snoozed,
        hasPendingDelivery: true,
        shownChatSessionId: 's-main',
        bot,
        sessionsById,
        isItemFromBotChat: isFromChat,
        now: wakeAt,
      }),
    ).toBe('s-work')
  })
})

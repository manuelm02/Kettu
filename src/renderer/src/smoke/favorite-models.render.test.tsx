// The Models table shows only the favorites it can name right now, so what it saves is checked
// against what the host keeps: no change made from it may lose a favorite it does not show.

import { act, cleanup, render, screen, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import { reorderPinnedModels, type AgentOptions, type HostParams } from '@shared/agent-host'
import type { HostRequest } from '@renderer/lib/host'
import type { HostInfo } from '@shared/remote/host-admin'
import type { AgentId, ConfigOption } from '@shared/thread'
import { applyLanguage } from '@renderer/lib/i18n'
import { modelLists, visibleMainModels } from '@renderer/features/session/composer/model-list'
import { FavoriteModelsGroup } from '@renderer/features/settings/favorite-models'
import * as sortable from '@renderer/features/sidebar/sortable-list'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useAgentsStore } from '@renderer/stores/agents'
import { HostScopeContext, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { seedStores, settle } from './fixtures'

const AGENT: AgentId = 'opencode'
const OTHER = 'other-host'

const models = (...ids: string[]): ConfigOption[] => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: ids[0]!,
    choices: ids.map((id) => ({ value: id, name: id })),
  },
]

type Move = Parameters<typeof sortable.SortableList>[0]['onMove']

/**
 * The table over a host that keeps `pinned` and reports only `shown`: this computer, or with `info`
 * another one that says so of itself.
 */
async function mount(pinned: string[], shown: string[], info?: Partial<HostInfo>) {
  applyLanguage('en')
  seedStores()
  const host = { pinned, shown }
  const publish = () =>
    act(() => {
      const byId: Partial<Record<AgentId, AgentOptions>> = {
        [AGENT]: {
          agentId: AGENT,
          config: models(...host.shown),
          remembered: {},
          levels: {},
          pinned: [...host.pinned],
          observedAt: 1,
        },
      }
      useAgentOptionsStore.setState(info ? { hosts: { [OTHER]: byId } } : { loaded: true, byId })
    })
  publish()
  useAgentProvidersStore.setState({
    byHost: {
      [info ? OTHER : '__local__']: { providers: [], configs: {}, loaded: true, loading: false },
    },
  })

  // As the host answers these two; its own tests hold it to the same.
  const answer = async (method: string, params: unknown) => {
    if (method === 'agents.setPinnedModels') {
      const p = params as HostParams<'agents.setPinnedModels'>
      host.pinned = p.reorder ? reorderPinnedModels(host.pinned, p.models) : p.models
    } else if (method === 'agents.pinModel') {
      const p = params as HostParams<'agents.pinModel'>
      host.pinned = host.pinned.filter((model) => model !== p.model)
      if (p.pinned) host.pinned.push(p.model)
    } else return new Promise(() => {})
  }
  const request = answer as unknown as HostRequest

  // The list's gesture is dnd-kit's and needs a real layout; a drop reaches the table through here.
  let drop: Move = () => {}
  vi.spyOn(sortable, 'SortableList').mockImplementation(({ onMove, children }) => {
    drop = onMove
    return <>{children}</>
  })
  const other = info && {
    hostId: OTHER,
    useInfoStore: create(() => ({ info: info as HostInfo })),
  }
  render(
    <HostScopeContext value={{ ...LOCAL_SCOPE, request, ...other }}>
      <FavoriteModelsGroup status={useAgentsStore.getState().byId[AGENT]!} />
    </HostScopeContext>,
  )
  await settle()
  return {
    host,
    publish,
    drop: async (...args: Parameters<Move>) => {
      await act(async () => drop(...args))
      publish()
    },
    toggle: async (name: string) => {
      await act(async () => {
        fireEvent.click(screen.getByRole('switch', { name }))
      })
      publish()
    },
  }
}

afterEach(() => {
  cleanup()
  LOCAL_SCOPE.useSettingsStore.setState({
    settings: {
      ...LOCAL_SCOPE.useSettingsStore.getState().settings,
      hiddenModels: {},
    },
  })
  vi.restoreAllMocks()
})

describe('the favorite models a table cannot show', () => {
  it('stay in place when the shown ones are dragged', async () => {
    const table = await mount(['a', 'hidden', 'b'], ['a', 'b', 'c'])
    await table.drop(0, 1, 'a')
    expect(table.host.pinned).toEqual(['b', 'hidden', 'a'])
  })

  it('stay when a shown one is added or removed', async () => {
    const table = await mount(['a', 'hidden', 'b'], ['a', 'b', 'c'])
    await table.toggle('c')
    expect(table.host.pinned).toEqual(['a', 'hidden', 'b', 'c'])
    await table.toggle('a')
    expect(table.host.pinned).toEqual(['hidden', 'b', 'c'])
  })

  it('count toward the most an agent may have', async () => {
    const hidden = Array.from({ length: 7 }, (_, i) => `hidden-${i + 1}`)
    const table = await mount([...hidden, 'a'], ['a', 'b'])
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: 'b' }).disabled).toBe(true)
    await table.toggle('a')
    expect(table.host.pinned).toEqual(hidden)
  })

  it('stay when another window changed the favorites before the save arrived', async () => {
    const table = await mount(['a', 'b', 'c'], ['a', 'b', 'c', 'd'])
    // This window has not heard of either change yet.
    table.host.pinned = ['a', 'c', 'd']
    await table.drop(0, 2, 'a')
    expect(table.host.pinned).toEqual(['c', 'a', 'd'])
  })

  it('stay when the list changed under the pointer', async () => {
    const table = await mount(['a', 'b', 'c'], ['a', 'b', 'c'])
    // Picked up as the first of three; `a` then stops being reported, so `b` leads the list.
    table.host.shown = ['b', 'c']
    table.publish()
    await table.drop(0, 1, 'a')
    expect(table.host.pinned).toEqual(['a', 'b', 'c'])
  })
})

describe('an older host that takes four favorite models', () => {
  it('is held to four', async () => {
    const older = await mount(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e'], {
      pinnedModels: true,
    })
    const e = () => screen.getByRole<HTMLButtonElement>('switch', { name: 'e' })
    expect(e().disabled).toBe(true)
    await older.toggle('a')
    expect(e().disabled).toBe(false)
  })

  it('leaves a host that says eight free to take more', async () => {
    const newer = await mount(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'e'], {
      pinnedModels: true,
      maxPinnedModels: 8,
    })
    await newer.toggle('e')
    expect(newer.host.pinned).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})

describe('per-agent hidden models in model lists and settings table', () => {
  const choices = [
    { value: 'opencode/claude-sonnet-4-5', name: 'opencode/Claude Sonnet 4.5' },
    { value: 'opencode/gpt-5.4', name: 'opencode/GPT-5.4' },
    { value: 'openrouter/legacy-mini', name: 'openrouter/Legacy Mini' },
    { value: 'openrouter/unused-preview', name: 'openrouter/Unused Preview' },
  ]

  it('hides models from main and More models while preserving an existing session active model as Current', () => {
    const hidden = ['openrouter/legacy-mini', 'openrouter/unused-preview']

    // New session or switching models: hidden models are absent from main, more, and all.
    const fresh = modelLists(choices, undefined, { hidden, keepCurrentHidden: false })
    expect(fresh.all.map((m) => m.value)).toEqual([
      'opencode/claude-sonnet-4-5',
      'opencode/gpt-5.4',
    ])
    expect(fresh.more).toEqual([])
    expect(fresh.hiddenCount).toBe(2)

    // New session with a stale hidden default/remembered value does not resurrect it as chosen.
    const newSessionWithHiddenDefault = modelLists(choices, 'openrouter/legacy-mini', {
      hidden,
      keepCurrentHidden: false,
    })
    expect(newSessionWithHiddenDefault.chosen).toBeNull()
    expect(newSessionWithHiddenDefault.extra).toBeNull()

    // Existing session explicitly using a hidden model keeps it identifiable as trailing extra (`Current`) without leaking into `more`.
    const existingSession = modelLists(choices, 'openrouter/legacy-mini', {
      hidden,
      keepCurrentHidden: true,
    })
    expect(existingSession.chosen?.value).toBe('openrouter/legacy-mini')
    expect(existingSession.hiddenChosen).toBe(true)
    expect(existingSession.more).toEqual([])
    const shown = visibleMainModels(existingSession)
    expect(shown.extra?.value).toBe('openrouter/legacy-mini')
    expect(shown.models.map((m) => m.value)).toEqual([
      'opencode/claude-sonnet-4-5',
      'opencode/gpt-5.4',
      'openrouter/legacy-mini',
    ])
  })

  it('preserves unseen favorites and unseen hidden models when hiding a shown favorite', async () => {
    let savedHidden: string[] = ['unseen-hidden']
    LOCAL_SCOPE.useSettingsStore.setState({
      settings: {
        ...LOCAL_SCOPE.useSettingsStore.getState().settings,
        hiddenModels: { [AGENT]: [...savedHidden] },
      },
    })
    vi.spyOn(LOCAL_SCOPE.useSettingsStore.getState(), 'update').mockImplementation(
      async (patch) => {
        if (patch.hiddenModels && AGENT in patch.hiddenModels) {
          const entry = patch.hiddenModels[AGENT]
          savedHidden = entry ? [...entry] : []
          LOCAL_SCOPE.useSettingsStore.setState({
            settings: {
              ...LOCAL_SCOPE.useSettingsStore.getState().settings,
              hiddenModels: savedHidden.length > 0 ? { [AGENT]: savedHidden } : {},
            },
          })
        }
      },
    )

    const table = await mount(['a', 'unseen-fav'], ['a', 'b', 'c'])
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Hide a from model menu' }))
    })
    table.publish()
    expect(table.host.pinned).toEqual(['unseen-fav'])
    expect(savedHidden).toEqual(['unseen-hidden', 'a'])

    // Restore all hidden models via header button.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show 1 hidden' }))
    })
    expect(savedHidden).toEqual([])
  })
})

import { useMemo } from 'react'
import type { AgentOptions } from '@shared/agent-host'
import { EMPTY_HIDDEN_MODELS, isModelChoiceHidden } from '@shared/hidden-models'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  optionsOn,
  preparedFor,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { useAgentHiddenModels, useHostHiddenModels } from '@renderer/stores/host-scope'
import { modelLists } from '@renderer/features/session/composer/model-list'
import { isSelect } from '@renderer/features/session/composer/options'
import { preparedConfig, startConfig, withOwnModels } from './start-options'

/** The prepared session's config once its agent answered, else the cached options. */
function resolveStartConfig(
  entry: AgentOptions | undefined,
  picks: OptionValues | undefined,
  prepared: { config: readonly ConfigOption[] } | undefined,
  inheritedMode?: { optionId: string; value: string } | null,
  hidden: readonly string[] = EMPTY_HIDDEN_MODELS,
  explicitValues = false,
): ConfigOption[] | null {
  const build = (effectivePicks: OptionValues | undefined): ConfigOption[] | null => {
    if (prepared) {
      return preparedConfig(
        withOwnModels(prepared.config, entry),
        entry?.levels ?? {},
        effectivePicks,
        entry?.noLevels,
        entry?.speeds,
        entry?.noSpeeds,
      )
    }
    return entry ? startConfig(entry, effectivePicks, { startMode: true, inheritedMode }) : null
  }
  const base = build(picks)
  if (!base || hidden.length === 0) return base
  const modelOpt = base.find((o) => o.category === 'model' && isSelect(o))
  if (!modelOpt || !modelOpt.choices?.length) return base
  if (explicitValues && picks && typeof picks[modelOpt.id] === 'string') return base
  const selected = String(modelOpt.value)
  if (!isModelChoiceHidden(modelOpt.choices, hidden, selected)) return base
  const lists = modelLists(modelOpt.choices, undefined, {
    pinned: entry?.pinned,
    recent: entry?.recent,
    hidden,
    keepCurrentHidden: false,
  })
  const fallback = lists.main[0]?.value ?? lists.all[0]?.value
  if (!fallback || fallback === selected) return base
  return build({ ...(picks ?? {}), [modelOpt.id]: fallback })
}

/**
 * The options a new session with the agent on the host named starts with: its prepared session's
 * once it answered, else the cached ones with the agent's start mode (or inherited parent mode
 * for sub-sessions); null while neither is known.
 */
export function useStartConfig(
  agentId: AgentId | null,
  values?: OptionValues,
  hostId: string | null = null,
  inheritedMode?: { optionId: string; value: string } | null,
): ConfigOption[] | null {
  const entry = useAgentOptionsStore((s) => (agentId ? optionsOn(s, hostId)[agentId] : undefined))
  const picks = useAgentOptionsStore((s) => (agentId ? picksOf(s, hostId, agentId) : undefined))
  const prepared = useAgentOptionsStore((s) =>
    agentId ? preparedFor(s, hostId, agentId)?.summary?.prepared : undefined,
  )
  const hidden = useAgentHiddenModels(hostId, agentId)
  return useMemo(
    () =>
      resolveStartConfig(
        entry,
        values ?? picks,
        prepared,
        inheritedMode,
        hidden,
        values !== undefined,
      ),
    [entry, picks, prepared, values, inheritedMode, hidden],
  )
}

const EMPTY_START_MODELS: ReadonlyMap<AgentId, ConfigOption | undefined> = new Map()

/** The model each of the agents on the host named starts a new session with, as the options say. */
export function useStartModels(
  hostId: string | null,
  agentIds: readonly AgentId[],
): ReadonlyMap<AgentId, ConfigOption | undefined> {
  const active = agentIds.length > 0
  const entries = useAgentOptionsStore((s) => (active ? optionsOn(s, hostId) : null))
  const allPicks = useAgentOptionsStore((s) => (active ? s.picks : null))
  const prepared = useAgentOptionsStore((s) => (active ? s.prepared : null))
  const hiddenByAgent = useHostHiddenModels(hostId)
  return useMemo(() => {
    if (!active || !entries || !allPicks || !prepared) return EMPTY_START_MODELS
    return new Map(
      agentIds.map((id) => {
        const config = resolveStartConfig(
          entries[id],
          picksOf({ picks: allPicks }, hostId, id),
          preparedFor({ prepared }, hostId, id)?.summary?.prepared,
          null,
          hiddenByAgent[id] ?? EMPTY_HIDDEN_MODELS,
        )
        return [id, config?.find((o) => o.category === 'model' && isSelect(o))]
      }),
    )
  }, [active, entries, allPicks, prepared, hostId, agentIds, hiddenByAgent])
}

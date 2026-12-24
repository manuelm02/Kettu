// What the model menu says under the last of its models: a newer version of the agent that may bring
// more of them, new models only a session would list, and when the providers' models were read.

import { useCallback, useMemo, type ReactNode } from 'react'
import type { AgentStatus } from '@shared/agent-host'
import { updateOffer } from '@shared/agent-update-offer'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { HiddenModelsNote } from '@renderer/features/agents/hidden-models-note'
import { ModelsNeedSession, ModelsNeedUpdate } from '@renderer/features/agents/model-refresh'
import { MoreModelsFoot } from '@renderer/features/agents/provider-menu'
import { useModelsNeedSession } from '@renderer/features/agents/use-models-need-session'

/** The newer version of the agent that may list more models, or null. */
function versionWithModels(status: AgentStatus | undefined): string | null {
  if (!status || status.disabled || status.updateSkipped || status.updateChecksOff) return null
  // A gateway lists its own models, whatever the agent's version.
  if (status.account?.kind === 'gateway') return null
  const offer = updateOffer(status)
  // An update of Kettu's package alone leaves the agent, and so its models, as they are.
  if (offer) return offer.package?.versions ? null : offer.to
  return status.cli?.newerVersion ?? null
}

export function useModelNotes({
  hostId,
  agentId,
  status,
  providers,
  hiddenCount = 0,
  changeOpen,
}: {
  hostId: string | null
  agentId?: AgentId | null
  status: AgentStatus | undefined
  providers: readonly ModelProvider[]
  hiddenCount?: number
  changeOpen: (open: boolean) => void
}): {
  /** Under More models; undefined with nothing to say. */
  moreNote: ReactNode
  /** Without when they were read, for a menu without More models. */
  newerNote: (className?: string) => ReactNode
} {
  const version = versionWithModels(status)
  const needSession = useModelsNeedSession(hostId, status)
  const targetAgentId = agentId ?? status?.id ?? null
  const showHidden = Boolean(targetAgentId && hiddenCount > 0)
  const newerNote = useCallback(
    (className?: string) =>
      status || showHidden ? (
        <>
          {status && needSession && (
            <ModelsNeedSession
              hostId={hostId}
              status={status}
              onLeave={() => changeOpen(false)}
              className={className}
            />
          )}
          {status && version !== null && (
            <ModelsNeedUpdate
              hostId={hostId}
              status={status}
              version={version}
              onLeave={() => changeOpen(false)}
              className={className}
            />
          )}
          {showHidden && targetAgentId && (
            <HiddenModelsNote
              hostId={hostId}
              agentId={targetAgentId}
              count={hiddenCount}
              onLeave={() => changeOpen(false)}
              className={className}
            />
          )}
        </>
      ) : null,
    [hostId, status, needSession, version, showHidden, targetAgentId, hiddenCount, changeOpen],
  )
  const moreNote = useMemo(
    () =>
      needSession || version !== null || showHidden || providers.length > 0 ? (
        <>
          {newerNote()}
          {providers.length > 0 && <MoreModelsFoot hostId={hostId} providers={providers} />}
        </>
      ) : undefined,
    [hostId, providers, needSession, version, showHidden, newerNote],
  )
  return { moreNote, newerNote }
}

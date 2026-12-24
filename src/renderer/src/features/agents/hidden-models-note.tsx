import { Settings02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { FAVORITE_MODELS_ROW, openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'

/** Quiet footer line in the Model Picker / More models flyout when models are hidden. */
export function HiddenModelsNote({
  hostId,
  agentId,
  count,
  onLeave,
  className,
}: {
  hostId: string | null
  agentId: AgentId
  count: number
  onLeave: () => void
  className?: string
}) {
  const { t } = useTranslation('composer')
  if (count <= 0) return null
  const text = t('agentPicker.hiddenModels.count', { count })
  return (
    <div className={cn('flex items-center gap-2.5 text-muted-foreground', className)}>
      <span className="min-w-0 flex-1 truncate text-left" title={text}>
        {text}
      </span>
      <button
        type="button"
        className="kmp-link shrink-0"
        onClick={() => {
          onLeave()
          openHostSettingsRow(hostId, 'agents', agentId, FAVORITE_MODELS_ROW)
        }}
      >
        {t('agentPicker.hiddenModels.manage')}
      </button>
    </div>
  )
}

/** Empty-state card body when every model of an agent has been hidden by the user. */
export function AllModelsHiddenState({
  hostId,
  status,
  count,
  onLeave,
}: {
  hostId: string | null
  status: AgentStatus
  count: number
  onLeave: () => void
}) {
  const { t } = useTranslation('composer')
  return (
    <div className="kettu-agent-picker__state">
      <AgentMark agent={status.id} size={28} hostId={hostId} />
      <div className="kettu-agent-picker__state-title">
        {t('agentPicker.hiddenModels.allHiddenTitle')}
      </div>
      <div className="kettu-agent-picker__state-desc">
        {t('agentPicker.hiddenModels.allHiddenDesc', { agent: status.name, count })}
      </div>
      <button
        type="button"
        className="kettu-agent-picker__state-btn"
        onClick={() => {
          onLeave()
          openHostSettingsRow(hostId, 'agents', status.id, FAVORITE_MODELS_ROW)
        }}
      >
        <Glyph icon={Settings02Icon} size={14} />
        <span>{t('agentPicker.hiddenModels.manage')}</span>
      </button>
    </div>
  )
}

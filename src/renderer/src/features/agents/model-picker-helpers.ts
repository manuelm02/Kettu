import { harnessOf } from '@shared/agents'
import { resolveProviderRoute, routeUpstreamProtocol } from '@shared/agent-providers'
import type { ModelProvider, ProviderProtocol } from '@shared/providers'
import type { ConfigOption, SessionProviderView } from '@shared/thread'

const REASONING_MODEL_RE = /reasoner|thinking|\br1\b|\bo1\b|\bo3\b|\bo4\b/i

export function modelHasReasoning(
  modelId: string | null | undefined,
  provider?: ModelProvider,
): boolean {
  if (!modelId) return false
  const listed = provider?.models.find((m) => m.id === modelId)
  if (listed?.reasoning !== undefined) return listed.reasoning === true
  return REASONING_MODEL_RE.test(modelId)
}

export function resolveProviderProtocol(
  harnessId: ReturnType<typeof harnessOf>,
  activeProvider: SessionProviderView | null,
  activeProviderRecord: ModelProvider | undefined,
): ProviderProtocol {
  if (activeProvider?.protocol) return activeProvider.protocol
  if (activeProviderRecord) {
    const protocol = routeUpstreamProtocol(resolveProviderRoute(harnessId, activeProviderRecord))
    if (protocol) return protocol
  }
  return 'anthropic'
}

export function overlayConfig(
  base: readonly ConfigOption[],
  overrides: Readonly<Record<string, string | boolean>> | undefined,
): ConfigOption[] {
  if (!overrides || Object.keys(overrides).length === 0) return [...base]
  return base.map((opt) => (opt.id in overrides ? { ...opt, value: overrides[opt.id]! } : opt))
}

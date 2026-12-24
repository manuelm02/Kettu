import { isAgentId, type AgentId } from './thread'

/** Maximum hidden model IDs stored per agent in `settings.hiddenModels`. */
export const MAX_HIDDEN_MODELS_PER_AGENT = 500

/** Maximum length of a single stored model choice ID (matches `LIGHT_MODEL_CHARS`). */
export const MAX_HIDDEN_MODEL_CHARS = 200

export type HiddenModelsMap = Partial<Record<AgentId, string[]>>
export type HiddenModelsPatch = Partial<Record<AgentId, string[] | null>>

export interface ModelChoiceAliasLike {
  value: string
  shownAs?: string
}

export const EMPTY_HIDDEN_MODELS: readonly string[] = []

/** Whether `value` is a non-empty model choice string within bounds and free of NUL bytes. */
export function isValidHiddenModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed !== '' && trimmed.length <= MAX_HIDDEN_MODEL_CHARS && !trimmed.includes('\0')
}

/** Deduplicates, trims, and caps a list of hidden model IDs while preserving insertion order. */
export function normalizeHiddenModelList(list: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!isValidHiddenModelId(item)) continue
    const trimmed = item.trim()
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_HIDDEN_MODELS_PER_AGENT) break
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validates `hiddenModels` in a renderer settings patch (`null` or `[]` clears an agent). */
export function checkHiddenModelsPatch(value: unknown, path = 'hiddenModels'): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  for (const [agentId, entry] of Object.entries(value)) {
    if (!isAgentId(agentId)) return `"${path}.${agentId}" is not an agent id`
    if (entry === null) continue
    if (!Array.isArray(entry) || entry.length > MAX_HIDDEN_MODELS_PER_AGENT) {
      return `"${path}.${agentId}" must be null or a list of at most ${MAX_HIDDEN_MODELS_PER_AGENT} model ids`
    }
    for (const item of entry) {
      if (!isValidHiddenModelId(item)) {
        return `"${path}.${agentId}" contains an invalid model id`
      }
    }
  }
  return null
}

/** Reads persisted `hiddenModels` from `settings.json`, recording problems for invalid entries. */
export function readStoredHiddenModels(raw: unknown, problems: string[]): HiddenModelsMap {
  if (!isRecord(raw)) {
    problems.push('"hiddenModels" must be an object')
    return {}
  }
  const out: HiddenModelsMap = {}
  for (const [agentId, entry] of Object.entries(raw)) {
    if (!isAgentId(agentId)) {
      problems.push(`"hiddenModels.${agentId}" is not an agent id`)
      continue
    }
    if (!Array.isArray(entry) || entry.length > MAX_HIDDEN_MODELS_PER_AGENT) {
      problems.push(
        `"hiddenModels.${agentId}" must be a list of at most ${MAX_HIDDEN_MODELS_PER_AGENT} model ids`,
      )
      continue
    }
    const valid: string[] = []
    for (const item of entry) {
      if (!isValidHiddenModelId(item)) {
        problems.push(`"hiddenModels.${agentId}" contains an invalid model id`)
      } else {
        valid.push(item)
      }
    }
    const normalized = normalizeHiddenModelList(valid)
    if (normalized.length > 0) out[agentId] = normalized
  }
  return out
}

/** Merges a per-agent `hiddenModels` patch into an existing map; `null` or `[]` deletes the key. */
export function mergeHiddenModelsPatch(
  current: HiddenModelsMap | undefined,
  patch: HiddenModelsPatch,
): HiddenModelsMap {
  const next: HiddenModelsMap = { ...(current ?? {}) }
  for (const [agentId, entry] of Object.entries(patch) as [
    AgentId,
    string[] | null | undefined,
  ][]) {
    if (entry === undefined) continue
    if (entry === null) {
      delete next[agentId]
      continue
    }
    const normalized = normalizeHiddenModelList(entry)
    if (normalized.length === 0) delete next[agentId]
    else next[agentId] = normalized
  }
  return next
}

/** Referentially stable lookup of hidden model IDs for `agentId`. */
export function hiddenModelsFor(
  map: HiddenModelsMap | undefined,
  agentId: AgentId | null | undefined,
): readonly string[] {
  if (!map || !agentId) return EMPTY_HIDDEN_MODELS
  return map[agentId] ?? EMPTY_HIDDEN_MODELS
}

/** Canonical row value for `value` (`choice.shownAs ?? choice.value`). */
export function canonicalModelChoiceValue(
  choices: readonly ModelChoiceAliasLike[],
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined
  return choices.find((c) => c.value === value)?.shownAs ?? value
}

/** Builds the set of canonical row values hidden by `hidden` across `choices` (including aliases). */
export function hiddenCanonicalChoiceSet(
  choices: readonly ModelChoiceAliasLike[],
  hidden: readonly string[] | undefined,
): ReadonlySet<string> {
  if (!hidden || hidden.length === 0) return new Set()
  const out = new Set<string>()
  for (const raw of hidden) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    out.add(trimmed)
    const canonical = canonicalModelChoiceValue(choices, trimmed)
    if (canonical) out.add(canonical)
  }
  return out
}

/** Whether `value` (or its canonical `shownAs` row) is hidden for this agent. */
export function isModelChoiceHidden(
  choices: readonly ModelChoiceAliasLike[],
  hidden: readonly string[] | undefined,
  value: string | null | undefined,
): boolean {
  if (!value || !hidden || hidden.length === 0) return false
  const set = hiddenCanonicalChoiceSet(choices, hidden)
  const canonical = canonicalModelChoiceValue(choices, value) ?? value
  return set.has(value) || set.has(canonical)
}

/**
 * All stored values represented by a canonical row (`rowValue` itself plus any choices with
 * `shownAs === rowValue`) so unhiding a row clears every alias stored under it.
 */
export function choiceValuesForRow(
  choices: readonly ModelChoiceAliasLike[],
  rowValue: string,
): string[] {
  const out = new Set<string>([rowValue])
  for (const choice of choices) {
    if (choice.value === rowValue || choice.shownAs === rowValue) {
      out.add(choice.value)
    }
  }
  return [...out]
}

/**
 * Computes the next per-agent patch value (`string[]` or `null` when empty) when hiding or
 * showing `targets`.
 */
export function patchAgentHiddenModels(
  current: readonly string[] | undefined,
  targets: readonly string[],
  hide: boolean,
  choices: readonly ModelChoiceAliasLike[] = [],
): string[] | null {
  const expanded = targets.flatMap((target) => choiceValuesForRow(choices, target))
  const removeSet = new Set(expanded)
  const base = (current ?? []).filter((id) => !removeSet.has(id))
  const next = hide
    ? normalizeHiddenModelList([...base, ...targets])
    : normalizeHiddenModelList(base)
  return next.length > 0 ? next : null
}

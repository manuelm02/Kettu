import { describe, expect, it } from 'vitest'
import {
  checkHiddenModelsPatch,
  choiceValuesForRow,
  EMPTY_HIDDEN_MODELS,
  hiddenCanonicalChoiceSet,
  hiddenModelsFor,
  isModelChoiceHidden,
  isValidHiddenModelId,
  MAX_HIDDEN_MODEL_CHARS,
  MAX_HIDDEN_MODELS_PER_AGENT,
  mergeHiddenModelsPatch,
  normalizeHiddenModelList,
  patchAgentHiddenModels,
  readStoredHiddenModels,
} from './hidden-models'
import enComposer from './locales/en/composer.json'
import enSettings from './locales/en/settings.json'
import zhComposer from './locales/zh-CN/composer.json'
import zhSettings from './locales/zh-CN/settings.json'

describe('per-agent hidden models domain helpers', () => {
  it('validates individual model choice IDs and normalizes lists with deduplication and caps', () => {
    expect(isValidHiddenModelId('openai/gpt-5.4')).toBe(true)
    expect(isValidHiddenModelId('  anthropic/claude-sonnet-4-5  ')).toBe(true)
    expect(isValidHiddenModelId('')).toBe(false)
    expect(isValidHiddenModelId('   ')).toBe(false)
    expect(isValidHiddenModelId('bad\0id')).toBe(false)
    expect(isValidHiddenModelId('m'.repeat(MAX_HIDDEN_MODEL_CHARS + 1))).toBe(false)
    expect(isValidHiddenModelId(42)).toBe(false)

    expect(
      normalizeHiddenModelList(['  gpt-4o-mini ', 'gpt-4o-mini', '', 'claude-3-haiku']),
    ).toEqual(['gpt-4o-mini', 'claude-3-haiku'])

    const oversized = Array.from(
      { length: MAX_HIDDEN_MODELS_PER_AGENT + 10 },
      (_, i) => `model-${i}`,
    )
    expect(normalizeHiddenModelList(oversized)).toHaveLength(MAX_HIDDEN_MODELS_PER_AGENT)
  })

  it('validates renderer settings patches strictly', () => {
    expect(
      checkHiddenModelsPatch({
        opencode: ['openrouter/deepseek-r1', 'openai/gpt-4o-mini'],
        pi: null,
        codex: [],
      }),
    ).toBeNull()

    expect(checkHiddenModelsPatch(null)).toContain('must be an object')
    expect(checkHiddenModelsPatch([])).toContain('must be an object')
    expect(checkHiddenModelsPatch({ 'not an agent': ['m'] })).toContain('not an agent id')
    expect(checkHiddenModelsPatch({ opencode: 'gpt-4o' })).toContain('must be null or a list')
    expect(checkHiddenModelsPatch({ opencode: [''] })).toContain('invalid model id')
    expect(checkHiddenModelsPatch({ opencode: ['a\0b'] })).toContain('invalid model id')
    expect(
      checkHiddenModelsPatch({
        opencode: Array.from({ length: MAX_HIDDEN_MODELS_PER_AGENT + 1 }, (_, i) => `m-${i}`),
      }),
    ).toContain(`at most ${MAX_HIDDEN_MODELS_PER_AGENT}`)
  })

  it('reads stored settings.json hiddenModels and reports malformed entries', () => {
    const cleanProblems: string[] = []
    expect(
      readStoredHiddenModels(
        {
          opencode: ['  model-a ', 'model-b', 'model-a'],
          codex: [],
        },
        cleanProblems,
      ),
    ).toEqual({ opencode: ['model-a', 'model-b'] })
    expect(cleanProblems).toEqual([])

    const badProblems: string[] = []
    const parsed = readStoredHiddenModels(
      {
        opencode: ['valid-model', ''],
        'bad agent': ['x'],
      },
      badProblems,
    )
    expect(parsed).toEqual({ opencode: ['valid-model'] })
    expect(badProblems.length).toBe(2)
  })

  it('merges per-agent patches without clobbering other agents and deletes empty keys', () => {
    const initial = {
      opencode: ['m1', 'm2'],
      pi: ['p1'],
    }
    const afterUpdate = mergeHiddenModelsPatch(initial, {
      opencode: ['m2', 'm3', 'm2'],
    })
    expect(afterUpdate).toEqual({
      opencode: ['m2', 'm3'],
      pi: ['p1'],
    })

    expect(mergeHiddenModelsPatch(afterUpdate, { opencode: null })).toEqual({ pi: ['p1'] })
    expect(mergeHiddenModelsPatch(afterUpdate, { opencode: [], pi: null })).toEqual({})
    expect(hiddenModelsFor(undefined, 'opencode')).toBe(EMPTY_HIDDEN_MODELS)
  })

  it('resolves shownAs aliases consistently when checking or patching hidden models', () => {
    const choices = [
      { value: 'default', shownAs: 'claude-sonnet-4-5' },
      { value: 'sonnet', shownAs: 'claude-sonnet-4-5' },
      { value: 'claude-sonnet-4-5' },
      { value: 'claude-haiku-4-5' },
    ]

    // Hiding via an alias hides the canonical row and vice versa.
    expect(hiddenCanonicalChoiceSet(choices, ['sonnet'])).toEqual(
      new Set(['sonnet', 'claude-sonnet-4-5']),
    )
    expect(isModelChoiceHidden(choices, ['sonnet'], 'claude-sonnet-4-5')).toBe(true)
    expect(isModelChoiceHidden(choices, ['claude-sonnet-4-5'], 'sonnet')).toBe(true)
    expect(isModelChoiceHidden(choices, ['sonnet'], 'claude-haiku-4-5')).toBe(false)

    // Unhiding a canonical row also clears any stored shownAs aliases pointing to it.
    expect(choiceValuesForRow(choices, 'claude-sonnet-4-5')).toEqual([
      'claude-sonnet-4-5',
      'default',
      'sonnet',
    ])
    expect(
      patchAgentHiddenModels(['sonnet', 'claude-haiku-4-5'], ['claude-sonnet-4-5'], false, choices),
    ).toEqual(['claude-haiku-4-5'])
    expect(
      patchAgentHiddenModels(['claude-haiku-4-5'], ['claude-haiku-4-5'], false, choices),
    ).toBeNull()
  })

  it('defines matching en and zh-CN localization keys for settings and composer UI', () => {
    expect(enSettings.agents.models.hideModel).toBeTruthy()
    expect(zhSettings.agents.models.hideModel).toBeTruthy()
    expect(enSettings.agents.models.showModel).toBeTruthy()
    expect(zhSettings.agents.models.showModel).toBeTruthy()
    expect(enSettings.agents.models.hiddenSection).toBeTruthy()
    expect(zhSettings.agents.models.hiddenSection).toBeTruthy()
    expect(enComposer.agentPicker.hiddenModels.manage).toBeTruthy()
    expect(zhComposer.agentPicker.hiddenModels.manage).toBeTruthy()
  })
})

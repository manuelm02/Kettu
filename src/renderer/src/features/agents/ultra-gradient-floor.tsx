import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { GradientFloor } from '@renderer/components/affect/gradient-floor'
import { Spinner } from '@renderer/components/ui/spinner'
import {
  isPageHidden,
  isWindowBlurred,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'
import { usePrefersReducedMotion } from '@renderer/stores/settings'

// Gradient stops come from theme tokens in affect.css (.kettu-ultra-floor).
const ULTRA_STOPS: [string, string, string] = ['currentColor', 'currentColor', 'currentColor']

function subscribeUltraPause(listener: () => void): () => void {
  const unsubVisibility = subscribePageVisibility(listener)
  const unsubBlur = subscribeWindowBlurred(listener)
  let mo: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    mo = new MutationObserver(listener)
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-page-hidden', 'data-window-blurred', 'data-reduce-motion'],
    })
  }
  return () => {
    unsubVisibility()
    unsubBlur()
    mo?.disconnect()
  }
}

function isUltraPaused(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  return (
    isPageHidden() ||
    isWindowBlurred() ||
    root.hasAttribute('data-page-hidden') ||
    root.hasAttribute('data-window-blurred') ||
    root.dataset.reduceMotion === 'always'
  )
}

const getUltraServerPaused = (): boolean => false

export function UltraGradientFloor() {
  const reduced = usePrefersReducedMotion()
  const paused = useSyncExternalStore(subscribeUltraPause, isUltraPaused, getUltraServerPaused)
  return (
    <GradientFloor
      className="kettu-ultra-floor"
      colors={ULTRA_STOPS}
      speed={reduced || paused ? 0 : 4}
    />
  )
}

/** Loading placeholder shown while initial agents/options are still being discovered. */
export function ModelMenuLoading() {
  const { t } = useTranslation('composer')
  return (
    <span
      role="status"
      className="inline-flex h-7 animate-in items-center gap-1.5 px-1.5 text-[calc(13px*var(--ui-scale))] font-medium text-muted-foreground fade-in fill-mode-backwards delay-200 animation-duration-(--duration-base)"
    >
      <Spinner aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate shimmer">{t('controls.readingModels')}</span>
    </span>
  )
}

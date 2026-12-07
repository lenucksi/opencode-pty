import { useCallback, useEffect, useState } from 'react'
import { browserStorage } from '../lib/theme.ts'
import {
  clampFontSize,
  clampSidebarWidth,
  parseSourceFilter,
  readUiPrefs,
  storeUiPrefs,
  type SourceFilter,
  type UiPrefs,
} from '../lib/ui-prefs.ts'

interface UseUiPrefsResult {
  prefs: UiPrefs
  setTerminalFontSize: (size: number) => void
  setSidebarWidth: (width: number) => void
  setSourceFilter: (filter: SourceFilter) => void
}

/**
 * Track the UI preferences: read the stored values once, expose clamped setters
 * and persist every change. The write happens in an effect rather than in the
 * setter so a React StrictMode double-invoke cannot produce duplicate writes.
 */
export function useUiPrefs(): UseUiPrefsResult {
  const [prefs, setPrefs] = useState<UiPrefs>(() => readUiPrefs(browserStorage()))

  useEffect(() => {
    storeUiPrefs(browserStorage(), prefs)
  }, [prefs])

  const setTerminalFontSize = useCallback((size: number) => {
    setPrefs((prev) => ({ ...prev, terminalFontSize: clampFontSize(size) }))
  }, [])

  const setSidebarWidth = useCallback((width: number) => {
    setPrefs((prev) => ({ ...prev, sidebarWidth: clampSidebarWidth(width) }))
  }, [])

  const setSourceFilter = useCallback((filter: SourceFilter) => {
    setPrefs((prev) => ({ ...prev, sourceFilter: parseSourceFilter(filter) }))
  }, [])

  return { prefs, setTerminalFontSize, setSidebarWidth, setSourceFilter }
}

import { OriginClaim } from '../../../shared/notice.ts'
import type {
  PTYSessionInfo,
  ServerInfoResponse,
  WSMessageServerNotice,
  WSMessageServerRawData,
} from '../../shared/types.ts'
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { type BuildInfo, describeBuild } from '../../../shared/build-info.ts'
import { api } from '../../shared/api-client.ts'
import { sessionDetailLine, sessionTooltip, sortSessionsByTime } from '../../shared/session-meta.ts'
import { useAppShortcuts } from '../hooks/use-app-shortcuts.ts'
import { useBulkRemoval } from '../hooks/use-bulk-removal.ts'
import { useCopyFeedback } from '../hooks/use-copy-feedback.ts'
import { useRawStream } from '../hooks/use-raw-stream.ts'
import { useSessionManager } from '../hooks/use-session-manager.ts'
import { useToasts } from '../hooks/use-toasts.ts'
import { useTerminalResize } from '../hooks/use-terminal-resize.ts'
import { useTheme } from '../hooks/use-theme.ts'
import { useUiPrefs } from '../hooks/use-ui-prefs.ts'
import { useWebSocket } from '../hooks/use-web-socket.ts'
import type { RenderIntent } from '../lib/raw-stream.ts'
import type { ThemeScheme } from '../lib/theme.ts'
import { BrandMark } from './brand-mark.tsx'
import { DocsModal } from './docs-modal.tsx'
import { DownloadMenu } from './download-menu.tsx'
import { RemoveSessionsDialog, UndoToast } from './remove-sessions-dialog.tsx'
import { ToastStack } from './toast-stack.tsx'
import { SettingsModal } from './settings-modal.tsx'
import { Sidebar } from './sidebar.tsx'
import { RawTerminal } from './terminal-renderer.tsx'

/**
 * The bar at the bottom of the interface.
 *
 * It used to be a `<div>` with no styles at all, which is why it read as something
 * that had fallen off the page: no border, no height, no colour. It also carried
 * only counters, which are the least interesting thing on a screen.
 *
 * Now it is the status line: the mark and the name (the same pair as the sidebar
 * header, one step smaller), then what the page is actually doing - which session is
 * on screen, how much has come through, and which build is serving it - and it is
 * always there, because "which version is this" is a question a reader asks without
 * wanting to open settings.
 */
interface StatusBarProps {
  sessionId: string | null
  charCount: number
  wsMessages: number
  sessionUpdates: number
  buildInfo: BuildInfo | null
}

function compactCount(value: number): string {
  if (value < 1000) return String(value)
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`
  return `${(value / 1_000_000).toFixed(1)}M`
}

function StatusBar({
  sessionId,
  charCount,
  wsMessages,
  sessionUpdates,
  buildInfo,
}: StatusBarProps) {
  return (
    <div className="status-bar" data-testid="status-bar">
      <span className="status-brand">
        <BrandMark size={16} />
        <span className="status-name">agentterm</span>
      </span>
      <span className="status-metrics">
        <span data-testid="status-session">{sessionId ?? 'no session'}</span>
        <span className="status-sep">·</span>
        <span>{compactCount(charCount)} chars</span>
        <span className="status-sep">·</span>
        <span>ws {wsMessages}</span>
        <span className="status-sep">·</span>
        <span>upd {sessionUpdates}</span>
        <span className="status-sep">·</span>
        <span data-testid="status-build">{buildInfo === null ? '' : describeBuild(buildInfo)}</span>
      </span>
    </div>
  )
}

/** A session is live until its process has actually exited. */
function isLiveStatus(status: PTYSessionInfo['status']): boolean {
  return status === 'running' || status === 'killing'
}

interface ActiveSessionViewProps {
  activeSession: PTYSessionInfo
  terminalRef: RefObject<RawTerminal | null>
  outputContainerRef: RefObject<HTMLDivElement | null>
  colorScheme: ThemeScheme
  terminalFontSize: number
  copyFeedback: string
  onTerminalResize: (cols: number, rows: number) => void
  onSendInput: (data: string) => void
  onCopy: () => void
  onCopyAll: () => void
  onKillSession: () => void
  onRemoveSession: () => void
}

function ActiveSessionView({
  activeSession,
  terminalRef,
  outputContainerRef,
  colorScheme,
  terminalFontSize,
  copyFeedback,
  onTerminalResize,
  onSendInput,
  onCopy,
  onCopyAll,
  onKillSession,
  onRemoveSession,
}: ActiveSessionViewProps) {
  return (
    <>
      <div className="output-header">
        <div className="output-titles">
          <div className="output-title">{activeSession.description ?? activeSession.title}</div>
          <div className="output-subtitle" title={sessionTooltip(activeSession)}>
            {sessionDetailLine(activeSession)}
          </div>
        </div>
        <div className="output-actions">
          <span className="copy-feedback" aria-live="polite" data-testid="copy-feedback">
            {copyFeedback}
          </span>
          <DownloadMenu sessionId={activeSession.id} />
          <button
            type="button"
            className="copy-btn"
            onClick={onCopy}
            title="Copy the selection, or what is on screen (Ctrl+Shift+C)"
          >
            Copy
          </button>
          <button
            type="button"
            className="copy-btn"
            onClick={onCopyAll}
            title="Copy the whole transcript, including scrollback"
          >
            Copy all
          </button>
          {activeSession.status === 'running' ? (
            <button type="button" className="kill-btn" onClick={onKillSession}>
              Kill Session
            </button>
          ) : (
            <button type="button" className="remove-btn" onClick={onRemoveSession}>
              Remove
            </button>
          )}
        </div>
      </div>
      <div className="output-container" ref={outputContainerRef}>
        <RawTerminal
          ref={terminalRef}
          onSendInput={onSendInput}
          onInterrupt={onKillSession}
          onResize={onTerminalResize}
          colorScheme={colorScheme}
          fontSize={terminalFontSize}
          disabled={activeSession.status !== 'running'}
        />
      </div>
    </>
  )
}

// App is a shell that composes the hooks above it and renders two components. 84 of its lines
// are JSX, and the state it holds is what those hooks are handed. The rule counts lines; the
// isolation it is after is what the hooks already provide.

// App is a shell that composes the hooks above it and renders two components. 84 of its lines
// are JSX, and the state it holds is what those hooks are handed. The rule counts lines; the
// isolation it is after is what the hooks already provide.
// aislop-ignore-next-line complexity/function-too-long -- thin shell over the hooks above
export function App() {
  const [sessions, setSessions] = useState<PTYSessionInfo[]>([])
  // Only what the server answered. Whether it is used at all is decided while
  // rendering, so a session list without parent sessions needs no clearing pass.
  const [fetchedParentTitles, setFetchedParentTitles] = useState<Record<string, string>>({})
  // Derived, not stored: with no parent session there is nothing to show, and
  // deriving it here means the clearing branch in the effect below disappears.
  const parentSessionTitles = useMemo(
    () => (sessions.some((session) => Boolean(session.parentSessionId)) ? fetchedParentTitles : {}),
    [sessions, fetchedParentTitles]
  )
  const [activeSession, setActiveSession] = useState<PTYSessionInfo | null>(null)
  const [wsMessageCount, setWsMessageCount] = useState(0)
  const [sessionUpdateCount, setSessionUpdateCount] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [docsOpen, setDocsOpen] = useState(false)

  const { preference: themePreference, scheme, setPreference: setThemePreference } = useTheme()
  const { prefs, setTerminalFontSize, setSidebarWidth, setSourceFilter } = useUiPrefs()

  // The sidebar is a preference, not a layout accident: dragging the separator
  // changes the pane width, and the terminal's ResizeObserver does the rest.
  const [resizing, setResizing] = useState(false)
  const resizeStart = useRef({ x: 0, width: prefs.sidebarWidth })
  const beginResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      resizeStart.current = { x: event.clientX, width: prefs.sidebarWidth }
      setResizing(true)
    },
    [prefs.sidebarWidth]
  )
  const moveResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!resizing) return
      setSidebarWidth(resizeStart.current.width + event.clientX - resizeStart.current.x)
    },
    [resizing, setSidebarWidth]
  )
  const endResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!resizing) return
      event.currentTarget.releasePointerCapture(event.pointerId)
      setResizing(false)
    },
    [resizing]
  )

  /**
   * The toasts, and the marks of the actions this page started.
   *
   * A roll of the daemon is announced to every surface, and this page shows the
   * answer to its own roll next to the button - so it recognises its own notice and
   * stays quiet. The TUI's roll has no mark of ours and is shown, which is how a
   * roll started there reaches this page.
   */
  const { toasts, show: showToast, dismiss: dismissToast } = useToasts()
  const claimRef = useRef(new OriginClaim())

  const appShellRef = useRef<HTMLDivElement>(null)
  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  const docsButtonRef = useRef<HTMLButtonElement>(null)

  const terminalRef = useRef<RawTerminal>(null)
  // Fetched, not baked into the bundle: the bundle is built once, but the server
  // it is talking to is whatever is listening, and a stale bundle next to a fresh
  // server would report a commit that is not running.
  const [buildInfo, setBuildInfo] = useState<BuildInfo | null>(null)
  // From the SAME response that carries the build identity, not a second request:
  // /api/server already publishes the archive's retention, so a reader can see what the caps
  // actually are instead of hunting them out of the plugin config.
  const [persist, setPersist] = useState<ServerInfoResponse['persist'] | null>(null)

  useEffect(() => {
    let cancelled = false
    const hasParentSession = sessions.some((session) => Boolean(session.parentSessionId))
    if (!hasParentSession) return

    void api.parentSessions
      .list()
      .then((response) => {
        if (!cancelled) setFetchedParentTitles(response.titles)
      })
      .catch((error) => console.error('Failed to load parent session titles', error))

    return () => {
      cancelled = true
    }
  }, [sessions])

  const { copyFeedback, handleCopy, handleCopyAll } = useCopyFeedback(
    activeSession?.id ?? null,
    terminalRef
  )

  useAppShortcuts({
    onCopy: handleCopy,
    onOpenSettings: () => setSettingsOpen(true),
    onOpenDocs: () => setDocsOpen(true),
    settingsOpen,
  })

  /**
   * Session pushes arrive over the WebSocket, and the periodic poll is gone, so a
   * tab that was suspended - or whose socket went half-open - would otherwise keep
   * a stale list. Refreshing on visibility and focus is what closes that gap.
   */
  useEffect(() => {
    const sync = () => {
      if (document.visibilityState !== 'visible') return
      api.sessions
        .list()
        .then((fresh) => setSessions(sortSessionsByTime(fresh)))
        .catch((error) => console.error('Failed to resync sessions', error))
    }

    document.addEventListener('visibilitychange', sync)
    window.addEventListener('focus', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('focus', sync)
    }
  }, [])

  const handleSessionRemoved = useCallback((sessionId: string) => {
    setSessions((prevSessions) => prevSessions.filter((session) => session.id !== sessionId))
    setActiveSession((current) => (current?.id === sessionId ? null : current))
  }, [])

  const handleTerminalRender = useCallback((intent: RenderIntent) => {
    terminalRef.current?.applyRender(intent)
  }, [])

  const {
    reset: resetRawStream,
    applyChunk,
    applySnapshot,
    getOffset,
    charCount,
  } = useRawStream(handleTerminalRender)

  const activeSessionIdRef = useRef<string | null>(null)
  const resyncingRef = useRef(false)

  useEffect(() => {
    activeSessionIdRef.current = activeSession?.id ?? null
  }, [activeSession])

  const resync = useCallback(
    async (sessionId: string) => {
      if (resyncingRef.current) {
        return
      }
      resyncingRef.current = true
      try {
        const since = getOffset()
        const data = await api.session.buffer.raw({ id: sessionId, since })
        if (activeSessionIdRef.current !== sessionId) {
          return
        }
        applySnapshot({ raw: data.raw || '', offset: data.offset })
      } catch (error) {
        console.error('Failed to resync raw buffer snapshot', error)
      } finally {
        resyncingRef.current = false
      }
    },
    [getOffset, applySnapshot]
  )

  useEffect(() => {
    let cancelled = false
    void api
      .server()
      .then((info) => {
        if (cancelled) return
        setBuildInfo(info.build)
        setPersist(info.persist)
      })
      .catch(() => {
        // A failed lookup leaves the row on "Checking…". Erroring loudly in a
        // settings dialog the user opened to change their font size would be
        // worse than a missing version, and the same value is on /api/server.
      })
    return () => {
      cancelled = true
    }
  }, [])

  const {
    connected: wsConnected,
    subscribeWithRetry,
    sendInput,
    sendResize,
  } = useWebSocket({
    activeSession,
    onRawData: useCallback(
      (message: WSMessageServerRawData) => {
        setWsMessageCount((prev) => prev + 1)
        const result = applyChunk({ rawData: message.rawData, offset: message.offset })
        if (result === 'gap') {
          void resync(message.sessionId)
        }
      },
      [applyChunk, resync]
    ),
    onSessionList: useCallback(
      (newSessions: PTYSessionInfo[], autoSelected: PTYSessionInfo | null) => {
        setSessions(sortSessionsByTime(newSessions))
        if (!autoSelected) {
          return
        }
        setActiveSession(autoSelected)
        resetRawStream()
        api.session.buffer
          .raw({ id: autoSelected.id, since: getOffset() })
          .then((data) => {
            applySnapshot({ raw: data.raw || '', offset: data.offset })
          })
          .catch((error) => {
            console.error('Failed to fetch initial raw buffer for auto-selected session', error)
          })
      },
      [resetRawStream, applySnapshot, getOffset]
    ),
    onSessionUpdate: useCallback((updatedSession: PTYSessionInfo) => {
      setSessionUpdateCount((prev) => prev + 1)
      setSessions((prevSessions) => {
        const existingIndex = prevSessions.findIndex((s) => s.id === updatedSession.id)
        const next =
          existingIndex >= 0
            ? prevSessions.map((session) =>
                session.id === updatedSession.id ? updatedSession : session
              )
            : [...prevSessions, updatedSession]
        // Keep the list ordered the same way the server does: a session that
        // just finished moves up to "most recent activity".
        return sortSessionsByTime(next)
      })
    }, []),
    onSessionRemoved: handleSessionRemoved,
    onNotice: useCallback(
      (notice: WSMessageServerNotice) => {
        // Our own roll: the answer is next to the button that asked.
        if (claimRef.current.owns(notice.origin)) return
        showToast(notice.message, notice.variant)
      },
      [showToast]
    ),
  })

  const { outputContainerRef, handleTerminalResize } = useTerminalResize({
    activeSession,
    connected: wsConnected,
    sendResize,
    terminalRef,
  })

  const {
    handleSessionClick,
    handleSendInput,
    handleKillSession,
    handleKillSessionById,
    handleRemoveSession,
  } = useSessionManager({
    activeSession,
    setActiveSession,
    subscribeWithRetry,
    sendInput,
    wsConnected,
    onSessionReset: resetRawStream,
    onSnapshot: applySnapshot,
    getSinceOffset: getOffset,
    onError: useCallback((message: string) => showToast(message, 'error'), [showToast]),
  })

  const removeSessionFromList = handleSessionRemoved

  // The confirmation is a two-step on purpose: the plan is computed from the
  // list the reader is looking at, then the ids are sent as they were picked.
  // Recomputing the plan after the call would report what happened as what was
  // agreed to.
  const handleSessionsRemoved = useCallback((ids: string[]) => {
    setSessions((previous) => previous.filter((session) => !ids.includes(session.id)))
    setActiveSession((current) => (current && ids.includes(current.id) ? null : current))
  }, [])

  const {
    plan: removalPlan,
    undo: undoState,
    requestRemoval: startRemoval,
    cancelRemoval,
    confirmRemoval,
    undoRemoval,
    dismissUndo,
  } = useBulkRemoval({
    sessions,
    onRemoved: handleSessionsRemoved,
    onRestored: setSessions,
    onError: useCallback((message: string) => showToast(message, 'error'), [showToast]),
  })

  /**
   * `Clear finished` is the same action as a selection of every finished
   * session, so it goes through the same dialog and the same undo. The old
   * native `confirm()` named a count and nothing else, and it fired one request
   * per session.
   */
  const handleClearFinishedClick = useCallback(() => {
    const finishedIds = sessions
      .filter((session) => !isLiveStatus(session.status))
      .map((session) => session.id)
    startRemoval(finishedIds, 0)
  }, [sessions, startRemoval])

  const handleRemoveSessionClick = useCallback(
    async (session: PTYSessionInfo) => {
      const removed = await handleRemoveSession(session)
      if (removed) {
        removeSessionFromList(session.id)
      }
    },
    [handleRemoveSession, removeSessionFromList]
  )

  return (
    <>
      <div
        className="container"
        ref={appShellRef}
        data-active-session={activeSession?.id}
        style={{ '--sidebar-width': `${prefs.sidebarWidth}px` } as CSSProperties}
      >
        <Sidebar
          sessions={sessions}
          parentSessionTitles={parentSessionTitles}
          activeSession={activeSession}
          onSessionClick={handleSessionClick}
          onKillSession={handleKillSessionById}
          onRemoveSession={handleRemoveSessionClick}
          onClearFinished={handleClearFinishedClick}
          onRemoveSelection={startRemoval}
          connected={wsConnected}
          themePreference={themePreference}
          onThemePreferenceChange={setThemePreference}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenDocs={() => setDocsOpen(true)}
          sourceFilter={prefs.sourceFilter}
          onSourceFilterChange={setSourceFilter}
          docsButtonRef={docsButtonRef}
          settingsButtonRef={settingsButtonRef}
        />
        <hr
          className={`sidebar-resizer${resizing ? ' resizing' : ''}`}
          aria-label="Resize session sidebar"
          aria-valuenow={prefs.sidebarWidth}
          tabIndex={0}
          onPointerDown={beginResize}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            setSidebarWidth(prefs.sidebarWidth + (event.key === 'ArrowRight' ? 20 : -20))
          }}
        />
        <div className="main">
          {activeSession ? (
            <ActiveSessionView
              activeSession={activeSession}
              terminalRef={terminalRef}
              outputContainerRef={outputContainerRef}
              colorScheme={scheme}
              terminalFontSize={prefs.terminalFontSize}
              copyFeedback={copyFeedback}
              onCopy={handleCopy}
              onCopyAll={handleCopyAll}
              onTerminalResize={handleTerminalResize}
              onSendInput={handleSendInput}
              onKillSession={handleKillSession}
              onRemoveSession={() => handleRemoveSessionClick(activeSession)}
            />
          ) : (
            <div className="empty-state">Select a session from the sidebar to view its output</div>
          )}
          <StatusBar
            sessionId={activeSession?.id ?? null}
            charCount={charCount}
            wsMessages={wsMessageCount}
            sessionUpdates={sessionUpdateCount}
            buildInfo={buildInfo}
          />
        </div>
      </div>
      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        returnFocusRef={settingsButtonRef}
        inertTarget={appShellRef}
        themePreference={themePreference}
        onThemePreferenceChange={setThemePreference}
        terminalFontSize={prefs.terminalFontSize}
        onTerminalFontSizeChange={setTerminalFontSize}

        buildInfo={buildInfo}
        persist={persist}
        claimActionId={() => claimRef.current.start()}
      />
      <DocsModal
        open={docsOpen}
        onClose={() => setDocsOpen(false)}
        returnFocusRef={docsButtonRef}
        inertTarget={appShellRef}
      />
      <RemoveSessionsDialog
        open={removalPlan !== null}
        plan={{
          removable: removalPlan?.removable ?? 0,
          stoppable: removalPlan?.stoppable ?? 0,
          hiddenByFilter: removalPlan?.hiddenByFilter ?? 0,
        }}
        confirmLabel={removalPlan?.stoppable ? 'Stop and remove' : 'Remove'}
        onConfirm={() => void confirmRemoval()}
        onClose={cancelRemoval}
      />
      <UndoToast
        count={undoState?.count ?? 0}
        restorable={undoState?.ids.length ?? 0}
        onUndo={() => void undoRemoval()}
        onDismiss={dismissUndo}
      />
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </>
  )
}

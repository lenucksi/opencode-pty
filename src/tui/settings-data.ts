import { describeBuild } from '../shared/build-info.ts'
import { authHeadersFor } from '../shared/runtime.ts'
import {
  OUTPUT_FILTER_MODES,
  type OutputFilterMode,
  parseOutputFilterMode,
} from '../plugin/pty/filter-mode.ts'

/**
 * The settings/help page's data: what it asks a server, and what it draws.
 *
 * Split from the page for the reason `panel-state.ts` is split from `render.ts`: the
 * formatting is what a reader sees, and it is testable without a terminal. Nothing in
 * here touches the host, and the only I/O is the four routes the web view's dialogs
 * already read - `/api/server`, `/api/output-filtering`, `/api/docs`, `/api/licenses`.
 *
 * The filter mode is the page's ONE mutation. It is process state on the server (see
 * `src/plugin/pty/filter-mode.ts`), so the page reads it fresh rather than remembering
 * a value the next spawn may no longer use.
 */

/** A mode as the page and the server name it, re-exported so the page keeps one import. */
export type { OutputFilterMode } from '../plugin/pty/filter-mode.ts'

/** A hung server must not stall a page the reader can still read. */
const FETCH_TIMEOUT_MS = 5000

/**
 * Columns the body wraps at.
 *
 * A fixed width rather than the host's: every line is its own one-row `<text>` (a
 * scrollbox renders nothing for a single multi-line string in this opentui build), so a
 * long paragraph has to be broken here, where it is also testable.
 */
export const SETTINGS_LINE_WIDTH = 96

/** The server's build, reduced to what the page prints. */
export interface SettingsServer {
  readonly version: string
  readonly commit: string | null
  readonly dirty: boolean
  readonly persistEnabled: boolean
  readonly retention: {
    readonly maxSessions: number
    readonly maxAgeDays: number
    readonly maxBytesPerSession: number
  } | null
}

/** `/api/docs`, reduced: the human sections and the skill text handed to the model. */
export interface SettingsDocs {
  readonly sections: readonly {
    readonly title: string
    readonly paragraphs: readonly string[]
    readonly list: readonly string[]
  }[]
  readonly llm: {
    readonly name: string
    readonly description: string
    readonly content: string
  } | null
  readonly readmeUrl: string | null
}

/** `/api/licenses`, reduced to the groups and the hand-written credits. */
export interface SettingsLicenses {
  readonly available: boolean
  readonly groups: readonly { readonly license: string; readonly count: number }[]
  readonly credits: readonly { readonly name: string; readonly license: string }[]
}

/** One answer that either arrived or did not. */
export type Loaded<Value> =
  { readonly ok: true; readonly value: Value } | { readonly ok: false; readonly message: string }

/**
 * The filter mode's answer.
 *
 * `missing` is its own case rather than an error: the route is newer than any server
 * that is already listening, so a 404 means "this build's server does not have it yet"
 * and the page stays usable instead of reading as broken.
 */
export type FilterLoaded =
  | { readonly kind: 'mode'; readonly mode: OutputFilterMode }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error'; readonly message: string }

/** What a `missing` route says, in the reader's words rather than the status code's. */
export const ROUTE_MISSING_NOTE = 'server route not available yet'

/** The per-mode line under each choice, in the plugin's own terms. */
export const FILTER_MODE_HINTS: Readonly<Record<OutputFilterMode, string>> = {
  off: 'run exactly as asked, no detection',
  warn: 'run as asked, then explain the cut',
  strip: 'remove a safe display filter before the spawn',
  reject: 'refuse a safe display filter before anything runs',
}

export interface SettingsState {
  phase: 'idle' | 'loading' | 'ready'
  /** Where the answers came from, or null while none is known. */
  origin: string | null
  /** The mode the server reports, or null when it could not be read. */
  mode: OutputFilterMode | null
  /** Why the mode is unknown or unsaved. */
  modeNote: string | null
  modeNoteTone: 'muted' | 'error'
  saving: boolean
  server: SettingsServer | null
  serverError: string | null
  docs: SettingsDocs | null
  docsError: string | null
  licenses: SettingsLicenses | null
  licensesError: string | null
  /** Whether the full guide handed to the model is expanded. */
  showLlm: boolean
}

export function initialSettingsState(): SettingsState {
  return {
    phase: 'idle',
    origin: null,
    mode: null,
    modeNote: null,
    modeNoteTone: 'muted',
    saving: false,
    server: null,
    serverError: null,
    docs: null,
    docsError: null,
    licenses: null,
    licensesError: null,
    showLlm: false,
  }
}

export function notePhase(draft: SettingsState, phase: SettingsState['phase']): void {
  draft.phase = phase
}

export function noteOrigin(draft: SettingsState, origin: string): void {
  draft.origin = origin
}

/** Says there is nothing to ask, once, on every section that has something to say. */
export function noteUnreachable(
  draft: SettingsState,
  message: string,
  tone: 'muted' | 'error'
): void {
  draft.phase = 'ready'
  draft.origin = null
  draft.modeNote = message
  draft.modeNoteTone = tone
  draft.serverError = message
  draft.docsError = message
  draft.licensesError = message
}

/**
 * No server for this project.
 *
 * Not an error tone: a checkout nobody has spawned a session in is a normal state, and
 * the page still explains the settings and says where the docs would be.
 */
export function noteNoServer(draft: SettingsState): void {
  noteUnreachable(draft, 'no PTY server is running for this project', 'muted')
}

export function noteSaving(draft: SettingsState, saving: boolean): void {
  draft.saving = saving
}

/**
 * One filter answer.
 *
 * A failure keeps the mode that is already shown, because the process did not change:
 * blanking it would claim the server uses no mode at all, which is a different (and
 * false) statement.
 */
export function noteFilter(draft: SettingsState, result: FilterLoaded): void {
  if (result.kind === 'mode') {
    draft.mode = result.mode
    draft.modeNote = null
    draft.modeNoteTone = 'muted'
    return
  }
  if (result.kind === 'missing') {
    draft.modeNote = ROUTE_MISSING_NOTE
    draft.modeNoteTone = 'muted'
    return
  }
  draft.modeNote = result.message
  draft.modeNoteTone = 'error'
}

export function noteServer(draft: SettingsState, result: Loaded<SettingsServer>): void {
  if (result.ok) {
    draft.server = result.value
    draft.serverError = null
  } else {
    draft.serverError = result.message
  }
}

export function noteDocs(draft: SettingsState, result: Loaded<SettingsDocs>): void {
  if (result.ok) {
    draft.docs = result.value
    draft.docsError = null
  } else {
    draft.docsError = result.message
  }
}

export function noteLicenses(draft: SettingsState, result: Loaded<SettingsLicenses>): void {
  if (result.ok) {
    draft.licenses = result.value
    draft.licensesError = null
  } else {
    draft.licensesError = result.message
  }
}

export function noteLlm(draft: SettingsState, shown: boolean): void {
  draft.showLlm = shown
}

/* -------------------------------------------------------------------------- */
/* Reading a server                                                            */
/* -------------------------------------------------------------------------- */

class HttpError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`the server answered ${status}`)
    this.status = status
  }
}

async function request(origin: string, path: string, init?: RequestInit): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(`${origin}${path}`, {
      ...init,
      headers: {
        ...authHeadersFor(`${origin}${path}`),
        ...(init?.headers as Record<string, string> | undefined),
      },
      signal: controller.signal,
    })
    if (!res.ok) throw new HttpError(res.status)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

/** `GET /api/output-filtering`, or the two ways it can be absent. */
export async function loadFilterMode(origin: string): Promise<FilterLoaded> {
  try {
    const body = await request(origin, '/api/output-filtering')
    const mode = parseOutputFilterMode(objectOf(body)?.mode)
    return mode === null
      ? { kind: 'error', message: 'the server reported no known filter mode' }
      : { kind: 'mode', mode }
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return { kind: 'missing' }
    return { kind: 'error', message: errorText(error) }
  }
}

/** `PUT /api/output-filtering`: what the process now uses, or why it still does not. */
export async function saveFilterMode(
  origin: string,
  mode: OutputFilterMode
): Promise<FilterLoaded> {
  try {
    const body = await request(origin, '/api/output-filtering', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode }),
    })
    const applied = parseOutputFilterMode(objectOf(body)?.mode)
    // The server answers with the mode it APPLIED, which is the only value worth
    // showing: echoing back the request would hide a server that clamped it.
    return applied === null
      ? { kind: 'error', message: 'the server saved no known filter mode' }
      : { kind: 'mode', mode: applied }
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return { kind: 'missing' }
    return { kind: 'error', message: errorText(error) }
  }
}

/**
 * `GET /api/server`, reduced. Null when the answer is not a server report.
 *
 * Every field is narrowed rather than trusted: the page draws a page, not a crash, and
 * this runs against whatever build answered on the port.
 */
export function parseServerInfo(value: unknown): SettingsServer | null {
  const body = objectOf(value)
  const build = objectOf(body?.build)
  if (body === null || build === null) return null
  const persist = objectOf(body.persist)
  const retention = objectOf(persist?.retention)
  const maxSessions = numberOf(retention?.maxSessions)
  const maxAgeDays = numberOf(retention?.maxAgeDays)
  const maxBytesPerSession = numberOf(retention?.maxBytesPerSession)
  return {
    version: stringOf(build.version) ?? 'unknown',
    commit: stringOf(build.commit),
    dirty: build.dirty === true,
    persistEnabled: persist?.enabled === true,
    retention:
      maxSessions === null || maxAgeDays === null || maxBytesPerSession === null
        ? null
        : { maxSessions, maxAgeDays, maxBytesPerSession },
  }
}

/** `GET /api/docs`, reduced. Null when the answer is not a docs report. */
export function parseDocs(value: unknown): SettingsDocs | null {
  const body = objectOf(value)
  if (body === null) return null
  const sections = Array.isArray(body.sections)
    ? body.sections.flatMap((entry) => {
        const section = objectOf(entry)
        const title = stringOf(section?.title)
        if (section === null || title === null) return []
        return [{ title, paragraphs: stringsOf(section.body), list: stringsOf(section.list) }]
      })
    : []
  const llm = objectOf(body.llm)
  const name = stringOf(llm?.name)
  return {
    sections,
    llm:
      llm === null || name === null
        ? null
        : {
            name,
            description: stringOf(llm.description) ?? '',
            content: stringOf(llm.content) ?? '',
          },
    readmeUrl: stringOf(body.readmeUrl),
  }
}

/** `GET /api/licenses`, reduced. Null when the answer is not a licence report. */
export function parseLicenses(value: unknown): SettingsLicenses | null {
  const body = objectOf(value)
  if (body === null) return null
  const groups = Array.isArray(body.groups)
    ? body.groups.flatMap((entry) => {
        const group = objectOf(entry)
        const license = stringOf(group?.license)
        if (group === null || license === null) return []
        return [{ license, count: numberOf(group.count) ?? stringsOf(group.packages).length }]
      })
    : []
  const credits = Array.isArray(body.credits)
    ? body.credits.flatMap((entry) => {
        const credit = objectOf(entry)
        const name = stringOf(credit?.name)
        if (credit === null || name === null) return []
        return [{ name, license: stringOf(credit.license) ?? '' }]
      })
    : []
  return {
    available: body.available === true,
    groups,
    credits,
  }
}

/** `GET /api/server`: the build identity and the archive's retention. */
export async function loadServer(origin: string): Promise<Loaded<SettingsServer>> {
  try {
    const parsed = parseServerInfo(await request(origin, '/api/server'))
    return parsed === null
      ? { ok: false, message: 'the answer was not a server report' }
      : { ok: true, value: parsed }
  } catch (error) {
    return { ok: false, message: errorText(error) }
  }
}

/** `GET /api/docs`: the human sections and the one document the model reads. */
export async function loadDocs(origin: string): Promise<Loaded<SettingsDocs>> {
  try {
    const parsed = parseDocs(await request(origin, '/api/docs'))
    return parsed === null
      ? { ok: false, message: 'the answer was not a docs report' }
      : { ok: true, value: parsed }
  } catch (error) {
    return { ok: false, message: errorText(error) }
  }
}

/** `GET /api/licenses`: the generated groups and the hand-written credits. */
export async function loadLicenses(origin: string): Promise<Loaded<SettingsLicenses>> {
  try {
    const parsed = parseLicenses(await request(origin, '/api/licenses'))
    return parsed === null
      ? { ok: false, message: 'the answer was not a licence report' }
      : { ok: true, value: parsed }
  } catch (error) {
    return { ok: false, message: errorText(error) }
  }
}

/* -------------------------------------------------------------------------- */
/* The lines the page draws                                                    */
/* -------------------------------------------------------------------------- */

export type SettingsTone = 'base' | 'muted' | 'success' | 'error'

/** What a click on a line does. Only lines that act carry one. */
export type SettingsAction =
  | { readonly kind: 'filter'; readonly mode: OutputFilterMode }
  | { readonly kind: 'toggle-llm' }
  | { readonly kind: 'back' }

export interface SettingsLine {
  readonly text: string
  readonly tone: SettingsTone
  readonly action?: SettingsAction
}

/**
 * Break `text` into lines of at most `width` columns, keeping its own line breaks.
 *
 * A word longer than the width is cut rather than left to overflow: the page draws every
 * line as a one-row element, so an overlong word would be clipped by the terminal and
 * silently lose text.
 */
export function wrapLines(text: string, width: number): string[] {
  if (width < 1) return []
  const out: string[] = []
  for (const raw of text.split('\n')) {
    if (raw.length <= width) {
      out.push(raw)
      continue
    }
    let rest = raw
    while (rest.length > width) {
      const space = rest.lastIndexOf(' ', width)
      // No space to break at: cut at the width, so no character is dropped.
      const cut = space > 0 ? space : width
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut).trimStart()
    }
    out.push(rest)
  }
  return out
}

/** Bytes as the reader thinks of them, rounded because the exact figure is not the point. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${Math.round(mb)} MB`
  return `${Math.round(bytes / 1024)} kB`
}

export function formatRetention(retention: SettingsServer['retention']): string {
  if (retention === null) return 'not reported'
  const sessions = retention.maxSessions === 1 ? '1 session' : `${retention.maxSessions} sessions`
  const days = retention.maxAgeDays === 1 ? '1 day' : `${retention.maxAgeDays} days`
  return `${sessions} · ${days} · ${formatBytes(retention.maxBytesPerSession)} each`
}

function pushWrapped(out: SettingsLine[], text: string, tone: SettingsTone, indent: string): void {
  for (const line of wrapLines(text, SETTINGS_LINE_WIDTH - indent.length)) {
    out.push({ text: `${indent}${line}`, tone })
  }
}

/** A heading and the blank line above it, so the sections read as sections. */
function heading(out: SettingsLine[], title: string): void {
  if (out.length > 0) out.push({ text: '', tone: 'muted' })
  out.push({ text: title, tone: 'base' })
}

/**
 * The whole page body.
 *
 * Ordered the way the web view's two dialogs are: what you can change first, then what
 * this build is, then the documentation. The filter choices come before the docs because
 * they are the only thing here a reader can act on.
 */
export function settingsLines(state: SettingsState): SettingsLine[] {
  const out: SettingsLine[] = []

  if (state.phase === 'idle') {
    out.push({ text: 'nothing read yet — open this page again from the palette', tone: 'muted' })
  }

  heading(out, 'Settings')
  out.push({
    text: `  Output filtering      ${state.mode ?? 'unknown'}${state.saving ? '  (saving…)' : ''}`,
    tone: 'base',
  })
  pushWrapped(
    out,
    'Applied by the server to the next spawn; the plugin option sets it again after a restart.',
    'muted',
    '    '
  )
  for (const mode of OUTPUT_FILTER_MODES) {
    const active = state.mode === mode
    out.push({
      text: `    ${active ? '●' : '○'} ${mode.padEnd(7)}${FILTER_MODE_HINTS[mode]}`,
      tone: active ? 'success' : 'base',
      action: { kind: 'filter', mode },
    })
  }
  if (state.modeNote !== null) {
    pushWrapped(out, state.modeNote, state.modeNoteTone, '    ')
  }

  heading(out, 'This build')
  if (state.serverError !== null) {
    pushWrapped(out, `unavailable: ${state.serverError}`, 'error', '  ')
  } else if (state.server !== null) {
    const server = state.server
    out.push({ text: `  Version               ${describeBuild(server)}`, tone: 'base' })
    out.push({
      text: `  Archive retention     ${formatRetention(server.retention)}`,
      tone: 'base',
    })
    out.push({
      text: `  Persistence           ${server.persistEnabled ? 'on' : 'off'}`,
      tone: 'base',
    })
  }
  out.push({ text: `  Server                ${state.origin ?? 'not running'}`, tone: 'muted' })
  if (state.phase === 'loading') out.push({ text: '  reading the server…', tone: 'muted' })

  heading(out, 'For humans')
  if (state.docsError !== null) {
    pushWrapped(out, `unavailable: ${state.docsError}`, 'error', '  ')
  } else {
    const docs = state.docs
    if (docs !== null) {
      if (docs.sections.length === 0)
        out.push({ text: '  the server sent no sections', tone: 'muted' })
      for (const section of docs.sections) {
        out.push({ text: `  ${section.title}`, tone: 'base' })
        for (const paragraph of section.paragraphs) pushWrapped(out, paragraph, 'muted', '    ')
        for (const item of section.list) pushWrapped(out, `- ${item}`, 'muted', '    ')
      }
      if (docs.readmeUrl !== null) {
        pushWrapped(out, `the long form: ${docs.readmeUrl}`, 'muted', '    ')
      }
    }
  }

  heading(out, 'For LLMs')
  if (state.docsError !== null) {
    pushWrapped(out, 'unavailable with the human docs above', 'error', '  ')
  } else {
    const docs = state.docs
    if (docs !== null && docs.llm === null) {
      out.push({ text: '  the server sent no skill document', tone: 'muted' })
    } else if (docs?.llm) {
      const skill = docs.llm
      out.push({ text: `  ${skill.name}`, tone: 'base' })
      pushWrapped(out, skill.description, 'muted', '    ')
      const lines = wrapLines(skill.content, SETTINGS_LINE_WIDTH - 4).length
      const toggle = state.showLlm ? 'hide the full guide' : `show the full guide (${lines} lines)`
      out.push({ text: `    [${toggle}]`, tone: 'success', action: { kind: 'toggle-llm' } })
      if (state.showLlm) pushWrapped(out, skill.content, 'muted', '    ')
    }
  }

  heading(out, 'Licences')
  if (state.licensesError !== null) {
    pushWrapped(out, `unavailable: ${state.licensesError}`, 'error', '  ')
  } else {
    const licenses = state.licenses
    if (licenses !== null) {
      if (!licenses.available) {
        out.push({
          text: '  the notices were not generated for this build; the credits are below',
          tone: 'muted',
        })
      }
      if (licenses.groups.length === 0) {
        out.push({ text: '  no licences reported', tone: 'muted' })
      }
      for (const group of licenses.groups) {
        const count = group.count === 1 ? '1 package' : `${group.count} packages`
        out.push({ text: `  ${group.license}  ${count}`, tone: 'base' })
      }
      if (licenses.credits.length > 0) {
        out.push({ text: '  Credits', tone: 'base' })
        for (const credit of licenses.credits) {
          out.push({ text: `    ${credit.name} — ${credit.license}`, tone: 'muted' })
        }
      }
    }
  }

  return out
}

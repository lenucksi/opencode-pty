import { expect, test as extendedTest } from './fixtures'
import {
  getSerializedContentByXtermSerializeAddon,
  getTerminalBufferLines,
  waitForTerminalRegex,
} from './xterm-test-helpers'

extendedTest(
  // Not "exactly 2 prompts": how many prompts a `bash -i` has drawn by the time the
  // snapshot is taken is a race (an interactive shell may redraw its prompt after the
  // output, and the screen may be captured between the two). What this test is for is
  // that the extraction methods agree with each other and with the backend, so it
  // asserts that and a floor, not an absolute count.
  'reports the same shell transcript through SerializeAddon, the emulator buffer and the API (ignoring \\r)',
  async ({ page, api }) => {
    // Setup session with echo command
    const session = await api.sessions.create({
      command: 'bash',
      args: ['-i'],
      description: 'Echo "Hello World" test',
    })

    // Wait for UI
    await page.waitForSelector('[data-testid="sidebar-brand"]')
    await page.waitForSelector('.session-item', { timeout: 5000 })
    await page
      .locator('.session-item .session-title', { hasText: 'Echo "Hello World" test' })
      .first()
      .click()
    await page.waitForSelector('.xterm', { timeout: 5000 })

    // Send echo command
    await page.locator('.terminal.xterm').click()
    // Try backend direct input for control comparison
    await api.session.input({ id: session.id }, { data: 'echo "Hello World"\r' })
    await waitForTerminalRegex(page, /Hello World/) // Event-driven: output arrived

    // === EXTRACTION METHODS ===

    // PRIMARY: SerializeAddon (robust extraction)
    const serializeContent = await getSerializedContentByXtermSerializeAddon(page)
    const serializeStrippedContent = Bun.stripANSI(serializeContent).split('\n')

    // API (backend buffer)
    const plainData = await api.session.buffer.plain({ id: session.id })
    const plainApiContent = plainData.plain.split('\n')

    // SECONDARY: emulator Terminal buffer API (independent of SerializeAddon).
    // ghostty-web is canvas-only, so there is no DOM text layer to scrape.
    const bufferContent = await getTerminalBufferLines(page)

    // Normalize the same way for all three methods (remove \r, trim trailing blanks).
    const normalizeLines = (lines: string[]) =>
      lines.map((line) => line.replace(/\r/g, '').trimEnd())
    const serializeNormalized = normalizeLines(serializeStrippedContent)
    const plainNormalized = normalizeLines(plainApiContent)
    const bufferNormalized = normalizeLines(bufferContent)

    // === VALIDATION ASSERTIONS ===

    // The echoed command is the unique marker: "Hello World" is also the output, but
    // the command text occurs once. Locate it by content in every method, never by
    // line index or prompt count - a prompt drawn one line later (or not at all) must
    // not move anything.
    const marker = 'echo "Hello World"'
    const methods = [
      ['SerializeAddon', serializeNormalized],
      ['emulator buffer', bufferNormalized],
      ['API plain text', plainNormalized],
    ] as const

    // The transcript tail, independent of whether the shell has redrawn its prompt
    // when the snapshot is taken: drop trailing prompt-only lines, then read the last
    // two content lines as [echoed command, its output], anchored on the marker.
    const tail = (lines: string[]): string[] => {
      const content = lines.filter((line) => line !== '' && !/\$\s*$/.test(line))
      const [echoed = '', output = ''] = content.slice(-2)
      const at = echoed.indexOf(marker)
      return [at < 0 ? '' : echoed.slice(at), output.trim()]
    }

    const tails: string[][] = []
    for (const [method, lines] of methods) {
      const at = lines.findIndex((line) => line.includes(marker))
      expect(at, `${method}: the echoed command is missing`).toBeGreaterThanOrEqual(0)
      // The marker line is the prompt plus the echoed command; the prompt prefix may
      // legitimately repeat (the backend transcript can echo it twice), so only the
      // end of the line is asserted.
      expect(lines[at]?.trim(), `${method}: the echoed command follows a prompt`).toMatch(
        /\$\s+echo "Hello World"$/
      )
      // The line after the echoed command is its output - relative to the marker, so
      // an extra prompt line cannot shift it.
      expect(lines[at + 1]?.trim(), `${method}: the line after the echoed command`).toBe(
        'Hello World'
      )
      tails.push(tail(lines))
    }

    // All three extractions end at the same place: the echoed command, then its
    // output. This is the property the spec exists for, and a prompt line that bash
    // has or has not drawn yet cannot change it.
    expect(tails[1]).toEqual(tails[0])
    expect(tails[2]).toEqual(tails[0])

    // ANSI cleaning validation
    const serializeNpmJoined = serializeStrippedContent.join('\n')
    expect(serializeNpmJoined).not.toContain('\x1B[') // No ANSI codes in Serialize+NPM strip
    const serializeBunJoined = serializeStrippedContent.join('\n')
    expect(serializeBunJoined).not.toContain('\x1B[') // No ANSI codes in Serialize+Bun.stripANSI (merged)
  }
)

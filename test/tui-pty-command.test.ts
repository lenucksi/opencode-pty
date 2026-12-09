import { describe, expect, test } from 'bun:test'

import {
  parseSubcommand,
  PTY_OPTIONS,
  pickerTitle,
  subcommandWord,
  UNKNOWN_WORD_MAX,
} from '../src/tui/pty-command.ts'

/**
 * `/pty`'s words: what was typed, what it means, and what the picker offers.
 *
 * Pure, because that is all this module is: the parsing the host's own `parseSlashHead`
 * leaves half-done, one table of words, and the picker that IS the help. What the words DO
 * is wired in `index.ts` and driven end to end in `tui-panel.test.ts`.
 */

describe('parseSubcommand', () => {
  test('a word and its argument', () => {
    expect(parseSubcommand('web')).toEqual({ word: 'web', rest: '' })
    expect(parseSubcommand('filter error')).toEqual({ word: 'filter', rest: 'error' })
  })

  // The host removes ONE separator from what it hands over (`parseSlashHead`), so a reader
  // who typed two spaces gets a leading one. Trimming here is what makes `/pty  web` work.
  test('trims what the host kept', () => {
    expect(parseSubcommand('  web  ')).toEqual({ word: 'web', rest: '' })
    expect(parseSubcommand(' web')).toEqual({ word: 'web', rest: '' })
    expect(parseSubcommand('\tweb')).toEqual({ word: 'web', rest: '' })
  })

  test('lowercases the head only, and keeps the rest as typed', () => {
    expect(parseSubcommand('WEB')).toEqual({ word: 'web', rest: '' })
    expect(parseSubcommand('Filter Öl-Filter')).toEqual({ word: 'filter', rest: 'Öl-Filter' })
  })

  test('nothing typed is no word, which is how the picker opens', () => {
    expect(parseSubcommand(undefined)).toEqual({ word: '', rest: '' })
    expect(parseSubcommand('')).toEqual({ word: '', rest: '' })
    expect(parseSubcommand('   ')).toEqual({ word: '', rest: '' })
  })

  // Only the FIRST whitespace run splits: a phrase after the word is the word's argument,
  // not a second word.
  test('splits on the first whitespace run only', () => {
    expect(parseSubcommand('filter a b  c')).toEqual({ word: 'filter', rest: 'a b  c' })
    expect(parseSubcommand('web\trest')).toEqual({ word: 'web', rest: 'rest' })
  })
})

describe('the word table', () => {
  test('every documented word resolves to itself', () => {
    for (const word of ['sessions', 'web', 'url', 'filter', 'scope', 'settings', 'restart']) {
      expect(subcommandWord(word)).toBe(word as never)
    }
  })

  // The host has a `/pair` of its own (pair a device with the app), so the web interface's
  // word is `web` and `pair` is the alias - the picker never teaches `pair`.
  test('pair is an alias of web, and not a word of its own', () => {
    expect(subcommandWord('pair')).toBe('web')
    expect(PTY_OPTIONS.map((option) => option.value)).not.toContain('pair' as never)
  })

  test('anything else is no word', () => {
    expect(subcommandWord('nope')).toBeNull()
    expect(subcommandWord('')).toBeNull()
    expect(subcommandWord('session')).toBeNull()
  })
})

describe('the picker', () => {
  test('lists the words in the order a reader meets them, restart last', () => {
    expect(PTY_OPTIONS.map((option) => option.value)).toEqual([
      'sessions',
      'web',
      'url',
      'filter',
      'scope',
      'settings',
      'restart',
    ])
  })

  // The picker is the help, so every row has to say what its word does. A row with a bare
  // word would make the picker a list of words a reader still has to guess at.
  test('every word carries the sentence that explains it', () => {
    for (const option of PTY_OPTIONS) {
      expect(option.title).toBe(option.value)
      expect(option.description.length).toBeGreaterThan(20)
      expect(option.description.endsWith('.')).toBe(true)
      // One sentence: a description that wraps twice pushes the next word off the picker.
      expect(option.description.length).toBeLessThanOrEqual(90)
    }
  })

  test('names what was not a word, quoted and clamped', () => {
    expect(pickerTitle()).toBe('PTY')
    expect(pickerTitle('nope')).toBe('No /pty command "nope"')
    // Clamped with the same marker the rest of the UI uses, so a pasted paragraph cannot
    // stretch the dialog.
    const long = 'x'.repeat(200)
    const title = pickerTitle(long)
    expect(title).toBe(`No /pty command "${'x'.repeat(UNKNOWN_WORD_MAX - 1)}…"`)
    expect(title.length).toBeLessThan(UNKNOWN_WORD_MAX + 20)
  })
})

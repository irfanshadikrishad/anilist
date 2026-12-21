import { afterAll, beforeAll, describe, expect, test } from '@jest/globals'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const CLI = path.resolve(process.cwd(), 'bin/index.js')

const COMMANDS = [
  ['login'],
  ['whoami'],
  ['trending', 'tr'],
  ['popular', 'plr'],
  ['user'],
  ['logout'],
  ['lists', 'ls'],
  ['delete', 'del'],
  ['upcoming', 'up'],
  ['anime'],
  ['manga'],
  ['search', 'srch', 'find'],
  ['status', 'post', 'write'],
  ['export', 'exp'],
  ['import', 'imp'],
  ['social', 'sol'],
  ['move', 'mv'],
]

let home

// Isolated HOME: a test run can never read or delete your real login token.
const anilist = (...args) =>
  run(process.execPath, [CLI, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1' },
    timeout: 15_000,
  })

beforeAll(() => {
  if (!existsSync(CLI)) {
    throw new Error('bin/index.js not found. Run `npm run build` first.')
  }
  home = mkdtempSync(path.join(tmpdir(), 'anilist-test-'))
})

afterAll(() => {
  if (home) rmSync(home, { recursive: true, force: true })
})

describe('[CLI] Commands', () => {
  // Only ever pass --help: it never runs the action (no delete, logout or API calls).
  const cases = COMMANDS.flatMap(([name, ...aliases]) =>
    [name, ...aliases].map((invoked) => [invoked, name])
  )

  test.each(cases)(
    '`%s` is registered',
    async (invoked, name) => {
      const { stdout } = await anilist(invoked, '--help')
      // Unknown commands also exit 0 with --help, so check whose help it is.
      expect(stdout).toMatch(new RegExp(`^Usage: anilist ${name}(\\||\\s)`))
    },
    20_000
  )

  test('root help lists exactly the expected commands', async () => {
    const { stdout } = await anilist('--help')
    const listed = [
      ...stdout.split('Commands:')[1].matchAll(/^ {2}([a-z-]+)/gm),
    ].map((match) => match[1])

    expect(listed.filter((c) => c !== 'help').sort()).toEqual(
      COMMANDS.map(([name]) => name).sort()
    )
  }, 20_000)

  test('unknown command is rejected', async () => {
    await expect(anilist('does-not-exist')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('unknown command'),
    })
  }, 20_000)
})

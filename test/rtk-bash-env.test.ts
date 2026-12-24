import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  RTK_BASH_ENV_COMMANDS,
  RTK_REWRITE_PREFIXES_BY_RULE,
  renderRtkBashEnvScript,
} from '../src/rtk-bash-env.js'

const STUB_RTK = [
  '#!/bin/sh',
  '# Stub rtk: log argv, then answer from RTK_STUB_MODE.',
  'if [ -n "${RTK_STUB_LOG:-}" ]; then',
  '  for __rtk_stub_arg in "$@"; do',
  "    printf '%s\\n' \"$__rtk_stub_arg\" >> \"$RTK_STUB_LOG\"",
  '  done',
  'fi',
  'case "${RTK_STUB_MODE:-hit}" in',
  "  hit) printf '%s\\n' \"${RTK_STUB_REWRITE:-echo rewritten}\"; exit 0 ;;",
  "  hit3) printf '%s\\n' \"${RTK_STUB_REWRITE:-echo rewritten}\"; exit 3 ;;",
  '  nohit) exit 1 ;;',
  '  deny) exit 2 ;;',
  "  error) echo 'stub rtk exploded' >&2; exit 70 ;;",
  '  empty) exit 0 ;;',
  '  *) exit 1 ;;',
  'esac',
  '',
].join('\n')

const FAKE_GREP = [
  '#!/bin/sh',
  "printf 'original-grep'",
  'for __fake_grep_arg in "$@"; do',
  "  printf ' <%s>' \"$__fake_grep_arg\"",
  'done',
  "printf '\\n'",
  'exit "${GREP_EXIT_CODE:-0}"',
  '',
].join('\n')

interface BashResult {
  status: number | null
  stdout: string
  stderr: string
}

interface Fixture {
  root: string
  bin: string
  noRtkBin: string
  hook: string
  log: string
  run: (command: string, env?: Record<string, string>) => BashResult
}

async function withFixture(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'rtk-bash-env-'))
  const bin = join(root, 'bin')
  const noRtkBin = join(root, 'no-rtk')
  const hook = join(root, 'hook.bash')
  const log = join(root, 'rtk.log')
  try {
    await mkdir(bin, { recursive: true })
    await mkdir(noRtkBin, { recursive: true })
    await writeFile(join(bin, 'rtk'), STUB_RTK, 'utf8')
    await chmod(join(bin, 'rtk'), 0o755)
    await writeFile(join(bin, 'grep'), FAKE_GREP, 'utf8')
    await chmod(join(bin, 'grep'), 0o755)
    await writeFile(join(noRtkBin, 'grep'), FAKE_GREP, 'utf8')
    await chmod(join(noRtkBin, 'grep'), 0o755)
    await writeFile(hook, renderRtkBashEnvScript(), 'utf8')
    const run = (command: string, env: Record<string, string> = {}): BashResult => {
      const result = spawnSync('/bin/bash', ['-c', command], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          HOME: root,
          PATH: `${bin}:/usr/bin:/bin`,
          BASH_ENV: hook,
          RTK_STUB_LOG: log,
          ...env,
        },
      })
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    await body({ root, bin, noRtkBin, hook, log, run })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function readRtkArgs(log: string): Promise<string[]> {
  return (await readFile(log, 'utf8')).replace(/\n$/u, '').split('\n')
}

test('the command list is every top-level command of the rtk 1.4.0 rewrite rules', () => {
  // rtk v1.4.0 src/discover/rules.rs RULES: 96 entries, 290 rewrite prefixes.
  assert.equal(RTK_REWRITE_PREFIXES_BY_RULE.length, 96)
  const prefixes = RTK_REWRITE_PREFIXES_BY_RULE.flat()
  assert.equal(prefixes.length, 290)

  const derived = [...new Set(prefixes.map(prefix => prefix.split(/\s+/u)[0]))].sort()
  assert.deepEqual([...RTK_BASH_ENV_COMMANDS], derived)
  assert.equal(RTK_BASH_ENV_COMMANDS.length, 115)

  for (const command of [
    'git', 'grep', 'ls', 'cat', 'wc', 'rg', 'find', 'diff', 'tsc', 'pnpm', 'npm', 'cargo',
    'yadm', './gradlew', 'bin/rspec', 'gradlew.bat',
  ]) {
    assert.ok(RTK_BASH_ENV_COMMANDS.includes(command), command)
  }
})

test('the generated script defines one wrapper for every derived command', () => {
  const script = renderRtkBashEnvScript()
  const definitions = script.split('\n').filter(line => line.includes('() { __rtk_try '))
  assert.equal(definitions.length, RTK_BASH_ENV_COMMANDS.length)

  for (const command of RTK_BASH_ENV_COMMANDS) {
    assert.ok(
      script.includes(`\n${command}() { __rtk_try ${command} "$@"; }\n`),
      `missing wrapper for ${command}`,
    )
  }
  assert.ok(script.includes('\n__rtk_try() {\n'))
})

test('an exit 0 rewrite is evaluated instead of the original command', async () => {
  await withFixture(async (fixture) => {
    const result = fixture.run('grep needle file', {
      RTK_STUB_MODE: 'hit',
      RTK_STUB_REWRITE: "printf 'rewritten\\n'",
    })
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'rewritten\n')
    assert.equal(result.stderr, '')
    assert.deepEqual(await readRtkArgs(fixture.log), ['rewrite', '--', 'grep needle file'])
  })
})

test('an exit 3 rewrite is evaluated too', async () => {
  await withFixture(async (fixture) => {
    const result = fixture.run('grep needle file', {
      RTK_STUB_MODE: 'hit3',
      RTK_STUB_REWRITE: "printf 'rewritten\\n'",
    })
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'rewritten\n')
    assert.deepEqual(await readRtkArgs(fixture.log), ['rewrite', '--', 'grep needle file'])
  })
})

test('exit 1 runs the original command and returns its exit code', async () => {
  await withFixture(async (fixture) => {
    const result = fixture.run('grep needle file', {
      RTK_STUB_MODE: 'nohit',
      GREP_EXIT_CODE: '42',
    })
    assert.equal(result.status, 42)
    assert.equal(result.stdout, 'original-grep <needle> <file>\n')
    assert.deepEqual(await readRtkArgs(fixture.log), ['rewrite', '--', 'grep needle file'])
  })
})

test('the rewritten command exit code is returned as-is', async () => {
  await withFixture(async (fixture) => {
    const result = fixture.run('grep needle file', {
      RTK_STUB_MODE: 'hit',
      RTK_STUB_REWRITE: "sh -c 'exit 7'",
    })
    assert.equal(result.status, 7)
    assert.equal(result.stdout, '')
  })
})

test('exit 2, an unexpected exit and empty output all fail open', async () => {
  for (const mode of ['deny', 'error', 'empty']) {
    await withFixture(async (fixture) => {
      const result = fixture.run('grep needle file', {
        RTK_STUB_MODE: mode,
        GREP_EXIT_CODE: '42',
      })
      assert.equal(result.status, 42, mode)
      assert.equal(result.stdout, 'original-grep <needle> <file>\n', mode)
      assert.equal(result.stderr, '', mode)
    })
  }
})

test('a missing rtk fails open to the original command', async () => {
  await withFixture(async (fixture) => {
    const result = fixture.run('grep needle file', {
      PATH: fixture.noRtkBin,
      GREP_EXIT_CODE: '42',
    })
    assert.equal(result.status, 42)
    assert.equal(result.stdout, 'original-grep <needle> <file>\n')
  })
})

test('arguments are rebuilt with printf %q and reach rtk as the original command', async () => {
  await withFixture(async (fixture) => {
    const command = `grep 'a b' "it's" '$(echo no)' '$HOME' ''`
    const result = fixture.run(command, {
      RTK_STUB_MODE: 'hit',
      RTK_STUB_REWRITE: "printf 'rewritten\\n'",
    })
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'rewritten\n')

    const [, separator, rebuilt] = await readRtkArgs(fixture.log)
    assert.equal(separator, '--')
    assert.ok(rebuilt.startsWith('grep '))

    // Evaluate the rebuilt command with grep replaced by a function that dumps
    // argv: every argument must come back exactly as it was typed.
    const argsFile = join(fixture.root, 'args.txt')
    const roundTrip = spawnSync(
      '/bin/bash',
      ['-c', 'grep() { printf \'%s\\n\' "$@" > "$ARGS_FILE"; }\neval "$1"', 'roundtrip', rebuilt],
      { cwd: fixture.root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ARGS_FILE: argsFile } },
    )
    assert.equal(roundTrip.status, 0, roundTrip.stderr)
    assert.deepEqual(
      (await readFile(argsFile, 'utf8')).replace(/\n$/u, '').split('\n'),
      ['a b', "it's", '$(echo no)', '$HOME', ''],
    )
  })
})

test('previousBashEnv is sourced first so its settings survive the hook', async () => {
  await withFixture(async (fixture) => {
    const previous = join(fixture.root, "previous'env.bash")
    await writeFile(
      previous,
      'export RTK_PREVIOUS_BASH_ENV=kept\nprevious_command() { echo previous-command; }\n',
      'utf8',
    )
    await writeFile(fixture.hook, renderRtkBashEnvScript({ previousBashEnv: previous }), 'utf8')
    const result = fixture.run('printf \'%s %s\\n\' "$RTK_PREVIOUS_BASH_ENV" "$(previous_command)"', {
      RTK_STUB_MODE: 'hit',
      RTK_STUB_REWRITE: 'echo rewritten',
    })
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'kept previous-command\n')
  })
})

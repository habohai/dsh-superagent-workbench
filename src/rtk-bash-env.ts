/**
 * The rtk BASH_ENV hook: a shell-function library that asks `rtk rewrite --`
 * whether to rewrite a command, and fails open to the original otherwise.
 *
 * rtk 1.4.0 publishes its rewrite rules as the Rust `RULES` table in
 * `src/discover/rules.rs`. `RTK_REWRITE_PREFIXES_BY_RULE` below is a verbatim
 * snapshot of every rule's `rewrite_prefixes` from the v1.4.0 tag
 * (96 rules, 290 entries). The hook command list is derived from it — never
 * by hand — by taking the first word of each prefix.
 *
 * The generated script defines one function per command. Bash looks
 * functions up before PATH, so path-shaped names used by the rules such as
 * `./gradlew`, `bin/rspec` and `gradlew.bat` are hooked too.
 */

/** rtk 1.4.0 `RULES[*].rewrite_prefixes`, one array per rewrite rule, in rule order. */
export const RTK_REWRITE_PREFIXES_BY_RULE: readonly (readonly string[])[] = [
  ['git', 'yadm'],
  ['gh'],
  ['glab'],
  ['cargo'],
  ['pnpm'],
  ['npm'],
  ['npx'],
  ['cat', 'head', 'tail'],
  ['grep'],
  ['rg'],
  ['ast-grep'],
  ['ls'],
  ['find'],
  ['npm exec tsc', 'npm rum tsc', 'npm run tsc', 'npm run-script tsc', 'npm tsc', 'npm urn tsc', 'npm x tsc', 'npx tsc', 'pnpm dlx tsc', 'pnpm exec tsc', 'pnpm run tsc', 'pnpm run-script tsc', 'pnpm tsc', 'pnpx tsc', 'tsc'],
  ['biome', 'eslint', 'lint', 'npm biome', 'npm eslint', 'npm exec biome', 'npm exec eslint', 'npm lint', 'npm rum biome', 'npm rum eslint', 'npm rum lint', 'npm run biome', 'npm run eslint', 'npm run lint', 'npm run-script biome', 'npm run-script eslint', 'npm run-script lint', 'npm urn biome', 'npm urn eslint', 'npm urn lint', 'npm x biome', 'npm x eslint', 'npx biome', 'npx eslint', 'npx lint', 'pnpm biome', 'pnpm dlx biome', 'pnpm dlx eslint', 'pnpm eslint', 'pnpm exec biome', 'pnpm exec eslint', 'pnpm lint', 'pnpm run biome', 'pnpm run eslint', 'pnpm run lint', 'pnpm run-script biome', 'pnpm run-script eslint', 'pnpm run-script lint', 'pnpx biome', 'pnpx eslint', 'pnpx lint'],
  ['npm exec prettier', 'npm prettier', 'npm rum prettier', 'npm run prettier', 'npm run-script prettier', 'npm urn prettier', 'npm x prettier', 'npx prettier', 'pnpm dlx prettier', 'pnpm exec prettier', 'pnpm prettier', 'pnpm run prettier', 'pnpm run-script prettier', 'pnpx prettier', 'prettier'],
  ['ng'],
  ['next build', 'npm exec next build', 'npm next build', 'npm rum next build', 'npm run next build', 'npm run-script next build', 'npm urn next build', 'npm x next build', 'npx next build', 'pnpm dlx next build', 'pnpm exec next build', 'pnpm next build', 'pnpm run next build', 'pnpm run-script next build', 'pnpx next build'],
  ['jest run', 'jest', 'npm exec jest run', 'npm exec jest', 'npm jest run', 'npm jest', 'npm rum jest run', 'npm rum jest', 'npm run jest run', 'npm run jest', 'npm run-script jest run', 'npm run-script jest', 'npm urn jest run', 'npm urn jest', 'npm x jest run', 'npm x jest', 'npx jest run', 'npx jest', 'pnpm dlx jest run', 'pnpm dlx jest', 'pnpm exec jest run', 'pnpm exec jest', 'pnpm jest run', 'pnpm jest', 'pnpm run jest run', 'pnpm run jest', 'pnpm run-script jest run', 'pnpm run-script jest', 'pnpx jest run', 'pnpx jest'],
  ['npm exec vitest run', 'npm exec vitest', 'npm rum vitest run', 'npm rum vitest', 'npm run vitest run', 'npm run vitest', 'npm run-script vitest run', 'npm run-script vitest', 'npm urn vitest run', 'npm urn vitest', 'npm vitest run', 'npm vitest', 'npm x vitest run', 'npm x vitest', 'npx vitest run', 'npx vitest', 'pnpm dlx vitest run', 'pnpm dlx vitest', 'pnpm exec vitest run', 'pnpm exec vitest', 'pnpm run vitest run', 'pnpm run vitest', 'pnpm run-script vitest run', 'pnpm run-script vitest', 'pnpm vitest run', 'pnpm vitest', 'pnpx vitest run', 'pnpx vitest', 'vitest run', 'vitest'],
  ['ctest'],
  ['npm exec playwright', 'npm playwright', 'npm rum playwright', 'npm run playwright', 'npm run-script playwright', 'npm urn playwright', 'npm x playwright', 'npx playwright', 'playwright', 'pnpm dlx playwright', 'pnpm exec playwright', 'pnpm playwright', 'pnpm run playwright', 'pnpm run-script playwright', 'pnpx playwright'],
  ['npm exec prisma', 'npm prisma', 'npm rum prisma', 'npm run prisma', 'npm run-script prisma', 'npm urn prisma', 'npm x prisma', 'npx prisma', 'pnpm dlx prisma', 'pnpm exec prisma', 'pnpm prisma', 'pnpm run prisma', 'pnpm run-script prisma', 'pnpx prisma', 'prisma'],
  ['docker'],
  ['kubectl'],
  ['oc'],
  ['tree'],
  ['diff'],
  ['curl'],
  ['wget'],
  ['python3 -m mypy', 'python -m mypy', 'mypy'],
  ['ruff'],
  ['sqlfluff'],
  ['python3 -m pytest', 'python -m pytest', 'pytest'],
  ['pip3', 'pip', 'uv pip'],
  ['uv'],
  ['go'],
  ['golangci-lint run', 'golangci run'],
  ['sbt'],
  ['bundle'],
  ['bundle exec rails', 'bundle exec rake', 'bin/rails', 'rails', 'rake'],
  ['bundle exec rspec', 'bin/rspec', 'rspec'],
  ['bundle exec rubocop', 'rubocop'],
  ['php'],
  ['php'],
  ['php run-tests.php'],
  ['bin/phpunit', 'phpunit'],
  ['bin/phpstan', 'phpstan'],
  ['pest'],
  ['paratest'],
  ['ecs'],
  ['pint'],
  ['aws'],
  ['psql'],
  ['bun'],
  ['bunx'],
  ['deno'],
  ['ansible-playbook'],
  ['brew'],
  ['composer'],
  ['df'],
  ['dotnet'],
  ['du'],
  ['fail2ban-client'],
  ['gcloud'],
  ['./gradlew', 'gradlew.bat', 'gradlew', 'gradle'],
  ['hadolint'],
  ['helm'],
  ['iptables'],
  ['make'],
  ['markdownlint'],
  ['mix'],
  ['./mvnw', 'mvnw.cmd', 'mvnw', 'mvn'],
  ['mvnd.cmd', 'mvnd'],
  ['ping'],
  ['pio'],
  ['poetry'],
  ['pre-commit'],
  ['ps'],
  ['pulumi'],
  ['quarto'],
  ['rsync'],
  ['shellcheck'],
  ['shopify'],
  ['sops'],
  ['swift'],
  ['systemctl'],
  ['terraform'],
  ['nix'],
  ['tofu'],
  ['trunk'],
  ['uv'],
  ['yamllint'],
  ['wc'],
  ['gt'],
  ['liquibase'],
]

/** The sorted, unique first word of every rtk 1.4.0 rewrite prefix. */
export const RTK_BASH_ENV_COMMANDS: readonly string[] = [
  ...new Set(RTK_REWRITE_PREFIXES_BY_RULE.flat().map(prefix => prefix.split(/\s+/u)[0])),
].sort()

export interface RenderRtkBashEnvOptions {
  /**
   * The BASH_ENV that was active before this hook. When supplied, the
   * generated script sources it first, so its settings are kept.
   */
  previousBashEnv?: string | null
}

const HOOK_LOADED_VARIABLE = '__RTK_BASH_ENV_LOADED'

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

const TRY_FUNCTION = [
  '__rtk_try() {',
  '  local __rtk_name="$1"',
  '  shift',
  '  local __rtk_cmd="$__rtk_name"',
  '  local __rtk_arg',
  '  for __rtk_arg in "$@"; do',
  "    __rtk_cmd=\"$__rtk_cmd $(printf '%q' \"$__rtk_arg\")\"",
  '  done',
  '  local __rtk_rewritten __rtk_status',
  '  if __rtk_rewritten=$(rtk rewrite -- "$__rtk_cmd" 2>/dev/null); then',
  '    __rtk_status=0',
  '  else',
  '    __rtk_status=$?',
  '    if [ "$__rtk_status" -ne 3 ]; then',
  '      command "$__rtk_name" "$@"',
  '      return $?',
  '    fi',
  '  fi',
  '  if [ -n "$__rtk_rewritten" ]; then',
  '    eval "$__rtk_rewritten"',
  '    return $?',
  '  fi',
  '  command "$__rtk_name" "$@"',
  '}',
].join('\n')

function hookCommandDefinition(name: string): string {
  return `${name}() { __rtk_try ${name} "$@"; }`
}

export function renderRtkBashEnvScript(options: RenderRtkBashEnvOptions = {}): string {
  const prefixCount = RTK_REWRITE_PREFIXES_BY_RULE.reduce((total, prefixes) => total + prefixes.length, 0)
  const lines: string[] = [
    '# rtk BASH_ENV hook generated by dsh-superagent-workbench (src/rtk-bash-env.ts).',
    '# Do not edit: the command list is derived from the rtk 1.4.0 rewrite rules.',
    '#',
    `# ${RTK_REWRITE_PREFIXES_BY_RULE.length} rules, ${prefixCount} rewrite prefixes, ${RTK_BASH_ENV_COMMANDS.length} top-level commands.`,
    '#',
    '# Each hooked command asks `rtk rewrite --` about the original command.',
    '# Exit 0 or 3 with output: evaluate the rewrite. Exit 1 (no rewrite), exit 2',
    '# (deny), a missing rtk, an unexpected status or empty output: run the original',
    '# command with `command`, so its exit status is passed through.',
    `if [ -n "\${${HOOK_LOADED_VARIABLE}:-}" ]; then`,
    '  return 0',
    'fi',
    `${HOOK_LOADED_VARIABLE}=1`,
  ]

  if (options.previousBashEnv) {
    const previous = shellQuote(options.previousBashEnv)
    lines.push(
      '',
      '# Source the BASH_ENV that was active before this hook.',
      'if [ -z "${__RTK_BASH_ENV_CHAINED:-}" ]; then',
      '  __RTK_BASH_ENV_CHAINED=1',
      `  if [ -r ${previous} ]; then`,
      `    . ${previous}`,
      '  fi',
      'fi',
    )
  }

  lines.push('', TRY_FUNCTION, '', ...RTK_BASH_ENV_COMMANDS.map(hookCommandDefinition))
  return `${lines.join('\n')}\n`
}

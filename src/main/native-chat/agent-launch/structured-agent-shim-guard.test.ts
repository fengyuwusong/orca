import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { clearVersionManagerShimCache } from '../../../shared/shell/command-resolution/version-manager-shims'
import { resolveAgainAfterRefreshOnMissingProgram } from './structured-agent-command-resolution'
import { parseRelayLoginEnv } from '../../../wsl-guest/commands/relay-command-env'

const tempDirs: string[] = []
const makeTempDir = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'orca-shim-guard-test-'))
  tempDirs.push(dir)
  return dir
}
const writeExec = async (filePath: string, content = '#!/bin/sh\nexit 0\n') => {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf8')
  await chmod(filePath, 0o755)
}

afterEach(async () => {
  clearVersionManagerShimCache()
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('structured-agent-shim-guard', () => {
  it('refuses stock inactive shims as cliMissing, overrides as agentCommandNotRunnable, and preserves kept-running relays', async () => {
    const home = await makeTempDir()
    const binDir = path.join(home, 'bin')
    const miseDir = path.join(home, '.local', 'share', 'mise', 'shims')
    const fakeMise = path.join(binDir, 'mise')
    const inactiveShim = path.join(miseDir, 'grok')
    await writeExec(
      fakeMise,
      '#!/bin/sh\nif [ "$1" = "settings" ]; then echo false; exit 0; fi\nif [ "$1" = "bin-paths" ]; then echo codex; exit 0; fi\nexit 1\n'
    )
    await mkdir(miseDir, { recursive: true })
    await symlink(fakeMise, inactiveShim)
    const env = { HOME: home, PATH: `${miseDir}:${binDir}` }

    await expect(
      resolveAgainAfterRefreshOnMissingProgram(
        async () => ({ command: inactiveShim, env }),
        undefined,
        { env: (r) => r.env, cwd: () => home, agent: 'grok' }
      )
    ).rejects.toMatchObject({ reason: 'cliMissing' })

    await expect(
      resolveAgainAfterRefreshOnMissingProgram(
        async () => ({ command: inactiveShim, configuredProgram: 'grok', env }),
        undefined,
        { env: (r) => r.env, cwd: () => home, agent: 'grok' }
      )
    ).rejects.toMatchObject({ reason: 'agentCommandNotRunnable' })

    const kept = await resolveAgainAfterRefreshOnMissingProgram(
      async () => ({ command: inactiveShim, kept: 'running', env }),
      undefined,
      { env: (r) => r.env, cwd: () => home, agent: 'grok' }
    )
    expect(kept.command).toBe(inactiveShim)
    expect(kept.kept).toBe('running')
  })

  it('clears shim cache before retrying after refreshAfterMiss and parses relay login env', async () => {
    const home = await makeTempDir()
    const binDir = path.join(home, 'bin')
    const miseDir = path.join(home, '.local', 'share', 'mise', 'shims')
    const stateFile = path.join(home, 'active.txt')
    const fakeMise = path.join(binDir, 'mise')
    const shim = path.join(miseDir, 'grok')
    await writeFile(stateFile, 'codex\n', 'utf8')
    await writeExec(
      fakeMise,
      `#!/bin/sh\nif [ "$1" = "settings" ]; then echo false; exit 0; fi\nif [ "$1" = "bin-paths" ]; then /bin/cat "${stateFile}"; exit 0; fi\nexit 1\n`
    )
    await mkdir(miseDir, { recursive: true })
    await symlink(fakeMise, shim)
    const env = { HOME: home, PATH: `${miseDir}:${binDir}` }

    const resolved = await resolveAgainAfterRefreshOnMissingProgram(
      async () => ({ command: shim, env }),
      async () => {
        await writeFile(stateFile, 'codex\ngrok\n', 'utf8')
      },
      { env: (r) => r.env, cwd: () => home, agent: 'grok' }
    )
    expect(resolved.command).toBe(shim)

    expect(
      parseRelayLoginEnv(
        '__ORCA_AGENT_PATH__/home/u/.local/share/mise/shims/claude\n__ORCA_AGENT_ENV__MISE_SHIMS_FALLBACK_TO_INSTALLED=true\n__ORCA_AGENT_ENV__PYENV_VERSION=3.12\n',
        '__ORCA_AGENT_ENV__'
      )
    ).toEqual({
      MISE_SHIMS_FALLBACK_TO_INSTALLED: 'true',
      PYENV_VERSION: '3.12'
    })
  })
})

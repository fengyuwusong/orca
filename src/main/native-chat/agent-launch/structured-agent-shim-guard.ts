import { isAbsolute } from 'node:path'
import { waitForPromiseWithSignal } from '../../../shared/concurrency/abort-signal-reason'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import { managedAgentCommandFor } from '../../managed-agent-cli/managed-agent-cli-registry'
import { isActiveVersionManagerShimCandidate } from '../../../shared/shell/command-resolution/version-manager-shims'
import { AgentSessionPreSpawnError } from '../agent-session-wire/providers/structured-agent-session-adapter-errors'

export async function checkActiveAgentCommand(
  command: string,
  env: NodeJS.ProcessEnv | undefined,
  cwd: (() => Promise<string> | string) | undefined,
  signal?: AbortSignal
): Promise<boolean> {
  if (!isAbsolute(command)) {
    return true
  }
  const resolvedCwd = cwd
    ? await waitForPromiseWithSignal(Promise.resolve(cwd()), signal)
    : undefined
  return isActiveVersionManagerShimCandidate(command, { env, cwd: resolvedCwd, signal })
}

export async function validateActiveLaunchProgram<
  T extends { command: string; configuredProgram?: string; kept?: string }
>(
  resolved: T,
  env: NodeJS.ProcessEnv | undefined,
  cwd: (() => Promise<string> | string) | undefined,
  agent: TuiAgent | undefined,
  signal?: AbortSignal
): Promise<T> {
  if (
    resolved.kept === 'only' ||
    (await checkActiveAgentCommand(resolved.command, env, cwd, signal))
  ) {
    return resolved
  }
  const managed = !resolved.configuredProgram && agent ? managedAgentCommandFor(agent) : null
  if (managed) {
    return { ...resolved, command: managed }
  }
  if (resolved.kept === 'running') {
    return { ...resolved, kept: 'only' }
  }
  const isOverride = Boolean(resolved.configuredProgram)
  throw new AgentSessionPreSpawnError(
    isOverride
      ? `the ${agent ?? 'agent'} Command setting is not a runnable program`
      : `${agent ?? resolved.command} is not active in the current environment`,
    { reason: isOverride ? 'agentCommandNotRunnable' : 'cliMissing' }
  )
}

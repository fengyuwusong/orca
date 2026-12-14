import { randomUUID } from 'node:crypto'
import type { TuiAgent } from '../../shared/agent-launch/catalog/tui-agent'
import type { ManagedDataAccountProvider } from '../../shared/agent-accounts/managed-account-types'
import { getManagedDataAccountService, type ManagedDataAccountService } from './service'
import { isSharedOpenCodeAccount } from './opencode-shared-store'
import {
  captureManagedDataAccountOriginalEnvironment,
  MANAGED_DATA_ACCOUNT_BASELINE_ENV_KEYS,
  restoreManagedDataAccountEnvironment
} from '../../shared/agent-launch/environment/managed-data-account-environment'
import { getAgentLaunchExecutableName } from '../../shared/agent-launch/startup/agent-command-line-intent'
import {
  MANAGED_DATA_ACCOUNT_RESUME_ENV,
  SHARED_OPENCODE_DATA_ACCOUNT_RESUME_ID,
  SYSTEM_DATA_ACCOUNT_RESUME_ID
} from '../../shared/agent-launch/environment/managed-data-account-resume'

const MAX_INLINE_AUTH_BASELINES = 64
const MAX_INLINE_AUTH_BYTES = 64 * 1024

export type InlineAuthBaseline = { value: string; selections: Set<string> }

export function captureInlineAuthBaseline(
  baselines: Map<string, InlineAuthBaseline>,
  environment: Record<string, string>,
  selected: Record<string, string>
): void {
  const value = environment.OPENCODE_AUTH_CONTENT
  let reference: string | undefined
  if (value && selected.OPENCODE_AUTH_CONTENT === '') {
    if (Buffer.byteLength(value, 'utf8') > MAX_INLINE_AUTH_BYTES) {
      throw new Error('Inline authentication exceeds the managed launch limit.')
    }
    const selection = JSON.stringify([selected.XDG_DATA_HOME, selected.XDG_STATE_HOME])
    const existing = [...baselines].find(([, entry]) => entry.value === value)
    if (existing) {
      const [id, entry] = existing
      if (!entry.selections.has(selection) && entry.selections.size >= MAX_INLINE_AUTH_BASELINES) {
        throw new Error('Managed inline authentication context limit reached.')
      }
      entry.selections.add(selection)
      reference = id
    } else {
      if (baselines.size >= MAX_INLINE_AUTH_BASELINES) {
        throw new Error('Managed inline authentication baseline limit reached.')
      }
      reference = randomUUID()
      baselines.set(reference, { value, selections: new Set([selection]) })
    }
  }
  captureManagedDataAccountOriginalEnvironment(environment, reference)
}

export function restoreInlineAuthBaseline(
  baselines: Map<string, InlineAuthBaseline>,
  environment: Record<string, string | undefined>
): void {
  const selection = JSON.stringify([
    environment.ORCA_DATA_ACCOUNT_DATA_HOME,
    environment.ORCA_DATA_ACCOUNT_STATE_HOME
  ])
  const ownsSelection =
    environment.ORCA_DATA_ACCOUNT_PROVIDER === 'opencode' &&
    environment.OPENCODE_AUTH_CONTENT === '' &&
    environment.OPENCODE_DB === 'opencode.db' &&
    environment.XDG_DATA_HOME === environment.ORCA_DATA_ACCOUNT_DATA_HOME &&
    environment.XDG_STATE_HOME === environment.ORCA_DATA_ACCOUNT_STATE_HOME
  restoreManagedDataAccountEnvironment(environment, true, (reference) => {
    const baseline = baselines.get(reference)
    return ownsSelection && baseline?.selections.has(selection) ? baseline.value : undefined
  })
}

/** Returns the saved profile the launch runs on (null for the user's own store), or null when none applies. */
export function applyManagedDataAccountEnvironment(
  environment: Record<string, string>,
  options: { launchAgent?: TuiAgent; launchCommand?: string; isWsl?: boolean }
): ManagedDataLaunchProfile | null {
  const requestedAccountId = environment[MANAGED_DATA_ACCOUNT_RESUME_ENV]
  delete environment[MANAGED_DATA_ACCOUNT_RESUME_ENV]
  const service = getManagedDataAccountService()
  service.restoreOriginalEnvironment(environment)
  const inherited = { ...process.env }
  service.restoreOriginalEnvironment(inherited)
  for (const key of MANAGED_DATA_ACCOUNT_BASELINE_ENV_KEYS) {
    const value = inherited[key]
    if (environment[key] === undefined && value !== undefined) {
      environment[key] = value
    }
  }
  if (options.isWsl) {
    return null
  }
  const agent = options.launchAgent ?? getAgentLaunchExecutableName(options.launchCommand)
  const provider =
    agent === 'opencode' || agent === 'opencode2' ? 'opencode' : agent === 'devin' ? 'devin' : null
  if (!provider) {
    return null
  }
  const { env: selected, accountId } = resolveManagedAccountLaunch(
    service,
    provider,
    requestedAccountId
  )
  if (!selected.XDG_DATA_HOME) {
    if (provider === 'opencode' && requestedAccountId === SYSTEM_DATA_ACCOUNT_RESUME_ID) {
      environment.ORCA_DATA_ACCOUNT_PROVIDER = provider
    }
    return { provider, accountId: null }
  }
  service.captureOriginalEnvironment(environment, selected)
  Object.assign(environment, selected)
  environment.ORCA_DATA_ACCOUNT_DATA_HOME = selected.XDG_DATA_HOME
  environment.ORCA_DATA_ACCOUNT_STATE_HOME = selected.XDG_STATE_HOME
  environment.ORCA_DATA_ACCOUNT_PROVIDER = provider
  if (provider === 'opencode') {
    environment.OPENCODE_AUTH_CONTENT = ''
    environment.OPENCODE_DB = 'opencode.db'
  }
  return { provider, accountId }
}

export type ManagedDataLaunchProfile = {
  provider: ManagedDataAccountProvider
  accountId: string | null
}

type LaunchAccountService = Pick<ManagedDataAccountService, 'environmentForAccount' | 'list'>

/** A resumed session's owning store wins; a removed owner falls back to the active account. */
export function managedAccountLaunchEnvironment(
  service: LaunchAccountService,
  provider: ManagedDataAccountProvider,
  requestedAccountId: string | undefined
): Record<string, string> {
  return resolveManagedAccountLaunch(service, provider, requestedAccountId).env
}

function resolveManagedAccountLaunch(
  service: LaunchAccountService,
  provider: ManagedDataAccountProvider,
  requestedAccountId: string | undefined
): { env: Record<string, string>; accountId: string | null } {
  if (requestedAccountId === SYSTEM_DATA_ACCOUNT_RESUME_ID) {
    return { env: {}, accountId: null }
  }
  const state = service.list(provider)
  if (provider === 'opencode' && requestedAccountId === SHARED_OPENCODE_DATA_ACCOUNT_RESUME_ID) {
    const active = state.accounts.find((a) => a.id === state.activeAccountId)
    if (!active || !isSharedOpenCodeAccount(active)) {
      throw new Error('Select a saved OpenCode account to resume this shared conversation.')
    }
    return {
      env: service.environmentForAccount('opencode', active.id, state),
      accountId: active.id
    }
  }
  if (requestedAccountId) {
    try {
      return {
        env: service.environmentForAccount(provider, requestedAccountId, state, { legacy: true }),
        accountId: requestedAccountId
      }
    } catch {
      // Removed owner.
    }
  }
  const accountId = state.activeAccountId
  return accountId
    ? { env: service.environmentForAccount(provider, accountId, state), accountId }
    : { env: {}, accountId: null }
}

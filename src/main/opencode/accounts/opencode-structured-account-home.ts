import {
  isLegacyAgentSessionAccountHome,
  type OpenCodeAgentSessionAccountHome
} from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import {
  getManagedDataAccountService,
  type ManagedDataAccountService
} from '../../managed-data-accounts/service'
import { isSharedOpenCodeAccount } from '../../managed-data-accounts/opencode-shared-store'
import type { AcpAccountBinding } from '../../acp/launch/acp-account-binding'

type AccountReader = Pick<
  ManagedDataAccountService,
  'list' | 'restoreOriginalEnvironment' | 'environmentForAccount'
> &
  Partial<Pick<ManagedDataAccountService, 'ensureSharedOpenCodeReady'>>

function restoredEnvironment(
  environment: NodeJS.ProcessEnv,
  managedAccounts: Pick<AccountReader, 'restoreOriginalEnvironment'>
): Record<string, string | undefined> {
  const copy = { ...environment }
  managedAccounts.restoreOriginalEnvironment(copy)
  delete copy.ORCA_DATA_ACCOUNT_PROVIDER
  delete copy.ORCA_DATA_ACCOUNT_DATA_HOME
  delete copy.ORCA_DATA_ACCOUNT_STATE_HOME
  delete copy.ORCA_DATA_ACCOUNT_ORIGINAL_ENV
  return copy
}

function definedEnvironment(
  environment: Record<string, string | undefined>
): Record<string, string> {
  const defined: Record<string, string> = {}
  for (const [key, value] of Object.entries(environment)) {
    if (value !== undefined) {
      defined[key] = value
    }
  }
  return defined
}

export function resolveStructuredOpenCodeAccountHome(input: {
  managedAccounts: AccountReader
}): OpenCodeAgentSessionAccountHome {
  const state = input.managedAccounts.list('opencode')
  const active = state.accounts.find((a) => a.id === state.activeAccountId)
  if (!active) {
    return { kind: 'opencode', locator: { kind: 'unmanaged' } }
  }
  input.managedAccounts.environmentForAccount('opencode', active.id, state)
  return isSharedOpenCodeAccount(active)
    ? { kind: 'opencode', locator: { kind: 'shared' } }
    : { kind: 'opencode', locator: { kind: 'managed', managedProfileId: active.id } }
}

/** Resolve on the current host and apply after inherited overlays. */
export function environmentForStructuredOpenCodeAccountHome(
  binding: OpenCodeAgentSessionAccountHome,
  input: {
    managedAccounts: Pick<
      AccountReader,
      'environmentForAccount' | 'restoreOriginalEnvironment' | 'list'
    >
    baseEnvironment: NodeJS.ProcessEnv
  }
): Record<string, string> {
  const environment = restoredEnvironment(input.baseEnvironment, input.managedAccounts)
  const { locator } = binding
  if (locator.kind === 'unmanaged') {
    return definedEnvironment(environment)
  }
  delete environment.XDG_DATA_HOME
  delete environment.XDG_STATE_HOME
  delete environment.OPENCODE_DB
  delete environment.OPENCODE_AUTH_CONTENT
  if (locator.kind === 'shared') {
    const state = input.managedAccounts.list('opencode')
    const active = state.accounts.find((a) => a.id === state.activeAccountId)
    if (!active || !isSharedOpenCodeAccount(active)) {
      throw new Error('Select a saved OpenCode account to resume this shared conversation.')
    }
    return {
      ...definedEnvironment(environment),
      ...input.managedAccounts.environmentForAccount('opencode', active.id, state)
    }
  }
  return {
    ...definedEnvironment(environment),
    ...input.managedAccounts.environmentForAccount(
      'opencode',
      locator.managedProfileId,
      undefined,
      {
        legacy: true
      }
    )
  }
}

export function openCodeAcpAccountBinding(
  managedAccounts: () => AccountReader = getManagedDataAccountService
): AcpAccountBinding {
  return {
    pin: { accountLocatorKind: 'opencode' },
    recordsLaunchHome: true,
    resolve: async () =>
      resolveStructuredOpenCodeAccountHome({ managedAccounts: managedAccounts() }),
    environment: (home, env) => {
      if (isLegacyAgentSessionAccountHome(home)) {
        throw new Error('OpenCode chat requires a pinned data account')
      }
      return environmentForStructuredOpenCodeAccountHome(home, {
        managedAccounts: managedAccounts(),
        baseEnvironment: env
      })
    },
    prepare: async () => {
      const accounts = managedAccounts()
      await accounts.ensureSharedOpenCodeReady?.()
    }
  }
}

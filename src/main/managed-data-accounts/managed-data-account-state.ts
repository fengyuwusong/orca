import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { restoreManagedDataAccountEnvironment } from '../../shared/agent-launch/environment/managed-data-account-environment'
import { writeSecureFile } from '../../shared/secure-storage/secure-file'
import type {
  ManagedDataAccountProvider,
  ManagedDataAccountsState
} from '../../shared/agent-accounts/managed-account-types'
import SyncDatabase from '../sqlite/sync-database'
import {
  captureOpenCodeCredentials,
  readValidatedOpenCodeCredentials,
  requireRegularFile
} from './credential-capture'
import * as oc from './opencode-shared-store'

/** `accounts.json` for one provider; `signedOutAt` is set only after Orca saw a sign-in fail. */
export const managedDataAccountStateSchema = lazyZodSchema(() =>
  z.object({
    accounts: z
      .array(
        z.object({
          id: z.uuid(),
          label: z.string().min(1).max(120),
          integrations: z.array(z.string()).max(64),
          credentialIds: z.array(z.string().min(1)).max(64).optional(),
          createdAt: z.number(),
          signedOutAt: z.number().optional()
        })
      )
      .max(64),
    activeAccountId: z.uuid().nullable()
  })
)

export function assertOwnedAccountPath(root: string, path: string): void {
  if (
    lstatSync(root).isSymbolicLink() ||
    lstatSync(path).isSymbolicLink() ||
    !realpathSync(path).startsWith(realpathSync(root) + sep)
  ) {
    throw new Error('Managed account path is outside Orca account storage.')
  }
}

export function readAccountStateFile(root: string, path: string): ManagedDataAccountsState {
  assertOwnedAccountPath(root, path)
  return managedDataAccountStateSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

export function writeAccountStateFile(
  root: string,
  provider: ManagedDataAccountProvider,
  state: ManagedDataAccountsState
): ManagedDataAccountsState {
  const checked = managedDataAccountStateSchema.parse(state)
  const path = join(root, provider, 'accounts.json')
  if (existsSync(path)) {
    assertOwnedAccountPath(root, path)
  }
  if (!writeSecureFile(path, JSON.stringify(checked), { durable: true })) {
    throw new Error('Could not restrict account metadata permissions.')
  }
  return checked
}

export function restoreInlineAuthBaseline(
  baselines: ReadonlyMap<string, { value: string; selections: Set<string> }>,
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

export function notifyAccountListeners(listeners: ReadonlySet<() => void>): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      console.warn('[managed-data-accounts] Account change listener failed.')
    }
  }
}

export type SharedOpenCodeCallbacks = {
  root: string
  assertOwned: (path: string) => void
  persist: (state: ManagedDataAccountsState) => ManagedDataAccountsState
}

export function reconcileSharedOpenCodeStartup(
  cb: SharedOpenCodeCallbacks,
  provider: 'opencode' | 'devin',
  state: ManagedDataAccountsState
): void {
  const active =
    provider === 'opencode' ? state.accounts.find((a) => a.id === state.activeAccountId) : undefined
  const dbPath = oc.sharedOpenCodeDatabasePath(cb.root)
  if (oc.isSharedOpenCodeAccount(active) && existsSync(dbPath)) {
    cb.assertOwned(dbPath)
    const { integrations, credentialIds } = active
    oc.activateSharedOpenCodeCredentials(dbPath, integrations, credentialIds, () => {})
  }
}

export function openCodeTranscriptEnvironments(
  root: string,
  state: ManagedDataAccountsState,
  assertOwned: (path: string) => void,
  envForAccount: (id: string) => Record<string, string>
): Record<string, string>[] {
  const envs: Record<string, string>[] = []
  if (existsSync(oc.sharedOpenCodeDataHome(root))) {
    assertOwned(oc.sharedOpenCodeDirectory(root))
    envs.push(oc.sharedOpenCodeEnvironment(root))
  }
  const ordered = [
    ...state.accounts.filter((x) => x.id === state.activeAccountId),
    ...state.accounts.filter((x) => x.id !== state.activeAccountId)
  ]
  for (const a of ordered) {
    const dir = join(root, 'opencode', a.id.toLowerCase())
    if (!oc.isSharedOpenCodeAccount(a)) {
      envs.push(envForAccount(a.id))
    } else if (existsSync(join(dir, 'data'))) {
      assertOwned(dir)
      envs.push(oc.accountDataEnv('opencode', dir))
    }
  }
  return envs
}

export async function addSharedOpenCodeAccount(
  cb: SharedOpenCodeCallbacks,
  state: ManagedDataAccountsState,
  id: string,
  label: string,
  sourceDataHome: string
): Promise<ManagedDataAccountsState | null> {
  const rows = await captureOpenCodeCredentials(sourceDataHome, null)
  if (
    !oc.compatibleWithSharedOpenCodePool(
      state,
      rows.map((r) => r.integrationId)
    )
  ) {
    return null
  }
  const dbPath = oc.sharedOpenCodeDatabasePath(cb.root)
  const build = (c: typeof rows): ManagedDataAccountsState => ({
    accounts: [
      ...state.accounts,
      {
        id,
        label,
        integrations: c.map((r) => r.integrationId),
        credentialIds: c.map((r) => r.id),
        createdAt: Date.now()
      }
    ],
    activeAccountId: id
  })
  if (!existsSync(dbPath)) {
    mkdirSync(oc.sharedOpenCodeDataHome(cb.root), { recursive: true, mode: 0o700 })
    mkdirSync(join(cb.root, 'opencode', 'shared', 'state'), { recursive: true, mode: 0o700 })
    cb.assertOwned(oc.sharedOpenCodeDataHome(cb.root))
    const snap = await captureOpenCodeCredentials(
      sourceDataHome,
      oc.sharedOpenCodeDataHome(cb.root)
    )
    try {
      return cb.persist(build(snap))
    } catch (error) {
      oc.removeSharedDbFiles(dbPath)
      throw error
    }
  }
  cb.assertOwned(dbPath)
  const owned = new Set(state.accounts.flatMap((a) => a.credentialIds ?? []))
  return oc.importRowsIntoSharedOpenCodeDb(dbPath, rows, owned, () => cb.persist(build(rows)))
}

export async function selectOrEnrollOpenCodeAccount(
  cb: SharedOpenCodeCallbacks,
  state: ManagedDataAccountsState,
  accountId: string,
  selecting: boolean
): Promise<ManagedDataAccountsState> {
  const target = state.accounts.find((a) => a.id === accountId)
  if (!target) {
    throw new Error('Managed account not found.')
  }
  const dbPath = oc.sharedOpenCodeDatabasePath(cb.root)
  const legacyDb = join(cb.root, 'opencode', target.id.toLowerCase(), 'data/opencode/opencode.db')
  if (oc.isSharedOpenCodeAccount(target)) {
    if (!existsSync(dbPath)) {
      throw new Error('Shared OpenCode credential database is missing.')
    }
    cb.assertOwned(dbPath)
    const { integrations, credentialIds } = target
    oc.reconcileLegacyAndSharedCredentials(legacyDb, dbPath, integrations, credentialIds)
    const write = selecting
      ? () => cb.persist({ ...state, activeAccountId: target.id })
      : () => state
    return oc.activateSharedOpenCodeCredentials(dbPath, integrations, credentialIds, write)
  }
  const fallback = () => (selecting ? cb.persist({ ...state, activeAccountId: target.id }) : state)
  if (!existsSync(legacyDb) || !oc.compatibleWithSharedOpenCodePool(state, target.integrations)) {
    return fallback()
  }
  let rows
  try {
    cb.assertOwned(legacyDb)
    requireRegularFile(legacyDb)
    const db = new SyncDatabase(legacyDb, { readonly: true, fileMustExist: true, timeout: 1500 })
    try {
      rows = readValidatedOpenCodeCredentials(db, true)
    } finally {
      db.close()
    }
  } catch {
    return fallback()
  }
  const [integrations, credentialIds] = [rows.map((r) => r.integrationId), rows.map((r) => r.id)]
  if (!oc.compatibleWithSharedOpenCodePool(state, integrations)) {
    return fallback()
  }
  const enrolled: ManagedDataAccountsState = {
    accounts: state.accounts.map((a) =>
      a.id === target.id ? { ...a, integrations, credentialIds } : a
    ),
    activeAccountId: selecting ? target.id : state.activeAccountId
  }
  if (!existsSync(dbPath)) {
    try {
      await oc.bootstrapSharedOpenCodeFromImport(cb.root, rows, cb.assertOwned)
      return cb.persist(enrolled)
    } catch {
      oc.removeSharedDbFiles(dbPath)
      return fallback()
    }
  }
  cb.assertOwned(dbPath)
  const owned = new Set(
    state.accounts.filter((a) => a.id !== target.id).flatMap((a) => a.credentialIds ?? [])
  )
  return oc.importRowsIntoSharedOpenCodeDb(dbPath, rows, owned, () => cb.persist(enrolled))
}

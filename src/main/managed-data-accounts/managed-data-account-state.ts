import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import type { ManagedDataAccountsState } from '../../shared/agent-accounts/managed-account-types'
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

export type SharedOpenCodeCallbacks = {
  root: string
  assertOwned: (path: string) => void
  writeState: (state: ManagedDataAccountsState) => ManagedDataAccountsState
  persist: (state: ManagedDataAccountsState) => ManagedDataAccountsState
  notify: () => void
}

function writeTx<T>(previous: ManagedDataAccountsState, cb: SharedOpenCodeCallbacks, run: () => T) {
  try {
    const res = run()
    cb.notify()
    return res
  } catch (error) {
    try {
      cb.writeState(previous)
    } catch {
      // Best-effort restore.
    }
    throw error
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
    if (!oc.isSharedOpenCodeAccount(a)) {
      envs.push(envForAccount(a.id))
    } else if (existsSync(join(root, 'opencode', a.id.toLowerCase(), 'data'))) {
      const dir = join(root, 'opencode', a.id.toLowerCase())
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
  const [integrations, credentialIds] = [rows.map((r) => r.integrationId), rows.map((r) => r.id)]
  if (!oc.compatibleWithSharedOpenCodePool(state, integrations)) {
    return null
  }
  const dbPath = oc.sharedOpenCodeDatabasePath(cb.root)
  const next: ManagedDataAccountsState = {
    accounts: [
      ...state.accounts,
      { id, label, integrations, credentialIds, createdAt: Date.now() }
    ],
    activeAccountId: id
  }
  if (!existsSync(dbPath)) {
    mkdirSync(oc.sharedOpenCodeDataHome(cb.root), { recursive: true, mode: 0o700 })
    mkdirSync(join(cb.root, 'opencode', 'shared', 'state'), { recursive: true, mode: 0o700 })
    cb.assertOwned(oc.sharedOpenCodeDataHome(cb.root))
    await captureOpenCodeCredentials(sourceDataHome, oc.sharedOpenCodeDataHome(cb.root))
    try {
      return cb.persist(next)
    } catch (error) {
      oc.removeSharedDbFiles(dbPath)
      throw error
    }
  }
  const owned = new Set(state.accounts.flatMap((a) => a.credentialIds ?? []))
  return writeTx(state, cb, () =>
    oc.importRowsIntoSharedOpenCodeDb(dbPath, rows, owned, () => cb.writeState(next))
  )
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
    const { integrations: ints, credentialIds: ids } = target
    oc.reconcileLegacyAndSharedCredentials(legacyDb, dbPath, ints, ids)
    if (!selecting) {
      if (!existsSync(dbPath)) {
        throw new Error('Shared OpenCode credential database is missing.')
      }
      oc.activateSharedOpenCodeCredentials(dbPath, ints, ids, () => {})
      return state
    }
    const next = { ...state, activeAccountId: target.id }
    return writeTx(state, cb, () =>
      oc.activateSharedOpenCodeCredentials(dbPath, ints, ids, () => cb.writeState(next))
    )
  }
  const fallback = () => (selecting ? cb.persist({ ...state, activeAccountId: target.id }) : state)
  if (!existsSync(legacyDb) || !oc.compatibleWithSharedOpenCodePool(state, target.integrations)) {
    return fallback()
  }
  let rows
  try {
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
      await oc.bootstrapSharedOpenCodeFromImport(cb.root, rows)
      return cb.persist(enrolled)
    } catch {
      return fallback()
    }
  }
  const owned = new Set(
    state.accounts.filter((a) => a.id !== target.id).flatMap((a) => a.credentialIds ?? [])
  )
  return writeTx(state, cb, () =>
    oc.importRowsIntoSharedOpenCodeDb(dbPath, rows, owned, () => cb.writeState(enrolled))
  )
}

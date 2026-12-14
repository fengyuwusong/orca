import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runProcess } from '@orca/process-host'
import { resolveCommandOnLocalPath } from '../ipc/command-path/command-path-resolver'
import SyncDatabase from '../sqlite/sync-database'
import { tableExists } from '../opencode-usage/schema-helpers'
import { hardenExistingSecureFile } from '../../shared/secure-storage/secure-file'
import type {
  ManagedDataAccountSummary,
  ManagedDataAccountsState
} from '../../shared/agent-accounts/managed-account-types'
import type { OpenCodeCapturedCredential } from './credential-capture'

const SQLITE_BUSY_MS = 5000
const IMPORT_TIMEOUT_MS = 15_000
export const sharedOpenCodeDirectory = (r: string) => join(r, 'opencode', 'shared')
export const sharedOpenCodeDataHome = (r: string) => join(r, 'opencode', 'shared', 'data')
export const sharedOpenCodeDatabasePath = (r: string) =>
  join(r, 'opencode', 'shared', 'data', 'opencode', 'opencode.db')
export const accountDataEnv = (p: 'opencode' | 'devin', d: string) => ({
  XDG_DATA_HOME: join(d, 'data'),
  XDG_STATE_HOME: join(d, 'state'),
  ...(p === 'opencode' ? { OPENCODE_DB: 'opencode.db', OPENCODE_AUTH_CONTENT: '' } : {})
})
export const sharedOpenCodeEnvironment = (r: string) =>
  accountDataEnv('opencode', sharedOpenCodeDirectory(r))
export const isSharedOpenCodeAccount = (
  a: Pick<ManagedDataAccountSummary, 'integrations' | 'credentialIds'> | undefined
): a is Pick<ManagedDataAccountSummary, 'integrations'> & { credentialIds: string[] } =>
  Boolean(a?.credentialIds?.length && a.credentialIds.length === a.integrations.length)
export function compatibleWithSharedOpenCodePool(
  state: ManagedDataAccountsState,
  integrations: readonly string[]
) {
  const existing = state.accounts.find((a) => isSharedOpenCodeAccount(a))
  if (!integrations.length) {
    return false
  }
  const [a, b] = [new Set(existing?.integrations ?? integrations), new Set(integrations)]
  return a.size === b.size && [...a].every((id) => b.has(id))
}
export const removeSharedDbFiles = (dbPath: string) =>
  [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].forEach((p) => rmSync(p, { force: true }))

function withDbTx<T>(dbPath: string, fn: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(dbPath, { fileMustExist: true, timeout: SQLITE_BUSY_MS })
  try {
    if (!tableExists(db, 'credential')) {
      throw new Error('Shared OpenCode database is missing the credential table.')
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn(db)
      db.exec('COMMIT')
      return res
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure.
      }
      throw error
    }
  } finally {
    db.close()
  }
}

export function importRowsIntoSharedOpenCodeDb<T>(
  dbPath: string,
  rows: readonly OpenCodeCapturedCredential[],
  owned: ReadonlySet<string>,
  writeRegistry: () => T
): T {
  if (rows.some((r) => owned.has(r.id))) {
    throw new Error('OpenCode credential ID collides with another saved account.')
  }
  return withDbTx(dbPath, (db) => {
    if (rows.some((r) => db.prepare('SELECT id FROM credential WHERE id = ?').get(r.id))) {
      throw new Error('OpenCode credential ID already exists in shared storage.')
    }
    const clear = db.prepare('UPDATE credential SET active = 0 WHERE integration_id = ?')
    const ins = db.prepare(
      'INSERT INTO credential (id, integration_id, label, value, connector_id, method_id, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)'
    )
    rows.forEach((r) => {
      clear.run(r.integrationId)
      ins.run(
        r.id,
        r.integrationId,
        r.label,
        r.value,
        r.connectorId,
        r.methodId,
        r.timeCreated,
        r.timeUpdated
      )
    })
    return writeRegistry()
  })
}

export function activateSharedOpenCodeCredentials<T>(
  dbPath: string,
  integrations: readonly string[],
  credentialIds: readonly string[],
  writeRegistry: () => T
): T {
  return withDbTx(dbPath, (db) => {
    const verify = db.prepare('SELECT integration_id FROM credential WHERE id = ?')
    const clear = db.prepare('UPDATE credential SET active = 0 WHERE integration_id = ?')
    const act = db.prepare('UPDATE credential SET active = 1 WHERE id = ? AND integration_id = ?')
    if (integrations.some((intId, i) => verify.get(credentialIds[i])?.integration_id !== intId)) {
      throw new Error('Selected OpenCode credential is missing from shared storage.')
    }
    integrations.forEach((intId, i) => {
      clear.run(intId)
      if (act.run(credentialIds[i], intId).changes !== 1) {
        throw new Error('Could not activate selected OpenCode credential.')
      }
    })
    return writeRegistry()
  })
}

export function deleteSharedOpenCodeCredentials(
  root: string,
  provider: 'opencode' | 'devin',
  ids: readonly string[] | undefined,
  remaining: ManagedDataAccountsState
): void {
  const dbPath = sharedOpenCodeDatabasePath(root)
  const keep = new Set(remaining.accounts.flatMap((a) => a.credentialIds ?? []))
  const del = provider === 'opencode' && ids ? ids.filter((id) => !keep.has(id)) : []
  if (del.length && existsSync(dbPath)) {
    withDbTx(dbPath, (db) =>
      del.forEach((id) => db.prepare('DELETE FROM credential WHERE id = ?').run(id))
    )
  }
}

export async function bootstrapSharedOpenCodeFromImport(
  root: string,
  rows: readonly OpenCodeCapturedCredential[]
) {
  const dbPath = sharedOpenCodeDatabasePath(root)
  if (existsSync(dbPath)) {
    return
  }
  const env = { ...process.env, ...sharedOpenCodeEnvironment(root) }
  const program =
    (await resolveCommandOnLocalPath('opencode', { env })) ??
    (await resolveCommandOnLocalPath('opencode2', { env }))
  if (!program) {
    throw new Error('OpenCode 2 CLI is not available to initialize shared storage.')
  }
  for (const sub of ['data', 'state']) {
    mkdirSync(join(sharedOpenCodeDirectory(root), sub), { recursive: true, mode: 0o700 })
  }
  const payload = rows.map((r) => ({
    id: r.id,
    integrationID: r.integrationId,
    label: r.label,
    active: true,
    value: JSON.parse(r.value)
  }))
  const res = await runProcess({
    program,
    args: ['auth', 'import', '--standalone'],
    env,
    input: JSON.stringify(payload),
    timeoutMs: IMPORT_TIMEOUT_MS
  })
  if (res.code !== 0 || !existsSync(dbPath)) {
    removeSharedDbFiles(dbPath)
    throw new Error('Could not initialize shared OpenCode 2 credential database.')
  }
  hardenExistingSecureFile(dbPath)
  try {
    withDbTx(dbPath, (db) => {
      const q = db.prepare('SELECT integration_id FROM credential WHERE id = ?')
      if (rows.some((r) => q.get(r.id)?.integration_id !== r.integrationId)) {
        throw new Error('Initialized shared OpenCode database did not verify imported credentials.')
      }
    })
  } catch (error) {
    removeSharedDbFiles(dbPath)
    throw error
  }
}

export function reconcileLegacyAndSharedCredentials(
  legacyDbPath: string,
  sharedDbPath: string,
  integrations: readonly string[],
  credentialIds: readonly string[]
): void {
  if (!existsSync(legacyDbPath) || !existsSync(sharedDbPath)) {
    return
  }
  const sel = 'SELECT integration_id, value, time_updated FROM credential WHERE id = ?'
  const upd =
    'UPDATE credential SET value = ?, time_updated = ? WHERE id = ? AND integration_id = ?'
  const toSh: [string, number, string, string][] = []
  const toLeg: [string, number, string, string][] = []
  const opts = { readonly: true, fileMustExist: true, timeout: SQLITE_BUSY_MS }
  const [legDb, shDb] = [new SyncDatabase(legacyDbPath, opts), new SyncDatabase(sharedDbPath, opts)]
  try {
    integrations.forEach((intId, i) => {
      const id = credentialIds[i]
      const [leg, sh] = [legDb.prepare(sel).get(id), shDb.prepare(sel).get(id)]
      if (
        !leg ||
        !sh ||
        leg.integration_id !== intId ||
        sh.integration_id !== intId ||
        leg.value === sh.value
      ) {
        return
      }
      const [lAt, sAt] = [Number(leg.time_updated) || 0, Number(sh.time_updated) || 0]
      if (lAt === sAt) {
        throw new Error('Ambiguous OpenCode credential conflict between legacy and shared storage.')
      }
      ;(lAt > sAt ? toSh : toLeg).push([
        String(lAt > sAt ? leg.value : sh.value),
        Math.max(lAt, sAt),
        id,
        intId
      ])
    })
  } finally {
    legDb.close()
    shDb.close()
  }
  if (toSh.length) {
    withDbTx(sharedDbPath, (db) => toSh.forEach((p) => db.prepare(upd).run(...p)))
  }
  if (toLeg.length) {
    withDbTx(legacyDbPath, (db) => toLeg.forEach((p) => db.prepare(upd).run(...p)))
  }
}

import { lstatSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { parse } from 'smol-toml'
import SyncDatabase from '../sqlite/sync-database'
import { tableExists } from '../opencode-usage/schema-helpers'
import { writeSecureFile } from '../../shared/secure-storage/secure-file'
import type { ManagedDataAccountProvider } from '../../shared/agent-accounts/managed-account-types'

const credential = lazyZodSchema(() =>
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('key'), key: z.string().min(1) }),
    z.object({ type: z.literal('api'), key: z.string().min(1) }),
    z.object({
      type: z.literal('oauth'),
      access: z.string().min(1),
      refresh: z.string(),
      expires: z.number().nonnegative()
    }),
    z.object({ type: z.literal('wellknown'), key: z.string().min(1), token: z.string().min(1) })
  ])
)

export type OpenCodeCapturedCredential = {
  id: string
  integrationId: string
  label: string
  value: string
  connectorId: string | null
  methodId: string | null
  timeCreated: number
  timeUpdated: number
}

export function requireRegularFile(path: string): void {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
    throw new Error('Credential capture requires a regular file smaller than 16 MiB.')
  }
}

function assertNoOpenCodeConversations(database: SyncDatabase): void {
  database.pragma('query_only = ON')
  const sessionTables = ['session', 'session_v2'].filter((name) => tableExists(database, name))
  if (sessionTables.length === 0) {
    throw new Error('Unsupported OpenCode credential database.')
  }
  // Deleted sessions may leave orphan content outside the session tables.
  const conversationTables = [
    ...sessionTables,
    'message',
    'part',
    'todo',
    'session_message',
    'session_pending',
    'session_inbox',
    'session_input',
    'session_context_epoch',
    'instruction_blob',
    'instruction_entry',
    'instruction_state',
    'event'
  ]
  for (const table of conversationTables) {
    if (!tableExists(database, table)) {
      continue
    }
    if (database.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
      throw new Error(
        'Use an isolated OpenCode login directory; importing conversation databases is not supported.'
      )
    }
  }
}

export function readValidatedOpenCodeCredentials(
  database: SyncDatabase,
  allowConversations = false
): OpenCodeCapturedCredential[] {
  database.pragma('query_only = ON')
  if (!allowConversations) {
    assertNoOpenCodeConversations(database)
  }
  const rows = database
    .prepare(
      'SELECT id, integration_id, label, value, connector_id, method_id, time_created, time_updated FROM credential ORDER BY active DESC, time_created DESC, id DESC LIMIT 65'
    )
    .all()
  if (rows.length === 0 || rows.length > 64) {
    throw new Error('OpenCode login did not save a supported credential.')
  }
  const byInt = new Map<string, OpenCodeCapturedCredential>()
  for (const r of rows) {
    const {
      id,
      integration_id: intId,
      label,
      value,
      connector_id,
      method_id,
      time_created,
      time_updated
    } = r
    if (
      typeof id !== 'string' ||
      !id ||
      typeof intId !== 'string' ||
      typeof label !== 'string' ||
      typeof value !== 'string'
    ) {
      throw new Error('Unsupported OpenCode credential database.')
    }
    let val: unknown
    try {
      val = JSON.parse(value)
    } catch {
      throw new Error('Unsupported OpenCode credential format.')
    }
    if (!credential.safeParse(val).success) {
      throw new Error('Unsupported OpenCode credential format.')
    }
    if (!byInt.has(intId)) {
      byInt.set(intId, {
        id,
        integrationId: intId,
        label,
        value,
        connectorId: typeof connector_id === 'string' ? connector_id : null,
        methodId: typeof method_id === 'string' ? method_id : null,
        timeCreated: typeof time_created === 'number' ? time_created : Date.now(),
        timeUpdated: typeof time_updated === 'number' ? time_updated : Date.now()
      })
    }
  }
  return [...byInt.values()]
}

export async function captureDataAccountCredentials(
  provider: ManagedDataAccountProvider,
  sourceDataHome: string,
  destinationDataHome: string
): Promise<string[]> {
  if (provider === 'devin') {
    const source = join(sourceDataHome, 'devin', 'credentials.toml')
    requireRegularFile(source)
    const content = readFileSync(source, 'utf8')
    let parsed: unknown
    try {
      parsed = parse(content)
    } catch {
      throw new Error('Unsupported Devin credential format.')
    }
    if (!z.object({ windsurf_api_key: z.string().trim().min(1) }).safeParse(parsed).success) {
      throw new Error('Devin login did not save supported credentials.')
    }
    if (!writeSecureFile(join(destinationDataHome, 'devin', 'credentials.toml'), content)) {
      throw new Error('Could not restrict Devin credential file permissions.')
    }
    return ['devin']
  }

  return (await captureOpenCodeCredentials(sourceDataHome, destinationDataHome)).map(
    (e) => e.integrationId
  )
}

export async function captureOpenCodeCredentials(
  sourceDataHome: string,
  destinationDataHome: string | null
): Promise<OpenCodeCapturedCredential[]> {
  const databasePath = join(sourceDataHome, 'opencode', 'opencode.db')
  requireRegularFile(databasePath)
  const database = new SyncDatabase(databasePath, {
    readonly: true,
    fileMustExist: true,
    timeout: 1500
  })
  if (destinationDataHome === null) {
    try {
      return readValidatedOpenCodeCredentials(database)
    } finally {
      database.close()
    }
  }
  const destination = join(destinationDataHome, 'opencode', 'opencode.db')
  let snapshotCreated = false
  try {
    readValidatedOpenCodeCredentials(database)
    snapshotCreated = true
    if (!writeSecureFile(destination, '')) {
      throw new Error('Could not restrict OpenCode credential file permissions.')
    }
    await database.backup(destination)
    // Source writes can race backup; publish only after validating the completed private snapshot.
    requireRegularFile(destination)
    const snapshot = new SyncDatabase(destination, { readonly: true, fileMustExist: true })
    try {
      return readValidatedOpenCodeCredentials(snapshot)
    } finally {
      snapshot.close()
    }
  } catch (error) {
    if (snapshotCreated) {
      for (const path of [destination, `${destination}-wal`, `${destination}-shm`]) {
        rmSync(path, { force: true })
      }
    }
    throw error
  } finally {
    database.close()
  }
}

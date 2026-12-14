import type { ConnectedAccount, DbStorageConfig, File } from '@prisma/client'
import type { Response } from 'express'
import mysql from 'mysql2/promise'
import pg from 'pg'
import { prisma } from '../../config/prisma.js'
import { contentDisposition } from '../../utils/content-disposition.js'
import { decryptText } from '../../utils/crypto.js'

export type SupportedDbType = 'postgres' | 'mysql' | 'turso' | 'd1' | 'surreal'

export type DbConnectionPayload =
  | { dbType: 'postgres'; connectionUrl: string }
  | { dbType: 'mysql'; connectionUrl: string }
  | { dbType: 'turso'; url: string; authToken: string }
  | { dbType: 'd1'; accountId: string; databaseId: string; apiToken: string }
  | { dbType: 'surreal'; url: string; namespace: string; database: string; username?: string; password?: string; token?: string }

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type StreamOptions = { disposition?: 'inline' | 'attachment' }

function parseConnection(config: DbStorageConfig): DbConnectionPayload {
  return JSON.parse(decryptText(config.connectionEncrypted)) as DbConnectionPayload
}

function isLocalHost(urlString: string) {
  try {
    const parsed = new URL(urlString)
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  } catch {
    return false
  }
}

async function withPostgres<T>(connectionUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const useSsl = !isLocalHost(connectionUrl) && !connectionUrl.includes('sslmode=disable')
  const client = new pg.Client({
    connectionString: connectionUrl,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end().catch(() => undefined)
  }
}

async function withMysql<T>(connectionUrl: string, fn: (conn: mysql.Connection) => Promise<T>): Promise<T> {
  const useSsl = !isLocalHost(connectionUrl) && !connectionUrl.includes('ssl=false')
  // Strip Prisma-specific query params like sslaccept=accept_invalid_certs for mysql2
  const cleaned = connectionUrl.replace(/[?&]sslaccept=[^&]+/g, '').replace(/\?&/, '?').replace(/\?$/, '')
  const conn = await mysql.createConnection({
    uri: cleaned,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  })
  try {
    return await fn(conn)
  } finally {
    await conn.end().catch(() => undefined)
  }
}

function normalizeTursoHttpUrl(rawUrl: string) {
  return rawUrl.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '')
}

async function tursoExecute(url: string, authToken: string, sql: string, args: Array<{ type: string; value: string | null }> = []) {
  const baseUrl = normalizeTursoHttpUrl(url)
  const response = await fetch(`${baseUrl}/v2/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql, args } },
        { type: 'close' },
      ],
    }),
  })
  if (!response.ok) {
    throw new Error(`Turso HTTP ${response.status}: ${await response.text()}`)
  }
  const data = (await response.json()) as {
    results?: Array<{ type: string; error?: { message?: string }; response?: { result?: { cols: Array<{ name: string }>; rows: Array<Array<{ type: string; value?: string | null }>> } } }>
  }
  const first = data.results?.[0]
  if (first?.type === 'error') {
    throw new Error(first.error?.message || 'Turso query failed')
  }
  return first?.response?.result
}

async function d1Query(accountId: string, databaseId: string, apiToken: string, sql: string, params: unknown[] = []) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sql, params }),
  })
  const data = (await response.json()) as {
    success?: boolean
    errors?: Array<{ message?: string }>
    result?: Array<{ results?: Array<Record<string, unknown>> }>
  }
  if (!response.ok || !data.success) {
    throw new Error(data.errors?.[0]?.message || `Cloudflare D1 HTTP ${response.status}`)
  }
  return data.result?.[0]?.results ?? []
}

async function surrealQuery(
  payload: Extract<DbConnectionPayload, { dbType: 'surreal' }>,
  sql: string,
  vars?: Record<string, unknown>,
) {
  const baseUrl = payload.url.replace(/\/+$/, '')
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'text/plain',
    'surreal-ns': payload.namespace,
    'surreal-db': payload.database,
    NS: payload.namespace,
    DB: payload.database,
  }
  if (payload.token) {
    headers.Authorization = `Bearer ${payload.token}`
  } else if (payload.username) {
    headers.Authorization = `Basic ${Buffer.from(`${payload.username}:${payload.password ?? ''}`).toString('base64')}`
  }

  // Inline safe bindings via LET statements if vars provided
  const prefix = vars
    ? Object.entries(vars)
        .map(([k, v]) => `LET $${k} = ${JSON.stringify(v)};`)
        .join(' ') + ' '
    : ''

  const response = await fetch(`${baseUrl}/sql`, {
    method: 'POST',
    headers,
    body: `${prefix}${sql}`,
  })
  if (!response.ok) {
    throw new Error(`SurrealDB HTTP ${response.status}: ${await response.text()}`)
  }
  const results = (await response.json()) as Array<{ status: string; detail?: string; result?: unknown }>
  const failed = results.find((r) => r.status !== 'OK')
  if (failed) {
    throw new Error(failed.detail || 'SurrealDB query failed')
  }
  return results[results.length - 1]?.result
}

export async function getDbConfigForAccount(accountId: string, userId?: string) {
  return prisma.dbStorageConfig.findFirstOrThrow({
    where: { connectedAccountId: accountId, status: 'active', ...(userId ? { userId } : {}) },
  })
}

export async function ensureDbStorageTable(config: DbStorageConfig) {
  const conn = parseConnection(config)
  if (conn.dbType === 'postgres') {
    await withPostgres(conn.connectionUrl, async (client) => {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ninedrive_files (
          id VARCHAR(64) PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          name VARCHAR(255) NOT NULL,
          mime_type VARCHAR(191) NOT NULL,
          size_bytes BIGINT NOT NULL,
          data_base64 TEXT NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `)
    })
    return
  }
  if (conn.dbType === 'mysql') {
    await withMysql(conn.connectionUrl, async (db) => {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS ninedrive_files (
          id VARCHAR(64) PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          name VARCHAR(255) NOT NULL,
          mime_type VARCHAR(191) NOT NULL,
          size_bytes BIGINT NOT NULL,
          data_base64 LONGTEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `)
    })
    return
  }
  if (conn.dbType === 'turso') {
    await tursoExecute(
      conn.url,
      conn.authToken,
      `CREATE TABLE IF NOT EXISTS ninedrive_files (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        data_base64 TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
    )
    return
  }
  if (conn.dbType === 'd1') {
    await d1Query(
      conn.accountId,
      conn.databaseId,
      conn.apiToken,
      `CREATE TABLE IF NOT EXISTS ninedrive_files (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        data_base64 TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
    )
    return
  }
  if (conn.dbType === 'surreal') {
    await surrealQuery(conn, 'DEFINE TABLE IF NOT EXISTS ninedrive_files SCHEMALESS;')
  }
}

export async function testDbConnection(config: DbStorageConfig) {
  await ensureDbStorageTable(config)
}

export async function uploadDbFile(
  config: DbStorageConfig,
  fileId: string,
  userId: string,
  name: string,
  mimeType: string,
  buffer: Buffer,
) {
  await ensureDbStorageTable(config)
  const conn = parseConnection(config)
  const dataBase64 = buffer.toString('base64')
  const sizeBytes = buffer.length

  if (conn.dbType === 'postgres') {
    await withPostgres(conn.connectionUrl, async (client) => {
      await client.query(
        `INSERT INTO ninedrive_files (id, user_id, name, mime_type, size_bytes, data_base64)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, mime_type = EXCLUDED.mime_type, size_bytes = EXCLUDED.size_bytes, data_base64 = EXCLUDED.data_base64`,
        [fileId, userId, name, mimeType, sizeBytes, dataBase64],
      )
    })
    return
  }
  if (conn.dbType === 'mysql') {
    await withMysql(conn.connectionUrl, async (db) => {
      await db.execute(
        `INSERT INTO ninedrive_files (id, user_id, name, mime_type, size_bytes, data_base64)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), mime_type = VALUES(mime_type), size_bytes = VALUES(size_bytes), data_base64 = VALUES(data_base64)`,
        [fileId, userId, name, mimeType, sizeBytes, dataBase64],
      )
    })
    return
  }
  if (conn.dbType === 'turso') {
    await tursoExecute(
      conn.url,
      conn.authToken,
      `INSERT OR REPLACE INTO ninedrive_files (id, user_id, name, mime_type, size_bytes, data_base64) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        { type: 'text', value: fileId },
        { type: 'text', value: userId },
        { type: 'text', value: name },
        { type: 'text', value: mimeType },
        { type: 'integer', value: String(sizeBytes) },
        { type: 'text', value: dataBase64 },
      ],
    )
    return
  }
  if (conn.dbType === 'd1') {
    await d1Query(
      conn.accountId,
      conn.databaseId,
      conn.apiToken,
      `INSERT OR REPLACE INTO ninedrive_files (id, user_id, name, mime_type, size_bytes, data_base64) VALUES (?, ?, ?, ?, ?, ?)`,
      [fileId, userId, name, mimeType, sizeBytes, dataBase64],
    )
    return
  }
  if (conn.dbType === 'surreal') {
    await surrealQuery(
      conn,
      `UPSERT type::thing('ninedrive_files', $id) SET user_id = $userId, name = $name, mime_type = $mimeType, size_bytes = $sizeBytes, data_base64 = $dataBase64;`,
      { id: fileId, userId, name, mimeType, sizeBytes, dataBase64 },
    )
  }
}

export async function deleteDbFile(file: FileWithAccount) {
  const config = await getDbConfigForAccount(file.connectedAccountId)
  const conn = parseConnection(config)
  const fileId = file.providerFileId

  if (conn.dbType === 'postgres') {
    await withPostgres(conn.connectionUrl, async (client) => {
      await client.query('DELETE FROM ninedrive_files WHERE id = $1', [fileId])
    })
    return
  }
  if (conn.dbType === 'mysql') {
    await withMysql(conn.connectionUrl, async (db) => {
      await db.execute('DELETE FROM ninedrive_files WHERE id = ?', [fileId])
    })
    return
  }
  if (conn.dbType === 'turso') {
    await tursoExecute(conn.url, conn.authToken, 'DELETE FROM ninedrive_files WHERE id = ?', [{ type: 'text', value: fileId }])
    return
  }
  if (conn.dbType === 'd1') {
    await d1Query(conn.accountId, conn.databaseId, conn.apiToken, 'DELETE FROM ninedrive_files WHERE id = ?', [fileId])
    return
  }
  if (conn.dbType === 'surreal') {
    await surrealQuery(conn, `DELETE type::thing('ninedrive_files', $id);`, { id: fileId })
  }
}

export async function syncDbQuota(accountId: string) {
  const config = await getDbConfigForAccount(accountId)
  await ensureDbStorageTable(config)
  const conn = parseConnection(config)
  let usedBytes = 0n

  if (conn.dbType === 'postgres') {
    usedBytes = await withPostgres(conn.connectionUrl, async (client) => {
      const res = await client.query<{ total: string | null }>('SELECT COALESCE(SUM(size_bytes), 0)::text AS total FROM ninedrive_files')
      return BigInt(res.rows[0]?.total ?? '0')
    })
  } else if (conn.dbType === 'mysql') {
    usedBytes = await withMysql(conn.connectionUrl, async (db) => {
      const [rows] = await db.query<Array<{ total: string | number | null } & mysql.RowDataPacket>>('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM ninedrive_files')
      return BigInt(rows[0]?.total ?? 0)
    })
  } else if (conn.dbType === 'turso') {
    const result = await tursoExecute(conn.url, conn.authToken, 'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM ninedrive_files')
    const val = result?.rows?.[0]?.[0]?.value ?? '0'
    usedBytes = BigInt(val)
  } else if (conn.dbType === 'd1') {
    const rows = await d1Query(conn.accountId, conn.databaseId, conn.apiToken, 'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM ninedrive_files')
    usedBytes = BigInt(String(rows[0]?.total ?? 0))
  } else if (conn.dbType === 'surreal') {
    const rows = (await surrealQuery(conn, 'SELECT math::sum(size_bytes) AS total FROM ninedrive_files GROUP ALL;')) as Array<{ total?: number }> | undefined
    usedBytes = BigInt(Math.max(0, Math.round(Number(rows?.[0]?.total ?? 0))))
  }

  return prisma.storageAccount.upsert({
    where: { connectedAccountId: accountId },
    create: {
      connectedAccountId: accountId,
      totalBytes: config.quotaBytes,
      usedBytes,
      availableBytes: config.quotaBytes === null ? null : config.quotaBytes - usedBytes,
      lastSyncedAt: new Date(),
    },
    update: {
      totalBytes: config.quotaBytes,
      usedBytes,
      availableBytes: config.quotaBytes === null ? null : config.quotaBytes - usedBytes,
      lastSyncedAt: new Date(),
    },
  })
}

async function fetchDbFileBuffer(config: DbStorageConfig, fileId: string): Promise<Buffer> {
  const conn = parseConnection(config)
  let base64 = ''

  if (conn.dbType === 'postgres') {
    base64 = await withPostgres(conn.connectionUrl, async (client) => {
      const res = await client.query<{ data_base64: string }>('SELECT data_base64 FROM ninedrive_files WHERE id = $1 LIMIT 1', [fileId])
      return res.rows[0]?.data_base64 ?? ''
    })
  } else if (conn.dbType === 'mysql') {
    base64 = await withMysql(conn.connectionUrl, async (db) => {
      const [rows] = await db.query<Array<{ data_base64: string } & mysql.RowDataPacket>>('SELECT data_base64 FROM ninedrive_files WHERE id = ? LIMIT 1', [fileId])
      return rows[0]?.data_base64 ?? ''
    })
  } else if (conn.dbType === 'turso') {
    const res = await tursoExecute(conn.url, conn.authToken, 'SELECT data_base64 FROM ninedrive_files WHERE id = ? LIMIT 1', [{ type: 'text', value: fileId }])
    base64 = res?.rows?.[0]?.[0]?.value ?? ''
  } else if (conn.dbType === 'd1') {
    const rows = await d1Query(conn.accountId, conn.databaseId, conn.apiToken, 'SELECT data_base64 FROM ninedrive_files WHERE id = ? LIMIT 1', [fileId])
    base64 = String(rows[0]?.data_base64 ?? '')
  } else if (conn.dbType === 'surreal') {
    const rows = (await surrealQuery(conn, `SELECT data_base64 FROM type::thing('ninedrive_files', $id);`, { id: fileId })) as Array<{ data_base64?: string }> | undefined
    base64 = rows?.[0]?.data_base64 ?? ''
  }

  if (!base64) {
    throw new Error('File content not found in connected database.')
  }
  return Buffer.from(base64, 'base64')
}

export async function streamDbFile(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions = {}) {
  const config = await getDbConfigForAccount(file.connectedAccountId)
  const buffer = await fetchDbFileBuffer(config, file.providerFileId)
  const total = buffer.length

  res.setHeader('Content-Type', file.mimeType)
  res.setHeader('Accept-Ranges', 'bytes')
  if (options.disposition) {
    res.setHeader('Content-Disposition', contentDisposition(options.disposition, file.name))
  }

  if (range) {
    const match = range.match(/bytes=(\d+)-(\d*)/)
    if (match) {
      const start = Number(match[1])
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1
      if (start <= end && start < total) {
        const chunk = buffer.subarray(start, end + 1)
        res.status(206)
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
        res.setHeader('Content-Length', String(chunk.length))
        return res.end(chunk)
      }
    }
  }

  res.status(200)
  res.setHeader('Content-Length', String(total))
  return res.end(buffer)
}

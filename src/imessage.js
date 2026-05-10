// Catalina-compatible iMessage layer.
//
// Read path: better-sqlite3 against ~/Library/Messages/chat.db (read-only),
//   schema-introspected so we never SELECT a column that doesn't exist on this
//   macOS version. Polls by ROWID so we always pick up exactly the new rows.
// Write path: osascript driving Messages.app. Message text goes via a tmp file
//   so we don't have to escape arbitrary user input through nested quoting.

import Database from 'better-sqlite3'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { config } from './config.js'
import { logger } from './logger.js'
import {
  assertAllowedRecipient,
  assertMessageShape,
  assertNotDuplicate,
  assertQuietHours,
  assertRateLimits,
  jitterMs,
  normalizeHandle,
  recordOutbound,
  recordSend,
  sleep,
} from './safety.js'
import { broadcast } from './sse.js'

const execFileP = promisify(execFile)

const APPLE_EPOCH_MS = 978_307_200_000 // 2001-01-01T00:00:00Z

// Columns we *want* from the message table. We filter to the ones that
// actually exist at runtime via PRAGMA table_info.
const WANT_MESSAGE_COLS = [
  'ROWID',
  'guid',
  'text',
  'handle_id',
  'service',
  'date',
  'date_delivered',
  'date_read',
  'is_from_me',
  'is_read',
  'is_sent',
  'is_delivered',
  'is_finished',
  'cache_has_attachments',
  'associated_message_guid',
  'associated_message_type',
]

let db = null
let messageCols = [] // intersection of WANT_MESSAGE_COLS and what the DB has
let pollTimer = null
let polling = false
let lastRowId = 0
let watching = false

function dbPath() {
  return config.CHAT_DB_PATH || path.join(os.homedir(), 'Library/Messages/chat.db')
}

function openDb() {
  if (db) return db
  const p = dbPath()
  db = new Database(p, { readonly: true, fileMustExist: true })
  // Read-only against a WAL DB the OS is actively writing to.
  db.pragma('query_only = ON')

  const present = new Set(
    db.prepare('PRAGMA table_info(message)').all().map((r) => r.name),
  )
  messageCols = WANT_MESSAGE_COLS.filter((c) => present.has(c))
  if (!messageCols.includes('ROWID')) {
    throw new Error('chat.db message table is missing ROWID — schema unrecognized')
  }
  logger.info({ path: p, columns: messageCols.length }, 'chat_db_opened')
  return db
}

function macTimeToDate(v) {
  if (v == null || v === 0) return null
  // Pre-High-Sierra: seconds since Apple epoch. High-Sierra+: nanoseconds.
  // Catalina is in the nanoseconds bucket; the threshold split is safe.
  const ms = v > 1e11 ? v / 1_000_000 : v * 1000
  return new Date(APPLE_EPOCH_MS + ms)
}

const normalizePhone = normalizeHandle

function buildMessageSelect(extraWhere = '', orderBy = 'm.ROWID ASC', limitClause = '') {
  const selected = messageCols.map((c) => `m.${c} AS m_${c.toLowerCase()}`).join(', ')
  return `
    SELECT
      ${selected},
      h.id     AS handle_id_str,
      c.chat_identifier AS chat_identifier,
      c.style  AS chat_style,
      c.guid   AS chat_guid_str
    FROM message m
    LEFT JOIN handle h ON m.handle_id = h.ROWID
    LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
    LEFT JOIN chat c ON c.ROWID = cmj.chat_id
    ${extraWhere}
    ORDER BY ${orderBy}
    ${limitClause}
  `
}

function get(row, col) {
  // Map our generated alias back; missing columns return undefined.
  return row[`m_${col.toLowerCase()}`]
}

function rowToMessage(row) {
  const isFromMe = !!get(row, 'is_from_me')
  const text = get(row, 'text') ?? null
  const service = get(row, 'service')
  const chatStyle = row.chat_style
  return {
    rowId: get(row, 'ROWID'),
    id: get(row, 'guid') ?? null,
    text,
    participant: row.handle_id_str ?? null,
    chatId: row.chat_guid_str ?? row.chat_identifier ?? null,
    chatKind: chatStyle === 43 ? 'group' : chatStyle === 45 ? 'dm' : 'unknown',
    service: service === 'iMessage' ? 'iMessage' : service === 'SMS' ? 'SMS' : (service ?? null),
    kind: get(row, 'associated_message_type') ? 'reaction' : 'text',
    isFromMe,
    isRead: !!get(row, 'is_read'),
    isSent: !!get(row, 'is_sent'),
    isDelivered: !!get(row, 'is_delivered'),
    createdAt: macTimeToDate(get(row, 'date')),
    deliveredAt: macTimeToDate(get(row, 'date_delivered')),
    readAt: macTimeToDate(get(row, 'date_read')),
    editedAt: null,
    retractedAt: null,
    reaction: null,
    attachments: [], // we don't surface attachment payloads on the JSON path
    hasAttachments: !!get(row, 'cache_has_attachments'),
    associatedMessageGuid: get(row, 'associated_message_guid') ?? null,
  }
}

function maxRowId() {
  return openDb().prepare('SELECT MAX(ROWID) AS m FROM message').get()?.m ?? 0
}

function readNew(sinceRowId) {
  const sql = buildMessageSelect('WHERE m.ROWID > ?', 'm.ROWID ASC', 'LIMIT 500')
  return openDb().prepare(sql).all(sinceRowId)
}

function handleNewRow(row) {
  const msg = rowToMessage(row)
  const participant = msg.participant ? normalizePhone(msg.participant) : null

  const fromAllowed = participant && config.allowedRecipientSet.has(participant)
  // Surface inbound from the allowlisted target. Also surface our own outbound to that
  // same target so the bot can keep its transcript continuous.
  if (!fromAllowed) return

  const event = msg.isFromMe ? 'outbound' : 'inbound'
  logger.info(
    { event, rowId: msg.rowId, len: msg.text?.length ?? 0, service: msg.service },
    'message_observed',
  )
  broadcast(event, msg)
}

async function pollOnce() {
  if (polling) return
  polling = true
  try {
    const rows = readNew(lastRowId)
    for (const row of rows) {
      lastRowId = get(row, 'ROWID')
      try {
        handleNewRow(row)
      } catch (err) {
        logger.error({ err }, 'watcher_handler_error')
      }
    }
  } catch (err) {
    logger.error({ err }, 'watcher_poll_error')
  } finally {
    polling = false
  }
}

export async function initIMessage() {
  openDb()
  return true
}

export async function startWatcher() {
  if (watching) return
  openDb()
  // Start from the current tail so we don't replay the entire history on boot.
  lastRowId = maxRowId()
  pollTimer = setInterval(pollOnce, config.WATCH_POLL_MS)
  watching = true
  logger.info({ pollMs: config.WATCH_POLL_MS, fromRowId: lastRowId }, 'watcher_started')
}

export async function stopWatcher() {
  if (!watching) return
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
  watching = false
  logger.info('watcher_stopped')
}

export async function closeIMessage() {
  await stopWatcher()
  if (db) {
    db.close()
    db = null
  }
}

// --- Send via AppleScript ---------------------------------------------------

const APPLESCRIPT_SEND = `on run argv
  set targetBuddy to item 1 of argv
  set msgPath to item 2 of argv
  set fh to open for access POSIX file msgPath
  set messageText to read fh as «class utf8»
  close access fh
  tell application "Messages"
    set theService to 1st service whose service type = iMessage
    set theBuddy to buddy targetBuddy of theService
    send messageText to theBuddy
  end tell
end run`

async function sendViaAppleScript(to, text) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'imapi-'))
  const msgPath = path.join(dir, 'msg.txt')
  await fs.writeFile(msgPath, text, 'utf8')
  try {
    const { stderr } = await execFileP(
      'osascript',
      ['-e', APPLESCRIPT_SEND, to, msgPath],
      { timeout: config.SEND_OSASCRIPT_TIMEOUT_MS },
    )
    if (stderr && stderr.trim()) logger.warn({ stderr }, 'osascript_stderr')
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function safeSend({ to, text }) {
  assertMessageShape(text)
  const normalizedTo = assertAllowedRecipient(to)
  assertQuietHours()
  assertRateLimits()
  assertNotDuplicate(normalizedTo, text)

  await initIMessage()
  const wait = jitterMs()
  if (wait > 0) await sleep(wait)

  // Record BEFORE awaiting send: rate budget reflects intent, so retries on transient
  // failures don't bypass the limit.
  recordSend()
  recordOutbound(normalizedTo, text)

  logger.info({ to: normalizedTo, len: text.length, jitterMs: wait }, 'sending')
  await sendViaAppleScript(normalizedTo, text)
  logger.info({ to: normalizedTo }, 'sent')
  return { to: normalizedTo, length: text.length, jitterMs: wait }
}

// --- Query path -------------------------------------------------------------

export async function queryMessages(params = {}) {
  openDb()
  const where = []
  const args = []

  if (params.participant) {
    where.push('h.id = ?')
    args.push(normalizePhone(params.participant))
  }
  if (params.chatId) {
    where.push('(c.guid = ? OR c.chat_identifier = ?)')
    args.push(params.chatId, params.chatId)
  }
  if (typeof params.isFromMe === 'boolean') {
    where.push('m.is_from_me = ?')
    args.push(params.isFromMe ? 1 : 0)
  }
  if (params.since instanceof Date) {
    where.push('m.date >= ?')
    args.push(jsDateToMacNs(params.since))
  }
  if (params.before instanceof Date) {
    where.push('m.date < ?')
    args.push(jsDateToMacNs(params.before))
  }
  if (params.excludeReactions) {
    where.push('(m.associated_message_type IS NULL OR m.associated_message_type = 0)')
  }

  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500)
  const offset = Math.max(params.offset ?? 0, 0)

  const sql = buildMessageSelect(
    where.length ? `WHERE ${where.join(' AND ')}` : '',
    'm.ROWID DESC',
    `LIMIT ${limit} OFFSET ${offset}`,
  )
  const rows = db.prepare(sql).all(...args)
  return rows.map(rowToMessage)
}

function jsDateToMacNs(d) {
  return (d.getTime() - APPLE_EPOCH_MS) * 1_000_000
}

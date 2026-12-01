import { randomUUID } from 'node:crypto';
import { canonicalSource, collectSessions, explicitCall, locateSources, redact } from './sessions.mjs';

export const EXPLORATION_SCHEMA = `
CREATE TABLE exploration (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
  profile TEXT NOT NULL CHECK(json_valid(profile)), sources TEXT NOT NULL CHECK(json_valid(sources)),
  current TEXT NOT NULL CHECK(json_valid(current)), batch TEXT NOT NULL CHECK(json_valid(batch))) STRICT;
INSERT INTO exploration VALUES (1,0,'{}','null','null','null');
CREATE TABLE learning_chats (token TEXT PRIMARY KEY, host TEXT NOT NULL, session_id TEXT) STRICT;
CREATE TABLE session_cursors (session_key TEXT PRIMARY KEY, source_id TEXT NOT NULL, provider TEXT NOT NULL,
  session_id TEXT NOT NULL, file TEXT NOT NULL, file_id TEXT NOT NULL, position INTEGER NOT NULL, anchor TEXT NOT NULL,
  last_fingerprint TEXT NOT NULL, occurrence INTEGER NOT NULL, updated_at TEXT NOT NULL) STRICT;
CREATE INDEX session_cursors_file ON session_cursors(file_id,file);
CREATE TABLE processed_messages (session_key TEXT NOT NULL REFERENCES session_cursors(session_key), message_key TEXT NOT NULL,
  PRIMARY KEY(session_key,message_key)) STRICT;
CREATE TABLE exploration_evidence (sequence INTEGER PRIMARY KEY, topic TEXT NOT NULL COLLATE NOCASE,
  entry TEXT NOT NULL CHECK(json_valid(entry)), created_at TEXT NOT NULL) STRICT;
CREATE INDEX exploration_evidence_topic ON exploration_evidence(topic, sequence);
`;

export const EXPLORATION_INPUTS = ['learn-start', 'learn-locate', 'learn-update', 'learn-collect', 'learn-commit'];
export const EXPLORATION_WRITES = ['learn-start', 'learn-update', 'learn-collect', 'learn-commit'];
const leaseMs = 5 * 60_000;
const initialLookbackMs = 7 * 86_400_000;
const profileKeys = ['direction', 'experience', 'goals', 'depth'];
const entryKinds = ['observation', 'hypothesis', 'explained', 'understood', 'applied', 'preference', 'outcome'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const hashKey = /^[0-9a-f]{64}$/u;

function fail(code, message, details) {
  throw Object.assign(new Error(message), { code, details });
}

function shape(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) fail('INVALID_INPUT', '探索输入包含不支持的字段。');
}

function clean(value, limit = 1600) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) fail('INVALID_INPUT', '探索内容需要非空短文本。');
  const sanitized = redact(value).trim();
  if (!sanitized) fail('INVALID_INPUT', '脱敏后没有可保存的学习内容。');
  return sanitized;
}

export function validateExploration(command, input) {
  if (command === 'learn-start') {
    shape(input, ['operationId', 'host', 'sessionId', 'firstMessage', 'turn', 'nativeInvocation']);
    if (input.turn !== 1 || !explicitCall(input.firstMessage) && input.nativeInvocation !== true) fail('NEW_CHAT_REQUIRED', '请在新的会话第一条消息中显式调用 VibeMind。');
    if (typeof input.firstMessage !== 'string' || !input.firstMessage.trim() || input.firstMessage.length > 4096 || !uuid.test(input.operationId ?? '')) fail('INVALID_INPUT', '显式调用需要实际首条消息与操作 UUID。');
    if (typeof input.host !== 'string' || !/^[a-z0-9-]{1,80}$/u.test(input.host)) fail('INVALID_INPUT', '请提供宿主标识，例如 codex、claude-code 或 orca。');
    if (input.sessionId !== undefined && (typeof input.sessionId !== 'string' || !/^[\w.:-]{1,160}$/u.test(input.sessionId))) fail('INVALID_INPUT', '宿主会话标识无效。');
    return;
  }
  const writing = EXPLORATION_WRITES.includes(command);
  const base = ['chatToken', 'expectedStoreId'];
  const save = ['operationId', 'expectedRevision', 'entries', 'current'];
  const keys = command === 'learn-locate' ? ['tools'] : command === 'learn-update' ? [...save, 'profile', 'sources', 'releaseBatch']
    : command === 'learn-commit' ? [...save, 'batchId'] : [];
  shape(input, [...base, ...keys]);
  if (!uuid.test(input.chatToken ?? '') || !uuid.test(input.expectedStoreId ?? '')) fail('INVALID_INPUT', '需要当前学习会话 token 和 storeId。');
  if (writing && command !== 'learn-collect' && (!uuid.test(input.operationId ?? '') || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)) fail('INVALID_INPUT', '保存探索需要 operationId 和当前 revision。');
  if (command === 'learn-locate' && (!Array.isArray(input.tools) || !input.tools.length || input.tools.length > 12)) fail('INVALID_INPUT', '请传入用户选定的工具名称。');
  if (command === 'learn-commit' && !uuid.test(input.batchId ?? '')) fail('INVALID_INPUT', '需要待提交的 batchId。');
}

const state = db => db?.prepare('SELECT * FROM exploration WHERE id=1').get();

function readExploration(db, row, topic) {
  const evidence = !db ? [] : topic
    ? db.prepare('SELECT * FROM exploration_evidence WHERE topic=? ORDER BY sequence DESC LIMIT 60').all(topic)
    : db.prepare('SELECT * FROM exploration_evidence ORDER BY sequence DESC LIMIT 40').all();
  const sources = JSON.parse(row?.sources ?? 'null');
  return { revision: row?.revision ?? 0, profile: JSON.parse(row?.profile ?? '{}'), sources: sources ?? [], sourcesConfigured: sources !== null,
    current: JSON.parse(row?.current ?? 'null'), evidence: evidence.reverse().map(item => ({ sequence: item.sequence, ...JSON.parse(item.entry), createdAt: item.created_at })) };
}

function storeCursor(db, change, timestamp) {
  db.prepare(`INSERT INTO session_cursors VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_key) DO UPDATE SET
    source_id=excluded.source_id, file=excluded.file, file_id=excluded.file_id, position=excluded.position, anchor=excluded.anchor,
    last_fingerprint=excluded.last_fingerprint, occurrence=excluded.occurrence, updated_at=excluded.updated_at`)
    .run(change.sessionKey, change.sourceId, change.provider, change.sessionId, change.file, change.fileId, change.position, change.anchor, change.lastFingerprint, change.occurrence, timestamp);
  const insert = db.prepare('INSERT INTO processed_messages VALUES (?,?)');
  for (const id of change.ids) insert.run(change.sessionKey, id);
}

export function explorationCommand(command, db, store, input, { topic, id, legacyProfile, fingerprint }) {
  const dbReady = store.databaseSchemaVersion >= 4;
  const row = dbReady ? state(db) : null;
  if (command === 'learn') return { ...store, legacyProfile, ...readExploration(dbReady ? db : null, row, topic) };
  if (command === 'sync-status') {
    const sources = JSON.parse(row?.sources ?? 'null') ?? [];
    const sessions = dbReady ? db.prepare(`SELECT source_id AS sourceId, provider, session_id AS sessionId, position, updated_at AS updatedAt
      FROM session_cursors WHERE (? IS NULL OR session_id=?) ORDER BY updated_at DESC, session_key LIMIT 201`).all(id ?? null, id ?? null) : [];
    return { ...store, sources, sessions: sessions.slice(0, 200), truncated: sessions.length > 200 };
  }
  if (!row) fail('LEARNING_NOT_STARTED', '请先在新会话中显式启动学习。');
  if (command === 'learn-start') {
    const chatToken = input.operationId.toLowerCase();
    const sessionId = (input.sessionId || (input.host === 'codex' ? process.env.CODEX_THREAD_ID : null) || null)?.toLowerCase() ?? null;
    db.prepare('INSERT OR IGNORE INTO learning_chats VALUES (?,?,?)').run(chatToken, input.host, sessionId);
    const saved = db.prepare('SELECT host,session_id FROM learning_chats WHERE token=?').get(chatToken);
    if (saved.host !== input.host || saved.session_id !== sessionId) fail('OPERATION_ID_CONFLICT', '启动操作 ID 已用于其他会话。');
    return { ...store, chatToken, legacyProfile, ...readExploration(db, row, topic) };
  }
  if (input.expectedStoreId.toLowerCase() !== store.storeId) fail('STORE_MISMATCH', '当前宿主连接的记忆库与学习会话不一致。');
  const chatToken = input.chatToken.toLowerCase();
  if (!db.prepare('SELECT 1 FROM learning_chats WHERE token=?').get(chatToken)) fail('LEARNING_NOT_STARTED', '请先在新会话中显式启动学习。');
  if (command === 'learn-locate') return { ...store, candidates: locateSources(input.tools.map(tool => clean(tool, 80))) };
  const now = Date.now(), timestamp = new Date(now).toISOString();
  let batch = JSON.parse(row.batch);
  const sources = JSON.parse(row.sources);
  if (command === 'learn-collect') {
    if (batch && batch.expiresAt > now && batch.chatToken !== chatToken) return { ...store, busy: true, retryAfter: new Date(batch.expiresAt).toISOString() };
    const exclusions = new Set(db.prepare('SELECT session_id FROM learning_chats WHERE session_id IS NOT NULL').all().map(item => item.session_id));
    const { changes, issues } = collectSessions(db, sources ?? [], exclusions, now);
    batch = changes.length ? { id: randomUUID(), chatToken, expiresAt: now + leaseMs,
      changes: changes.map(({ turns, learning, ...change }) => ({ ...change, userIds: turns.map(turn => turn.id) })) } : null;
    db.prepare('UPDATE exploration SET batch=? WHERE id=1').run(JSON.stringify(batch));
    return { ...store, revision: row.revision, batchId: batch?.id ?? null, issues,
      sessions: changes.map(({ sessionKey, sessionId, provider, sourceId, turns }) => ({ sessionKey, sessionId, provider, sourceId, turns })).filter(item => item.turns.length) };
  }

  const operationId = input.operationId.toLowerCase();
  const requestHash = fingerprint({ command, input });
  const saved = db.prepare('SELECT fingerprint,result FROM operations WHERE id=?').get(operationId);
  if (saved) {
    if (saved.fingerprint !== requestHash) fail('OPERATION_ID_CONFLICT', '同一操作 ID 已用于不同请求。');
    return { ...JSON.parse(saved.result), replayed: true };
  }
  if (input.expectedRevision !== row.revision) fail('CONFLICT', '学习进度已变化，请重读并整合。', { revision: row.revision });

  let current = JSON.parse(row.current), profile = JSON.parse(row.profile), nextSources = sources;
  if (input.profile !== undefined) {
    shape(input.profile, profileKeys);
    for (const [key, value] of Object.entries(input.profile)) profile[key] = clean(value);
  }
  if (input.current !== undefined) {
    if (input.current === null) current = null;
    else {
      shape(input.current, ['topic', 'question', 'summary']);
      current = { topic: clean(input.current.topic, 160), question: clean(input.current.question), summary: clean(input.current.summary) };
    }
  }
  if (input.sources !== undefined) {
    if (!Array.isArray(input.sources) || input.sources.length > 24) fail('INVALID_SOURCE', '最多可授权 24 个本地会话来源。');
    const selected = input.sources.map(source => {
      const verified = canonicalSource(source);
      const previous = sources?.find(item => item.id === verified.id);
      return { ...verified, since: previous?.since ?? now - initialLookbackMs };
    });
    nextSources = [...new Map(selected.map(source => [source.id, source])).values()];
    if (JSON.stringify(sources) !== JSON.stringify(nextSources)) batch = null;
  }
  if (input.releaseBatch !== undefined) {
    if (batch?.chatToken !== chatToken || batch.id !== input.releaseBatch) fail('BATCH_EXPIRED', '当前会话没有这个待分析批次。');
    batch = null;
  }
  const isCommit = command === 'learn-commit';
  if (isCommit && (batch?.id !== input.batchId || batch.chatToken !== chatToken || batch.expiresAt <= now)) fail('BATCH_EXPIRED', '分析批次已失效，请重新读取增量。');
  const entries = input.entries === undefined ? [] : input.entries;
  if (!Array.isArray(entries) || entries.length > 40) fail('INVALID_INPUT', '每次最多保存 40 条学习证据。');
  const add = db.prepare('INSERT INTO exploration_evidence(topic,entry,created_at) VALUES (?,?,?)');
  for (const item of entries) {
    shape(item, ['topic', 'kind', 'summary', 'messageId']);
    if (!entryKinds.includes(item.kind)) fail('INVALID_INPUT', '未知的学习证据类型。');
    const entry = { topic: clean(item.topic, 160), kind: item.kind, summary: clean(item.summary) };
    if (isCommit || item.messageId !== undefined) {
      const origin = isCommit && hashKey.test(item.messageId ?? '') && batch.changes.find(change => change.userIds.includes(item.messageId));
      if (!origin || !['observation', 'hypothesis'].includes(item.kind)) fail('INVALID_INPUT', '会话分析只能引用当前批次的实际用户消息，并记录观察或假设。');
      entry.origin = { sessionKey: origin.sessionKey, messageId: item.messageId };
    }
    add.run(entry.topic, JSON.stringify(entry), timestamp);
  }
  if (isCommit) {
    for (const change of batch.changes) storeCursor(db, change, timestamp);
    batch = null;
  }
  const revision = row.revision + 1;
  db.prepare('UPDATE exploration SET revision=?, profile=?, sources=?, current=?, batch=? WHERE id=1')
    .run(revision, JSON.stringify(profile), JSON.stringify(nextSources), JSON.stringify(current), JSON.stringify(batch));
  const result = { ...store, revision, entriesSaved: entries.length, batchId: isCommit ? input.batchId : null };
  db.prepare('INSERT INTO operations VALUES (?,?,?,?,?,?,?)').run(operationId, requestHash, '', '', command, JSON.stringify(result), timestamp);
  return result;
}

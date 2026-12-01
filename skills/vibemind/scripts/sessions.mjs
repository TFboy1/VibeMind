import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';

const adapters = ['codex', 'claude-code', 'jsonl'];
const day = 86_400_000;
const MiB = 1024 * 1024;
const maxBytes = 8 * MiB;
const maxMessages = 40;
const anchorBytes = 4096;

export const digest = value => createHash('sha256').update(value).digest('hex');
const identity = (...parts) => digest(JSON.stringify(parts));
export const explicitCall = value => typeof value === 'string' && /^\s*(?:\$vibemind(?=$|\s)|\[\$vibemind\]\([^\r\n]*[/\\]vibemind[/\\]SKILL\.md\))/iu.test(value);

export function redact(value) {
  return value
    .replace(/<(environment_context|skill|user_instructions|INSTRUCTIONS|system-reminder)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '')
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gu, '[已脱敏]')
    .replace(/(\b(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|password|passwd|secret|token|authorization|cookie|x[-_ ]api[-_ ]key)\b["']?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+[^\s"',;]+|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu, '$1[已脱敏]')
    .replace(/\bBearer\s+[\w./+~=-]+|\b(?:sk-|sk_|gh[pousr]_|github_pat_|xox[baprs]-|AIza)[\w-]{8,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gu, '[已脱敏]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[已脱敏]@');
}

export function canonicalSource(source) {
  const { tool, adapter, root } = source ?? {};
  if (typeof tool !== 'string' || !tool.trim() || tool.length > 80 || !adapters.includes(adapter) || typeof root !== 'string' || !path.isAbsolute(root)) {
    throw Object.assign(new Error('来源需要工具名称、支持的 adapter 和绝对日志路径。'), { code: 'INVALID_SOURCE' });
  }
  const real = fs.realpathSync(root);
  const info = fs.statSync(real);
  if (!(info.isDirectory() && adapter !== 'jsonl') && !(info.isFile() && path.extname(real).toLowerCase() === '.jsonl')) {
    throw Object.assign(new Error('请选择会话目录或具体 JSONL 文件。通用导入需要指定文件。'), { code: 'INVALID_SOURCE' });
  }
  return { id: identity(tool.trim().toLowerCase(), adapter, process.platform === 'win32' ? real.toLowerCase() : real), tool: tool.trim(), adapter, root: real };
}

export function locateSources(tools) {
  const home = os.homedir();
  const orcaHomes = process.platform === 'win32' ? [process.env.APPDATA && path.join(process.env.APPDATA, 'Orca')] : process.platform === 'darwin'
    ? [path.join(home, 'Library', 'Application Support', 'orca')] : [path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca'), path.join(home, '.local', 'share', 'orca')];
  const existing = (tool, adapter, roots) => roots.filter(Boolean).flatMap(root => {
    try { return [canonicalSource({ tool, adapter, root })]; } catch { return []; }
  });
  return tools.map(tool => {
    let sources = [];
    switch (tool.toLowerCase()) {
      case 'codex':
        sources = existing(tool, 'codex', [process.env.CODEX_HOME && path.join(process.env.CODEX_HOME, 'sessions'), path.join(home, '.codex', 'sessions')]);
        break;
      case 'claude code': case 'claude-code': case 'claude':
        sources = existing(tool, 'claude-code', [process.env.CLAUDE_CONFIG_DIR && path.join(process.env.CLAUDE_CONFIG_DIR, 'projects'), path.join(home, '.claude', 'projects')]);
        break;
      case 'orca':
        sources = existing(tool, 'codex', orcaHomes.filter(Boolean).flatMap(base => {
          const accounts = path.join(base, 'codex-accounts');
          let accountRoots = [];
          try {
            accountRoots = fs.readdirSync(accounts, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => path.join(accounts, item.name, 'home', 'sessions'));
          } catch { /* Orca may only have its default runtime home. */ }
          return [path.join(base, 'codex-runtime-home', 'home', 'sessions'), ...accountRoots];
        }));
    }
    return { tool, sources: [...new Map(sources.map(source => [source.id, source])).values()] };
  });
}

function* logFiles(root, adapter, seen = { count: 0 }) {
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink()) return;
  if (stat.isFile()) { yield { file: root, stat }; return; }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (++seen.count > 50_000) throw Object.assign(new Error('日志目录范围过大，请缩小授权路径。'), { code: 'SOURCE_TOO_LARGE' });
    const file = path.join(root, entry.name);
    if (entry.isDirectory() && entry.name !== 'subagents') yield* logFiles(file, adapter, seen);
    else if (entry.isFile() && entry.name.endsWith('.jsonl') && (adapter !== 'codex' || entry.name.startsWith('rollout-'))) yield { file, stat: fs.statSync(file) };
  }
}

function* lines(fd, start, end) {
  const chunk = Buffer.alloc(64 * 1024);
  let position = start, offset = start, pieces = [], length = 0;
  while (position < end) {
    const size = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
    if (!size) break;
    let from = 0;
    while (from < size) {
      const newline = chunk.subarray(0, size).indexOf(10, from);
      const to = newline < 0 ? size : newline;
      length += to - from;
      if (length <= 2 * MiB) pieces.push(Buffer.from(chunk.subarray(from, to)));
      if (newline < 0) break;
      const next = position + newline + 1;
      let record = null;
      if (length <= 2 * MiB) {
        const bytes = Buffer.concat(pieces);
        if (isUtf8(bytes)) {
          try { record = JSON.parse(bytes.toString('utf8').replace(/^\ufeff/u, '')); } catch { /* Skip invalid complete records. */ }
        }
      }
      yield { record, offset, next };
      pieces = []; length = 0; offset = next; from = newline + 1;
    }
    position += size;
  }
}

const contentText = value => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(item => ['text', 'Text', 'input_text', 'output_text'].includes(item?.type) && typeof item.text === 'string').map(item => item.text).join('\n') : '';

function message(adapter, record) {
  if (!record) return null;
  const { payload, timestamp } = record;
  if (adapter === 'codex' && record.type === 'event_msg') {
    const item = payload?.item;
    if (payload?.type === 'item_completed' && item?.type === 'UserMessage') return { role: 'user', text: contentText(item.content), id: item.client_id || item.id, timestamp };
    if (payload?.type === 'item_completed' && item?.type === 'AgentMessage' && item.phase !== 'commentary') return { role: 'assistant', text: contentText(item.content), id: item.id, timestamp };
    if (payload?.type === 'user_message' || payload?.type === 'agent_message' && payload.phase !== 'commentary') return { role: payload.type === 'user_message' ? 'user' : 'assistant', text: contentText(payload.message), id: payload.id, timestamp };
  }
  if (adapter === 'claude-code' && !record.isSidechain && !record.isMeta && !record.isCompactSummary && ['user', 'assistant'].includes(record.type)) {
    return { role: record.type, text: contentText(record.message?.content), id: record.uuid, timestamp };
  }
  if (adapter === 'jsonl' && ['user', 'assistant'].includes(record.role) && typeof record.id === 'string' && record.id && typeof record.text === 'string') return record;
  return null;
}

const isUserText = value => value && !/^\s*(?:# AGENTS\.md instructions\b|<(?:environment_context|user_instructions|system-reminder|local-command-caveat|subagent_notification|skill|INSTRUCTIONS)\b|\[inter_agent_message\])/iu.test(value);

function inspect(fd, size, adapter) {
  let id, provider = adapter, account, learning = false, complete = false;
  for (const { record } of lines(fd, 0, Math.min(size, maxBytes))) {
    complete = true;
    if (!record) continue;
    if (!id) {
      if (adapter === 'codex' && record.type === 'session_meta') {
        if (record.payload?.source?.subagent) return null;
        id = record.payload?.id;
      } else if (adapter === 'claude-code' && !record.isSidechain) id = record.sessionId;
      else if (adapter === 'jsonl' && record.type === 'session' && record.version === 1) {
        ({ sessionId: id, provider, account, learning = false } = record);
      }
    }
    const turn = message(adapter, record);
    if (id && turn?.role === 'user' && isUserText(turn.text)) {
      if (![id, provider].every(value => typeof value === 'string' && value.length > 0 && value.length <= 160)) break;
      const isNative = /^(?:codex|claude-code)$/u.test(provider) && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id);
      if (adapter === 'jsonl' && !isNative && (typeof account !== 'string' || !account || account.length > 160)) {
        throw Object.assign(new Error('导入文件缺少来源账户标识。'), { code: 'INVALID_EXPORT' });
      }
      if (isNative) id = id.toLowerCase();
      return { sessionKey: identity(provider, isNative ? '' : account ?? '', id), provider, sessionId: id, learning: learning || explicitCall(turn.text) };
    }
  }
  if (complete && !id) throw Object.assign(new Error('无法识别会话格式。'), { code: 'UNRECOGNIZED_LOG' });
  return null;
}

function anchor(fd, position) {
  const bytes = Buffer.alloc(Math.min(position, anchorBytes));
  const size = fs.readSync(fd, bytes, 0, bytes.length, position - bytes.length);
  return digest(bytes.subarray(0, size));
}

function scan(db, source, file, exclusions, remaining) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    const fileId = `${stat.dev}:${stat.ino}`;
    const cached = db.prepare('SELECT * FROM session_cursors WHERE file_id=? AND file=?').get(fileId, file);
    const session = cached && cached.position <= size && cached.anchor === anchor(fd, cached.position)
      ? { sessionKey: cached.session_key, provider: cached.provider, sessionId: cached.session_id }
      : inspect(fd, size, source.adapter);
    if (!session || session.learning || exclusions.has(session.sessionId.toLowerCase())) return null;
    const saved = cached?.session_key === session.sessionKey ? cached : db.prepare('SELECT * FROM session_cursors WHERE session_key=?').get(session.sessionKey);
    const reusable = saved && saved.file_id === fileId && saved.position <= size && saved.anchor === anchor(fd, saved.position);
    const start = reusable ? saved.position : 0;
    let position = start, preceding, lastFingerprint = reusable ? saved.last_fingerprint : '', occurrence = reusable ? saved.occurrence : 0;
    const ids = [], turns = [];
    const processed = db.prepare('SELECT 1 FROM processed_messages WHERE session_key=? AND message_key=?');
    for (const line of lines(fd, start, size)) {
      if (position - start >= maxBytes) break;
      position = line.next;
      const turn = message(source.adapter, line.record);
      if (!turn || !isUserText(turn.text)) continue;
      if (Date.parse(turn.timestamp) < source.since) continue;
      const base = turn.id ? identity(turn.role, turn.id) : identity(turn.role, turn.timestamp ?? '', turn.text);
      occurrence = base === lastFingerprint ? occurrence + 1 : 1;
      lastFingerprint = base;
      const key = identity(session.sessionKey, base, turn.id ? 0 : occurrence);
      const text = redact(turn.text).trim().slice(0, 1800);
      if (!text || processed.get(session.sessionKey, key) || ids.includes(key)) continue;
      ids.push(key);
      if (turn.role === 'assistant') preceding = { id: key, text };
      else {
        turns.push({ id: key, text, ...(preceding ? { previousAssistant: preceding } : {}) });
        preceding = undefined;
      }
      if (ids.length >= remaining) break;
    }
    if (position === start || !reusable && saved && ids.length === 0 && position <= saved.position && position === size) return null;
    return { ...session, file, fileId, sourceId: source.id, from: saved?.position ?? null, position,
      anchor: anchor(fd, position), lastFingerprint, occurrence, ids, turns };
  } finally { fs.closeSync(fd); }
}

export function collectSessions(db, sources, exclusions, now) {
  const changes = [], issues = [], seen = new Set();
  let remaining = maxMessages;
  for (const source of sources) {
    try {
      if (fs.realpathSync(source.root) !== source.root) throw Object.assign(new Error('已授权的日志路径发生变化。'), { code: 'SOURCE_CHANGED' });
      const cutoff = now - 7 * day;
      const knownFiles = new Set(db.prepare('SELECT file FROM session_cursors WHERE source_id=?').all(source.id).map(row => row.file));
      const files = [...logFiles(source.root, source.adapter)].filter(({ file, stat }) => stat.mtimeMs >= cutoff || knownFiles.has(file));
      // Oldest pending files get a turn even when the newest log is still receiving messages.
      files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.file.localeCompare(b.file));
      for (const { file } of files) {
        if (remaining === 0 || changes.length >= 24) break;
        try {
          const result = scan(db, source, file, exclusions, remaining);
          if (!result || seen.has(result.sessionKey)) continue;
          seen.add(result.sessionKey);
          if (result.ids.length > 0) remaining -= result.ids.length;
          changes.push(result);
        } catch (error) { if (issues.length < 20) issues.push({ sourceId: source.id, file, code: error.code ?? 'IO_ERROR' }); }
      }
    } catch (error) { if (issues.length < 20) issues.push({ sourceId: source.id, code: error.code ?? 'IO_ERROR' }); }
  }
  return { changes, issues };
}

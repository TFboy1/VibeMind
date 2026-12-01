import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { execute } from '../skills/vibemind/scripts/vibemind.mjs';

const scripts = fileURLToPath(new URL('../skills/vibemind/scripts/', import.meta.url));
const oldTimestamp = new Date(Date.now() - 9 * 86_400_000).toISOString();
const timestamp = new Date().toISOString();
const jsonl = records => records.map(record => JSON.stringify(record) + '\n').join('');
const header = id => ({ type: 'session_meta', payload: { id } });
const logUser = (id, value, time = timestamp) => ({
  timestamp: time, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id, content: [{ type: 'text', text: value }] } }
});
const logAssistant = (id, value) => ({
  timestamp, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id, phase: 'final_answer', content: [{ type: 'Text', text: value }] } }
});
const startup = (host, sessionId, extra) => ({ operationId: randomUUID(), host, sessionId, firstMessage: '$vibemind', turn: 1, ...extra });
const request = chat => ({ chatToken: chat.chatToken, expectedStoreId: chat.storeId });
const save = (chat, head, extra) => ({ ...request(chat), expectedRevision: head.revision, operationId: randomUUID(), ...extra });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibemind-learn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memory = path.join(root, 'memory');
  const config = path.join(root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, memoryHome: memory }), 'utf8');
  function cli(directory, cwd, command, input) {
    const env = { ...process.env, VIBEMIND_CONFIG: config };
    delete env.VIBEMIND_HOME;
    const result = spawnSync(process.execPath, [path.join(directory, 'vibemind.mjs'), command], {
      cwd, env, encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input)
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { root, memory, options: { configFile: config, home: memory }, cli };
}

test('独立安装从同一配置接续追问，并以同一批次推进日志位置', t => {
  const f = fixture(t);
  const other = path.join(f.root, 'other-installation');
  const project = path.join(f.root, 'project');
  fs.cpSync(scripts, other, { recursive: true });
  fs.mkdirSync(project);
  const log = path.join(f.root, 'rollout-test.jsonl');
  const id = randomUUID(), studyId = randomUUID();
  fs.writeFileSync(log, jsonl([header(id), logUser('old', '九天前的发言', oldTimestamp),
    logAssistant('context', '这是理解用户纠错所需的前文'),
    logUser('task', '接口未定稿，两个任务需等待。password=example-pass'),
    { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '宿主上下文' }] } },
    { type: 'tool_result', text: '工具输出不应出现' }]), 'utf8');
  const alias = path.join(f.root, 'rollout-copy.jsonl');
  fs.copyFileSync(log, alias);
  const learningLog = path.join(f.root, 'rollout-learning.jsonl');
  fs.writeFileSync(learningLog, jsonl([header(studyId), logUser('study', '$vibemind'), logUser('answer', '学习会话答案')]), 'utf8');
  const registered = path.join(f.root, 'rollout-registered.jsonl');
  const nativeStudy = randomUUID();
  fs.writeFileSync(registered, jsonl([header(nativeStudy), logUser('start', '/native-activation'), logUser('internal', '另一份学习素材')]), 'utf8');

  const fromCodex = (command, input) => f.cli(scripts, project, command, input);
  const fromOther = (command, input) => f.cli(other, f.root, command, input);
  const a = fromCodex('learn-start', startup('codex', studyId));
  assert.deepEqual(fromCodex('learn-collect', request(a)).sessions, []);
  const b = fromOther('learn-start', startup('orca', nativeStudy, { firstMessage: '/native-activation', nativeInvocation: true }));
  assert.equal(b.storeId, a.storeId);
  const profile = { direction: '工程', experience: '编排 Agent', goals: '掌握任务调度', depth: '能解释关键路径' };
  const configured = fromCodex('learn-update', save(a, a, { profile, sources: [
    { tool: 'Codex', adapter: 'codex', root: log },
    { tool: 'Orca', adapter: 'codex', root: alias },
    { tool: 'Codex', adapter: 'codex', root: learningLog },
    { tool: 'Orca', adapter: 'codex', root: registered },
  ] }));
  const collected = fromCodex('learn-collect', request(a));
  assert.equal(collected.sessions.length, 1);
  const [firstTurn] = collected.sessions[0].turns;
  assert.equal(collected.sessions[0].turns.length, 1);
  assert.match(firstTurn.text, /两个任务需等待/);
  assert.match(firstTurn.text, /已脱敏/);
  assert.doesNotMatch(JSON.stringify(collected), /宿主上下文|工具输出|example-pass|九天前|学习会话答案|另一份学习素材/);
  assert.match(firstTurn.previousAssistant.text, /前文/);
  assert.equal(fromOther('learn-collect', request(b)).busy, true);
  assert.deepEqual(fromOther('sync-status').sessions, []);

  const replay = fromCodex('learn-collect', request(a));
  assert.equal(replay.sessions[0].turns[0].id, firstTurn.id);
  const current = { topic: '任务调度', question: '怎么找出决定总耗时的任务？', summary: '用户指出两个任务需要等待接口' };
  const commit = save(a, configured, { batchId: replay.batchId, entries: [{ topic: '任务调度', kind: 'observation', messageId: firstTurn.id, summary: '指出了依赖关系' }], current });
  const committed = fromCodex('learn-commit', commit);
  assert.equal(fromCodex('learn-commit', commit).replayed, true);
  assert.equal(fromOther('sync-status').sessions[0].position, fs.statSync(log).size);
  assert.equal(fromOther('learn-collect', request(b)).batchId, null);

  const next = fromCodex('learn-update', save(a, committed, { current: { ...current, question: '遇到两条一样长的路径怎么优化？' },
    entries: [{ topic: '任务调度', kind: 'understood', summary: '能解释为何要优化关键路径' }] }));
  const last = fromCodex('learn-update', save(a, next, { current: { ...current, question: '这个方案能迁移到构建流水线吗？' },
    entries: [{ topic: '任务调度', kind: 'applied', summary: '能识别一条具体项目的关键路径' }] }));
  const resumed = fromOther('learn-start', startup('other-harness', randomUUID()));
  assert.equal(resumed.revision, last.revision);
  assert.deepEqual(resumed.profile, profile);
  assert.deepEqual(resumed.evidence.map(entry => entry.kind), ['observation', 'understood', 'applied']);
  assert.match(resumed.current.question, /构建流水线/);
  assert.equal(fs.existsSync(path.join(project, '.vibemind')), false);

  const append = jsonl([logUser('a', '新发言'), logUser('b', '相同文字'), logUser('c', '相同文字')]);
  fs.appendFileSync(log, append.slice(0, -1), 'utf8');
  const partial = fromOther('learn-collect', request(resumed));
  assert.equal(partial.sessions[0].turns.length, 2);
  const half = fromOther('learn-commit', save(resumed, partial, { batchId: partial.batchId, entries: [] }));
  fs.appendFileSync(log, '\n', 'utf8');
  const appended = fromCodex('learn-collect', request(a));
  assert.equal(appended.sessions[0].turns.length, 1);
  assert.equal(appended.sessions[0].turns[0].text, '相同文字');
  assert.notEqual(appended.sessions[0].turns[0].id, partial.sessions[0].turns[1].id);
  fromCodex('learn-commit', save(a, half, { batchId: appended.batchId, entries: [] }));
  assert.equal(fromOther('learn-collect', request(resumed)).batchId, null);
});

test('只接受首条显式调用，既有 SQLite 升级保留档案与 private 分享边界', async t => {
  const f = fixture(t);
  assert.throws(() => execute('learn-start', f.options, startup('codex', undefined, { firstMessage: '示例：$vibemind' })), { code: 'NEW_CHAT_REQUIRED' });
  assert.throws(() => execute('learn-start', f.options, startup('codex', undefined, { turn: 3 })), { code: 'NEW_CHAT_REQUIRED' });
  assert.equal(fs.existsSync(f.memory), false);
  const old = execute('init', { ...f.options, cwd: f.root, sharing: 'private' });
  const writer = { expectedStoreId: old.storeId, expectedProjectId: old.projectId, expectedRevision: 0 };
  execute('record-user', { ...f.options, cwd: f.root }, { ...writer, operationId: randomUUID(), profile: '已有长期目标' });
  execute('record', { ...f.options, cwd: f.root }, { ...writer, operationId: randomUUID(),
    cards: [{ id: 'private', title: '内部调度', content: '私有正文' }],
    concepts: [{ id: 'private-topic', title: '内部调度' }], links: [{ cardId: 'private', conceptId: 'private-topic' }]
  });
  const db = new DatabaseSync(path.join(f.memory, 'memory.sqlite'));
  db.exec('DROP TABLE processed_messages; DROP TABLE session_cursors; DROP TABLE exploration_evidence; DROP TABLE learning_chats; DROP TABLE exploration; PRAGMA user_version=3;');
  db.close();
  const a = await execute('learn-start', f.options, startup('codex'));
  assert.equal(a.databaseSchemaVersion, 4);
  assert.equal(a.storeId, old.storeId);
  assert.equal(a.legacyProfile, '已有长期目标');
  assert.equal(execute('knowledge', { ...f.options, conceptId: 'private-topic' }).conceptId, null);
  assert.equal(execute('knowledge', { ...f.options, cwd: f.root, conceptId: 'private-topic' }).conceptId, 'private-topic');
  assert.equal(fs.readdirSync(path.join(f.memory, 'backups')).length, 1);
});

test('处理 Claude Code 和导出文件，日志替换后只读新标识', async t => {
  const f = fixture(t), a = await execute('learn-start', f.options, startup('claude-code', randomUUID()));
  const claude = path.join(f.root, 'claude.jsonl');
  const exported = path.join(f.root, 'exported.jsonl');
  const sessionId = randomUUID();
  fs.writeFileSync(claude, jsonl([
    { type: 'user', sessionId, uuid: 'one', message: { content: '我会先查契约。' } },
    { type: 'user', sessionId, uuid: 'meta', isMeta: true, message: { content: '隐藏宿主信息' } },
    { type: 'user', sessionId, uuid: 'tool', message: { content: [{ type: 'tool_result', content: '隐藏工具结果' }] } },
    { type: 'user', sessionId, uuid: 'side', isSidechain: true, message: { content: '隐藏子 Agent' } },
  ]), 'utf8');
  const exportHeader = { type: 'session', version: 1, sessionId: 'id', provider: 'example-tool', account: 'local' };
  const imported = { id: 'one', role: 'user', timestamp, text: '等流水线关卡完成才打包' };
  fs.writeFileSync(exported, jsonl([exportHeader, imported]), 'utf8');
  execute('learn-update', f.options, save(a, a, { sources: [
    { tool: 'Claude Code', adapter: 'claude-code', root: claude }, { tool: 'Other', adapter: 'jsonl', root: exported }
  ] }));
  const before = execute('learn-collect', f.options, request(a));
  assert.deepEqual(before.sessions.flatMap(s => s.turns.map(turn => turn.text)).sort(), ['我会先查契约。', '等流水线关卡完成才打包'].sort());
  const illegal = save(a, before, { batchId: before.batchId, entries: [{ topic: '测试', kind: 'observation', messageId: 'invalid', summary: '无证据' }] });
  assert.throws(() => execute('learn-commit', f.options, illegal), { code: 'INVALID_INPUT' });
  assert.deepEqual(execute('sync-status', f.options).sessions, []);
  execute('learn-commit', f.options, save(a, before, { batchId: before.batchId }));
  fs.renameSync(exported, path.join(f.root, 'rotated.jsonl'));
  fs.writeFileSync(exported, jsonl([exportHeader, { ...imported, text: '已经分析过的消息补充了几个字' }, { ...imported, id: 'two', text: '轮转新增' }]), 'utf8');
  const after = execute('learn-collect', f.options, request(a));
  assert.deepEqual(after.sessions.flatMap(s => s.turns.map(turn => turn.text)), ['轮转新增']);
});

# 本地学习命令

运行完整 Skill 目录内的 `scripts/vibemind.mjs`。Node.js 22.20+，UTF-8。命令输出 JSON。用宿主终端、here-string 或其他安全方式把 JSON 写进 stdin。学习命令可在任意目录使用。

## 会话和写入

| 命令 | 输入与结果 |
| --- | --- |
| `learn-start` | stdin 提供 `{operationId, host, firstMessage, turn: 1, sessionId?}`。只有宿主原生入口明确标记调用时加 `nativeInvocation: true`。`operationId` 使用随机 v4 UUID。返回 `chatToken, storeId, revision, profile, legacyProfile, sources, current, evidence`。Codex 可从 `CODEX_THREAD_ID` 取真实会话 ID。 |
| `learn` | 读取档案、授权来源、未完问题和最近 40 条证据。可加 `--topic "<保存的主题名>"` 查该主题最近 60 条。 |
| `learn-locate` | stdin 提供 `{chatToken, expectedStoreId, tools: ["Codex", "Orca"]}`。只检查候选路径是否存在，不读取记录内容。 |
| `learn-update` | 在保存字段之外可带 `profile`、`sources` 或 `releaseBatch`。档案更新合并 `direction, experience, goals, depth`。来源用完整授权列表，元素为 `{tool, adapter, root}`。 |
| `learn-collect` | stdin 提供 `{chatToken, expectedStoreId}`。返回 `batchId, revision, issues, sessions`。每项 `turns[]` 包含 `id, text, previousAssistant?`。只在获得来源授权后收集。 |
| `learn-commit` | 用保存字段加 `batchId` 提交观察、假设和增加的读取位置。没有有效信号仍提交 `entries: []`。收到 `batchId: null` 时跳过提交。 |
| `sync-status` | 只读查看来源与最近提交的会话位置。可用 `--id "原生会话 ID"` 定位某一会话。位置是对应日志的字节偏移。 |
| `knowledge --topic "主题"` | 按现有跨项目共享策略查旧记录。用实际概念 ID 或明确别名确认讲解范围。 |

`learn-update` 与 `learn-commit` 的保存字段为 `{chatToken, expectedStoreId, expectedRevision, operationId, entries?, current?}`。`operationId` 每次逻辑写入生成新 v4 UUID。 `current` 为 `{topic, question, summary}`，结束时传 `null`。省略时保留当前问题。`entries` 每项为 `{topic, kind, summary}`。从日志得出的 `observation` 或 `hypothesis` 只能随 `learn-commit` 保存，并加上对应用户发言的 `messageId`。直接学习时可保存 `explained, understood, applied, preference, outcome`。

两次写入之间可用 `learn` 刷新版本。遇到 `CONFLICT` 时重读并整合，避免用旧问题覆盖另一宿主的进度。响应丢失时用 `operation --operation-id UUID` 查回执，或保持原操作 ID 和完整输入重试。临时批次由一场学习会话独占五分钟。从原会话重试可立即重取，被占用的另一会话可以继续已有问题。放弃分析可以用 `learn-update` 的 `releaseBatch` 释放自己持有的批次。

## 来源

- **Codex** 使用 `codex` 适配器。查 `CODEX_HOME/sessions` 和用户的 `~/.codex/sessions`，支持目录或具体 rollout 文件。
- **Claude Code** 使用 `claude-code`。查 `CLAUDE_CONFIG_DIR/projects` 和 `~/.claude/projects`。
- **Orca** 查本地 Orca 管理的 Codex 会话目录。使用系统 Codex 目录、自定义 Agent 或其他运行环境时，先让用户从 Orca 历史界面定位并授权对应文件或专用目录。仅授权 Orca 时，默认来源限于 Orca 管理的日志目录。原生会话 ID 相同的 Codex 或 Claude 副本共用读取进度。
- **其他工具** 按用户选中的工具查官方本地存储或导出方式。可读取的 Codex 或 Claude 兼容文件使用对应适配器。其他格式可用下列 UTF-8 JSONL 契约导入，每条记录末尾换行，更新同一导出时复用相同标识。保持原生用户消息及角色，只导出用户明确允许的会话。用 `learning: true` 标记已知学习会话。

```jsonl
{"type":"session","version":1,"provider":"example-tool","account":"local-profile","sessionId":"session-42"}
{"id":"message-1","role":"user","timestamp":"2026-12-01T01:00:00Z","text":"接口必须定稿后再生成客户端类型。"}
{"id":"message-2","role":"assistant","timestamp":"2026-12-01T01:00:05Z","text":"可以先梳理不依赖接口的任务。"}
```

首次授权默认回看七天。没有原生会话句柄的宿主，可通过读取底层日志的实际首条用户消息识别以 `$vibemind` 启动的学习会话。原生调用无法在日志中识别时，需传入真实底层会话 ID，或给导出标记学习会话。仅解析支持的消息记录，工具执行、附件和宿主上下文不进入素材。规则会遮盖常见凭证，授权时仍应避开含高敏感内容的来源。

## 共享存储与迁移

同一操作系统账户默认共用 `~/.vibemind/memory.sqlite`。已有 `VIBEMIND_HOME` 或 `~/.vibemind/config.json` 自定义位置继续生效。首次在新版本显式启动时，旧库先在线备份，再迁移到格式 4。旧档案与历史由相同 SQLite 保留。旧项目 `private` 证据不进入全局知识查询，`summary` 仅共享允许的摘要，`full` 沿用该项目的选择。

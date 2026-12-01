# VibeMind 技术说明

## 安装和运行

安装完整的 `skills/vibemind/` 目录，包含 `SKILL.md`、`agents/`、`scripts/` 和 `references/`。宿主需能显式调用 Skill，并允许运行本地 Node.js 22.20+ 脚本。在独立新会话的首条消息调用 `$vibemind`。

学习入口使用同包中的 `scripts/vibemind.mjs`。从任意目录运行，默认共用 `~/.vibemind/memory.sqlite`。已有 `VIBEMIND_HOME` 或共享配置继续生效。换宿主后可用 `doctor` 检查实际路径和 `storeId`。

## 会话增量和学习记录

来源授权由用户确认。收集器读取允许的本地日志，标识底层会话并排除学习会话。完整消息边界、文件校验锚点和去重标识与观察及假设在同一事务中提交。读取阶段只暂存位置和标识，原始片段留在日志中。共用同一库的学习会话通过批次独占和版本检查协调。

详细命令、共享范围、适配器和导入示例见[本地学习命令](../skills/vibemind/references/records.md)。对话依据见[教学规范](../skills/vibemind/references/teaching.md)。

## 升级和维护

旧数据库首次显式启动时自动在线备份并升级到格式 4。原有项目身份、共享范围、知识卡和能力证据保留。无项目参数的 `knowledge` 按原共享范围查询历史。使用 `node "<技能目录>/scripts/vibemind.mjs" backup --output "<未存在的绝对文件路径>"` 可保留独立副本。

已有本地 stdio MCP 可以更新并重启，用于查旧历史和维护原有数据接口。完整仓库运行 `npm ci` 后，由宿主以 `node "<仓库目录>/scripts/mcp.mjs"` 启动。独立学习直接使用随 Skill 分发的 CLI。

## 检查与打包

```sh
npm ci
npm run check
npm test
```

在 PowerShell 中可用 `Compress-Archive -Path skills/vibemind/* -DestinationPath dist/vibemind-0.6.0.zip` 打包完整 Skill。ZIP 根层包含 `SKILL.md` 和上述子目录。

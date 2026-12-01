<div align="center">

<img src="assets/banner.png" alt="VibeMind：用 AI 写代码，也能留下真正学会的东西" width="100%" />

# VibeMind

**用 AI 写代码，也能留下真正学会的东西**

[![Skills.sh](https://img.shields.io/badge/Skills.sh-Install%20VibeMind-00C853?style=for-the-badge&logo=hackthebox&logoColor=white)](https://skills.sh/tfboy1/vibemind/vibemind)
[![GitHub Stars](https://img.shields.io/github/stars/tfboy1/vibemind?style=for-the-badge&logo=github&color=yellow)](https://github.com/TFboy1/VibeMind/stargazers)
[![License](https://img.shields.io/github/license/tfboy1/vibemind?style=for-the-badge&color=blue)](LICENSE)

</div>

[English](docs/README_EN.md) · [日本語](docs/README_JA.md) · [Français](docs/README_FR.md) · [Deutsch](docs/README_DE.md)

打开一个新会话，在第一条消息输入 `$vibemind`。VibeMind 会从你最近用 AI 开发的经历中找一次值得深挖的判断，围绕它提一个问题，再按你的回答继续追问。

例如，你在 Orca 里让两个 Agent 等接口定稿。VibeMind 可能追问：“如果只能把一个子任务的耗时减半，你会怎么判断哪个能让整个项目更早结束？”聊到一半可以离开，下次打开学习会话继续。

## 安装

使用 Node.js 22.20+，按宿主的方式安装完整 Skill。也可以用以下安装命令。

```sh
npx skills add TFboy1/VibeMind --skill vibemind --copy
```

首次启动时告诉 VibeMind 你用哪些 AI 开发工具，然后核对读取范围，并说说长期目标和希望掌握的深度。来源可随时调整。

## 会话和记忆

- 初次授权默认回看七天。之后按底层会话读取新增完整消息，分析成功时一并推进位置。
- 支持 Codex、Claude Code、本机 Orca 的受支持底层日志，以及其他工具按契约导出的 UTF-8 JSONL。
- 用户目标、能力证据和未完问题放在同一个本地 SQLite 库。以同一系统账户运行的不同宿主，装好完整 Skill 就能接续。脱敏后的少量记录会交给当前宿主的模型。
- 在学习会话里说“继续探索”可以接续并检查增量。说“查看同步状态”可以核对哪些会话处理到了哪里。

[技术说明](docs/TECHNICAL_DETAILS.md) · [学习记录与导入](skills/vibemind/references/records.md)

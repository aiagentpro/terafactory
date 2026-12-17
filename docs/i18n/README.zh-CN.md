# Terafactory

<p align="center">
  <a href="../../README.md">English</a> ·
  <b>简体中文</b> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

> 本页是英文 README 的精简翻译，如有出入，以[英文版](../../README.md)为准。

**面向受监管工程领域的自主软件工厂，运行在您自己的机器上。**
别让编码智能体给自己的作业打分。

Terafactory 从任务系统（GitHub、Jira 或 Linear）领取工单，为每个工单创建独立工作区，在其中运行您的编码智能体（Claude Code、Codex、OpenCode），以 Pull Request 发布变更，并依据证据对其认证：类型化的质量门、独立的留出测试、签名证书以及每次尝试的来源记录。

![Terafactory floor](../images/floor-board.png)

## 面向受监管工程

- 每条验收标准及其对应的检查或测试都写入证书。
- 记录由哪个会话构建、哪个会话检验；构建方看不到留出测试。无法确认独立性时标记为 `self-certified`。
- 适用的策略从默认分支读取，绝不取自被检验的变更。
- 证书签名与证据哈希可离线验证。
- 按角色签字；基线例外需两人批准。
- 记录保存在您的仓库和机器上。

**它不做什么：** Terafactory 仍是 alpha 软件，未针对任何法规或标准进行验证或认证，本版本不附带法规包，使用它本身并不能使流程合规。`CERTIFIED` 绝不代表生产发布批准。

## 一分钟体验

无需账号、API 密钥或模型费用。需要 Node 20.6+ 和 git。

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci && npm run demo
```

演示中的智能体是脚本（包括它故意犯的错误），循环、质量门和签名都是真实的：第一次尝试通过了自己的测试，却被隐藏测试拒绝；第二次通过并获得认证。

![npm run demo](../demo.gif)

## 了解更多

- [快速开始](../quickstart.md)
- [常见问题](../faq.md)
- [概念](../concepts.md)
- [安全](../../SECURITY.md)

开源版本采用 Apache-2.0 许可证。

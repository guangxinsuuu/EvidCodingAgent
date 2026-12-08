# 为 Codex 修复绑定基线差异

2026-12-09。原本机 Codex 提案误改 Redis TTL 表达式，独立复验在登记到达处理中断。该尝试及其 UNKNOWN 原件仍是有效的历史记录。

## 实现

- `runLocalRepair()` 在派发准备阶段，从 `prepareRepairWorkspace()` 已核验的 Git 对象库读取精确的 B→C0 差异。范围是本次人审所允许的文件，同时交接候选和基线提交、独立验收断言与原观察摘要。
- `readApprovedComparison()` 每文件最多传输 16 KiB 的统一 diff，正文缺失时明确记录原因与全量摘要。40 KiB 的 provider 请求正文限制继续约束总输入。
- 通过 `source_context=VERSIONED_DIFF_V1` 选择 `codex-local-stdio.v2`。v2 的配置和请求协议进入 provider 身份摘要，按该新身份授权后才能派发。历史 v1 保留原输入与提示词。两者仍由同一 Git 收集器核验实际改动范围及 C1 身份。

## 验收

本机 PostgreSQL 和真实 Git 对象联调中，受信 Worker 向测试适配器交接获批文件的准确差异和摘要。协议测试确认 v1 与 v2 的身份不同。真实 v2 模型修复和 C1 复验等待新的 Finding 与批准；原一次性修复授权已消费。

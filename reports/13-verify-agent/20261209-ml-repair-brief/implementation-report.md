# ML 限定反例的修复交接草案

2026-12-09。将已经登记的 `ML.JOB_RECOVERY` 限定反例交接给后续人员审批。

`repair-brief-cli.ts` 复用原结果 Worker 的私有配置。`repair-brief.ts` 在同一个 PostgreSQL 只读快照里核对原计划、原 Finding 动作和被消费的模型提案。随后重新核对原许可与两侧 QA、重建完整审查包、重算受信 Finding。形成草案的依据来自原完成回执；根因仍待查。

实际导出使用 ML 结果审查 Run `2fecc26c-ba84-5692-af83-c9ab9e558755`。草案固定 B、C0、C0 的 Git 树、失败义务、候选原文件摘要、唯一提议修改的源码路径和独立复验材料。提议修改 `src/inference_service/worker/queue.py`。原路径的 Git 对象内容及 C0 树与草案逐项匹配。

连续导出得到同一个 `repair-brief:94f1fdd6fca92f053df923858ccecf8325d037466bd66a02df1e233b31323618`，原件权限为 `0600`。换用另一许可 ID 返回 `REPAIR_BRIEF_REVIEW_NOT_FOUND`，未导出草案。实际状态为 `PENDING_REVIEW`。后续另需人员限定授权、Codex 执行和 C1 独立复验；本轮未派发修复、变更分支或发布。

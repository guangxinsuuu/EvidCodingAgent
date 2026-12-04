# 无副作用的运行状态查询

新增 `tools/verify-agent-status.mjs`，供持本机私有数据库配置的操作员查看进度。入口是 CLI → 私有 DSN 校验 → PostgreSQL 的 REPEATABLE READ / READ ONLY 事务 → 固定字段投影。它不调用可能处理待执行 READ 的 Runtime GET，不读取材料正文、模型原文或 token，不生成业务结论。

输出包含准确 B/C、Run 终态或在途状态、调用动作、客户端实际耗时、在途年龄、预算记账、已知 token 与未知用量数。年龄不冒称推理耗时；未返回的用量不填零；PLANNED 不显示为业务通过。查询有语句超时和行数上限，配置文件必须是受保护普通文件，错误不回显连接信息。它不是企业身份或 ACL 接口。

使用方式（在仓库根）：

```sh
node tools/verify-agent-status.mjs --run-id <Run-UUID> --database-url-file <本机0600配置文件>
```

五项检查通过，含真实 PostgreSQL：在途 READ 保持原状态、查询不改 Run、并发新调用不会混入旧快照、未知费用保留、错误不泄露配置、找不到 Run 后事务正常回滚。另用真实 X Run 查询，确认 PLANNED、8 次调用、4 次读取、零未结算调用，与原账本及独立评价一致。固定 PG 测试不计模型质量。

这是独立操作员工具，没有改变冻结的模型评测实现输入，也没有修改 docs、README 或业务权限。

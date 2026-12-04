# 首次调查的验收依据门槛

真实开发运行在读取结构及变化函数后，继续读取无关模块，未取得适用规则，最终模型调用超时。新增 investigation-reading.ts，在 CAPABILITY_FIRST 模式下，没有完整读过任一可用适用规则时，只开放这些规则的 READ 窗口。模型仍自行选择规则、实验、观察和预测；门槛不提供已知样本答案。

reviewContext、reviewModelSchema、reviewProposalError 共用策略，避免原生 Schema 收窄后 HTTP 接收端仍可绕过。读半页不能解除门槛；缺少可用规则保持澄清/停止路径，不能给任务凭空授予公司批准。DIRECT_DRAFT 的历史行为不变。新增模块加入 Runtime 构建身份。

验证：类型检查、构建及 Runtime 433 项测试通过，0 跳过，包含真实 PostgreSQL 回归。模型能力是否改善需要新冻结的开发运行与独立评价；本报告不将协议测试算作选测能力，也不宣称达到开放真实实验的质量门槛。未修改 docs/ 或 README。

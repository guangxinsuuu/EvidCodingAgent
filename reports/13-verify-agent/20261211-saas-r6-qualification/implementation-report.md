# 客服 R6 回归的取证顺序和环境复核

同一真实 Git 版本对在新审查 Run `db6facaf-ddd7-4883-bd8f-a4f0c64be024` 中重做规划。审查限于 R6，未导入原候选覆盖，属于已知回归的重新验证。实际 7B 模型完成六次调用，共 47,971 输入与 3,256 输出 token。模型两次在结构材料仍可读且未读完时更新方向。它完成最后一次结构读取时，选测所需依据已出现，探索池已耗尽。原提案和调用成本保存在原 Run。

Runtime 的动作目录在可读取的变化结构缺页时先开放该读取。结构完整后恢复方向更新和能力选择，真实规则或业务材料缺项仍可澄清。模型继续决定调查哪条变化、选择哪项能力，以及如何设计实验。相关动作约束同时进入生成 Schema 和提案接收门禁。此改动仅调整尚未选测时的可用动作。

## 本地原生环境

同一锁定 Keycloak 镜像在独立新容器内完成 OIDC 发现、实际令牌签发和 24 秒连续探测，cgroup 峰值约 771 MiB。完整新平台分段启动 Chatwoot、Lago、Keycloak 和访问边界，原生身份创建成功。Worker 启动后，Docker 虚拟机最后一次测得可用内存约 194 MiB。此时 Keycloak 容器的 2 GiB 上限尚未触发，随后容器被 OOM 终止，退出码 137。相同测试分离了应用自身的资源上限和整台 Docker 虚拟机的压力。三次新平台尝试均清理了各自的专属容器。

新准备只使用合成客户域。本节没有产生新的客服业务对照结果。此前 R6 的旧 Finding 与已结算的修复审批保持各自的历史依据。

[动作目录](../../../packages/verify-runtime/src/review-profile.ts) · [结构读取](../../../packages/verify-runtime/src/investigation-reading.ts) · [原生预检](../../../tools/platform-boundary/native_platform_diagnosis.py)

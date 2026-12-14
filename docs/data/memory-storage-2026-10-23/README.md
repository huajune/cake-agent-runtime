# 记忆存储展示数据包

快照：2026-10-23 18:39:20（Asia/Shanghai），生产 agent_long_term_memories。

打开[数据关系图](index.html#architecture)可逐个查看九类结构的用途、写入方和示例。用[事实变更演示](index.html#merge-demo)对照换城市、撤回信息和旧事件晚到时的变化。演示使用虚构数据，反映 2026 年 10 月的设计。下方统计来自同日的历史快照。

- [打开离线展示页](index.html)：下载到本地后浏览器直接打开，可切换 bot／legacy 分布、打印或保存 PDF。
- [汇总数据 JSON](snapshot.json)：表结构、分组数量、健康证分布、字节数与指标定义。
- [只读查询口径](queries.sql)：在同一可重复读事务中执行；15 秒语句超时、50,000 行预算，超预算拒绝。不是迁移或清洗脚本，不在 CI 自动查询生产。

数据来自本次文档核查留存的聚合结果，不是今天任意时刻的实时值。未重新查询生产，也未重新统计 Redis。没有候选人行级数据、身份标识、消息原文或凭据。

校验关系：bot 19,993 + legacy 14,923 = 34,916；metadata 空值 5 + 2,012 = 2,017；健康证已知 707 + 未知 19,286 = 19,993。身份、意向和摘要覆盖率各自以同组行数为分母，可重叠。已知四态图以 707 为分母，不能理解成所有候选人的持证率。

物理空间 65,609,728 字节包含表、索引和 TOAST。CHECK 违规 0 只说明现有约束通过，不证明候选人陈述真实。工单指针非空不等于外部工单仍有效。

## 如何解读

本次快照中，Bot 关系档的身份、意向和摘要非空覆盖率分别为 10.80%、42.03% 和 52.72%。这些比例描述存储内容，不能用来计算识别准确率或招聘转化率。历史行与 Bot 关系行分开统计，组织迁移后的数据应重新核实分母。

- 复核当时的样本、清理范围及验证过程可查 [10 月体检报告](https://github.com/huajune/cake-agent-runtime/blob/v11.23.2/docs/product/memory-system-status-2026-10-23.md)和[实施记录](https://github.com/huajune/cake-agent-runtime/blob/v11.23.2/docs/product/memory-audit-optimization-2026-10.md)。
- 维护现行实现请查[记忆与候选人状态](../../architecture/memory-candidate-state-design.md)和[租户数据归属](../../db/tenant-schema.md)。

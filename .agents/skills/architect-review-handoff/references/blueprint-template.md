# 模式 A：开工文档（Blueprint）标准结构模板

编写面向 GPT/Codex 的可执行改造方案时，默认采用以下骨架（按实际问题规模增减 WP 数量，建议 1 WP = 1 个独立可合并 PR）：

```markdown
# <主题> 改造方案（GPT/Codex 执行蓝图）

- **核实基线**：`cake-agent-runtime` `<branch>` `HEAD <short-sha>`（`<latest-tag>`，核实日期 `YYYY-MM-DD`）
- **数据/调研依据**：<来源说明与关联分析文档 file:// 链接>
- **使用方式**：按 **WP0 → WPn** 顺序分 PR 交给 GPT/Codex 执行；每个 WP 均已核实当前 `HEAD` 源码，不重复修改已上线修复。

> [!IMPORTANT]
> **开工前需人类拍板的决策**（未列入的 WP 可立即开工，无需等待）：
> 1. **<WPx · 决策标题>**：<争议点 / 与现行基线冲突点> → 建议默认合规方案 vs 备选方案。

---

## 全局执行纪律（每次派发必须保留）

1. **架构红线**：
   - 遵循 `docs/principles/rules-vs-semantics-design-philosophy.md`（P1–P11）与 `docs/principles/bitter-lessons.md`（L1–L12）。
   - 禁止新增开放语义正则、禁止加第二路输出审核 LLM、禁止将规则配置迁入数据库（手册留在 `src/`）。
   - 封闭协议值保持单一来源；重构须清扫同族调用点/校验器/恢复路径；保持持久化/外部输入向后兼容。
2. **业务规则与台账同步**：
   - 涉及业务口径或手册正文改动时，按 `.agents/skills/maintain-business-rules/SKILL.md` 同步更新 `docs/business-rules/*.md`、`docs/prompt-rule-ledger.md` 及 `manual-loader.spec.ts` 摘要基线。
3. **Git 与 PR 规范**：
   - 保留本机其他会话未提交改动、stash 和工作树，只暂存本任务路径。
   - 默认创建正式待审 PR（ready for review，不要 draft），目标分支 `develop`，PR 描述最前面写 `## 运营说明`。
4. **本地验证命令**：定向 `pnpm test` + `pnpm run business-rules:validate` + `pnpm run ci:check`（不要在命令中手工 `export PATH`）。

---

## 推荐排期与 PR 切片总览

| 优先级 | 工作包 | 主题 / 问题簇 | 预计改动面 | 核心收益 / 止血效果 |
| --- | --- | --- | --- | --- |
| 前置 | WP0 | 历史已修项清账 | 0 行业务代码（仅回归+关单） | 防止重复改已上线修复引发回归 |
| P0 | WP1 | ... | `src/...` | ... |

---

## WP0：前置清账清单（已在 `HEAD` 修复，禁止重复造轮子）

> 若核实全部问题均未修复，可省略本节并注明“已核实当前 HEAD 无重复项”。

| 工单/Case ID | 原问题描述 | `HEAD` 已落地证据（精确路径与行号） |
| --- | --- | --- |
| `id` | ... | [file.ts](file:///abs/path#L10-L20) 已实现 ... |

---

## WP<N>（P0/P1）：<工作包标题>

### 对应问题与 `HEAD` 实证根因
1. **`<Case/需求 ID>`（<一句人话现象>）**
   - **Smoking Gun**：[file.ts](file:///abs/path#L100-L125) 中 `<symbol>` 存在 `<精确缺陷机制>`，导致 `<实测后果>`。

### 精确改造设计
1. **<子改动 1>**
   - 文件：[file.ts](file:///abs/path#L100-L125)
   - 改动：<明确输入/输出/状态流转/边界处理；给清楚数据结构或关键判定条件，不留模糊措辞>

### 禁忌与边界（Do-Not-Do）
- 禁止：<列出最容易踩的坑，如不得修改某共享常量、不得用泛正则兜底、不得破坏某回归场景>
- 范围外：<明确本次不处理、留待后续模型/离线评测迭代的部分>

### 必补测试与台账同步
- **正反例测试**：<逐条列出必须覆盖的正例、反例、边界条件>
- **文档/台账同步**：<具体规则编号与文件路径，如 `docs/business-rules/geo.md`（`GEO-03`）>

---

## 可直接复制给 GPT/Codex 的任务派发模板

```text
请根据方案文档 `<artifact-absolute-path>` 中的 **<WP编号>** 执行改造。

硬性要求：
1. 先阅读本仓库 `AGENTS.md`、`docs/guides/engineering-standards.md` 以及 `<WP编号>` 列出的目标源码与规则文档，核对现状后再动手。
2. 严守方案中的「全局执行纪律」与本包「禁忌与边界」，不越界改动无关模块，不重做 WP0 已修项。
3. 保留本机其他会话未提交改动、stash 和工作树，只暂存本任务相关路径。
4. 补齐方案要求的全部正反例单测/回归测试；若修改业务口径或手册正文，严格按 `.agents/skills/maintain-business-rules/SKILL.md` 同步更新 `docs/business-rules/`、`docs/prompt-rule-ledger.md` 与 `manual-loader.spec.ts`。
5. 本地跑通 `pnpm run business-rules:validate`、相关 `pnpm test` 及 `pnpm run ci:check`（附实跑结果）。
6. 完成后创建正式待审 PR（ready for review，不要 draft），目标分支 `develop`，PR 正文最前面写 `## 运营说明`。
```
```

## 编写自检要点

- **拒绝空话**：凡出现“优化/增强/完善/处理一下”，必须改写成“在 `<file>:<line>` 的 `<symbol>` 中，对 `<具体条件>` 返回/执行 `<具体行为>`”。
- **显式标注包间依赖**：若某 WP 依赖前序 WP 的机制（如全国搜门禁依赖对话确认解锁），在排期表和对应 WP 头部显式注明顺序要求。
- **契约清晰、不过度硬编码**：给出精确契约、数据结构、关键分支和正反例，保留合理的代码组织弹性，避免写死易过时的整段伪代码。

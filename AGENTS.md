# CTS-Agent 长期工程指令（AGENTS.md）

> 本文件为 CTS-Agent 项目的长期工程规范，供后续所有 Agent 共用。不承担整改进度记录职责，不写入动态统计数字或长篇任务清单。

## 1. 项目定位与核心流水线

CTS-Agent 是将 PRD 需求文档、通信协议矩阵（DBC/Excel）与 UI 设计材料转化为结构化、可追溯测试资产的 AI 测试工作台。

核心流水线：

`evidence → facts → features → states → contracts → ECSM → outline → points → cases → review → export`

关键模块职责：
- **质量计算与门禁**：`case-quality.js`（统一质量计算入口 `evaluateCaseQuality`）、`numeric-audit.js`（数值来源与量纲核验）、`scene-eligibility.js`（场景语义资格）、`quality-gate.js`（审批回执与分流）、`case-structure.js`（步骤锚点与地点三档语义）。
- **测试设计与义务核算**：`obligations.js`（原子测试义务与证据抽取状态）、`contracts.js`（合同编辑与 `contractPoints`）、`test-design.js`（`buildOutline`、`branchScenarios`、`outlineCoverage`）、`ecsm.js`（ECSM 模型冻结与影响分析）。
- **协议与交付**：`signal-audit.js`、`bindings.js`、`delivery-export.js`、`package.js`、`xlsx.js`。
- **存储与服务入口**：`store.js`、`artifacts.js`、`case-runs.js`、`index.js`（HTTP/SSE/RPC 路由与流程编排）、`client.js`（前端工作台）。

## 2. 长期工程原则

1. **全程中文**：对话、注释与交付文档一律使用中文。
2. **严禁业务硬编码**：生产代码、Skill、Prompt 与默认配置严禁出现具体车型、业务模块名、真实信号/报文名、固定页面名或项目专属阈值。
3. **职责分离**：确定性校验、口径核算与门禁阻断由代码完成；语义理解、缺口提示与设计建议交给模型。
4. **诚实保留缺口**：来源不足时保留待确认或具名缺口，严禁模型或代码编造需求预期。
5. **指标独立统计**：结构通过、内容审批、覆盖完成、台架验证四类口径严格分离，禁止混用。
6. **保护已有成果**：已审批条目、人工编辑内容与有效裁决必须受保护，局部重跑不得静默覆盖。
7. **严禁弱化门禁**：禁止通过关闭 lint、删除门禁或放宽断言来制造通过率提升。
8. **保持兼容**：保持既有 HTTP API、历史工件格式（`outline.json`、`points.json`、`cases.json`）向后兼容。
9. **保护工作区**：保留现有未提交修改；不擅自执行 `git reset`、`git checkout` 覆盖、自动提交或推送。

## 3. 数据保护规范

- 真实项目数据目录默认**严格只读**，禁止修改、覆盖、删除或重写真实项目下的任何资产与产物。
- 所有涉及生成、写入、故障注入、审批、导出与冻结的集成测试，必须使用系统临时目录（`os.tmpdir()`）下的独立隔离根目录。
- 未经用户明确授权，不调用真实大模型 API、不启动真实项目服务、不覆盖历史资产。

## 4. 上下文节约规则

- 不默认通读 `README.md`、`HANDOFF-*.md`、历史整改报告、全部 `skills/*.md` 或全部测试脚本；每轮仅读取与当前任务直接相关的章节。
- 优先通过函数名、问题编号与关键词检索定位代码；`index.js`（约万行）与 `client.js`（约七千行）必须按关键词和行号区间按需读取，禁止从头盲目通读。
- 已知历史基线结论无需重复全量加载；文档与源码不一致时，以当前源码和可复现实测结果为准。

## 5. 工程验证与关键文档索引

- **常用验证入口**：
  - B1 统一质量门禁：`node scripts/test-b1-quality-gate.mjs`
  - B2 义务与测试设计：`node scripts/test-b2-obligations.mjs`
  - A4～A6 回归：`node scripts/test-a4-a6-remediation.mjs`
  - ECSM 全链路：`node scripts/test-ecsm-workflow.mjs`
  - 门禁与导出：`node scripts/test-hard-gates.mjs`、`node scripts/test-review-gate.mjs`、`node scripts/test-export-gate.mjs`、`node scripts/test-delivery-export.mjs`、`node scripts/test-case-quality-g0.mjs`、`node scripts/test-case-obligations.mjs`
  - 只读审计工具：`scripts/audit-b1-quality.mjs`、`scripts/audit-b2-obligations.mjs`（参数化指定 `--data-root`/`--project`/`--modules`）
- **验证状态口径**：严格区分 **已验证（自动化/只读）**、**待真实模型验证**、**待人工复核** 与 **外部依赖阻塞**（如 `scripts/test-preview-workflow.mjs` 需外部 `.pix` 或桌面 Pixso MCP，未满足前不得计入 PASS）。
- **关键设计文档**：`docs/next-stage-quality-plan-2026-12-14.md`、`docs/b1-unified-quality-gate-report.md`、`docs/b2-obligations-and-test-design-report.md`。

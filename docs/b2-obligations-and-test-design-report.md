# CTS-Agent B2 需求义务模型与正式测试设计主链路整改报告

> 生成时间：2026-12-14 ｜ 范围：项目级 `AGENTS.md` + B2（D06 / D07 / D08）+ B1 遗留三口径核对

---

## 1. 执行摘要

本轮完成了项目级长期工程指令 `AGENTS.md` 的创建，以及 **B2 需求义务模型、正式测试设计主链路与覆盖核算重构（D06 / D07 / D08）** 的全部代码落地与验证：

- **项目级 `AGENTS.md`**：在项目根目录建立约 1250 字长期工程指令，固化流水线、关键模块索引、禁止业务硬编码、真实数据只读保护、上下文节约规则与验证状态口径。
- **B2.1 原子测试义务（D06）**：新建 `obligations.js`，建立不依赖数组顺序的稳定 `obligation_id`（`OB-<10hex>`）与实质语义摘要 `semantic_digest`；支持同一触发下正常、禁止（否定极性）、异常、恢复与量化要求独立建账及跨功能 `scope` 引用；在 `index.js` 增量事实抽取中接入 `evaluateEvidenceExtractionState`，消除「`evidence_refs` 出现过即视为整块完成」的漏抽漏洞。
- **B2.2 正式测试设计路径（D07）**：`contracts.js` 的 `editContract` 与 `contractPoints` 统一保留并生成逐条带来源的 `expected_items`，过滤静态范围合同；`test-design.js` 的 `buildOutline` 与 `branchScenarios` 对齐同一原子义务结构，并新增 `evaluateTransitionApplicability` 显式输出全部状态转移的适用性结论；`numeric-audit.js` 明确区分合法边界输入推导（`boundary_input`）与产品预期值。
- **B2.3 覆盖核算重构（D08）**：重构 `test-design.js` `outlineCoverage` 与 `summarizeCoverage`，修复零判据 0/0 算 `covered`、同场景多点覆盖丢失、仅凭 `object` 同名抵扣、目标极性相反误算覆盖及 `Math.min` 误杀多变体问题；复用 B1 `evaluateCaseQuality` 的 `validApproved`；统一 9 种覆盖状态并同步接入 `deliveryBlocker`、`package.freeze`、`outline.view` 与前端 `client.js`。
- **B1 遗留三口径核对**：在 `case-quality.js` 显式分离 `affected_cases`（165）、`structural_pass_cases`（738）、`strict_gate_exportable_cases`（728）与 `executable_list_cases`（0），并在临时目录完成实际 Excel 导出及 `parseXlsx` 回读核对。

---

## 2. 架构变化与关键流程图

```mermaid
flowchart LR
    E["证据 (evidence)"] -->|"evaluateEvidenceExtractionState\n区分 completed/partial/failed"| F["事实 (facts)"]
    F --> C["需求合同 (contracts.editContract / contractPoints)"]
    C -->|"deriveObligationsFromContract\n稳定 obligation_id + semantic_digest"| O["测试大纲 (buildOutline / branchScenarios)\n+ transition_applicability"]
    O --> P["测试点 (points)\n携带同构 expected_items"]
    P --> U["用例 (cases)\n按 assertion_ref + 极性 + 数值对账"]
    U --> Q["B1 evaluateCaseQuality\n(validApproved)"]
    Q --> COV["B2 outlineCoverage + summarizeCoverage\n9种统一状态（零判据→unassessed）"]
    COV -->|"deliveryBlocker"| FRZ["package.freeze / 交付包"]
```

---

## 3. 具体文件与函数改动明细

| 文件 | 变更 | 核心函数/位置与说明 |
|---|---|---|
| `AGENTS.md` | **新建** | 项目根目录长期工程指令（定位、原则、数据保护、上下文节约、验证索引） |
| `obligations.js` | **新建** | `detectPolarity` (L19)、`obligationIdOf` (L26)、`semanticDigestOf` (L42)、`normalizeObligation` (L62)、`deriveObligationsFromContract` (L121)、`evaluateEvidenceExtractionState` (L190) |
| `contracts.js` | 修改 | `editContract` 保留 `expected_items`/`obligations`/`scope`/`source_type` (L59–68)；`contractPoints` 过滤静态合同并生成同构 `expected_items` (L114–166) |
| `numeric-audit.js` | 修改 | `auditCaseNumerics` 区分 `boundary_input` 合法边界输入推导与产品预期值 (L255、L314) |
| `test-design.js` | 修改 | `COVERAGE_STATE_LABELS` (L20)、`evaluateTransitionApplicability` (L39)、`buildOutline` (L60)、`assertionSatisfiesObligation` (L124)、`outlineCoverage` (L161)、`summarizeCoverage` (L333)、`branchScenarios` 对齐 `obligation_id`/`polarity`/`semantic_digest` (L397–419) |
| `case-quality.js` | 修改 | 分离 `strictGatePass` / `structuralPass` / `executableReady` 三套口径统计 (L299–346) |
| `artifacts.js` | 修改 | `mergeCasesDetailed` 将 `validateAnchors` 置于 `ASSERTION_COVERAGE_MISSING` 之前并兼容旧版自动推导项 (L579–595) |
| `index.js` | 修改 | 接入 `evaluateEvidenceExtractionState` (L3282)、`deliveryBlocker` 新覆盖状态阻断 (L2406–2428)、`outline.view` 返回 `coverageSummary` (L7721–7726)、`package.freeze` 传入 `quality` 给 `outlineCoverage` (L8184–8187) |
| `client.js` | 修改 | `covLabel` 补齐 `partial`/`uncovered`/`unassessed`/`needs_evidence`/`deferral_expired`/`budget_exceeded`/`out_of_scope` 映射 (L4652) |
| `scripts/test-b2-obligations.mjs` | **新建** | T14/T15/T16 + 顺序稳定/目标变更/边界推导 + Mock LLM 全链路 E2E 集成测试 |
| `scripts/audit-b2-obligations.mjs` | **新建** | 通用参数化只读 B2 分析与 B1 三口径 Excel 回读脚本 |

---

## 4. B1 遗留三口径核对（实测 Excel 回读）

在 `os.tmpdir()` 独立临时目录对 G207 副本（893 条用例）分别执行导出并调用 `parseXlsx` 回读验证：

| 口径名称 | 代码字段 / 入口 | 实测数量 | 实际 Excel 行数 | 差异原因说明 |
|---|---|---:|---:|---|
| 总用例数 | `cases.items.length` | **893** | **893** | 含草稿、硬错及延期项的全量导出 |
| 硬错误涉及用例 | `stats.affected_cases` | **165** | — | 包含全部 `severity === 'error'` 用例 |
| 结构筛选剩余 | `stats.structural_pass_cases` | **738** | — | `893 - 155`：排除可修复硬错与地点人工复核项；按模块多出的 10 条（`M-main` 4、`M-d27fba` 4、`M-0373cb` 2）经核实均为 `NUMBER_UNSUPPORTED`（`clarify_requirement` 来源不足，非 `allDeferred`；`allDeferred` 实际为 0） |
| `strict_gate` 过滤导出 | `stats.strict_gate_exportable_cases` | **728** | **728** | `893 - 165`：`index.js` `strict_gate: true` 过滤全部非 DBC `severity === 'error'` 用例（含上述 10 条 `NUMBER_UNSUPPORTED`） |
| 正式执行清单 | `stats.executable_list_cases` | **0** | **0** | `export_mode: 'approved_execution'` 严格要求当前有效人工/独立裁决通过且无阻断 |

> **口径更正说明（B2.5 复核）**：本表此前曾将 738 与 728 之间的 10 条差集误解释为“10 条全延期草稿（`ALL_ASSERTIONS_DEFERRED`）”，经逐 ID 核对后更正为：10 条均为 `NUMBER_UNSUPPORTED`（`disposition: clarify_requirement`，按模块 4/4/2 分布），`allDeferred` 实际为 0。

---

## 5. G207 真实项目只读分析结果

> 注：本轮未重新生成或修改真实资产，以下为基于 `scripts/audit-b2-obligations.mjs` 的纯内存只读推导与对照结果，**不得将候选推导结果当成真实模型生成效果**。

### 5.1 原始统计与未引用事实去向（69 条）
- 总测试点：**950**（`M-main` 394、`M-d27fba` 237、`M-0373cb` 319）；总用例：**893**；总合同：**957**。
- 未被任何测试点引用的 **69 条事实**分布：
  - `rule`: **26** 条、`signal`: **23** 条、`feature`: **16** 条、`criterion`: **2** 条、`state`: **1** 条、`control`: **1** 条（合计 69 条）。

### 5.2 可恢复候选义务与无法恢复缺口
- 从 957 份历史合同只读推导候选义务 **1,047 条**（其中独立否定/禁止义务 `negative` **30 条**）。
- 历史 **950 个测试点均无正式 `expected_items` 清单**，无法直接从旧用例中自动逆向恢复已批准的逐条义务关联。

### 5.3 状态转移适用性（220 个）
- `pending_design`（待设计关联）：**220**（100%，因历史测试点 `transition_ref` 均为空）；`linked`: **0**；`not_applicable`: **0**；`needs_clarification`: **0**；`excluded`: **0**。

### 5.4 新旧覆盖算法对比（有清单 vs 无清单）
- **无清单场景（G207 950 个零判据测试点）**：旧算法在用例齐全且批准后会按 0/0 计算为 `covered`（100%）；B2 新算法全部严格标为 `unassessed`（**950/950 未评估**，分母 `denominator = 0`）。
- **有清单场景（`test-b2-obligations.mjs` T16 实测）**：同对象不同目标（1/2）精确标为 `partial`；`assertion_ref` 匹配但极性相反标为 `partial`（0/1）；多变体各自完成所属判据且有效批准时正确算为 `covered`（2/2）；超预算标为 `budget_exceeded`；失效延期标为 `deferral_expired`。

---

## 6. 自动化测试逐项结果

| 测试脚本 | 结果 | 覆盖重点 |
|---|---|---|
| `scripts/test-b2-obligations.mjs` | **PASS** | T14 / T15 / T16 + 顺序稳定/目标变更/边界推导 + Mock LLM 全链路 E2E |
| `scripts/test-scope-unification.mjs` | **PASS** (14/14) | 分支大纲覆盖、新枚举与 `legacy_state` 兼容对照 |
| `scripts/test-b1-quality-gate.mjs` | **PASS** | B1 统一门禁 + A1～A6 遗留 + Mock HTTP/LLM/DBC/Excel 集成 |
| `scripts/test-ecsm-workflow.mjs` | **PASS** | ECSM 双模块、合同、评审、变体重试、交付包与归档冻结 |
| `scripts/test-a4-a6-remediation.mjs` | **PASS** | A4～A6 回归与集成 |
| `scripts/test-g207-quality.mjs` | **PASS** | G207 质量回归 |
| `scripts/test-contracts-fields.mjs` | **PASS** | 合同必填字段与错误点名 |
| `scripts/test-batch-contract.mjs` | **PASS** | 合同批量确认与增量影响 |
| `scripts/test-case-quality-g0.mjs` | **PASS** (37/37) | G0 结构质量门禁 |
| `scripts/test-case-obligations.mjs` | **PASS** | 原文义务与判据引用 |
| `scripts/test-export-gate.mjs` | **PASS** | 导出门禁 |
| `scripts/test-hard-gates.mjs` | **PASS** | 硬门禁回归 |
| `scripts/test-delivery-export.mjs` | **PASS** | 交付包导出 |
| `scripts/test-review-gate.mjs` | **PASS** (21/21) | 审查回执门禁 |
| `scripts/test-ui-binding.mjs` | **PASS** | UI 绑定回归 |
| `scripts/test-job-runner.mjs` | **PASS** | 任务调度与恢复 |
| `scripts/test-preview-workflow.mjs` | **外部依赖阻塞（未计 PASS）** | 需 `V5-深浅.pix` 或桌面 Pixso MCP |

---

## 7. 性能影响、兼容性与原始数据完整性

- **性能影响**：`scripts/audit-b2-obligations.mjs` 对 G207 893 条历史用例执行全量只读推导、质量计算、覆盖核算与临时目录 3 份 Excel 导出回读总耗时 **825.59 ms**，无性能瓶颈。
- **兼容性**：保留 `outline.json`、`points.json`、`cases.json` 既有字段；`outlineCoverage` 同时提供新 `state` 与 `legacy_state`；纯文本未建清单的旧合同导出 `derived_from_text: true` 保持历史归档测试兼容。
- **原始数据完整性**：`/Users/Admin/Documents/CTS-testagent/artifacts/P-9138bb306b/` 验证前后均为 **370 个文件**，组合 SHA-256 为 `9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`（`match: true`）。

---

## 8. 尚未验证的问题与 B3 建议

- **尚未验证**：真实大模型（非 Mock）在 B2 合同/分支双路径下的端到端重生成效果；69 条未引用事实与 220 个 `pending_design` 状态转移需在新一轮真实设计生成后人工核对；G207 历史 893 条用例 `signals[]` 均为空。
- **B3 下一阶段建议**：在已稳固的 `obligation_id` 与 `expected_items` 基础上，推进 B3 三源自动对齐（PRD 义务 ↔ 协议 DBC 方向/物理值 ↔ UI 图证状态），并基于 `audit-b2-obligations.mjs` 复测真实重生成模块的覆盖率与未引用事实消零情况。

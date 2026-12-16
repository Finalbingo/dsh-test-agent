# CTS-Agent 连续整改报告（B2.5 至 B6）

> 遵守 `AGENTS.md` 规范：零业务硬编码、真实数据绝对只读、隔离临时目录集成验证、诚实区分已验证与外部依赖阻塞项。

---
## 阶段 1：B2.5 修复错误覆盖与错误冻结（D06～D08、Q02、Q07、T14～T16）

### 1.1 关键发现与修复
- **目标语义等价校验（`numeric-audit.js` `targetsSemanticallyEquivalent`）**：消除极性相反、比较符篡改（`≤5s` vs `≥5s`）、单位/数值冲突的误放行，同时保留合法同量纲换算（`1.5s ↔ 1500ms`）与带证据版本的人工等价裁决，严禁硬编码反义词表或子串包含放行。
- **覆盖判定与分母保护（`test-design.js` `outlineCoverage`、`artifacts.js` `lint`）**：
  - 彻底移除 `derived_from_text` 字符串包含放行；一条执行断言一对一消耗，不可重复抵扣；
  - 分母以获批大纲义务与测试点义务并集为准，下游删项不能缩小分母，缺失义务列入 `missing_obligations`；
  - `lint()` 对 `assertion_ref` 目标冲突直接报 `ASSERTION_TARGET_CONFLICT`（`error`），阻断生成、回炉、审批、签收、导出与冻结全链路。
- **原子义务与增量持久化（`obligations.js`、`index.js`）**：
  - `splitObjectAndTarget` 识别时刻（`06:30`）与比例（`16:9`），不再将数字前缀误拆为 `object`；
  - `splitIndependentOutcomes` 保持“失败时不得重复发送”条件-否定绑定；
  - `evaluateEvidenceExtractionState` 无显式 `partial` 标记时自动检出多条款/否定漏抽，并通过 `extraction-state.json` 按证据版本持久化。
- **数值边界输入与 10 类变异测试（`numeric-audit.js`、`scripts/test-b2.5-gates.mjs`）**：
  - 收紧 `boundary_input` 仅限 `kind === 'test_input'` 且有上游有效依据；10 类系统变异（反向目标、比较符、否定、缺判据、错引用、时限起点、单位、帧数、锚点前移、依赖过期）10/10 检出，基线正例 0 误拦。
- **B1 遗留统计更正**：核实 738 与 728 的 10 条差集（`M-main` 4 / `M-d27fba` 4 / `M-0373cb` 2）均为 `NUMBER_UNSUPPORTED`（`allDeferred=0`），已更正 `docs/b2-obligations-and-test-design-report.md` 与 `scripts/audit-b2-obligations.mjs`。

### 1.2 验证结果
- `node scripts/test-b2.5-gates.mjs`：**PASS**（1.1 成对冻结反例/正例 + 1.2 7 反例 + 1.3 冒号/否定/漏抽 + 真 E2E + 1.4 10/10 变异）
- `node scripts/test-b2-obligations.mjs`：**PASS**
- `node scripts/test-ecsm-workflow.mjs`：**PASS**（`M-archive` 夹具已按 B2 契约补齐 `expected_items`）

---
## 阶段 2：B3 三源自动对齐（S02～S05、T18～T21、回归 T17）

### 2.1 关键改动
- **来源版本限定与拒绝追溯（`bindings.js`）**：`buildSignalIndex(projectDir, { enabledSources })` 仅扫描模块声明启用的 `.dbc`/`.xlsx` 文件并记录 `sourceVersions`；`reject()` 记录 `rejected_candidates` 与来源版本，重跑时继续排除。
- **方向、角色、有符号原始值与物理值校验（`signal-audit.js`）**：新增 `classifyProtocolRole` 分开建模 `tx`/`rx`/`unknown`（未声明 DUT 不猜）与 `request`/`feedback`/`periodic_report`/`unknown`；`describe()` 支持有符号信号合法负值与带单位/小数物理值域校验。
- **跨批次行为义务对齐（`source-alignment.js`）**：新增 `alignObligationsWithSources`，跨批次按行为义务关联已确认协议与 UI；纯 UI 绝不强填 `signals[]`。
- **图证适用性与版本校验（`case-visuals.js`）**：纯协议步骤不误报缺界面图；新增 `auditFigureRefs` 识别 `stale_figure`。

### 2.2 验证结果
- `node scripts/test-b3-alignment.mjs`：**PASS**（覆盖 T17～T21：启用版本限定、同名碰撞、拒绝追溯、有符号负值与物理值、跨批次正例、纯 UI、过期图证）。

---


## 三、阶段 3（B4）：并发、状态、写回原子性与 LLM 调用预算

### 3.1 核心改动

1. **`states.js` 原子写入与乐观锁版本校验**：
   - `saveStates(dataRoot, projectId, items, meta = {}, options = {})` 在写入前调用 `loadStates` 检查当前版本与文件完整性；若文件已损坏则直接抛出错误且保留原文件不被覆盖；若传入 `options.expectedVersion` 且与当前版本不符，抛出 `code = 'VERSION_CONFLICT'`；版本递增后通过 `.tmp` + `fs.renameSync` 原子落盘。
2. **`case-runs.js` 显式状态机与变体级断点续跑**：
   - `finishRun` 新增显式 `status` 计算：仅在 `!stopped && !pendingIds.length && !run.failed_ids?.length` 时标记为 `completed`，取消/暂停记为 `paused`，零落盘失败记为 `failed`，其余中断/部分完成记为 `partial_completed`。
   - 新增 `pendingVariants(points, cases, pointsDigest, delayed)`，按 `(point_id, variant_id)` 追踪已完成与待执行变体。
3. **`llm-budget.js` 共享并发池与错误分类退避**：
   - 新增 `classifyProviderError(err)` 区分 `rate_limit` / `timeout` / `empty_response` / `format_error` / `business_error`。
   - 新增 `runWithProviderBudget(provider, fn, options)`，为同一 provider 维护共享并发槽位上限（默认 4），对 `rate_limit`/`timeout`/`empty_response` 按指数退避重试，对 `business_error` 零重试立即抛出。
4. **`index.js` 模块锁与预算接入**：
   - 将 `points.approveAll`、`contracts.approveAll`、`artifact.approveBatch`、`artifact.stamp` 纳入顶层 `WRITES` 模块锁保护（`acquireLock(root, moduleLockKey(body.project))`）。
   - `collect()` 接入 `runWithProviderBudget()`；三处 `saveStates()` 调用补充 `expectedVersion` 乐观锁校验。

### 3.2 验证结果

- `cd /Users/Admin/Desktop/dsh插件/cts-agent && node scripts/test-b4-persistence.mjs`：**PASS**（覆盖原子写入、无残留 `.tmp`、`VERSION_CONFLICT`、损坏文件保护、`completed`/`paused`/`failed`/`partial_completed` 状态分流、变体级断点恢复、429 指数退避、`business_error` 零重试、共享并发峰值上限、真实 `index.js` 语法检查）。


## 四、阶段 4（B5）：交付格式重构与盲测样卷

### 4.1 核心改动

1. **`artifacts.js` 精简执行视图与追溯表拆分**：
   - 在 `EXPORT_TEMPLATES` 新增 `execution` 模板，剔除 `source_reference`、`feature_id` 等内部追溯字段，聚焦执行步骤、前置条件、预期结果、恢复步骤、测试方法与环境、评审结论/备注。
   - 在 `exportCases` 中新增独立 `追溯信息` 工作表（承载 `用例ID`、`测试点ID`、`功能点ID`、`场景ID`、`义务/判据ID`、`依据`、`来源引用`、`原文位置`、`内容摘要`、`变体ID`、`版本`），同时保持 `standard` 模板、`准备与恢复明细`、`评审基线` 与历史回流列完全兼容。
2. **`docs/b5-blind-test-kit.md` 盲测样卷模板**：
   - 建立 30 条抽样规则与 5 项可执行性评分维度，诚实标注真实台架人工盲测待外部测试执行工程师开展。

### 4.2 验证结果

- `cd /Users/Admin/Desktop/dsh插件/cts-agent && node scripts/test-b5-delivery.mjs`：**PASS**（30 条复杂合成用例导出到 `execution` 与 `standard` 视图，`parseXlsx` 回读验证 `测试用例`、`准备与恢复明细`（60 行）、`追溯信息`（30 行）与 `exportDelivery` 产出的 `.xlsx` / `.html` / `.json` / `.md` 四格式用例 ID 集合 100% 一致）。


## 五、阶段 5（B6）：工程化拆分与写入锁所有权治理

### 5.1 核心改动

1. **`lock.js` 锁所有权令牌与防误删**：
   - `acquire()` 为每次获锁生成唯一 `ownerId`（`crypto.randomUUID()`），写入锁文件并挂载于 `release.ownerId`。
   - `release()` 在删除锁文件前校验当前锁文件内的 `ownerId` 是否仍与自身一致，避免超时被抢占后误删新持有者的锁。
   - 新增 `verifyLockOwner(dataRoot, projectId, ownerId)`，在锁已丢失或被他人接管时抛出 `code = 'LOCK_LOST'`。
2. **从 `index.js` 抽取独立模块**：
   - 新增 `protocol-context.js`（`loadProtocolContext`），封装项目协议能力判断、DBC 存在性与解析异常处理。
   - 新增 `artifact-commit.js`（`commitWithLockGuard`），在批次落盘提交前强制复核 `verifyLockOwner`，阻断锁丢失后的滞后覆盖写入。
   - `index.js` 对应位置已切换调用上述两个独立模块，保持原有 API 与 SSE 行为不变。

### 5.2 验证结果

- `cd /Users/Admin/Desktop/dsh插件/cts-agent && node scripts/test-b6-lock-refactor.mjs`：**PASS**（覆盖 `ownerId` 防误删、`LOCK_LOST` 提交拦截、`protocol-context.js` 独立加载、`node --check` 语法校验）。


## 六、阶段 6：全量回归验收、真实数据完整性与诚实边界

### 6.1 全量回归测试结果（21/21 PASS + 1 外部阻塞）

| 序号 | 测试脚本 | 实测结果 | 覆盖核心内容 |
|---:|---|---|---|
| 1 | `scripts/test-a4-a6-remediation.mjs` | **PASS** | A1～A6 遗留修复、表格独立抽取、试跑隔离、Excel 准备/恢复明细 |
| 2 | `scripts/test-b1-quality-gate.mjs` | **PASS** | 统一质量门禁、T02/T04/T06/T07/T08 全链路与集成验证 |
| 3 | `scripts/test-b2-obligations.mjs` | **PASS** | B2 原子义务、T14/T15/T16 与端到端流水线 |
| 4 | `scripts/test-b2.5-gates.mjs` | **PASS** | B2.5 冻结对偶、7 组反例、时间/否定/不完整保留、10/10 变异阻断 |
| 5 | `scripts/test-b3-alignment.mjs` | **PASS** | B3 启用来源筛选、双向协议角色区分、跨批次三源对齐、图证失效 |
| 6 | `scripts/test-b4-persistence.mjs` | **PASS** | B4 原子写、版本冲突、损坏保护、状态分流、变体断点、429 退避、并发池 |
| 7 | `scripts/test-b5-delivery.mjs` | **PASS** | B5 精简执行视图、追溯拆分、30 条样卷导出回读、4 格式 ID 一致 |
| 8 | `scripts/test-b6-lock-refactor.mjs` | **PASS** | B6 `ownerId` 防误删、`LOCK_LOST` 拦截、`protocol-context.js` 独立模块 |
| 9 | `scripts/test-g207-quality.mjs` | **PASS** | 质量门禁基线 |
| 10 | `scripts/test-contracts-fields.mjs` | **PASS** | 合同必填字段与错误定位 |
| 11 | `scripts/test-batch-contract.mjs` | **PASS** | 合同批量确认、原子批处理与退回持久化 |
| 12 | `scripts/test-case-quality-g0.mjs` | **PASS** | 37/37 用例结构与质量门禁基线 |
| 13 | `scripts/test-case-obligations.mjs` | **PASS** | 原文义务与判据引用校验 |
| 14 | `scripts/test-ecsm-workflow.mjs` | **PASS** | ECSM 双模块流程、状态迁移与自动补图（含修复 `case-visuals.js` 空数组 `.every()` 边界） |
| 15 | `scripts/test-export-gate.mjs` | **PASS** | 导出门禁 |
| 16 | `scripts/test-hard-gates.mjs` | **PASS** | 硬拦截规则 |
| 17 | `scripts/test-delivery-export.mjs` | **PASS** | 交付包导出 |
| 18 | `scripts/test-review-gate.mjs` | **PASS** | 21/21 审查回执门禁 |
| 19 | `scripts/test-ui-binding.mjs` | **PASS** | UI 设计绑定 |
| 20 | `scripts/test-job-runner.mjs` | **PASS** | 后台作业队列与恢复 |
| 21 | `scripts/test-scope-unification.mjs` | **PASS** | 14/14 场景覆盖统一（含修复 `test-design.js` `blockingCount` 去重） |
| — | `scripts/test-preview-workflow.mjs` | **外部阻塞** | 依赖本地 `V5-深浅.pix` 或桌面 Pixso MCP（`exit 1`），不计入 PASS |

### 6.2 G207 真实项目只读完整性复核

执行命令：`node scripts/audit-b2-obligations.mjs --data-root /Users/Admin/Documents/CTS-testagent --project P-9138bb306b --modules M-main,M-d27fba,M-0373cb`

- `integrity.before`：`fileCount: 370`, `sha256: 9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`
- `integrity.after`：`fileCount: 370`, `sha256: 9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`
- `integrity.match`: **`true`**（真实数据零修改）。

### 6.3 诚实边界与未完成外部项

1. **真实大模型重跑**：本轮严格遵守约束未调用真实 LLM，真实文本生成效果仍待授权后使用真实模型重跑验证；
2. **T06 双人独立人工裁决**：已提供自动化分类与待复核清单，人工工程师双盲裁决待开展；
3. **B5 实车/台架盲测**：已交付 `docs/b5-blind-test-kit.md` 样卷与 30 条合成样卷导出验证，真实执行工程师盲测评分待开展；
4. **`test-preview-workflow.mjs`**：受本地 Pixso 文件与桌面 MCP 外部依赖阻塞。

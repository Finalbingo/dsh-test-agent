# CTS-Agent B2.5～B6 遗留缺陷与生产链路集成整改报告

> [!NOTE]
> 本报告中所有已完成项均按要求标注为 **「研发自测通过、待独立复验」**。真实 G207 数据目录 `/Users/Admin/Documents/CTS-testagent/` 全程保持只读零修改。

---

## 一、P0-01 ～ P0-06 与 P1-8.1 ～ 8.3 根因、改动及前后对照

| 编号 | 缺陷标题 | 根因分析 | 修改文件与关键位置 | 修改前反例结果 | 修改后自测结果 | 状态 |
|---|---|---|---|---|---|---|
| **P0-01** | 数值语义顺序反转仍能通过正式冻结 | `targetsSemanticallyEquivalent` 曾用数字集合 `.find()` 匹配并删数比文本，丢失出现位置、顺序、量纲与时钟时间点边界 | `numeric-audit.js`（`extractTimeLiterals`、`extractNumericTokens`、`buildOrderSkeleton`、`targetsSemanticallyEquivalent`、`auditCaseNumerics`）；`test-design.js`（`assertionSatisfiesObligation`） | `从1变为2` vs `从2变为1` 放行并完成 `package.freeze` | 7 组成对检验 + 真实 API 全部拦截，无法审批/导出 `approved_execution`/冻结；`从1变为2` 正例冻结与 `exportBundle` 全通 | 研发自测通过、待独立复验 |
| **P0-02** | 变异测试计分逻辑虚高 | 原基线缺有效 `reviews` 回执，空变异 `mutate: () => {}` 也会被计为检出 | `scripts/test-b2.5-gates.mjs`（L169–216）；新建 `scripts/test-mutation-benchmark.mjs` | 空变异也被计入 `11/11` | 补齐有效审批回执与空变异对照，12 类单因素错误变异 **12/12 精准命中目标规则**（漏放 0、误拦 0、等价变换 2/2 100%、空变异 1/1 100%） | 研发自测通过、待独立复验 |
| **P0-03** | B3 三源对齐未接入生产主链路 | `alignObligationsWithSources` 与 `auditFigureRefs` 仅在单测调用，生产 `index.js` 未接入且 `source-alignment.js` 未扫描 `expected_items[].signal` | `index.js`（`caseGaps` L2274、`hintsFor` L4068、`cases.decorate` L9312）；`source-alignment.js`（L41–66、L77–78） | 旧版/错位图证未走统一 `auditFigureRefs`；`cases.decorate` 缺跨批次信号补入 | 真实 API 验证 `cases.decorate` 补入精确信号 `Sig_Status`、纯 UI 保持 `signals: []`，错位 `step_id` 图证被 `gaps` 拦截 | 研发自测通过、待独立复验 |
| **P0-04** | 协议来源污染与人工拒绝失效 | `buildSignalIndex` 对显式空数组回退全扫且允许跨目录 basename 匹配；`suggest` 重建未拦截同版本 `rejected_candidates` | `bindings.js`（`buildSignalIndex` L35–185、`suggest` L374–615、`reject` L603）；`index.js`（`enabledProtocolSources` 与 10 处调用） | `disabled/main.dbc` 同名文件污染索引；人工拒绝后重跑 `suggest` 复绑 `bound` | `enabled/main.dbc` 与 `disabled/main.dbc` 严格隔离；`enabledSources: []` 返回空索引；同版本拒绝多次重跑幂等 `rejected`；版本变化后标记 `version_changed/needs_review` | 研发自测通过、待独立复验 |
| **P0-05** | 变体断点续跑未接入生产入口 | `index.js` L4508 仍调 `pendingPoints` 且 L3943 按 `point_id` 判定 `done` | `case-runs.js`（`pendingVariants`、`finishRun`）；`index.js`（L3945–3956、L4508–4516） | 仅完成 `primary` 时 `finishRun.status = completed` 且 `pendingPoints = []` | 真实生成 API + Mock LLM 验证缺少 `fallback` 时 `status !== completed` 且 `pending_variants` 报告缺失变体，续跑补齐后变为 `completed` 且不覆盖已有变体 | 研发自测通过、待独立复验 |
| **P0-06** | 锁过期后旧写入覆盖新版数据 | 锁所有权校验与写盘之间存在非原子时间窗口，且缺少磁盘版本号校验 | `lock.js`（`acquire` 心跳续期与 `staleMs`）；`artifacts.js`（`save` 短临界区 `.publish.lock` + `lockCheck` + 磁盘 `version` 冲突校验）；`artifact-commit.js`（`commitWithLockGuard`）；`index.js`（`persist`） | 校验后暂停、B 接管写盘、A 恢复写入后覆盖了 B 的新版 | 7 种并发故障注入（同版本双写 `VERSION_CONFLICT`、锁过期接管、暂停恢复被 `LOCK_LOST` 拦下且磁盘保留 B 新版、心跳续期、死进程接管、跨模块并发）全部通过 | 研发自测通过、待独立复验 |
| **P1-8.1** | 边界输入任意文字放行越界值 | `boundary_input` 仅检查 `boundary_basis` 非空与上游存在数字 | `numeric-audit.js`（`verifyBoundaryInput` L115–155、L301） | `0%～100%` 下输入 `9999%` + 任意文字被放行 | 强制同量纲边界与步长/偏移复算，`9999%` 报 `NUMBER_UNSUPPORTED`，合法步长 `101%` 放行 | 研发自测通过、待独立复验 |
| **P1-8.2** | 人工等价裁决缺版本校验 | `targetsSemanticallyEquivalent` 曾放行缺少 `evidence_version` 的等价裁决 | `numeric-audit.js`（L372–385）；`test-design.js`（L156–162） | 无 `evidence_version` 的裁决直接放行 | 强制绑定义务 ID、双端目标、非空 `evidence_version`、裁决人及依据（及可选 `content_digest`），缺失或变更立即拦截 | 研发自测通过、待独立复验 |
| **P1-8.3** | `execution` 模板未接入配置校验 | `index.js` `project.update` 白名单遗漏 `execution` | `index.js`（L6407–6409 改为 `[...Object.keys(EXPORT_TEMPLATES), 'custom']`） | 配置 `export_template: 'execution'` 抛校验错误 | 真实 API `project.update` 保存 `execution` 成功并可正常导出、回读 | 研发自测通过、待独立复验 |

---

## 二、变异基准测试实测统计（`scripts/test-mutation-benchmark.mjs`）

| 指标 | 实测值 |
|---|---|
| 有效错误变异总数 | 12 |
| 实际精准检出数 | **12** |
| 漏放数 | **0** |
| 正例基线误拦数 | **0** |
| 合法等价变换通过率 | **2/2 (100%)**（`1.5s <-> 1500ms`、空白标点规整） |
| 空变异对照组通过率 | **1/1 (100%)** |

各变异条目首次阻断入口与命中规则：
- `M01.数值篡改` → `evaluateCaseQuality` (`ASSERTION_TARGET_CONFLICT,NUMBER_UNSUPPORTED`)
- `M02.顺序反转(1->2变2->1)` → `evaluateCaseQuality` (`ASSERTION_TARGET_CONFLICT,NUMBER_UNSUPPORTED`)
- `M03.单位错换(1.5s->1.5ms)` → `evaluateCaseQuality` (`ASSERTION_TARGET_CONFLICT,NUMBER_UNSUPPORTED`)
- `M04.时序/起点篡改` → `evaluateCaseQuality` (`NUMBER_UNSUPPORTED`)
- `M05.方向/比较符篡改` → `evaluateCaseQuality` (`ASSERTION_TARGET_CONFLICT,NUMBER_UNSUPPORTED`)
- `M06.肯定否定极性翻转` → `evaluateCaseQuality` (`ASSERTION_TARGET_CONFLICT,NUMBER_UNSUPPORTED`)
- `M07.观察对象错位` → `evaluateCaseQuality` (`OBSERVATION_OBJECT_MISMATCH,ASSERTION_REF_MISMATCH`)
- `M08.判据遗漏` → `outlineCoverage` (`coverage:partial`)
- `M09.错误判据引用` → `outlineCoverage` (`coverage:partial`)
- `M10.状态迁移不适用判定` → `evaluateTransitionApplicability` (`transition:not_applicable`)
- `M11.协议身份未定义` → `evaluateCaseQuality` (`DBC_SIGNAL_MISSING`)
- `M12.审批依赖摘要过期` → `approvalGate` (`approvalEligible:false`)

---

## 三、全量回归与新增测试结果（23/23 PASS + 1 外部阻塞）

1. **全部通过（23/23）**：
   - 本轮新增：`scripts/test-prod-integration-p0.mjs`（PASS）、`scripts/test-mutation-benchmark.mjs`（PASS）
   - 既有 21 组：`test-a4-a6-remediation.mjs`、`test-b1-quality-gate.mjs`、`test-b2-obligations.mjs`、`test-b2.5-gates.mjs`、`test-b3-alignment.mjs`、`test-b4-persistence.mjs`、`test-b5-delivery.mjs`、`test-b6-lock-refactor.mjs`、`test-g207-quality.mjs`、`test-contracts-fields.mjs`、`test-batch-contract.mjs`、`test-case-quality-g0.mjs`、`test-case-obligations.mjs`、`test-ecsm-workflow.mjs`、`test-export-gate.mjs`、`test-hard-gates.mjs`、`test-delivery-export.mjs`、`test-review-gate.mjs`、`test-ui-binding.mjs`、`test-job-runner.mjs`、`test-scope-unification.mjs`（全部 PASS）。
2. **外部依赖阻塞（未计入 PASS）**：
   - `scripts/test-preview-workflow.mjs`：依赖本地 `V5-深浅.pix` 或桌面 Pixso MCP。

---

## 四、G207 真实目录只读复检与数据完整性

执行命令：`node scripts/audit-b2-obligations.mjs --data-root /Users/Admin/Documents/CTS-testagent --project P-9138bb306b --modules M-main,M-d27fba,M-0373cb`

- `integrity.before`：`fileCount: 370`, `sha256: 9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`
- `integrity.after`：`fileCount: 370`, `sha256: 9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`
- `integrity.match`：**`true`**

---

## 五、额外自审与遗留边界

1. **额外自审新样本**：在 `test-prod-integration-p0.mjs` 中额外构造中文百分比区间翻转（`从20%调至80%` vs `从80%调至20%`），已验证成功拦截。
2. **已知边界与待独立复验事项**：
   - 真实大模型（非 Mock LLM）端到端生成尚未在本轮授权执行；
   - `scripts/test-preview-workflow.mjs`、T06 双人人工裁决及 B5 实车台架盲测属外部人工/环境依赖，待独立复验。

# CTS-Agent 生产交付一致性整改 R1 报告

> [!NOTE]
> 本报告中所有已完成项均标注为 **「研发自测通过、待独立复验」**，不自行宣称独立验收通过。真实 G207 数据目录 `/Users/Admin/Documents/CTS-testagent/` 全程保持只读零修改。

---

## 一、R01 ～ R06 原始反例复现、根因与修复对照

| 编号 | 原始反例现象 | 实际根因与位置 | 修改方案 | 整改前后实测对照 | 状态 |
|---|---|---|---|---|---|
| **R01** | 正式单表 `export_mode: 'approved_execution'` `count=0`，交付包 `exportBundle` `count=1`，误传 `mode` 静默降级 `candidate` | `index.js` `artifacts.export`（L9491–9495）在 `approvalAudit` 之前**原地修改 `item.feature_id`** 导致 `caseContentDigest` 失效；`exportBundle` 未做该原地修改；两入口未校未知模式 | 抽取 `resolveExportMode(body)`（拒绝 `mode` 混用与未知 `export_mode`）；统一 `artifacts.export` 与 `artifacts.exportBundle` 先只读 `approvalAudit` 再对克隆行补填 `feature_id` 与结构化权威文本 | 改前：单表 0 / 交付包 1；改后：正例单表 1、交付包 1、冻结后复导 1，四格式 `.xlsx/.json/.html/.md` `case_id` 与内容完全一致；错误参数直接报错 | 研发自测通过、待独立复验 |
| **R02** | 结构化 `expected_items` 目标为 `开启`，人为将 `expected` 改为 `S02-1. 主开关：关闭`，仍通过审批/导出/冻结且 Excel 写出 `关闭` | `lint()` 与导出层缺少结构化字段与展示文本的一致性校验及确定性权威渲染 | `case-structure.js` 新增 `auditStructuredDisplayDrift`、`renderAuthoritativeExpected/Steps/Restore`（复用 `targetsSemanticallyEquivalent`，无业务反义词表）；`artifacts.js` `lint()` 报 `DISPLAY_DRIFT_EXPECTED`/`STEPS`/`RESTORE`，`exportCases` 与 `index.js` 导出克隆行使用权威渲染 | 改前：冲突放行并写出 `关闭`；改后：开启/关闭、数字单位、方向、多判据缺失、步骤错位、恢复漂移全部硬拦截，历史非结构化与标点差异安全兼容 | 研发自测通过、待独立复验 |
| **R03** | 来源义务要求 `开启`，将用例 `target` 改为 `关闭` 并删除 `assertion_ref`，`lint()` 放行且正式单表导出 1 条 | `artifacts.js` L760 `if (!entry.assertion_ref) continue;` 无条件跳过缺失引用的判据 | 当来源测试点存在 `expected_items` 清单时，非辅助判据（`!entry.auxiliary && entry.role !== 'auxiliary'`）缺 `assertion_ref` 报 `ASSERTION_REF_MISSING`；跨点/无效引用报 `ASSERTION_REF_MISMATCH` | 改前：删 `assertion_ref` 绕过目标一致性校验；改后：立即拦截并阻断审批/导出/冻结，合法 `auxiliary: true` 观察项仍允许 | 研发自测通过、待独立复验 |
| **R04** | A 在 `rename` 前暂停 `5200ms`，旧 `.publish.lock` 超时被删、B 写入 `v1`，A 恢复后 `rename` 覆盖 B | `artifacts.js` `save()` 无条件清理超过 5000ms 的 `.publish.lock`，且版本校验与 `rename` 之间无不可覆盖提交锁 | `.publish.lock` 携带 `pid/ownerId` 与心跳续期，仅死进程（`ESRCH`）或 >60s 无心跳可接管；`rename` 前原子抢占 `.${kind}.v${nextVersion}.commit`（`flag: 'wx'`）+ `lockCheck` 二次校验 | 改前：B 丢失、磁盘留 A；改后：A 恢复被 `LOCK_LOST`/`VERSION_CONFLICT` 拦截，磁盘保持 B 的 `v1`，同版本三方并发仅 1 方成功 | 研发自测通过、待独立复验 |
| **R05** | `0%～100%` 范围输入 `9999% + 上限+9899%` 或 `步长9899秒` 错误放行 | `numeric-audit.js` `verifyBoundaryInput` 信任了模型自填的 `boundary_step` / `boundary_basis` 偏移量 | 严禁信任模型自填步长；若 `boundary_basis` 含冲突物理单位直接拒写；仅信任来源显式声明步长或默认最小精度相邻步进（`1`/`0.1`/`0.01`）；远端异常须用 `robustness_input` + `robustness_source_ref` | 改前：`9999%` 放行；改后：`9999% + 上限+9899%`、`步长9899秒`、`105% + 5秒`、`-50V` 全部拦截，`-5.1V` 与 `101%` 合法相邻边界放行 | 研发自测通过、待独立复验 |
| **R06** | 人工等价裁决未接入全部生产调用链与评审入口 | `case-quality.js` 未透传 `equivalenceDecisions`；`index.js` 缺少裁决持久化入口且 `outlineCoverage` 未传裁决集 | `quality-gate.js` 持久化 `equivalence_decisions` 并新增 `recordEquivalenceDecision`（拒模型代签、强制全字段）；`case-quality.js`、`artifacts.js`、`index.js`（含 `review.equivalence` API 与 `outlineCoverage`）全链路透传 | 改前：无生产闭环；改后：模型代签被拒，人工录入有效裁决后打通 `lint`/审批/覆盖/导出/冻结，来源版本升至 `v2` 后自动失效 | 研发自测通过、待独立复验 |

---

## 二、测试可信度整改与新增自主扩展反例

1. **`scripts/test-prod-integration-p0.mjs` 可信度修复**：
   - 将全部 `mode: 'approved_execution'` 改为 `export_mode: 'approved_execution'`，并显式断言返回的 `state.export_mode === 'approved_execution'`；
   - 彻底删除 `if (badCases.length > 0)` 条件跳过，拆分为「生成阶段拦截」+「独立隔离工程直接注入存量错误用例，强制验证单条审批、批量审批、单表 `approved_execution`、交付包 `approved_execution`、`package.freeze` 必拦」；
   - 正例验证 `artifacts.export` 与 `artifacts.exportBundle` 均为 `count === 1` 且冻结前后一致，并实际解析 `.xlsx`、`.json`、`.html`、`.md`。
2. **`scripts/test-r1-consistency.mjs` 覆盖 8 个自主扩展反例**：
   - ① 重复调用 `export` 与 `exportBundle` 结果幂等无原地污染；
   - ② 误传 `mode` 与未知 `export_mode` 拒绝降级 `candidate`；
   - ③ 结构化 `step_items` 与 `steps` 顺序错位拦截（`DISPLAY_DRIFT_STEPS`）；
   - ④ 结构化 `restore_items` 与 `restore_steps` 冲突拦截（`DISPLAY_DRIFT_RESTORE`）；
   - ⑤ 修改用例内容后旧批准自动标为 `stale`；
   - ⑥ 历史非结构化用例（无 `expected_items`/`step_items`）安全兼容；
   - ⑦ 跨测试点借用 `assertion_ref` 拦截（`ASSERTION_REF_MISMATCH`）；
   - ⑧ 来源证据版本从 `v1` 升至 `v2` 后既有人工等价裁决自动失效。

---

## 三、全量回归与 G207 只读审计结果

- **自动化回归测试**：**24/24 全部 PASS**（既有 23 组回归脚本 + 本轮新增 `scripts/test-r1-consistency.mjs`，全部运行于整改后最终代码）。
- **外部依赖阻塞（未计入 PASS）**：`scripts/test-preview-workflow.mjs` 仍受外部 `.pix` 文件与桌面 Pixso MCP 依赖阻塞；真实大模型重跑、T06 双人裁决、B5 台架盲测待外部开展。
- **G207 只读审计**（`node scripts/audit-b2-obligations.mjs --data-root /Users/Admin/Documents/CTS-testagent --project P-9138bb306b --modules M-main,M-d27fba,M-0373cb`）：
  - `totalCases`: **893**（基线 893）
  - `structuralPassCases`: **739**（基线 739）
  - `strictGateCases`: **729**（基线 729）
  - `executableListCases`: **0**（基线 0）
  - `integrity.fileCount`: **370**，`sha256`: `9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`，`integrity.match`: **`true`**。

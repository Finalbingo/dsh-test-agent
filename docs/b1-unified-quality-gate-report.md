# CTS-Agent B1 统一质量门禁、审批体系与语义校验整改报告

> 生成时间：2026-12-14 ｜ 规则版本：`b1-2026-12-14` ｜ 工程范围：A1～A6 遗留收尾 + B1（Q02 / Q04 / Q06 / Q07 / Q08）

---

## 1. 执行摘要

本轮在不修改任何真实业务数据、不调用真实大模型、不引入业务硬编码的前提下，完成了 **A1～A6 遗留问题收尾** 与 **B1 统一质量门禁、审批体系与语义校验机制** 的完整代码落地与自动化验证：

- **Q02 统一质量计算入口**：新建纯函数模块 `case-quality.js`（`evaluateCaseQuality`），统一首次生成、批内回炉、`retry_defective`、单条审批、批量审批、人工分流签收、`approvalAudit`、`deliveryBlocker`、普通/结构筛选/`approved_execution` 导出、交付包与正式冻结的质量计算口径。
- **Q04 统一审批与签收**：新建 `scene-eligibility.js` 共享场景语义分类（`active_action` / `readonly_observation` / `external_event` / `static_or_scope`）；修复 `artifact.approve(human_signoff)` 与 `review.humanSignoff` 在未过终审门禁前提前落盘 `recordReviews` 的漏洞；修复 `classifyApprovalBuckets` 对已批准但失效条目的盲目放行；新增严格区分的 `export_mode: 'approved_execution'` 导出模式并保持 `strict_gate` 兼容。
- **Q06 地点语义治理**：在 `case-structure.js` 新增三档判定 `evaluateStepLocation`（`clear` / `STEP_PLACE_AMBIGUOUS` / `STEP_NO_PLACE`），覆盖显式字段、外部事件、同页安全上下文继承与页面跳转/跨设备/悬空指代隔离；导出 131 条原仅地点错误用例的人工复核清单 `docs/b1-location-review-checklist.md`。
- **Q07 消除数值自证**：新建 `numeric-audit.js`（`auditCaseNumerics`），彻底删除 `artifacts.js` `lint()` 中把用例自身 `frames` / `delay_s` 塞入 `sourceNumbers` 的自证逻辑；支持正负号、小数、单位量纲换算、比较符、帧数与时长隔离及区间连字符规整。
- **Q08 统一审查阶段与长证据**：明确 `facts` / `contracts` / `points` / `outline`（允许 `COVERAGE_GAP`） / `cases`（禁止 `COVERAGE_GAP`）分阶段职责与 `通过 | 待修改 | 待证据` 三档枚举；修复 `contextFor` 截断前 8 条 / 1200 字导致的引文误判（直接引用优先 + 锚点窗口 + 完整版本原文回读校验），并将 `stage` 与 `qualityRuleVersion` 纳入 `reviewConfigKey`。
- **自动化验证与完整性**：14/14 可运行自动化测试全部 PASS（含新增 `scripts/test-b1-quality-gate.mjs` 全链路 Mock HTTP/LLM/DBC/Excel/冻结集成测试）；G207 真实项目目录（370 文件）验证前后 SHA-256 100% 一致（`match: true`）。

---

## 2. 本轮范围与未实施范围

- **已实施**：A1～A6 遗留（4.1 变体级回炉隔离、4.2 试跑隔离补充边界、4.3 `deriveExecutionMeta` 非空 `signals[]` 边界）、B1 核心（Q02、Q04、Q06、Q07、Q08）、专项测试与通用只读审计脚本、整改报告与人工复核清单。
- **明确未实施（留待后续工作包）**：
  - **B2**：全量需求义务模型、合同逐项 `expected_items` 建模、950 个历史测试点重构、大纲覆盖分母重构。
  - **B3**：完整自动三源对齐、DUT 节点方向自动推导、DBC 原始值/物理值全量转换、UI 图证适用性体系重构。
  - **B4 / B5 / B6**：全量事务化存储与 SSE 断点恢复、大规模交付界面重构、台架盲测、`index.js` 全量拆分。
  - **外部受限项**：真实大模型重新生成、真实台架执行、T06 双人独立人工复核（清单已导出，人工裁决字段保持“待评审”）、`scripts/test-preview-workflow.mjs`（依赖外部 `.pix` 或桌面 Pixso MCP）。

---

## 3. A1～A6 遗留问题复核结果

| 遗留项 | 复现与根因 | 本轮修复方案 | 验证结果 |
|---|---|---|---|
| **4.1 回炉变体级隔离** | `artifacts.js` `mergeCasesDetailed` 部分 `dropped.push` 未带 `variant_id`/`variant_key`；`index.js` `returned`/`recovered` 按 `point_id` 判断，导致同点一变体成功即吞掉另一失败变体、多批次临时序号可能冲突、回炉可能混入未请求变体。 | `mergeCasesDetailed` 统一使用 `pushDrop` 携带 `variant_id`/`variant_key`/`candidate_id`；`evaluateBatchCandidates` 分配跨批次唯一 `candidate_id`（`${tagPrefix}-B${batch}-${idx}`）；`returned`、`recovered` 改为按 `caseVariant` 精准匹配，回炉结果过滤仅保留本次请求重做的变体。 | 已验证完成（7 场景 A～G 全通过） |
| **4.2 试跑隔离补充边界** | 旧逻辑仅在存在未批准点时触发 `isPilotRun`，若全选已批准点却传 `auto_approve_selected: true` 或仅部分边界未覆盖，存在口径风险。 | `isPilotRun` 统一为 `body.pilot === true \|\| body.auto_approve_selected === true`，强制写入 `pilot-cases`，零改写 `points.json`、`cases.json` 与正式审批回执。 | 已验证完成（8 场景均保持 `points.json`/`cases.json` SHA-256 不变） |
| **4.3 A6 执行方式推导** | 历史 893 条 `signals[]` 均为空，缺少非空 `signals[]` 下的防误标覆盖。 | 加固 `deriveExecutionMeta`：信号存在歧义标记或全部判据空/延期时归类为 `执行方式待确认`；纯界面操作带绑定信号不误标主动注入；补充 8 类非空 `signals[]` 合成测试。 | 已验证完成 |

---

## 4. B1 修改前实际问题及复现

1. **多入口质量口径分裂（Q02）**：生成阶段 `hardDbcStatuses` 不含 `ambiguous_message`，而 `retry_defective` 包含；`artifact.approve` / `artifact.approveBatch` 只查单条 `lint([target])`，无法发现集合内 `DUPLICATE_CASE_ID` 且不拦截 DBC 硬缺陷；`deliveryBlocker` 仅调用 `lint` 未将 DBC 阻断纳入最终冻结门禁。
2. **审批资格矛盾与提前持久化（Q04）**：`classifyApprovalBuckets('contracts')` 无条件要求 `condition + trigger + expected`，与只读观察/无前置条件场景冲突；`artifact.approve(human_signoff)` 与 `review.humanSignoff` 先调用 `recordReviews` 落盘 `"通过"` 回执再调 `approvalGate`，导致阻断失败后留下脏通过回执；`classifyApprovalBuckets` 对已标 `approved` 但内容或依赖失效的条目未重新核验。
3. **步骤地点词典机械误杀（Q06）**：G207 历史产物中 197 项 `STEP_NO_PLACE`、131 条用例仅因地点拦截，其中包含如 `C-0002`（`在指令源下发…`）、`C-0030`（`对系统执行重新上电…`）等外部事件及 `C-0078`/`C-0090` 等同页安全继承上下文步骤。
4. **数值自证与解析粗糙（Q07）**：`artifacts.js:740-747` 将用例自填的 `entry.frames`、`entry.delay_s` 直接写入 `sourceNumbers`，导致模型编造时限或帧数可自证通过；简单正则无法区分 `-5` 与 `5`、`1.5` 与 `15`、`500ms` 与 `500s`、`<` 与 `<=`、帧数与时长及起点冲突。
5. **审查长证据误伤（Q08）**：`contextFor` 仅截取前 8 条证据且每条截前 1200 字，`reviewOnePage` 又只核对截断后的 `sources`，导致第 9 条或第 1200 字之后的合法引文被误打为 `EVIDENCE_REQUIRED`；`reviewPrompt` 缺少 `待证据` 枚举；`reviewConfigKey` 未显式纳入 `stage` 与 `qualityRuleVersion`。

---

## 5. 统一质量门禁架构

以只读纯函数 **`evaluateCaseQuality(cases, context)`**（位于 `case-quality.js`）作为单一事实来源（Single Source of Truth）：

- **输入**：待检用例/候选集合 `cases`、全集合 `allCases`（用于跨子集重复 ID 检查）、`points` / `pointById`、`factIds`、一次性解析的 `dbc` 与 `protocolRequired`/`dbcError`、`reviews`、`casesDoc`。
- **计算层**：统一串联 `lint()`（内部已接入 `validateAnchors` + `evaluateStepLocation` + `auditCaseNumerics`）→ 跨集合 `DUPLICATE_CASE_ID` → `auditCases()`（按 `DBC_STATUS_POLICY` 统一映射与 `deferred` 降级）→ `approvalGate()` → 系统级缺陷（`PROTOCOL_SOURCE_UNAVAILABLE`、`UNATTRIBUTED_DEFECT`）。
- **处置层**：严格区分质量计算结论与各入口处置动作（生成保留草稿 / 批内按变体自动回炉 1 次 / 审批阻断 / 候选与结构筛选导出 / `approved_execution` 仅放行有效批准 / 冻结阻断）。

---

## 6. 新旧质量判定流程对比（Mermaid）

```mermaid
flowchart LR
    subgraph Old["B1 改造前（多入口分散判定）"]
        O1["生成/回炉: lint + DBC(缺ambiguous)"] --> O5["各入口口径不一致"]
        O2["单/批审批: lint([target]) 无DBC/无全集去重"] --> O5
        O3["人工签收: 先写recordReviews再查gate"] --> O5
        O4["冻结/导出: lint + 仅strict_gate"] --> O5
    end

    subgraph New["B1 改造后（统一质量计算 + 分层处置）"]
        N1["allCases / points / facts / DBC / reviews"] --> N2["evaluateCaseQuality(cases, ctx)"]
        N2 --> N3["统一缺陷对象 + disposition + 分层 stats"]
        N3 --> N4["生成/回炉: 按变体隔离回炉最多1次"]
        N3 --> N5["审批/签收: 内存模拟全过后再持久化回执"]
        N3 --> N6["导出: 候选 / strict_gate / approved_execution"]
        N3 --> N7["冻结: 零error + 零systemDefects + 全量validApproved"]
    end
```

---

## 7. 缺陷对象结构与处置规则

每条缺陷统一输出字段：
```json
{
  "code": "DBC_MESSAGE_AMBIGUOUS",
  "case_id": "C-0008",
  "candidate_id": "TMP-B1-2",
  "point_id": "T-0006",
  "variant_id": "primary",
  "assertion_ref": "A-01",
  "field": "step",
  "at": "cases[1].step",
  "severity": "error",
  "disposition": "clarify_protocol",
  "source_refs": ["E-0007", "F-0003"],
  "message": "信号 SIG_AMB 出现在多个报文，须写明报文与方向"
}
```
处置枚举（`disposition`）：
- `repair`：可自动回炉修复（最多 1 次，且不覆盖已有有效用例）
- `clarify_requirement`：待需求确认（如 `ALL_ASSERTIONS_DEFERRED`、来源无数值支撑）
- `clarify_protocol`：待协议确认（`ambiguous_message`、`name_format_differs`、`message_only`、`value_undefined` 及 `deferred` 字段内的协议发现）
- `clarify_design`：待设计确认
- `human_review`：需要人工语义/地点复核（如 `STEP_PLACE_AMBIGUOUS`）
- `warn`：告警提示
- `system_block`：系统级阻断（`PROTOCOL_SOURCE_UNAVAILABLE`、`UNATTRIBUTED_DEFECT`）

---

## 8. 各 API 入口统一情况（跨入口一致性矩阵）

| 缺陷类型 | 生成 | 回炉 | 单条审批 | 批量审批 | 人工签收 | 结构导出 | 正式执行导出 | 冻结 |
|---|---|---|---|---|---|---|---|---|
| `DBC_SIGNAL_MISSING` | 拦截进回炉 | 重校验 | 409 拦截 | 归入 blocked | 判红灯拦截 | strict_gate 自检提示 | 排除 | 阻断 |
| `DBC_MESSAGE_MISSING` | 拦截进回炉 | 重校验 | 409 拦截 | 归入 blocked | 判红灯拦截 | strict_gate 自检提示 | 排除 | 阻断 |
| `DBC_MESSAGE_AMBIGUOUS` | 拦截并提示移入 deferred | 重校验 | 409 拦截 | 归入 blocked | 判红灯拦截 | strict_gate 自检提示 | 排除 | 阻断 |
| `DBC_VALUE_OUT_OF_RANGE` | 拦截进回炉 | 重校验 | 409 拦截 | 归入 blocked | 判红灯拦截 | strict_gate 自检提示 | 排除 | 阻断 |
| 合法 `deferred_items` 协议缺口 | 降级 warning 保留 | 不触发回炉 | 按总体判据决定 | 同左 | 标黄灯 | 保留并列缺口 | 排除未全过项 | 查覆盖与缺口批准 |
| `DUPLICATE_CASE_ID` | 检出报错 | 重校验 | 传入 `allCases` 拦截 | 拦截 | 判红灯拦截 | strict_gate 过滤 | 排除 | 阻断 |
| `STEP_PLACE_AMBIGUOUS` | 保留待人工复核 | 不盲猜 | 409 拦截 | 归入 blocked | 禁止一键签收 | 仅导出带标识 | 排除 | 阻断 |
| 合法正向样本 | 通过 | 跳过 | 200 批准 | 批准 | 批准 | 保留 | 导出 | 允许进入覆盖检查 |

---

## 9. 审批与回执有效性机制

1. **场景语义资格统一（`scene-eligibility.js`）**：`editContract`、`classifyApprovalBuckets`、单条/批量审批共用 `evaluateContractEligibility` 与 `evaluatePointEligibility`，支持 `readonly_observation`（允许无 `trigger`）、无额外前置条件（允许 `condition` 为空）、`external_event`，严禁 `static_or_scope` 批准。
2. **回执先校验后落盘**：`artifact.approve`（`human_signoff: true`）与 `review.humanSignoff`（`kind === 'cases'`）先在内存中叠加拟签收回执执行 `evaluateCaseQuality`，**全部门禁通过后才调用 `recordReviews`**；失败条目绝不留存通过回执。
3. **失效重判**：`classifyApprovalBuckets` 对已标 `approved` 的合同、测试点、用例重新核对当前内容摘要、来源事实、结构与协议缺陷，失效则转红灯并注明原因。

---

## 10. 地点误报治理结果

通过 `case-structure.js` 中的 `evaluateStepLocation()` 对原 131 条仅因 `STEP_NO_PLACE` 拦截的 G207 历史用例做只读迁移分析（互斥分类，总计 131 条）：

| 新规则分类 | 数量 | 占比 | 说明 |
|---|---:|---:|---|
| 明确通过（外部事件 / 同页安全继承） | 29 | 22.1% | 如指令源下发、重新上电、休眠下电、同页连续观察等 |
| 仍然缺少必要地点（`STEP_NO_PLACE`） | 72 | 55.0% | 首步无上下文且非外部事件、未写操作位置（如“在车身控制处…”等需补齐载体） |
| 存在语义疑义需人工复核（`STEP_PLACE_AMBIGUOUS`） | 30 | 22.9% | 悬空指代、前步页面跳转未写新地点或孤立只读观察无界面载体 |
| 因其他新增问题阻断 | 0 | 0.0% | — |
| **合计（已导出清单）** | **131** | **100%** | 完整清单见 `docs/b1-location-review-checklist.md` |

> 注：T06 要求的两名独立测试工程师人工裁决尚未实施，本报告与清单中均保持“待评审”，未伪造真实误报率/漏报率。

---

## 11. 数值来源与自证治理结果

在 `numeric-audit.js` 中彻底移除了 `entry.frames`/`entry.delay_s` 对自身背书的逻辑，对 G207 三模块 893 条历史用例中含数值的 **216 项**判据进行只读审计：

| 分类 | 数量 | 说明 |
|---|---:|---|
| 来源直接支持（`supported`） | 196 | 数值与量纲、比较符在来源中有直接依据 |
| 合法同量纲换算（`converted_ok`） | 1 | 如 `s` 与 `ms` 等价换算 |
| 与来源明确冲突（`conflict`） | 6 | 如 `C-0011`（`06:29` vs 原文 `06:30`）、`C-0083`（示例 `09:05`）等 |
| 疑似模型自填自证（`self_authored`） | 0 | 历史 21 条 `delay_s` 在对应测试点原文中均有依据 |
| 来源不足以确定（`insufficient`） | 13 | 如原文写 `HFP版本满足v1.6`，用例扩展为 `不低于1.6`；或演示输入 `123→12` |

---

## 12. 审查阶段及长证据处理

- `skills/cts-review.md` 与 `agent-roles.js` 明确区分 `facts`、`contracts`、`points`、`outline`（允许 `COVERAGE_GAP`）与 `cases`（禁止 `COVERAGE_GAP`），统一回执结论枚举 `通过 | 待修改 | 待证据`。
- `index.js` `reviewInputs`：
  - `contextFor` 优先收集直接引用的 `evidence_ref`，上限扩展至 16 条，避免被间接事实引用挤出；
  - 对 >1600 字超长证据按条目/判据关键词定位锚点截取有界窗口（前后共 ~1600 字）；
  - `reviewOnePage` 校验 `finding.quote` 时回读 `evidenceById` 完整版本原文（支持空白规范化），彻底消除第 1200 字后/第 9 条后合法引文被误打为 `EVIDENCE_REQUIRED` 的缺陷；
  - `reviewConfigKey` 纳入 `stage` 与 `qualityRuleVersion`。

---

## 13. 逐文件修改明细及最新行号

| 文件 | 变更类型 | 核心函数/位置与说明 |
|---|---|---|
| `case-quality.js` | **新建** | `evaluateCaseQuality` (L91–308)、`DBC_STATUS_POLICY` (L25–61)、`HARD_DBC_STATUSES` (L17–22) |
| `numeric-audit.js` | **新建** | `stripNonBusinessNumbers` (L19–26)、`extractNumericTokens` (L75–96)、`auditCaseNumerics` (L133–296) |
| `scene-eligibility.js` | **新建** | `classifySceneType` (L19–39)、`evaluateContractEligibility` (L47–94)、`evaluatePointEligibility` (L99–139) |
| `case-structure.js` | 修改 | `evaluateStepLocation` (L221–295)、`validateAnchors` 接入三档定位 (L385–399) |
| `artifacts.js` | 修改 | `mergeCasesDetailed` 统一 `pushDrop` 携带变体身份 (L490–620)、`lint` 接入 `auditCaseNumerics` 移除自证 (L725–732)、`deriveExecutionMeta` 歧义/空步骤兜底 (L916–925)、`reviewPrompt` 枚举统一 (L1329–1330) |
| `contracts.js` | 修改 | `editContract` 保留 `type` 并接入 `evaluateContractEligibility` (L53–83) |
| `quality-gate.js` | 修改 | `reviewConfigKey` 加入 `stage`/`qualityRuleVersion` (L121–125)、`classifyApprovalBuckets` 接入场景资格与已批准失效重判 (L245–396) |
| `skills/cts-review.md` | 修改 | 增加审查阶段与职责边界（L5–11）、统一 `通过|待修改|待证据` 示例（L54–70） |
| `agent-roles.js` | 修改 | `REVIEW_STAGES` 增加 `facts` 并明确 `outline`/`cases` 边界（L1–7） |
| `index.js` | 修改 | `loadProtocolContext` & `approvalAudit` (L2343–2405)、`deliveryBlocker` (L2446–2452)、`isPilotRun` (L3805)、`retry_defective` (L3848–3863)、`evaluateBatchCandidates` & 变体回炉隔离 (L4170–4266)、`contextFor` & `reviewOnePage` 长证据窗口/完整回读 (L4490–4692)、`artifact.approve` & `review.humanSignoff` & `artifact.approveBatch` 统一接入与回执防脏写 (L5518–5807)、`artifacts.export` & `artifacts.exportBundle` 支持 `approved_execution` (L9328–9508) |
| `scripts/test-b1-quality-gate.mjs` | **新建** | A1–A6 遗留 + T02/T04/T06/T07/T08 + Mock HTTP/LLM/DBC/Excel 全链路集成测试 |
| `scripts/audit-b1-quality.mjs` | **新建** | 通用参数化只读质量对比与清单生成脚本 |

---

## 14. 自动化测试逐项结果

| 测试脚本 | 结果 | 说明 |
|---|---|---|
| `scripts/test-b1-quality-gate.mjs` | **PASS** | 新增：4.1(7场景)/4.2(8场景)/4.3(8场景)/T02/T04/T06(10类)/T07(14项)/T08 + 全链路集成 |
| `scripts/test-a4-a6-remediation.mjs` | **PASS** | A4–A6 专项回归与集成测试 |
| `scripts/test-ecsm-workflow.mjs` | **PASS** | ECSM 双模块、合同、评审、变体重试与交付包 |
| `scripts/test-g207-quality.mjs` | **PASS** | G207 质量回归与门禁断言 |
| `scripts/test-contracts-fields.mjs` | **PASS** | 合同必填字段与错误点名 |
| `scripts/test-batch-contract.mjs` | **PASS** | 合同批量确认、原子批处理与增量影响 |
| `scripts/test-case-quality-g0.mjs` | **PASS** (37/37) | 用例质量 G0 门禁 37 项断言 |
| `scripts/test-case-obligations.mjs` | **PASS** | 原文义务、判据引用、稳定 ID 与采集顺序 |
| `scripts/test-export-gate.mjs` | **PASS** | 导出门禁测试 |
| `scripts/test-hard-gates.mjs` | **PASS** | 硬门禁回归 |
| `scripts/test-delivery-export.mjs` | **PASS** | 交付包 Markdown/Excel 导出 |
| `scripts/test-review-gate.mjs` | **PASS** (21/21) | 审查回执门禁 21 项断言 |
| `scripts/test-ui-binding.mjs` | **PASS** | UI 绑定回归 |
| `scripts/test-job-runner.mjs` | **PASS** | 任务调度与恢复 |
| `scripts/test-preview-workflow.mjs` | **未通过（外部依赖阻塞）** | 需提供 `V5-深浅.pix` 或启动桌面 Pixso MCP |

---

## 15. G207 三模块真实只读对比

> 注：本次未对 G207 执行重新生成或人工批准，以下数据为**同一份历史产物（950 点、893 用例）**在 B1 前后规则下的纯内存只读对照。

| 指标 | 系统设置 (B1前→B1后) | 蓝牙电话 (B1前→B1后) | 车载音乐 (B1前→B1后) | 总计 (B1前→B1后) | 差异与原因 |
|---|---:|---:|---:|---:|---|
| 历史测试点数 | 394 → 394 | 237 → 237 | 319 → 319 | 950 → 950 | 只读无改动 |
| 历史用例数 | 367 → 367 | 223 → 223 | 303 → 303 | 893 → 893 | 只读无改动 |
| 硬错误条目数 | 70 → 52 | 74 → 59 | 129 → 118 | 273 → 229 | **-44**（29 条原误报外部事件/同页继承被释放，另含地点疑义转人工复核及数值精准审计） |
| 硬错误涉及用例数 | 56 → 40 | 55 → 49 | 81 → 76 | 192 → 165 | **-27** |
| 警告条目数 | 731 → 731 | 406 → 406 | 516 → 516 | 1653 → 1653 | 保持一致 |
| 待确认用例数 | 4 | 4 | 2 | 10 | 按 `clarify` 语义精确归类 |
| 待人工语义/地点复核数 | 3 | 7 | 43 | 53 | 新增 `STEP_PLACE_AMBIGUOUS` 隔离人工复核 |
| 数值来源冲突用例数 | 4 | 1 | 0 | 5 | `auditCaseNumerics` 精确识别冲突 |
| 数值来源不足用例数 | 4 | 4 | 2 | 10 | 区分来源冲突与来源不足 |
| 结构筛选剩余数 | 311 → 331 | 168 → 178 | 222 → 229 | 701 → 738 | **+37**（仍仅代表结构通过，非正式可执行） |
| 有效人工审批数 | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 | 未执行人工审批 |
| 正式执行清单可纳入数 | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 | 未经有效批准严禁纳入执行清单 |

历史 111 个缺条件/动作的已批准测试点按 `scene-eligibility.js` 复核结果：
- 合理无前置条件（仅 `condition` 为空）：**93** 个
- 确实缺少触发动作（`action` 为空）：**18** 个
- 合理只读观察 / 其他：**0** 个

---

## 16. 真实代表性样本（只读脱敏）

### 16.1 地点规则迁移代表样本（15 条）
1. `[系统设置 C-0002]` `在指令源下发切换至与当前不同模式的指令` → 原：`STEP_NO_PLACE` → 新：**明确通过**（外部事件或系统级动作，无需界面位置）
2. `[系统设置 C-0030]` `对系统执行重新上电并等待初始化完成` → 原：`STEP_NO_PLACE` → 新：**明确通过**（外部事件或系统级动作）
3. `[系统设置 C-0041]` `在一次上电周期内再次触发获取日出日落时间` → 原：`STEP_NO_PLACE` → 新：**明确通过**（外部事件或系统级动作）
4. `[系统设置 C-0044]` `对系统执行休眠或下电操作` → 原：`STEP_NO_PLACE` → 新：**明确通过**（外部事件或系统级动作）
5. `[系统设置 C-0078]` `在仪表车速显示控件观察当前车速达到或超过 15km/h`（前步：`在测试场地内驾驶车辆使仪表显示车速达到或超过 15km/h`）→ 原：`STEP_NO_PLACE` → 新：**明确通过**（安全继承同通道上下文 S01）
6. `[系统设置 C-0079]` `在仪表车速显示控件观察当前车速达到或超过 15km/h` → 原：`STEP_NO_PLACE` → 新：**明确通过**（安全继承 S01）
7. `[系统设置 C-0090]` `在视频播放页观察【视频播放状态】，记录实际显示状态` → 原：`STEP_NO_PLACE` → 新：**明确通过**（安全继承 S01）
8. `[系统设置 C-0092]` `在视频播放页观察【视频播放状态】，记录实际显示状态` → 原：`STEP_NO_PLACE` → 新：**明确通过**（安全继承 S02）
9. `[系统设置 C-0093]` `在视频播放页观察【视频播放状态】，记录实际显示状态` → 原：`STEP_NO_PLACE` → 新：**明确通过**（安全继承 S01）
10. `[系统设置 C-0025]` `在车身控制处将大灯状态由关闭切换为开启`（首步无上下文）→ 原：`STEP_NO_PLACE` → 新：**仍然缺少地点**
11. `[系统设置 C-0026]` `在车身控制处将大灯状态由关闭切换为开启` → 原：`STEP_NO_PLACE` → 新：**仍然缺少地点**
12. `[系统设置 C-0052]` `在自动亮度模式下，将环境亮度降至迟滞区间下限及以下（≤800）` → 原：`STEP_NO_PLACE` → 新：**仍然缺少地点**
13. `[系统设置 C-0053]` `在自动亮度模式下，将环境亮度在迟滞区间内（800<亮度≤1000）发生变化` → 原：`STEP_NO_PLACE` → 新：**仍然缺少地点**
14. `[系统设置 C-0054]` `在自动亮度模式下，将光照强度采样值调整至区间0-80内` → 原：`STEP_NO_PLACE` → 新：**仍然缺少地点**
15. `[系统设置 C-0081]` `在车内语音下发“关闭行车视频限制”指令` → 原：`STEP_NO_PLACE` → 新：**仍然缺少地点**

### 16.2 数值规则代表样本
1. `[系统设置 C-0011]` 目标 `06:29时保持黑夜模式` vs 原文 `06:30切换为白天模式；18:30切换为黑夜模式` → **conflict**（`29` 无来源或与 `06:30` 冲突）
2. `[系统设置 C-0101]` 目标 `显示版本号满足v1.6（不低于1.6）` vs 原文 `HFP版本满足v1.6` → **insufficient**（`不低于1.6` 扩展了比较语义）
3. `[系统设置 C-0102]` 目标 `显示版本号满足v1.3（不低于1.3）` vs 原文 `A2DP版本满足v1.3` → **insufficient**
4. `[系统设置 C-0103]` 目标 `显示版本号满足v1.5（不低于1.5）` vs 原文 `AVRCP版本满足v1.5` → **insufficient**
5. `[系统设置 C-0113]` 目标 `输入到32个字节后不再接受第33个字节` vs 原文 `不可再输入并提示用户` → **conflict**（点语料另有数字但 `33` 无来源）
6. `[系统设置 C-0203]` 目标 `输入内容长度由31个字节增加至32个字节` vs 原文 `允许继续输入` → **conflict**
7. `[系统设置 C-0336]` 目标 `清零（显示为 0）` vs 原文 `累计里程保留原值；小计里程清零` → **insufficient**
8. `[蓝牙电话 C-0065]` 目标 `显示为合并后的通话记录条数（准备项 p2 记录的 N=2）` → **insufficient**（`=2` 为示例数字）
9. `[蓝牙电话 C-0073]` 目标 `由“123”变为“12”，仅删除单个数字` → **insufficient**（`123、12` 为示例数字）
10. `[车载音乐 C-0188]` 目标 `由 1 变为 2` vs 原文 `界面显示被选中音乐文件的数量` → **insufficient**

---

## 17. 性能对比

- **运行环境**：macOS / Node.js v24.19.0
- **样本规模**：893 条历史用例（3 个模块合并）+ 950 个测试点 + 2704 条 DBC 信号索引
- **旧版 `lint` 耗时**：42.18 ms
- **新版 `evaluateCaseQuality`（3 轮均值）**：**485.47 ms**（单条约 0.54 ms，主要增量来自全量 `caseContentDigest` SHA-256 计算、全集合 `auditCases` DBC 扫描及 `auditCaseNumerics` 语义令牌解析；通过复用 `stepPlace` 正则与单次解析 DBC，无明显性能回退）。

---

## 18. 原始数据完整性证明

校验目录：`/Users/Admin/Documents/CTS-testagent/artifacts/P-9138bb306b/`
- 修改前文件总数：**370** ｜ 组合 SHA-256：`9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`
- 修改后文件总数：**370** ｜ 组合 SHA-256：`9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`
- 新增文件数：0 ｜ 删除文件数：0 ｜ 变化文件数：0 ｜ `integrityMatch`: **true**

---

## 19. 历史兼容性与回退方案

- **导出兼容**：保留 `strict_gate: true` 原有结构过滤语义；新增 `export_mode: 'approved_execution'`（及 `approved_only: true`）用于正式执行清单导出，且 `include_all` 无法绕过。
- **数据兼容**：历史无 `expected_items` 清单测试点仍可运行；历史 `cases.json` / `points.json` / `contracts.json` 无需手工迁移即可加载；旧客户端传 `auto_approve_selected: true` 自动转入 `pilot-cases` 隔离试跑。
- **回退方案**：`case-quality.js`、`numeric-audit.js`、`scene-eligibility.js` 均为独立纯模块，若需局部调整规则仅修改对应纯函数即可，不影响持久化存储格式。

---

## 20. 尚未验证的事项

1. 真实大模型（非 Mock）在 B1 规则下的端到端重生成与批量审查表现尚未重跑验证。
2. 原 131 条地点问题用例的双人独立人工复核（T06）尚未开展，暂无真实人工误报率/漏报率。
3. 历史 893 条用例的 `signals[]` 均为空，三源自动绑定与真实 DBC 物理值域转换需在 B3 中验证。
4. `scripts/test-preview-workflow.mjs` 因缺少外部 `.pix` 文件或 Pixso MCP 未能运行。

---

## 21. B2 下一阶段建议

当前已具备进入 **B2（需求义务模型与测试设计主链路重构）** 的工程前提：
1. B1 已将质量计算、审批回执与导出冻结门禁彻底收口到单一纯函数入口 `evaluateCaseQuality`，后续 B2 引入逐条 `expected_items` 需求义务清单时，只需在 `evaluateCaseQuality` 与 `numeric-audit.js` 中对齐义务清单即可，不会出现多入口门禁分裂。
2. 建议优先推进 B2 针对 `950` 个历史测试点的结构化 `expected_items` 补全与合同逐项义务建模，从根源减少 13 例因测试点缺少具体边界数字导致的 `insufficient` 告警，并结合真实模型验证一次小范围重生成闭环。

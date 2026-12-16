# CTS-Agent R1.1 最终收口整改报告

> [!NOTE]
> 本报告中所有已完成项均标注为 **「研发自测通过、待独立复验」**，不自行宣称独立验收通过。真实 G207 数据目录 `/Users/Admin/Documents/CTS-testagent/` 全程保持只读零修改。

---

## 一、R1.1-01 ～ R1.1-05 五大不变量修复与实测对照

| 编号 | 核心不变量 | 根因与关键位置 | 修改方案 | 修复前后实测对照 | 状态 |
|---|---|---|---|---|---|
| **R1.1-01** | 正式交付业务语义必须与经过验证的权威结构化数据一致 | `case-structure.js` `renderAuthoritativeExpected` 优先使用 `entry.text` 且固定 `Sxx-1`；`auditStructuredDisplayDrift` 用 `rawLines.find` 重复消费同对象行且未查 `entry.text`；`delivery-export.js` HTML/MD 直接渲染 `entry.text`；`artifacts.js` `normalizeCaseStructure` 亦硬拼 `Sxx-1. ${entry.text}` | 新增 `renderAuthoritativeAssertionBody(entry)`（以 `object`/`target`/`delay_s` 为权威，仅在语义一致时保留合法补充说明）；`renderAuthoritativeExpected` 同步骤动态递增序号 `Sxx-1/Sxx-2`；`auditStructuredDisplayDrift` 增加 `DISPLAY_DRIFT_EXPECTED_TEXT` 校验与一对一消费；`delivery-export.js` 与 `normalizeCaseStructure` 统一接入 | 改前：仅改 `entry.text` 导致 XLSX/JSON/HTML/MD 全输出错误结果且冻结；改后：14 项正反例（含同改/单改 `entry.text`/`expected`/`target`、同对象多判据、同步骤多判据、顺序交换、合法补充说明与历史非结构化）全部精准处置，4 格式独立正确答案比对一致 | 研发自测通过、待独立复验 |
| **R1.1-02** | 来源必须承担的测试义务必须存在有效承接或合法处置 | `artifacts.js` `lint()` 只在 `expected_items` 非空时校验已有项，当 `expected_items = []`、删除 `expected_items`、删除 `structured` 或仅保留 `auxiliary: true` 时循环跳过 | 当来源测试点存在正式 `expected_items` 清单时，无论 `structured` 标记是否存在，强制执行双向核算：正向拦截 `ASSERTION_REF_MISSING` / `ASSERTION_REF_MISMATCH` / `ASSERTION_REF_DUPLICATE` / `ASSERTION_AUXILIARY_CONFLICT`；反向对未承接任何必测义务或单变体漏义务报 `OBLIGATION_COVERAGE_MISSING`；保护合法多变体分摊与历史无正式义务用例 | 改前：删空 `expected_items` 或伪造 `auxiliary: true` 仍可通过批准与正式单表导出；改后：12 项正反例全通，非法用例无法批准、无法进入 `approved_execution`、无法冻结，合法多变体分摊与历史无义务数据零误杀 | 研发自测通过、待独立复验 |
| **R1.1-03** | 人工等价裁决必须绑定当前有效内容与证据版本 | `numeric-audit.js` L511 `!options.contentDigest \|\| d.content_digest === options.contentDigest` 导致删除 `content_digest` 即可放行；`recordEquivalenceDecision` 信任外部摘要且 `index.js` 未校验 `obligation_id` 存在性 | 新增服务端确定性 `computeEquivalenceDigest()`（绑定 `obligation_id`、`evidence_version`、双端目标、`object`、`kind`、`delay_s`、`since`、`signal`、`direction`）；`targetsSemanticallyEquivalent` 强制校验 `d.decided_by === 'human'` 且 `d.content_digest === serverDigest`；`recordEquivalenceDecision` 强制服务端重算并拒收伪造摘要；`review.equivalence` 校验 `obligation_id` 归属项目实存义务 | 改前：删除 `content_digest` 仍通过批准、导出与冻结；改后：12 项测试（缺失/空串/伪造摘要、`decided_by=model`、版本/时序/方向变更、跨义务复用）全部拦截，合法裁决全链路一致放行 | 研发自测通过、待独立复验 |
| **R1.1-04** | 工件提交必须同时满足并发安全和失败可恢复性 | `artifacts.js` `save()` 在 `wx` 抢占 `.v{next}.commit` 后若 `fs.rename` 失败（如 `EIO`），既无回滚也无崩溃后状态区分，后续合法写入永久报 `VERSION_CONFLICT` | 为 `.commit` 槽写入 `{ ownerId, pid, status: 'pending' }`；`rename` 失败时仅清理自己持有的 `pending` 槽；遇 `EEXIST` 时核查磁盘真实版本、`status === 'committed'` 及进程存活（`process.kill(pid, 0)` / 过期时间），安全清理死进程遗留无效槽；`archive()` 清理旧槽 | 改前：一次 `EIO` 后后续 B/C 永久 `VERSION_CONFLICT` 且无 `cases.json`；改后：10 项故障注入（`rename` 前暂停 `5200ms`、首次 `EIO` 后次次恢复、已有 `v1` 时 `v2` `EIO` 恢复、真实子进程 `SIGKILL` 崩溃后恢复、三方同版本并发、连续多版本与跨模块并发）全部通过 | 研发自测通过、待独立复验 |
| **R1.1-05** | 模型提供的设计依据必须能够被独立验证 | `numeric-audit.js` `verifyBoundaryInput` 对 `robustness_input` 仅校验 `robustness_source_ref` 非空 | 强制要求 `robustness_source_ref` 真实存在于项目可信集合（`factIds`、`evidenceIds`、`point.fact_refs`、`point.source.evidence_id`、`robustness_rules`/`robustnessPolicies`），否则报 `NUMBER_UNSUPPORTED`（转待确认） | 改前：填写 `"X"` 或 `"不存在的规范"` 放行 `9999秒`/`9999%`；改后：假引用拦截，真实可信来源 `E-0001` 放行 | 研发自测通过、待独立复验 |

---

## 二、测试可信度重构与自主挑战新发现

1. **测试可信度重构（[test-r1.1-invariants.mjs](file:///Users/Admin/Desktop/dsh%E6%8F%92%E4%BB%B6/cts-agent/scripts/test-r1.1-invariants.mjs)、[test-prod-integration-p0.mjs](file:///Users/Admin/Desktop/dsh%E6%8F%92%E4%BB%B6/cts-agent/scripts/test-prod-integration-p0.mjs)、[test-r1-consistency.mjs](file:///Users/Admin/Desktop/dsh%E6%8F%92%E4%BB%B6/cts-agent/scripts/test-r1-consistency.mjs)）**：
   - 全部 4 格式导出验证（`.xlsx`、`.json`、`.html`、`.md`）采用**独立手工编写的正确答案**，严禁调用生产渲染函数生成预期值；核对内容覆盖标题、前置条件、步骤、预期结果文本、递增序号 `S02-1`/`S02-2`、恢复步骤等实际字段。
2. **自主挑战新发现的同根因缺陷（均已一并修复并纳入回归）**：
   - ① `artifacts.js` `normalizeCaseStructure()` L1760 仍在自行拼接 `Sxx-1. ${entry.text}`，已统一改为调用 `renderAuthoritativeExpected(item)`；
   - ② 同对象多判据场景中若第 1 行正确而第 2 行偷写第 1 行结果，`rawLines.find()` 会重复消费第 1 行漏放，已通过一对一 `usedIndices` 严格消费机制彻底解决；
   - ③ 历史简写结构化条目仅含 `entry.text` 而无 `entry.target`/`object`、或 `item.expected` 省略 `object` 前缀直接写 `target` 时，已在 `auditStructuredDisplayDrift` 中区分合法简化/等价格式与多判据错位，确保历史夹具零误杀。

---

## 三、全量回归与 G207 只读审计结果

- **自动化回归测试**：**25/25 全部 PASS**（原有 24 组回归 + 本轮新增 `scripts/test-r1.1-invariants.mjs`；其中 `test-ecsm-workflow.mjs` 已将旧 mock LLM 的 `pathRole`/`variantFixture` 更新为按提示词义务清单返回合法 `assertion_ref`，未放宽任何断言）。
- **外部依赖阻塞（未计入 PASS）**：`scripts/test-preview-workflow.mjs` 仍受本地 `V5-深浅.pix` / 桌面 Pixso MCP 依赖阻塞。
- **G207 只读审计**（`node scripts/audit-b2-obligations.mjs --data-root /Users/Admin/Documents/CTS-testagent --project P-9138bb306b --modules M-main,M-d27fba,M-0373cb`）：
  - `totalCases`: **893**（与基线一致）
  - `affectedCases`: **164**（与基线一致）
  - `structuralPassCases`: **739**（与基线一致）
  - `strictGateCases`: **729**（与基线一致）
  - `executableListCases`: **0**（与基线一致）
  - `integrity.fileCount`: **370**，`sha256`: `9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897`，`integrity.match`: **`true`**。

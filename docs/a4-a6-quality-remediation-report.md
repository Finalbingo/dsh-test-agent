# CTS-Agent 下一阶段质量整改报告（A1～A3 收尾 + A4 + A5 + A6）

**报告日期**：2026-12-14  
**代码目录**：`/Users/Admin/Desktop/dsh插件/cts-agent/`（版本 6.0.2）  
**验证方式**：纯函数单测 + 隔离临时目录 `os.tmpdir()` Mock HTTP/LLM 集成测试 + G207 真实产物（`P-9138bb306b`）纯内存深拷贝只读验证（**零写入原始目录、未调用真实大模型**）。

---

## 1. 本轮完成与未完成任务

| 批次 | 任务项 | 状态 | 说明 |
|---|---|---|---|
| A1 收尾 | 4.1 候选用例 `DUPLICATE_CASE_ID` 误杀修复 | **已验证完成** | `lint()` 区分正式 `case_id` 与临时 `candidate_id`，批内测试通过 |
| A1 收尾 | 4.2 批内回炉后二次完整校验 | **已验证完成** | 抽取共享 `evaluateBatchCandidates`，首次与回炉复用同一 DBC+lint 校验 |
| A1 收尾 | 4.3 待确认草稿导出显式显示 `待确认` | **已验证完成** | `approvalAudit` + `applyReviewExport` + `artifacts.export` 回读工作簿验证通过 |
| A2 收尾 | 4.4 局部合同重生成人工成果保护 | **已验证完成** | 保护选中功能内已批准/人工编辑项、未选中功能及空返回/中断/异常场景 |
| A3 收尾 | 4.5 协议碰撞在所有消费者中的保护 | **已验证完成** | `lookupFactSignal`/`bindingsFor`/`pointContextFor`/`decorateCases` 跳过未确认碰撞与模糊匹配，支持人工确认后命中指定报文 |
| A4 | 5.1 统一 `FACT_TYPES` 含 `scope` 及未知类型诊断 | **已验证完成** | 已在代码中统一并单测验证；真实 G207 历史产物为旧跑次，待真实模型重跑生效（**已实现，待真实模型重跑**） |
| A4 | 5.2 清理 Skill 规则与示例冲突 | **已验证完成** | `cts-case-authoring.md` 范例统一为四类合法类型，`cts-test-design.md` 明确未规定反向行为仅作待确认建议 |
| A4 | 5.3 表格二次抽取按单份证据独立提交 | **已验证完成** | `applyTableExpansions` 按单表独立核验与提交，未变 `fact_id` 不重排 |
| A5 | 6.1 试跑隔离（绝不改写正式 `points.json`/`cases.json`） | **已验证完成** | 移除前端/服务端自动批准写回，试跑结果落入 `pilot-cases.json` |
| A5 | 6.2 区分 `ENOENT` 与损坏 JSON/权限错误 | **已验证完成** | 新增 `readJsonSafe`/`readJsonSafeSync`，损坏文件抛出 `ARTIFACT_CORRUPTED` 并保留原文件 |
| A6 | 7.1 `准备与恢复明细` 完整导出 | **已验证完成** | 新增独立工作表并保留原有表结构与回流兼容，G207 893 条实测 100% 保真 |
| A6 | 7.2 通用执行方法与环境语义推导 | **已验证完成** | 新增 `deriveExecutionMeta`，接入导出与多格式交付，不再按 `signals[]` 非空硬判注入 |
| 其他 | `scripts/test-preview-workflow.mjs` 运行 | **未开始/缺外部依赖** | 需提供 `V5-深浅.pix` 或桌面 Pixso MCP，本轮未运行真实设计稿 |
| 其他 | 重跑 G207 真实模型产物 / B1～B6 重构 | **未开始** | 按本轮边界要求不调用真实大模型、不覆盖 G207 原始数据、不实施 B1～B6 |

---

## 2. 上一轮遗留缺陷复现结果

1. **`DUPLICATE_CASE_ID` 误杀**：旧 `lint()` 对无正式 `case_id` 的候选直接按 `undefined` 计数，同批 2 条以上无 `case_id` 候选全部触发 `DUPLICATE_CASE_ID`。
2. **回炉后二次缺陷漏检**：旧 `index.js` 在 `retried = mergeCasesDetailed(...)` 后直接 `merged.added.push(...retried.added)`，未重新跑 `auditCases` 与 `lint()`。
3. **待确认导出被覆盖**：旧 `approvalAudit()` 对无评审回执的 `needs_clarification` 草稿统一返回 `conclusion: '待评审'`，覆盖了 `applyReviewExport` 的默认 `'待确认'`。
4. **旧 Map 协议回填失效**：`decorateCases` 传入旧 `bundle.index`（归一化小写 key）时因直接用原始 token 查找而命中 0 条；同时 `lookupFactSignal` 仍保留了模糊匹配逻辑。

---

## 3. 修改明细（问题编号 → 文件 → 函数 → 行号）

| 问题编号 | 文件 | 函数 / 位置 | 改动摘要 |
|---|---|---|---|
| Q01 | [artifacts.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/artifacts.js) | `lint()`（约 L606–635） | 仅统计非空正式 `case_id`；无正式 ID 的重复候选单报 `DUPLICATE_CANDIDATE_ID` |
| Q01 | [quality-gate.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/quality-gate.js) | `approvalGate()`（约 L180） | 正式审批检查必须具备非空 `case_id` |
| Q02 | [index.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/index.js) | `evaluateBatchCandidates()`（约 L4170–4235） | 抽取共享批内 DBC+lint 校验函数，首次与 `retried` 复用，按变体隔离归属 |
| Q03 | [index.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/index.js) | `approvalAudit()`（约 L2392–2396） | 无回执且 `needs_clarification \|\| review_status === '待确认'` 时保留 `'待确认'` |
| D04 | [index.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/index.js) | `contracts` 生成段（约 L3061–3180） | 默认仅替换选中功能未批准且未编辑的草稿；中断/暂停/空结果时不写回 |
| S01/S02 | [index.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/index.js) | `bindingsFor`、`lookupFactSignal`、`pointContextFor`（约 L3041、L3278、L3601） | 跳过 `ambiguous` 与模糊命中，人工已确认到具体 `message_id` 的绑定可用 |
| S01/S02 | [artifacts.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/artifacts.js) | `decorateCases()`（约 L1563–1590） | 兼容旧 Map 归一化查询，同时校验精确名与非歧义 |
| D01 | [artifacts.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/artifacts.js) | `FACT_TYPES`、`factTask()`、`mergeFacts()`（约 L81、L107、L300） | 加入 `'scope'`，动态生成 Schema，未知类型进 `options.diagnostics` 不静默变 `'feature'` |
| D01 | [cts-case-authoring.md](file:///Users/Admin/Desktop/dsh插件/cts-agent/skills/cts-case-authoring.md)、[cts-test-design.md](file:///Users/Admin/Desktop/dsh插件/cts-agent/skills/cts-test-design.md) | 范例 A/B/C（L105/134/165）、第 40 行 | 范例 `type` 统一为 `'功能'`；未规定反向行为仅作待确认建议 |
| D03 | [artifacts.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/artifacts.js)、[index.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/index.js) | `applyTableExpansions()`（约 L1625）、`facts` 末尾（L3388） | 按单表独立校验行数与引用并提交，不重排无关 `fact_id` |
| Q05 | [client.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/client.js)、[index.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/index.js) | `handlePilotCases`（L3832）、`cases` 入口（L3788） | 移除 `auto_approve_selected` 对 `points.json` 的写回，试跑独立写 `pilot-cases` |
| R03 | [artifacts.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/artifacts.js)、[states.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/states.js)、[bindings.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/bindings.js)、[quality-gate.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/quality-gate.js)、[ecsm.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/ecsm.js)、[case-runs.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/case-runs.js) | `readJsonSafe` / `readJsonSafeSync`、`loadRun`、`listRunsWithDiagnostics` | 区分 `ENOENT` 与 `ARTIFACT_CORRUPTED`/`ARTIFACT_READ_ERROR`，坏运行记录隔离跳过 |
| E01/E02 | [artifacts.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/artifacts.js)、[delivery-export.js](file:///Users/Admin/Desktop/dsh插件/cts-agent/delivery-export.js) | `deriveExecutionMeta()`、`CASE_COLUMN_SPECS`、`exportCases()` | 新增通用执行方法/环境推导与 `准备与恢复明细` 工作表，HTML/MD 同步 |

---

## 4. 修改方案与设计考量

- **通用零硬编码**：全部推导规则（`deriveExecutionMeta`、`applyTableExpansions`、`lint`、`readJsonSafe`）均基于结构字段（`step_items[].role`、`expected_items[].kind`、`prepare_items`、`restore_items`、`FACT_TYPES`）与通用中文操作语义词，不含任何车型、模块或真实信号硬编码。
- **向后兼容**：`exportCases` 新增的 `准备与恢复明细` 追加在 `追溯与图片` 之后，不影响旧模板列顺序与评审回流；`approvalAudit` 保留 `'记录失效'`/`'待评审'` 原分支；服务端对旧客户端仍传 `auto_approve_selected: true` 的请求自动转入安全的 `pilot-cases` 模式而非静默批准正式测试点。

---

## 5. 修改前后的行为变化

1. **批内候选**：无 `case_id` 候选不再互相触发 `DUPLICATE_CASE_ID`；回炉引入的新错会被 `evaluateBatchCandidates` 拦截并落入 `dropped`。
2. **待确认草稿**：导出工作簿的 `评审结论` 列实际显示 `待确认`，`测试方法` 显示 `执行方式待确认`，不混入正式交付。
3. **表格重抽**：两张表一成功一失败时，只替换成功表对应的概括事实，失败表与跨表事实保留，已有 `fact_id` 稳定不重排。
4. **损坏 JSON 防护**：不再被当作空文件初始化并覆盖，明确抛出 `ARTIFACT_CORRUPTED`。
5. **试跑**：`points.json` 内容摘要、`review_status`、正式 `cases.json` 完全不变。

---

## 6. 新增单测与集成测试

- [test-a4-a6-remediation.mjs](file:///Users/Admin/Desktop/dsh插件/cts-agent/scripts/test-a4-a6-remediation.mjs)（`os.tmpdir()` 隔离环境 + Mock HTTP/LLM）：完整覆盖 7 条集成路径（局部重跑三功能合同、无 `case_id` 多候选+回炉二次拦截、试跑隔离、`approvalAudit`+`export`+`parseXlsx` 回读 `待确认` 与 `准备与恢复明细`、A4 未知类型诊断与单表独立提交、临时 DBC 碰撞与人工确认、损坏 JSON 与坏运行记录隔离、A6 `deriveExecutionMeta` 语义推导）。
- [test-g207-quality.mjs](file:///Users/Admin/Desktop/dsh插件/cts-agent/scripts/test-g207-quality.mjs)：继续覆盖 A1～A3 核心纯函数与临时 DBC 碰撞。

---

## 7. 全部回归测试逐项结果

| 测试脚本 | 结果 | 耗时 / 备注 |
|---|---|---|
| `scripts/test-a4-a6-remediation.mjs` | **PASS** | 全新 7 条集成路径 + 单元断言全过 |
| `scripts/test-g207-quality.mjs` | **PASS** | 60ms |
| `scripts/test-contracts-fields.mjs` | **PASS** | 52ms |
| `scripts/test-batch-contract.mjs` | **PASS** | 187ms |
| `scripts/test-case-quality-g0.mjs` | **PASS** | 277ms（37 passed, 0 failed） |
| `scripts/test-case-obligations.mjs` | **PASS** | 90ms |
| `scripts/test-ecsm-workflow.mjs` | **PASS** | 1375ms |
| `scripts/test-export-gate.mjs` | **PASS** | 54ms |
| `scripts/test-hard-gates.mjs` | **PASS** | 56ms |
| `scripts/test-delivery-export.mjs` | **PASS** | 47ms |
| `scripts/test-review-gate.mjs` | **PASS** | 47ms（21/21 通过） |
| `scripts/test-ui-binding.mjs` | **PASS** | 46ms |
| `scripts/test-job-runner.mjs` | **PASS** | 403ms |
| `scripts/test-preview-workflow.mjs` | **未通过（缺外部依赖）** | 需传入 `V5-深浅.pix` 或连接桌面 Pixso MCP |

---

## 8. G207 三模块只读验证数据

### 8.1 原有质量指标回归（纯内存深拷贝）

| 指标 | 系统设置 `M-main` | 蓝牙电话 `M-d27fba` | 车载音乐 `M-0373cb` | 合计 |
|---|---:|---:|---:|---:|
| 原始测试点 | 394 | 237 | 319 | **950** |
| 原始用例 | 367 | 223 | 303 | **893** |
| 缺失测试点（其中 P0） | 27（7） | 14（6） | 16（8） | **57（21）** |
| lint 硬错误条目 / 可定位率 | 70 / **70 (100%)** | 74 / **74 (100%)** | 129 / **129 (100%)** | **273 / 273 (100%)** |
| 硬错误涉及用例 | 56 | 55 | 81 | **192** |
| 无结构硬错误候选 *(注1)* | 311 | 168 | 222 | **701** |
| `disposition`（repair/clarify/warn） | 70 / 0 / 731 | 74 / 0 / 406 | 129 / 0 / 516 | **273 / 0 / 1,653** |
| 含延期项用例 | 48 | 13 | 12 | **73** |
| `signals[]` 非空 | 0 | 0 | 0 | **0** |

*(注1：701 条仅代表通过当前结构硬错误筛选，不代表已验证可执行或正式合格用例。)*

### 8.2 A4 只读分析（历史产物现状）

- 事实类型分布：系统设置（feature 56 / state 8 / rule 187 / control 29 / criterion 52 / signal 8）、蓝牙电话（35 / 3 / 153 / 6 / 7 / 16）、车载音乐（26 / 8 / 142 / 19 / 11）。
- 历史产物 `scope` 数为 **0 / 0 / 0**（因未调用真实大模型重跑，属预期现状）。

---

## 9. Excel 新旧交付字段对比（临时目录实际导出 + `parseXlsx` 回读）

### 9.1 准备与恢复明细保留率（100% 还原）

| 模块 | `prepare_items` 总数 / 导出行数 | `establish` / `read_back` / `on_failure` 保留率 | `restore_items` 总数 / 导出行数 | `failure_policy` 保留 |
|---|---|---|---|---|
| 系统设置 | 699 / **699** | 699/699 · 699/699 · 699/699 | 564 / **564** | 367 / 367 |
| 蓝牙电话 | 383 / **383** | 383/383 · 383/383 · 383/383 | 277 / **277** | 223 / 223 |
| 车载音乐 | 456 / **456** | 456/456 · 456/456 · 456/456 | 333 / **333** | 303 / 303 |
| **合计** | **1,538 / 1,538** | **100%** | **1,174 / 1,174** | **893 / 893** |

### 9.2 测试方法分布变化（旧版 893 条全部为 `实机界面操作` → 新版按实际通道细分）

- `实机界面操作`：**671**
- `多种方法组合（界面操作+环境模拟）`：**87**
- `外部事件或环境模拟`：**44**
- `实机操作+被动协议采集`：**44**
- `只读状态观察`：**33**
- `协议输入与界面联合观察`：**9**
- `被动协议采集+状态观察`：**5**
- **涉及被动采集合计**：**49 条**（均未误标为主动注入）；因 `signals[]` 非空而误标注入：**0 条**。

### 9.3 10+ 条真实代表性用例字段变化抽样

| 用例 | 标题 | 整改前方法 | 整改后方法 | 整改后环境要求 | 准备/恢复明细行数 |
|---|---|---|---|---|---|
| 系统设置 `C-0009` | 选择自动模式后按日出日落时间切换白天/黑夜模式 | 实机界面操作 | 多种方法组合（界面操作+环境模拟） | 实机/台架 + 外部模拟/配套设备 | 2 / 1 |
| 系统设置 `C-0014` | 系统首次上电或初始化完成后自动亮度默认开启 | 实机界面操作 | 外部事件或环境模拟 | 实机/台架 + 外部模拟/配套设备 | 2 / 1 |
| 系统设置 `C-0015` | 白天环境下首次上电后亮度默认80% | 实机界面操作 | 外部事件或环境模拟 | 实机/台架 + 外部模拟/配套设备 | 3 / 1 |
| 系统设置 `C-0016` | 夜晚环境下首次上电后亮度默认40% | 实机界面操作 | 外部事件或环境模拟 | 实机/台架 + 外部模拟/配套设备 | 3 / 1 |
| 系统设置 `C-0019` | 电源Ready或ON档时手动或语音切换白天模式 | 实机界面操作 | 实机操作+被动协议采集 | 实机/台架 + 总线采集工具 + 外部模拟/配套设备 | 2 / 2 |
| 系统设置 `C-0020` | 电源Ready或ON档时手动或语音切换黑夜模式 | 实机界面操作 | 实机操作+被动协议采集 | 实机/台架 + 总线采集工具 + 外部模拟/配套设备 | 2 / 2 |
| 系统设置 `C-0022` | 显示模式三个选项同一时刻仅一项选中 | 实机界面操作 | 只读状态观察 | 实机/台架 | 1 / 1 |
| 系统设置 `C-0029` | 首次上电显示模式默认为自动模式 | 实机界面操作 | 外部事件或环境模拟 | 实机/台架 + 外部模拟/配套设备 | 2 / 1 |
| 系统设置 `C-0030` | 显示模式由IVI记忆用户设置并在重新上电后恢复 | 实机界面操作 | 多种方法组合（界面操作+环境模拟） | 实机/台架 + 外部模拟/配套设备 | 1 / 1 |
| 系统设置 `C-0037` | Ready/ON档下手动与语音触发亮度调节，负一屏与系统设置保持同步 | 实机界面操作 | 多种方法组合（界面操作+环境模拟） | 实机/台架 + 外部模拟/配套设备 | 3 / 2 |
| 系统设置 `C-0038` | 中控屏手动调节亮度并按深色/浅色模式分别记忆，休眠或下电后恢复 | 实机界面操作 | 多种方法组合（界面操作+环境模拟） | 实机/台架 + 外部模拟/配套设备 | 2 / 2 |
| 系统设置 `C-0039` | 用户调整亮度后下电再上电恢复记忆亮度值 | 实机界面操作 | 多种方法组合（界面操作+环境模拟） | 实机/台架 + 外部模拟/配套设备 | 2 / 1 |

---

## 10. 真实数据完整性检查结果

验证前后分别对 `/Users/Admin/Documents/CTS-testagent/artifacts/P-9138bb306b/` 三模块核心 JSON（`facts/features/contracts/points/cases/outline/states.json`）及 `exports/` 目录列表计算 SHA-256 摘要，对比结果 **`integrityMatch: true`（100% 一致，零新增、零覆盖、零修改）**。

---

## 11. 尚未解决的问题与技术边界

1. **950 个历史测试点仍无逐项判据清单**：按范围本轮未重构测试设计主路径（B2），`outlineCoverage` 对历史 950 个点的来源必需判据分母仍为 0。
2. **893 条历史 G207 用例 `signals[]` 为空**：系历史跑次未开启信号绑定且未配置 `dut_node`；本轮已在合成 DBC 集成测试中验证正/负向绑定与回填，未对历史产物重跑大模型。
3. **131 条仅地点错误用例待复核（Q06）**：`case-structure.js` 地点词典误报优化属于 B1 范围，本轮未做宽放处理。

---

## 12. 下一阶段 B1 / B2 建议优先级

1. **B1（统一质量与审批，建议最先做）**：让生成、批内回炉、人工签收、严格导出、冻结包共用同一只读质量计算函数；复核 `Q06` 地点词典误报与 `Q07` 数值自证。
2. **B2（义务与正式场景设计）**：在合同确认后建立带稳定 ID 的逐项 `expected_items` 判据清单，消除“950 点零清单”导致的覆盖分母不可算问题。
3. **B3（三源自动对齐深化）**：在已落地 `byExact`/`collisions` 基础上补齐 `dut_node` 角色识别与符号/比例域全校验。

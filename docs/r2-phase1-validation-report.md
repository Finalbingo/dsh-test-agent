# CTS-Agent R2 Phase 1 隔离真实生成实测报告

> [!NOTE]
> - 本报告全部数据来自**独立隔离环境**（`/Users/Admin/CTS-r2-validation/run-2026-12-14T10-28-10-523Z/`），未修改 `/Users/Admin/Documents/CTS-testagent/`（370 文件 SHA-256 `9b854f88a51baaa7b881923279c60add7eb27674b2114b3b07f18f6285fcb897` 严格一致）及 `/Users/Admin/Desktop/G207车载音乐.xlsx`。
> - 人工对照 Excel 严禁投入任何 LLM 上下文，仅用于生成结束后事后统计。
> - 当前状态：**隔离试跑实测完成、待独立复验与人工盲测**。

---

## 一、运行环境与模型路由

| 项目 | 实测配置 / 结果 |
|---|---|
| 隔离目录 | `/Users/Admin/CTS-r2-validation/run-2026-12-14T10-28-10-523Z` |
| 主配置探测（`standalone-llm.json`） | `deepseek-v4.1-flash`（`https://apiw.pro/v1`）在 `facts` 第 1 批后持续返回 `HTTP 502 Upstream service temporarily unavailable`，外部上游不可用 |
| 实际执行模型（`R2_LLM_PROVIDER=mimo`） | **`mimo-v2.6-flash`**（`https://api.xiaomimimo.com/v1`，`temperature=0`） |
| 真实三源输入 | `G207_车载音乐产品需求文档_V1.3.pdf`（31 块）、`Z7协议汇总.dbc`（132 块）、真实 `mcp-store` 源包（`mcp.af54f4173469fe4956139fb5` 等，共 9 个设计稿证据块，**未复用旧 `case-images/`**） |

---

## 二、全链路产出与成本遥测

| 阶段 | LLM 调用次数 | 耗时 | Token（Prompt / Completion / Total） | 产出与门禁拦截详情 |
|---|---:|---:|---:|---|
| `evidence.build` | 0 | <1s | 0 | 共 172 条证据，`5.1` USB 音乐匹配 12 块 |
| `facts`（`section_filter="5.1"`） | 2 | 60.4s | 10,229 / 4,911 / 15,140 | 抽取 **102 条**产品事实 |
| `features` | 5 | 34.8s | 17,332 / 2,707 / 20,039 | 归并 **54 个**功能；自动锁定 3 个代表功能：`FTR_013`（USB设备接入与扫描）、`FTR_004`（音频文件格式支持）、`FTR_042`（播放详情页播放控制） |
| `states` + `contracts` + `ECSM` | 18 | 57.0s | ~49,963 / ~4,791 / ~54,754 | 生成 **8 条合同**（其中 2 条因缺失 `前置条件` 标为 `incomplete`）；ECSM 冻结 `a6817ce71fd3377a1e8e33782fc42897` |
| `outline` + `points` | 0（确定性构建） | <1s | 0 | 大纲 **8 场景** → 测试点 **8 条**；`review.humanSignoff` 自动放行 **6 条**（`T-0001, T-0002, T-0003, T-0005, T-0006, T-0008`），**拦截 2 条**（`T-0004`、`T-0007` 缺前置条件） |
| `cases`（6 个已批准点，含回炉） | 4 | 73.0s | 42,431 / 6,184 / 48,615 | **最终保留 3 条高质量结构化用例**（`C-0001`, `C-0002`, `C-0003`），**门禁打回 3 条**（`T-0001`, `T-0006`, `T-0008`），`status: partial_completed` |
| **合计（含重跑复用）** | **29** | **~225s** | **~119,955 / ~18,593 / ~138,548** | 单次 `cases` 4 次调用共 48,615 tokens，耗时 73.0s |

---

## 三、质量表现与暴露出的真实问题

### 3.1 表现符合预期的方面
1. **纯 UI 场景零协议污染：100% 达标（3/3）**
   - 尽管项目中挂载了 2704 条信号的 `Z7协议汇总.dbc`，生成的 3 条用例 `signals` 全部为空数组 `[]`，**零误绑**。
2. **结构化格式与门禁真实有效**
   - 3 条留存用例均为 `structured: true`，步骤编号（`S01`/`S02`）与预期编号（`S02-1`）一一对应，且前置条件、观察对象、预期话术（「未检测到USB设备」「暂无音乐」等）清晰可执行，无模板空话。
   - 2 条缺前置条件的测试点（`T-0004` U盘接入自动扫描与列表加载、`T-0007` U盘断开提示）在测试点审批环节即被准确拦截。

### 3.2 真实模型暴露出的 4 个关键问题（高价值发现）
1. **门禁与生成 Prompt 配合导致的 `TRIGGER_MISSING` / `TIMING_NO_ORIGIN` 拦截（3/6 被打回）**：
   - `T-0006`（文件夹列表扫描无音乐文件提示）、`T-0008`（播放详情页播放控制基础能力）在回炉后仍因 `trigger_step_id` 为空（`TRIGGER_MISSING`）被打回；
   - `T-0001`（USB音乐支持的音频文件格式清单）因用例写了 `4s` 时限但未写计时起点（`TIMING_NO_ORIGIN`）被打回。
   - **根因方向**：并非放宽门禁，而是 `cts-case-authoring.md` 对“纯页面进入/状态展示类测试点必须绑定具体触发步骤 `trigger_step_id`”以及“若出现时间阈值必须显式写明计时起点”的引导与示例还不够强，导致 `mimo-v2.6-flash` 在部分场景漏填 `trigger_step_id`。
2. **功能点拆分粒度过细导致选中范围偏窄**：
   - `5.1` 仅 12 块证据却拆出 **54 个**细粒度 `features`（例如仅播放详情页就拆成 `FTR_040`~`FTR_044` 5 个功能），导致只选 3 个 `feature_id` 时仅覆盖 8 条测试点（对应人工基线 USB 音乐总计 183 条、设备识别/文件异常/播放详情页相关子集 57 条）。后续 R2 扩面时应按**三级模块/场景组**多选对应 `feature_ids`（而非仅限 3 个细粒度 ID）。
3. **合同前置条件抽取偶发缺失（2/8 `incomplete`）**：
   - `U盘接入自动扫描与列表加载`、`U盘断开提示` 两条合同因 PRD 原文偏简略而未补出前置条件，直接导致下游测试点被审批拦截。
4. **设计稿图证缺失（`missingImages: 3`）**：
   - 虽然 `mcp-store` 源包已成功进入证据库（`design/mcp.*` 9 条证据），但 `cases` 导出时 `image_refs: []`，`missingImages: 3`。说明真实 MCP 源包尚未匹配到可渲染的本地截图文件（`case-images` 未生成或节点名未匹配），后续如要验图证需进一步核查 `mcp-store` 到截图的链路。

---

## 四、产出物与人工对照基线

- **人工基线分布（`/Users/Admin/Desktop/G207车载音乐.xlsx` 全表 332 条）**：
  - USB 音乐：183 条 | 蓝牙音乐：49 条 | 本地电台（独立 PRD V1.4，**已剔除出分母**）：100 条。
  - 含关键词「设备识别」「文件异常」「播放详情」的人工用例合计 57 条（对应细粒度子模块）。
- **本轮隔离导出文件**：
  - 精简执行视图：`P-R2-USB-MUSIC-车载音乐-M-usb-music-draft-cases-2026-12-14103338572.xlsx`（位于隔离目录 `exports/` 下）
  - 标准视图：`P-R2-USB-MUSIC-车载音乐-M-usb-music-draft-cases-2026-12-14103338591.xlsx`
  - 完整汇总 JSON：`/Users/Admin/CTS-r2-validation/run-2026-12-14T10-28-10-523Z/r2-phase1-summary.json`

---

## 五、下一步改进建议

1. **优化 `skills/cts-case-authoring.md`（不放宽任何门禁）**：针对 `TRIGGER_MISSING` 与 `TIMING_NO_ORIGIN`，强化 `trigger_step_id` 必填约束与计时起点表述范式，减少模型无谓打回。
2. **优化 `skills/cts-features.md` 归并粒度**：避免把同一页面/场景拆成过多碎片化功能，或在脚本/工作台选功能时按业务主题多选整组 `feature_ids`。
3. **人工抽检与定向扩面**：请测试工程师先盲评本次生成的 3 条用例（重点看可读性与可执行性），随后扩大至完整「设备识别/文件异常/播放详情页」功能组并验证 `cts-case-authoring.md` 调优后的一次通过率提升。

---

## 六、四项通用修复后全新隔离重跑对比（`mimo-v2.6-flash`）

在保留上一轮旧隔离目录的前提下，于全新隔离目录 `/Users/Admin/CTS-r2-validation/run-after-fix-20261214/` 完成四项通用修复后的从零重跑（含 `ui.build`），前后实测对比如下：

| 核心指标 | 整改前（旧隔离目录） | 整改后（新隔离目录） | 变化说明 |
|---|---:|---:|---|
| `ui.build` 解析 | 未执行 | **9 页面 / 282 画板 / 41,203 对象** | 真实 `mcp-store` 源包可用（`withScreenshot: 0`） |
| `features` 数量 | 54 个 | **20 个** | 按章节排序 + 扩批 + 透传已有功能名，碎片收敛 63% |
| 3 功能覆盖合同 / 测试点 | 8 / 8 | **24 / 24** | 覆盖范围扩大 3 倍 |
| 测试点审批通过率 | 75%（6/8，2 缺前置被拦） | **100%（24/24，blocked=0）** | 公共前置条件透传生效 |
| `TIMING_NO_ORIGIN`（`m4s` 误判） | 1 条（16.7%） | **0 条（0%）** | 标识符边界正则彻底消除 `m4s`→4s 误判 |
| `TRIGGER_MISSING` 占比 | 2/6（33.3%） | **1/24（4.2%）** | Skill + 回炉提示对齐后大幅下降 |
| 最终保留结构化用例 | 3 条 | **7 条**（`C-0001`~`C-0007`） | 含 U盘断开、空播放列表、播放详情页等 |
| 纯 UI 零协议污染率 | 100%（3/3） | **100%（7/7）** | 全程 `signals: []`，零误绑 |
| G207 原目录 SHA-256 | 一致（370 文件） | **一致（370 文件）** | `9b854f88...` 零写入、零污染 |

### 本轮新暴露的下一步优化聚焦点（17 条打回分布）
- `STEP_NO_PLACE`（5 条）与 `STEP_PLACE_AMBIGUOUS`（4 条）：因隔离项目沿用了旧 `project.json` 中系统设置模块的 `surfaces: ["OTA升级", "车辆设置", "隐私授权弹窗"]`，导致「在播放详情页点击…」因未命中该静态列表而被判缺位置。后续可让位置白名单优先从当前模块 `ui.build` 解析出的真实页面/画板名称动态注入，避免跨模块 `surfaces` 误杀。
- `ASSERTION_COMPOUND_OBJECT`（4 条）与 `ASSERTION_REF_MISMATCH`（3 条）：`obligations.js` 从长 `expected` 拆出的组合对象名（如 `播放进度条展示与调节`、`上一首/下一首/播放/暂停控制`）自身带 `与`/`/`，导致下游 `case-structure.js` 严格按单对象门禁拦截。

- **新隔离导出 Excel**：
  - 精简执行视图：[P-R2-USB-MUSIC-车载音乐-M-usb-music-draft-cases-2026-12-14112522240.xlsx](file:///Users/Admin/CTS-r2-validation/run-after-fix-20261214/exports/P-R2-USB-MUSIC-%E8%BD%A6%E8%BD%BD%E9%9F%B3%E4%B9%90-M-usb-music-draft-cases-2026-12-14112522240.xlsx)
  - 标准视图：[P-R2-USB-MUSIC-车载音乐-M-usb-music-draft-cases-2026-12-14112522266.xlsx](file:///Users/Admin/CTS-r2-validation/run-after-fix-20261214/exports/P-R2-USB-MUSIC-%E8%BD%A6%E8%BD%BD%E9%9F%B3%E4%B9%90-M-usb-music-draft-cases-2026-12-14112522266.xlsx)

---

## 七、第三轮修复后隔离重跑对比（`XX页/接口` 地点识别 + 结构化合同义务 + `expected` 自动拼装）

在全新隔离目录 `/Users/Admin/CTS-r2-validation/run-after-fix2-20261214/` 使用 `mimo-v2.6-flash` 从零完整重跑（`26/26` 自动化回归全部 PASS），三轮实测对比如下：

| 核心指标 | 第一轮（基线） | 第二轮（P0-1~P0-4） | 第三轮（地点 + 合同结构化） |
|---|---:|---:|---:|
| `features` 数量 | 54 个 | 20 个 | **20 个** |
| 测试点总数 / 审批通过率 | 8 / 75%（6/8） | 24 / 100%（24/24） | **15 / 100%（15/15，`blocked=0`）** |
| 用例通过率（留存 / 已批准点） | 3/6（50.0%） | 7/24（29.2%） | **13/15（86.7%）** |
| `TIMING_NO_ORIGIN`（`m4s` 误判） | 1 | **0** | **0** |
| `STEP_NO_PLACE` / `STEP_PLACE_AMBIGUOUS` | — | 5 / 4 | **0 / 0（全部归零）** |
| `ASSERTION_REF_MISMATCH` / `COMPOUND_OBJECT` | — | 3 / 4 | **1 / 2**（仅剩 2 条合同自含 `/`） |
| 纯 UI 零协议污染率 | 100%（3/3） | 100%（7/7） | **100%（13/13，`signals: []`）** |
| G207 原目录 SHA-256 | 一致（370 文件） | 一致（370 文件） | **一致（370 文件 `9b854f88...`）** |

- **第三轮隔离导出 Excel**：
  - 精简执行视图：[P-R2-USB-MUSIC-车载音乐-M-usb-music-draft-cases-2026-12-14135515959.xlsx](file:///Users/Admin/CTS-r2-validation/run-after-fix2-20261214/exports/P-R2-USB-MUSIC-%E8%BD%A6%E8%BD%BD%E9%9F%B3%E4%B9%90-M-usb-music-draft-cases-2026-12-14135515959.xlsx)
  - 标准视图：[P-R2-USB-MUSIC-车载音乐-M-usb-music-draft-cases-2026-12-14135515988.xlsx](file:///Users/Admin/CTS-r2-validation/run-after-fix2-20261214/exports/P-R2-USB-MUSIC-%E8%BD%A6%E8%BD%BD%E9%9F%B3%E4%B9%90-M-usb-music-draft-cases-2026-12-14135515988.xlsx)



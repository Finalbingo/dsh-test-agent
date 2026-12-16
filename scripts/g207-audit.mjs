import fs from 'node:fs';
import path from 'node:path';

const BASE = '/Users/Admin/Documents/CTS-testagent/artifacts/P-9138bb306b';
const OUT = '/Users/Admin/.gemini/antigravity/brain/11b10b18-4bef-4bc9-a54d-7842a5ebe941/scratch/audit-g207-result.json';

const MODULES = [
  { id: 'M-main', name: '系统设置' },
  { id: 'M-d27fba', name: '蓝牙电话' },
  { id: 'M-0373cb', name: '车载音乐' },
];

const PSEUDO_RE = /原文文档|读取.*条目|功能清单|修订记录|章节|文档中列出|原文列出|核对文档|适用范围核验|车型\d+|本版原文|文档原文/;
const VAGUE_EXP_RE = /根据.*调节|相应|正常显示|符合预期|正确显示|按照.*逻辑|按.*规则|满足.*要求|无异常|正常加载|正常播放|正常切换|正常更新/;
const BLACKBOX_STEP_RE = /触发一次.*使.*成功|构造.*状态|使.*满足|处于.*状态|读取.*条目/;

const SCENARIOS = {
  'M-main': {
    '显示模式(白天/黑夜/自动)': /显示模式|白天|黑夜|自动模式/,
    '大灯信号0x18FFDA21': /0x18FFDA21|大灯|位置灯/,
    '自动亮度20%/90%': /20%|90%|自动调节.*亮度|自动亮度/,
    '行车视频14.9/15/3s': /14\.9|行车视频|车速.*视频|3s|3秒/,
    '时间同步/GNSS/制式': /时间同步|GNSS|GPS|24小时|12小时|网络时间/,
    '蓝牙32字节/AiDrive/6轮20s': /32字节|AiDrive|6轮|20s|20秒|蓝牙名称/,
    'Wi-Fi 64字节/隐藏网络': /64字节|隐藏网络|Wi-?Fi|热点/,
    '音量0%/2%/1%步进': /0%|2%|1%|步进|音量/,
    'GALA随速音量': /GALA|随速音量/,
    '存储空间': /存储|清理|剩余空间/,
    '版本信息': /版本信息|软件版本|VIN|序列号/,
    '恢复出厂/挡位/逐项重置': /恢复出厂|P挡|挡位|逐项|重置/,
    '检测新版本/OTA': /检测新版本|OTA|新版本/,
    '隐私授权': /隐私|授权|协议/,
  },
  'M-d27fba': {
    'PBAP授权/拒绝': /授权|PBAP|拒绝|允许/,
    '重连清旧数据': /重连.*清|清除.*旧|切换手机|断开.*列表/,
    '联系人2000上限': /2000|上限/,
    '最近通话199/200/201': /199|200|201|最近通话|通话记录/,
    '排序A-Z/#': /A-Z|排序|首字母|#/,
    '姓名16/17字符截断': /16|17|截断|省略/,
    '同名/同号合并': /合并|同号|同名|多号码/,
    '时间格式(刚刚/分钟前/昨天)': /刚刚|分钟前|昨天|时间格式/,
    '拨号删除/22-23位/重拨': /22|23|重拨|长按.*删除|拨号/,
    '通话时长计时': /通话时长|计时|00:00/,
    '三方通话': /三方|保持|切换通话|合并通话/,
    '15s灵动岛': /15s|15秒|灵动岛|胶囊|悬浮/,
    '微信/QQ通话': /微信|QQ|VoIP|网络电话/,
    '互斥(AVM/倒车/息屏/语音)': /AVM|倒车|息屏|语音|互斥|打断/,
  },
  'M-0373cb': {
    'USB格式与不支持': /MP3|FLAC|WAV|AAC|APE|OGG|不支持|音频格式/,
    '文件系统FAT32/NTFS/exFAT': /FAT32|NTFS|exFAT/,
    '扫描不自动播': /扫描|自动播放|插入U盘/,
    '无法播放Toast': /Toast|无法播放|损坏|加密/,
    '批量删除': /批量|删除|多选/,
    '断点记忆': /断点|记忆|ACC|重启|拔插/,
    '文件夹平铺': /文件夹|平铺|目录/,
    '搜索功能': /搜索|无结果|关键字/,
    '排序A-Z/#': /A-Z|排序|#/,
    'MiniPlayer': /MiniPlayer|迷你播放器|底栏|悬浮/,
    '循环模式首尾': /列表循环|单曲循环|随机|首|尾|上一首|下一首/,
    '蓝牙双向控制': /AVRCP|双向|手机端.*车机|车机端.*手机|同步/,
    '蓝牙进度不可调': /进度条|不可调|拖拽/,
    '蓝牙断开退出': /断开.*退出|无连接/,
  }
};

function readJson(p) {
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  return Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
}

function normTitle(t) {
  return String(t || '').replace(/\s+/g, '').replace(/[，。；：、（）()【】\[\]]/g, '').toLowerCase();
}

function caseText(c) {
  return [
    c.title,
    c.precondition,
    ...(Array.isArray(c.steps) ? c.steps : [c.steps]),
    ...(Array.isArray(c.expected) ? c.expected : [c.expected]),
  ].filter(Boolean).join('\n');
}

function compactCase(c) {
  return {
    case_id: c.case_id,
    point_id: c.point_id,
    title: c.title,
    priority: c.priority,
    type: c.type,
    case_role: c.case_role,
    precondition: c.precondition,
    steps: c.steps,
    expected: c.expected,
    signals: c.signals,
    contract_refs: c.contract_refs,
    fact_refs: c.fact_refs,
  };
}

const report = { generatedAt: new Date().toISOString(), modules: {} };

for (const mod of MODULES) {
  const dir = path.join(BASE, mod.id);
  const facts = readJson(path.join(dir, 'facts.json'));
  const features = readJson(path.join(dir, 'features.json'));
  const contracts = readJson(path.join(dir, 'contracts.json'));
  const points = readJson(path.join(dir, 'points.json'));
  const cases = readJson(path.join(dir, 'cases.json'));

  const titleSet = new Set();
  const normSet = new Set();
  const normGroups = new Map();
  const contractRefGroups = new Map();
  const priorityCounts = {};
  const typeCounts = {};
  const roleCounts = {};
  let withSignals = 0;
  const signalSamples = [];
  const pseudoCases = [];
  const vagueCases = [];
  const blackboxCases = [];

  for (const c of cases) {
    titleSet.add(c.title);
    const nt = normTitle(c.title);
    normSet.add(nt);
    if (!normGroups.has(nt)) normGroups.set(nt, []);
    normGroups.get(nt).push(c.title);

    const cref = JSON.stringify((c.contract_refs || []).slice().sort());
    if (!contractRefGroups.has(cref)) contractRefGroups.set(cref, []);
    contractRefGroups.get(cref).push(c.title);

    priorityCounts[c.priority || 'unknown'] = (priorityCounts[c.priority || 'unknown'] || 0) + 1;
    typeCounts[c.type || 'unknown'] = (typeCounts[c.type || 'unknown'] || 0) + 1;
    roleCounts[c.case_role || 'unknown'] = (roleCounts[c.case_role || 'unknown'] || 0) + 1;

    if (Array.isArray(c.signals) && c.signals.length > 0) {
      withSignals++;
      if (signalSamples.length < 5) signalSamples.push({ title: c.title, signals: c.signals });
    }

    const fullText = caseText(c);
    const stepsText = (Array.isArray(c.steps) ? c.steps : [c.steps]).join('\n');
    const expText = (Array.isArray(c.expected) ? c.expected : [c.expected]).join('\n');

    if (PSEUDO_RE.test(fullText)) {
      pseudoCases.push(compactCase(c));
    }
    if (VAGUE_EXP_RE.test(expText)) {
      vagueCases.push(compactCase(c));
    }
    if (BLACKBOX_STEP_RE.test(stepsText)) {
      blackboxCases.push(compactCase(c));
    }
  }

  const dupNormClusters = [...normGroups.entries()]
    .filter(([, arr]) => arr.length > 1)
    .sort((a, b) => b[1].length - a[1].length);

  const dupContractClusters = [...contractRefGroups.entries()]
    .filter(([k, arr]) => k !== '[]' && arr.length > 1)
    .sort((a, b) => b[1].length - a[1].length);

  // Contracts stats
  const contractStatus = {};
  const blockedSamples = [];
  for (const ct of contracts) {
    const st = ct.status || ct.review_status || ct.verdict || (ct.blocked ? 'blocked' : 'ok');
    contractStatus[st] = (contractStatus[st] || 0) + 1;
    if (/block|reject|fail|need|clarif|unapprov/i.test(String(st)) || ct.blocked || (ct.gaps && ct.gaps.length)) {
      if (blockedSamples.length < 10) {
        blockedSamples.push({
          contract_id: ct.contract_id || ct.id,
          title: ct.title,
          status: st,
          reason: ct.reason || ct.blocked_reason || ct.gaps || null,
        });
      }
    }
  }

  // Scenario coverage
  const scenarioCoverage = {};
  for (const [label, re] of Object.entries(SCENARIOS[mod.id])) {
    const matched = cases.filter((c) => re.test(caseText(c)));
    scenarioCoverage[label] = {
      count: matched.length,
      samples: matched.slice(0, 3).map(compactCase),
    };
  }

  report.modules[mod.id] = {
    name: mod.name,
    counts: {
      facts: facts.length,
      features: features.length,
      contracts: contracts.length,
      points: points.length,
      cases: cases.length,
      uniqueTitles: titleSet.size,
      uniqueNormTitles: normSet.size,
      dupNormClusterCount: dupNormClusters.length,
      dupContractClusterCount: dupContractClusters.length,
      casesWithSignals: withSignals,
      pseudoCases: pseudoCases.length,
      vagueExpectedCases: vagueCases.length,
      blackboxStepCases: blackboxCases.length,
    },
    priorityCounts,
    typeCounts,
    roleCounts,
    contractStatus,
    blockedContractSamples: blockedSamples,
    signalSamples,
    topDupNormClusters: dupNormClusters.slice(0, 10).map(([k, arr]) => ({ key: k, count: arr.length, titles: arr.slice(0, 5) })),
    topDupContractClusters: dupContractClusters.slice(0, 10).map(([k, arr]) => ({ contract_refs: k, count: arr.length, titles: arr.slice(0, 5) })),
    pseudoSamples: pseudoCases.slice(0, 10),
    vagueSamples: vagueCases.slice(0, 10),
    blackboxSamples: blackboxCases.slice(0, 10),
    scenarioCoverage,
  };
}

fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

// Concise stdout summary
for (const mod of MODULES) {
  const m = report.modules[mod.id];
  console.log(`\n=== ${mod.name} (${mod.id}) ===`);
  console.log('counts:', JSON.stringify(m.counts));
  console.log('priority:', JSON.stringify(m.priorityCounts));
  console.log('type:', JSON.stringify(m.typeCounts));
  console.log('contractStatus:', JSON.stringify(m.contractStatus));
  const covSummary = Object.fromEntries(Object.entries(m.scenarioCoverage).map(([k, v]) => [k, v.count]));
  console.log('scenarioCoverage:', JSON.stringify(covSummary));
}

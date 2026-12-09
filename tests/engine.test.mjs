/* =========================================================================
   engine.js 单元测试（纯数学 / 评分逻辑，不联网、不加载模型）
   跑法：  node tests/engine.test.mjs
   全绿打印 PASS n；有失败打印 FAIL 并 process.exitCode = 1
   ========================================================================= */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { contentTypeFor, fullContentTypeFor, mimeMatches, normalizeMime, extOf, needsCheck } from '../deploy/mime-types.mjs';
import { buildManifest, collectFiles, COPY_ENTRIES, VENDOR_EXPECTED, VENDOR_REQUIRED, formatBytes, buildHeadersText, HEADER_RULES, HEADERS_NAME } from '../deploy/build-deploy.mjs';
import { VENDOR_TARGETS, DEFAULT_CHUNK, MAX_BACKOFF_MS, planChunks, parseContentRange, magicOk, magicOffset, kindForPath, verifySize, shouldSkip, backoffDelay, percentOf } from '../deploy/fetch-vendor.mjs';
import { joinUrl, pickPaths, DEFAULT_PATHS } from '../deploy/check-mime.mjs';

const require = createRequire(import.meta.url);
const mod = require('../js/engine.js');
const I = (mod && mod._internals) || (mod && mod.MilkFrogEngine && mod.MilkFrogEngine._internals);
if (!I) {
  console.error('engine.js 没有导出 _internals');
  process.exit(1);
}
const ENGINE = (mod && mod.MilkFrogEngine) || globalThis.MilkFrogEngine;

let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('  \u2713 ' + name);
  } else {
    fail++;
    console.error('  \u2717 ' + name + (detail ? '  \u2192  ' + detail : ''));
  }
}

function near(name, actual, expected, eps = 1e-9) {
  const good = typeof actual === 'number' && isFinite(actual) && Math.abs(actual - expected) <= eps;
  ok(name, good, 'got ' + actual + ', want ' + expected + ' (\u00b1' + eps + ')');
}

function section(title) {
  console.log('\n' + title);
}

/* ---------- 造数据 ---------- */
const BASE = 0.5;

function makeLandmarks(overrides) {
  const lm = [];
  for (let i = 0; i < 33; i++) lm.push({ x: BASE, y: BASE, z: 0, visibility: 1 });
  for (const key of Object.keys(overrides || {})) {
    const p = overrides[key];
    lm[Number(key)] = { x: p[0], y: p[1], z: p[2] || 0, visibility: p[3] === undefined ? 1 : p[3] };
  }
  return lm;
}

/* 标准「一字马」合成姿势（左右对称）：肩宽 S = 0.2 */
const SPLIT = makeLandmarks({
  0: [0.5, 0.1],     // 鼻
  11: [0.4, 0.2],    // 左肩
  12: [0.6, 0.2],    // 右肩
  23: [0.42, 0.5],   // 左髋
  24: [0.58, 0.5],   // 右髋
  25: [0.3, 0.55],   // 左膝（与左肩、左踝共线）
  26: [0.7, 0.55],   // 右膝
  27: [0.2, 0.9],    // 左踝
  28: [0.8, 0.9],    // 右踝
  15: [0.5, 0.22]    // 左手腕（贴下巴）
});

const ptsOf = (lm) => I.normalizeLandmarks(lm, 1, 1);
const SPLIT_PTS = ptsOf(SPLIT);
const SPLIT_POSE = { id: 'test_split', measures: ['legSpread', 'kneeStraight', 'handToChin', 'torsoUpright'] };

/* ========================================================================= */
section('1. 契约 / 导出面');
/* ========================================================================= */
ok('engine.version === 1.0.0', ENGINE && ENGINE.version === '1.0.0', String(ENGINE && ENGINE.version));
ok('engine 暴露 init/probe/analyze/dispose', ['init', 'probe', 'analyze', 'dispose'].every((k) => typeof ENGINE[k] === 'function'));

const W = I.getWeights();
near('两权重之和恒为 1', W.pose + W.appearance, 1, 1e-9);
near('姿势权重 0.6', W.pose, 0.6, 1e-12);
near('外形权重 0.4', W.appearance, 0.4, 1e-12);
ok('权重表里不再有 expression 维度', W.expression === undefined && Object.keys(W).length === 2,
  JSON.stringify(W));

const CONTRACT_MEASURES = [
  'legSpread', 'kneeStraight', 'handToChin', 'torsoUpright',
  'wristsCloseHigh', 'elbowOut', 'fingersDown',
  'handsOnHipFront', 'torsoLean',
  'horseStance', 'palmPush', 'elbowStraight',
  'handsOnBelly', 'crossLeg', 'hipLow', 'handAboveShoulder',
  'bodyHorizontal', 'handOnFace', 'elbowSupport',
  'handBesideFace', 'handsOnFloor', 'handNearEar', 'legsStacked',
  'legAboveHip', 'armsUp'
];
ok('契约里 25 个 measure 全部有定义', CONTRACT_MEASURES.every((id) => !!I.MEASURE_DEFS[id]),
  CONTRACT_MEASURES.filter((id) => !I.MEASURE_DEFS[id]).join(','));
ok('引擎实现表里没有多余的 measure', Object.keys(I.MEASURE_DEFS).length === CONTRACT_MEASURES.length,
  String(Object.keys(I.MEASURE_DEFS).length));
ok('每个 measure 都有中文 label / target / tol / weight',
  Object.keys(I.MEASURE_DEFS).every((id) => {
    const d = I.MEASURE_DEFS[id];
    return typeof d.label === 'string' && d.label.length > 0 && typeof d.run === 'function'
      && Array.isArray(d.target) && isFinite(d.tol) && isFinite(d.weight);
  }));
ok('表情类 measure 已彻底消失（mouthOpen / smile / tongueOut）',
  ['mouthOpen', 'smile', 'tongueOut'].every((id) => !I.MEASURE_DEFS[id]));
ok('每个动作的 measure 名都在实现表里（无悬空名）',
  (globalThis.MILK_FROG_POSES || []).every((p) => p.measures.every((m) => !!I.MEASURE_DEFS[m])),
  JSON.stringify((globalThis.MILK_FROG_POSES || []).filter((p) => p.measures.some((m) => !I.MEASURE_DEFS[m])).map((p) => p.id)));
ok('每个动作至少 2 条身体侧 measure',
  (globalThis.MILK_FROG_POSES || []).every((p) => p.measures.length >= 2),
  JSON.stringify((globalThis.MILK_FROG_POSES || []).filter((p) => p.measures.length < 2).map((p) => p.id)));

/* ========================================================================= */
section('2. scoreMeasure 区间打分');
/* ========================================================================= */
near('落在区间内 → 1', I.scoreMeasure(2.0, [1.2, 3.0], 0.6), 1);
near('低于下界 0.2 / tol 0.6 → 0.667', I.scoreMeasure(1.0, [1.2, 3.0], 0.6), 0.6666666667, 1e-9);
near('低于下界正好 tol → 0', I.scoreMeasure(0.6, [1.2, 3.0], 0.6), 0);
near('高于上界正好 tol → 0', I.scoreMeasure(3.6, [1.2, 3.0], 0.6), 0);
near('超出 tol 两倍仍夹到 0', I.scoreMeasure(10, [1.2, 3.0], 0.6), 0);
near('反向区间也能用', I.scoreMeasure(2.0, [3.0, 1.2], 0.6), 1);
near('NaN 值 → 0', I.scoreMeasure(NaN, [0, 1], 0.2), 0);
near('缺 target → 0', I.scoreMeasure(0.5, null, 0.2), 0);

/* ========================================================================= */
section('3. 姿势汇总 scorePoseFromMeasures');
/* ========================================================================= */
const perfect = I.evaluateMeasures(SPLIT_PTS, SPLIT_POSE);
ok('合成一字马 4 项全部测到', perfect.length === 4 && perfect.every((m) => m.evaluated),
  JSON.stringify(perfect.map((m) => [m.id, m.evaluated, m.score])));
const perfectInfo = I.scorePoseFromMeasures(perfect);
ok('全部 measure 满分 → 姿势 95~100', perfectInfo.score >= 95 && perfectInfo.score <= 100, String(perfectInfo.score));
near('全部满分时 coverage = 1', perfectInfo.coverage, 1);
ok('全部满分不算低置信', perfectInfo.lowConfidence === false);

const badInfo = I.scorePoseFromMeasures([
  { id: 'a', score: 0.05, weight: 1, evaluated: true },
  { id: 'b', score: 0.10, weight: 1, evaluated: true },
  { id: 'c', score: 0.15, weight: 1, evaluated: true }
]);
ok('全部偏离 → 姿势 < 30', badInfo.score < 30, String(badInfo.score));

/* ④ 单 measure 缺失：权重置 0 并重算分母 */
const renorm = I.scorePoseFromMeasures([
  { id: 'a', score: 1.0, weight: 1, evaluated: true },
  { id: 'b', score: 0.0, weight: 1, evaluated: false },
  { id: 'c', score: 0.6, weight: 1, evaluated: true }
]);
near('缺失项不参与分母：raw = (1+0.6)/2', renorm.raw, 0.8, 1e-9);
near('缺失项不参与分母：coverage = 2/3', renorm.coverage, 2 / 3, 1e-9);
ok('缺失项不参与分母：score = 84（若错误地按 3 项算是 60）', renorm.score === 84, String(renorm.score));

/* ⑥ coverage < 0.5 → 封顶 60 + lowConfidence */
const capped = I.scorePoseFromMeasures([
  { id: 'a', score: 1, weight: 1, evaluated: true },
  { id: 'b', score: 1, weight: 1, evaluated: false },
  { id: 'c', score: 1, weight: 1, evaluated: false },
  { id: 'd', score: 1, weight: 1, evaluated: false }
]);
near('coverage = 0.25', capped.coverage, 0.25, 1e-9);
ok('coverage < 0.5 → 姿势封顶 60', capped.score === 60, String(capped.score));
ok('coverage < 0.5 → lowConfidence = true', capped.lowConfidence === true);

const emptyInfo = I.scorePoseFromMeasures([]);
ok('空 measures → 0 分且不崩', emptyInfo.score === 0 && emptyInfo.coverage === 0);

/* ========================================================================= */
section('4. 镜像');
/* ========================================================================= */
const mirrored = I.mirrorLandmarks(SPLIT_PTS);
ok('镜像交换了 11/12', mirrored[11].x === SPLIT_PTS[12].x && mirrored[12].x === SPLIT_PTS[11].x);
ok('镜像交换了 15/16', mirrored[15].x === SPLIT_PTS[16].x && mirrored[16].x === SPLIT_PTS[15].x);
ok('镜像交换了 27/28', mirrored[27].x === SPLIT_PTS[28].x && mirrored[28].x === SPLIT_PTS[27].x);
ok('镜像不改变点数', mirrored.length === SPLIT_PTS.length);
ok('镜像不修改原数组', SPLIT_PTS[11].x === 0.4);

const mirInfo = I.scorePoseFromMeasures(I.evaluateMeasures(I.mirrorLandmarks(SPLIT_PTS), SPLIT_POSE));
ok('对称动作镜像后姿势分不变', mirInfo.score === perfectInfo.score,
  mirInfo.score + ' vs ' + perfectInfo.score);
near('对称动作镜像后 raw 不变', mirInfo.raw, perfectInfo.raw, 1e-9);

/* ========================================================================= */
section('5. 外形 scoreAppearance（黄色占比边界 0.1 / 0.3 / 0.6 / 0.9）');
/* ========================================================================= */
const full = { roundness: 0.6, bboxAreaRatio: 0.4 };   // 两项都落在满分区间
ok('yellowRatio 0.1 → 77', I.scoreAppearance({ yellowRatio: 0.1, ...full }).score === 77,
  String(I.scoreAppearance({ yellowRatio: 0.1, ...full }).score));
ok('yellowRatio 0.3 → 100', I.scoreAppearance({ yellowRatio: 0.3, ...full }).score === 100,
  String(I.scoreAppearance({ yellowRatio: 0.3, ...full }).score));
ok('yellowRatio 0.6 → 80', I.scoreAppearance({ yellowRatio: 0.6, ...full }).score === 80,
  String(I.scoreAppearance({ yellowRatio: 0.6, ...full }).score));
ok('yellowRatio 0.9 → 40', I.scoreAppearance({ yellowRatio: 0.9, ...full }).score === 40,
  String(I.scoreAppearance({ yellowRatio: 0.9, ...full }).score));
ok('yellowRatio 0.01（几乎没穿黄）→ 0', I.scoreAppearance({ yellowRatio: 0.01, ...full }).yellowScore === 0);
ok('yellowRatio 0.15 起满分', I.scoreAppearance({ yellowRatio: 0.15, ...full }).yellowScore === 1);
ok('yellowRatio 0.5 仍是满分', I.scoreAppearance({ yellowRatio: 0.5, ...full }).yellowScore === 1);
ok('三项全 0 → 0 分', I.scoreAppearance({ yellowRatio: 0, roundness: 0, bboxAreaRatio: 0 }).score === 0);
ok('roundness 越界会扣分', I.scoreAppearance({ yellowRatio: 0.3, roundness: 0.95, bboxAreaRatio: 0.4 }).score < 100);

/* ========================================================================= */
section('6. 两维度权重与重归一');
/* ========================================================================= */
const bothTotals = I.combineTotals({ pose: 90, appearance: 80 });
near('两维度齐全时 pose 权重 0.6', bothTotals.weightsApplied.pose, 0.6, 1e-12);
near('两维度齐全时 appearance 权重 0.4', bothTotals.weightsApplied.appearance, 0.4, 1e-12);
ok('两维度齐全时 weightsApplied 只有两个键',
  Object.keys(bothTotals.weightsApplied).length === 2 && bothTotals.weightsApplied.expression === undefined);
ok('重归一后总分 = round(0.6*90 + 0.4*80) = 86', bothTotals.score === 86, String(bothTotals.score));

const poseOnlyTotals = I.combineTotals({ pose: 90, appearance: null });
ok('外形缺失 → weightsApplied.appearance === 0', poseOnlyTotals.weightsApplied.appearance === 0);
near('外形缺失 → 姿势权重重归一到 1.0', poseOnlyTotals.weightsApplied.pose, 1, 1e-12);
ok('外形缺失 → 总分就是姿势分', poseOnlyTotals.score === 90, String(poseOnlyTotals.score));

const appOnlyTotals = I.combineTotals({ pose: null, appearance: 80 });
ok('自评（只有外形）→ weightsApplied.pose === 0', appOnlyTotals.weightsApplied.pose === 0);
near('自评（只有外形）→ 外形权重重归一到 1.0', appOnlyTotals.weightsApplied.appearance, 1, 1e-12);
ok('自评（只有外形）→ 总分就是外形分', appOnlyTotals.score === 80, String(appOnlyTotals.score));

const emptyTotals = I.combineTotals({ pose: null, appearance: null });
ok('两维度都没评估 → 0 分且权重全 0',
  emptyTotals.score === 0 && emptyTotals.weightsApplied.pose === 0 && emptyTotals.weightsApplied.appearance === 0);

const dBoth = I.scoreDimensions({ pose: 80, appearance: 60 });
ok('dimensions 只有 pose / appearance 两个键',
  Object.keys(dBoth.dimensions).length === 2 && Object.keys(dBoth.dimensions).sort().join(',') === 'appearance,pose',
  Object.keys(dBoth.dimensions).join(','));
ok('dimensions.expression 不存在', dBoth.dimensions.expression === undefined);
near('两维度都在时维度权重 0.6 / 0.4', dBoth.dimensions.pose.weight, 0.6, 1e-12);
near('外形维度权重 0.4', dBoth.dimensions.appearance.weight, 0.4, 1e-12);
ok('权重和恒为 1', Math.abs(dBoth.dimensions.pose.weight + dBoth.dimensions.appearance.weight - 1) <= 1e-12);

const dNoApp = I.scoreDimensions({ pose: 80 });
ok('外形不可评估 → 外形 evaluated:false / weight:0',
  dNoApp.dimensions.appearance.evaluated === false && dNoApp.dimensions.appearance.weight === 0);
near('外形不可评估 → 姿势权重 1.0', dNoApp.weightsApplied.pose, 1, 1e-12);

const dAppOnly = I.scoreDimensions({ appearance: 60 });
near('只算外形（自评）→ appearance 权重 1.0', dAppOnly.weightsApplied.appearance, 1, 1e-12);
ok('只算外形（自评）→ 总分 = 外形分', dAppOnly.score === 60, String(dAppOnly.score));
ok('只算外形（自评）→ pose evaluated:false', dAppOnly.dimensions.pose.evaluated === false);

const dNone = I.scoreDimensions({});
ok('两维度都没评估 → 分数 0 且 weightsApplied 全 0',
  dNone.score === 0 && dNone.weightsApplied.pose === 0 && dNone.weightsApplied.appearance === 0);
ok('两维度都没评估 → dimensions 仍只有两个键', Object.keys(dNone.dimensions).length === 2);

/* ========================================================================= */
section('7. 关键点 / measure 手算对照');
/* ========================================================================= */
const measured = {};
for (const m of I.evaluateMeasures(SPLIT_PTS, { id: 'x', measures: CONTRACT_MEASURES })) measured[m.id] = m;

near('legSpread = 踝距 0.6 / 肩宽 0.2 = 3.0', measured.legSpread.value, 3.0, 1e-9);
near('legSpread 打分落在区间内 → 1', measured.legSpread.score, 1, 1e-9);
near('kneeStraight = 180°（肩-膝-踝共线）', measured.kneeStraight.value, 180, 1e-6);
near('kneeStraight 打分 → 1', measured.kneeStraight.score, 1, 1e-6);
near('handToChin = 0.12 / 0.2 = 0.6', measured.handToChin.value, 0.6, 1e-9);
ok('handToChin 恰在下界内 → 满分', measured.handToChin.score > 0.999999);
near('torsoUpright = 0°（完全竖直）', measured.torsoUpright.value, 0, 1e-9);
near('torsoLean = 0° → 1 - 8/15 = 0.4667', measured.torsoLean.score, 8 / 15 === 8 / 15 ? (1 - 8 / 15) : 0, 1e-9);
near('bodyHorizontal = |90 - 0| = 90°', measured.bodyHorizontal.value, 90, 1e-6);
near('handsOnBelly = 两腕到**腹部基准点（脐高 = 髋中点 + 0.30T）**距离取最大那只 / T（右手在髋线、左手举到下巴 → 用左手 0.19 / 0.3）',
  measured.handsOnBelly.value, 0.19 / 0.3, 1e-9);
near('一手在肚子上、另一手举高到髋线 ±18% 体高之外 → handsOnBelly 直接 0（旧实现取最小值会满分）',
  measured.handsOnBelly.score, 0, 1e-9);

const hidden = SPLIT.slice();
hidden[27] = { x: 0.2, y: 0.9, z: 0, visibility: 0.2 };
const hiddenMeas = {};
for (const m of I.evaluateMeasures(ptsOf(hidden), { id: 'x', measures: CONTRACT_MEASURES })) hiddenMeas[m.id] = m;
ok('踝 visibility 0.2 → legSpread evaluated = false', hiddenMeas.legSpread.evaluated === false);
ok('踝 visibility 0.2 → legSpread score = 0', hiddenMeas.legSpread.score === 0);
ok('单侧缺失不影响 kneeStraight（另一条腿仍可算）', hiddenMeas.kneeStraight.evaluated === true);

const scaled = I.normalizeLandmarks([{ x: 0.5, y: 0.25, z: 0, visibility: 1 }], 200, 100);
near('normalizeLandmarks 按宽高换算 x', scaled[0].x, 100);
near('normalizeLandmarks 按宽高换算 y', scaled[0].y, 25);
near('normalizeLandmarks 保留归一化 nx', scaled[0].nx, 0.5);
ok('normalizeLandmarks 缺 visibility 默认 1', I.normalizeLandmarks([{ x: 0, y: 0 }], 1, 1)[0].v === 1);

/* ========================================================================= */
section('8. 建议文案 buildAdvice');
/* ========================================================================= */
const weakAdvice = I.buildAdvice([
  { id: 'legSpread', label: '开腿幅度', score: 0.1, evaluated: true, value: 0.5 },
  { id: 'kneeStraight', label: '膝盖伸直', score: 0.9, evaluated: true, value: 170 }
]);
ok('最弱项给出「腿再打开一点」', weakAdvice.includes('腿再打开一点'), weakAdvice);
ok('建议是中文句子（以句号结尾）', /[\u4e00-\u9fa5]/.test(weakAdvice) && weakAdvice.endsWith('。'), weakAdvice);

const goodAdvice = I.buildAdvice([
  { id: 'legSpread', label: '开腿幅度', score: 0.95, evaluated: true, value: 2.0 },
  { id: 'kneeStraight', label: '膝盖伸直', score: 0.92, evaluated: true, value: 175 }
]);
ok('全部达标 → 给鼓励而不是挑刺', goodAdvice.includes('到位'), goodAdvice);

const noAdvice = I.buildAdvice([{ id: 'legSpread', score: 0, evaluated: false }]);
ok('没有任何可评估项 → 给「离镜头远一点」类提示', noAdvice.includes('离镜头远一点'), noAdvice);

/* ========================================================================= */
section('9. 健壮性：不 throw / 无 NaN / 分数恒在 0~100');
/* ========================================================================= */
let fuzzBad = 0;
for (let i = 0; i < 400; i++) {
  const n = 1 + Math.floor(Math.random() * 5);
  const list = [];
  for (let k = 0; k < n; k++) {
    list.push({
      id: 'm' + k,
      score: Math.random() < 0.15 ? NaN : Math.random(),
      weight: Math.random() < 0.2 ? 0 : Math.random() * 2,
      evaluated: Math.random() > 0.3
    });
  }
  const r = I.scorePoseFromMeasures(list);
  if (!isFinite(r.score) || !Number.isInteger(r.score) || r.score < 0 || r.score > 100) fuzzBad++;
  if (!isFinite(r.raw) || r.raw < 0 || r.raw > 1) fuzzBad++;
  if (!isFinite(r.coverage) || r.coverage < 0 || r.coverage > 1) fuzzBad++;
}
ok('400 组随机 measures：score 恒为 0~100 的整数、raw/coverage 恒在 0~1', fuzzBad === 0, String(fuzzBad));

let appBad = 0;
for (let i = 0; i < 300; i++) {
  const r = I.scoreAppearance({
    yellowRatio: Math.random() * 1.2 - 0.1,
    roundness: Math.random() * 1.2 - 0.1,
    bboxAreaRatio: Math.random() * 1.2 - 0.1
  });
  if (!isFinite(r.score) || r.score < 0 || r.score > 100) appBad++;
}
ok('300 组随机外形输入：分数恒在 0~100', appBad === 0, String(appBad));

let totalBad = 0;
for (let i = 0; i < 300; i++) {
  const input = {
    pose: Math.random() < 0.1 ? null : Math.random() * 100,
    appearance: Math.random() < 0.1 ? null : Math.random() * 100
  };
  const r = I.combineTotals(input);
  if (!isFinite(r.score) || r.score < 0 || r.score > 100) totalBad++;
  const s = r.weightsApplied.pose + r.weightsApplied.appearance;
  const anyScore = ['pose', 'appearance'].some((k) => typeof input[k] === 'number');
  if (!isFinite(s)) totalBad++;
  else if (anyScore && Math.abs(s - 1) > 1e-9) totalBad++;
  else if (!anyScore && s !== 0) totalBad++;
  if (r.weightsApplied.expression !== undefined) totalBad++;
}
ok('300 组随机总分：分数 0~100，有可用维度时 weightsApplied 合计为 1、全空时为 0、不含 expression', totalBad === 0, String(totalBad));

ok('aggregateMeasures 空帧列表不崩', (() => {
  const r = I.aggregateMeasures([], SPLIT_POSE);
  return r.length === 4 && r.every((m) => m.evaluated === false && m.value === null);
})());

const probeRes = ENGINE.probe(null);
ok('probe(null) 不 throw 且返回 {ok:false}', probeRes && probeRes.ok === false && typeof probeRes.message === 'string');

const analyzeRes = await ENGINE.analyze(null);
ok('Node 里 analyze() 不 throw，返回 ok:false + UNSUPPORTED_ENV',
  analyzeRes && analyzeRes.ok === false && analyzeRes.error.code === 'UNSUPPORTED_ENV',
  JSON.stringify(analyzeRes));

ok('错误码只出现在枚举内', ['MODEL_LOAD_FAILED', 'UNSUPPORTED_ENV', 'FILE_PROTOCOL', 'IMAGE_DECODE_FAILED',
  'NO_PERSON', 'PARTIAL_BODY', 'NO_FACE', 'CAMERA_PERMISSION_DENIED', 'CAMERA_NOT_FOUND',
  'CAMERA_BUSY', 'SUPERSEDED', 'TIMEOUT'].includes(analyzeRes.error.code));

ok('凸包面积：单位正方形四点 = 1', Math.abs(I.convexHullArea([
  { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 0.5, y: 0.5 }
]) - 1) < 1e-9);
ok('凸包面积：共线点返回 0', I.convexHullArea([{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 }]) === 0);

/* ========================================================================= */
section('10. 加载进度折算 progressFor（0-1，单调）');
/* ========================================================================= */
const B_WASM = 14665716, B_POSE = I.POSE_MODEL === 'full' ? 9398198 : 5777746;
const B_ALL = B_WASM + B_POSE;
near('wasm 起步 = 0', I.progressFor('wasm', 0, B_WASM), 0);
near('wasm 下完 = 14.0M / 全部', I.progressFor('wasm', B_WASM, B_WASM), B_WASM / B_ALL, 1e-9);
near('pose 起步不会回退（接着 wasm 的进度）', I.progressFor('pose', 0, B_POSE), B_WASM / B_ALL, 1e-9);
near('pose 下完 = 1（分母不再含人脸模型）', I.progressFor('pose', B_POSE, B_POSE), 1);
near('已删除的 face 阶段 → 0', I.progressFor('face', 3758596, 3758596), 0);
near('ready = 1', I.progressFor('ready', 1, 1), 1);
near('未知 phase = 0', I.progressFor('???', 1, 1), 0);
near('total=0 不产生 NaN', I.progressFor('pose', 0, 0), B_WASM / B_ALL, 1e-9);
near('loaded=NaN 不产生 NaN', I.progressFor('pose', NaN, B_POSE), B_WASM / B_ALL, 1e-9);
ok('进度对 loaded 单调不减', (() => {
  let prev = -1;
  for (let i = 0; i <= 20; i++) {
    const v = I.progressFor('pose', (B_POSE * i) / 20, B_POSE);
    if (!isFinite(v) || v < prev) return false;
    prev = v;
  }
  return prev === (B_WASM + B_POSE) / B_ALL;
})());

/* ========================================================================= */
section('11. 评审回归：F1 双手类 measure / F2 单遍计算 / F3 死变量 / F4 未评估语义');
/* ========================================================================= */
const CONTRACT_SRC = readFileSync(new URL('../js/contract.js', import.meta.url), 'utf8');
const engineSource = readFileSync(new URL('../js/engine.js', import.meta.url), 'utf8');
const sandbox = vm.createContext({ window: {} });
vm.runInContext(CONTRACT_SRC, sandbox);
const POSES = sandbox.window.MILK_FROG_POSES;
const poseOf = (id) => POSES.find((p) => p.id === id);
const frameOf = (lm) => ({ pts: ptsOf(lm) });
const poseScoreOf = (lm, id) => I.scorePoseFromFrames([frameOf(lm)], poseOf(id), 1, 1).info.score;
const measureOf = (lm, id) => I.evaluateMeasures(ptsOf(lm), { id: 'x', measures: [id] })[0];

ok('从 contract.js 读到 11 个动作、去重后 25 项 measure',
  POSES.length === 11 && new Set(POSES.flatMap((p) => p.measures)).size === 25,
  POSES.length + ' / ' + new Set(POSES.flatMap((p) => p.measures)).size);

/* 本节 fixture 的骨架：肩 y = 0.25、髋 y = 0.52（躯干长 T = 0.27），肩宽 S = 0.12。
   真人比例：S = 0.24H、T = 0.29H、脐高 = 髋中点以上 0.08H ≈ 0.28T。
   engine 的腹部基准点 bellyMid = 髋中点 + 0.30×(肩中点−髋中点)，所以下面的「捧肚」fixture
   都把腕放在 BELLY_Y（= 0.439），这才是真人捧肚时手所在的高度。 */
const SH_Y = 0.25, HIP_Y = 0.52;
const BELLY_Y = HIP_Y + 0.30 * (SH_Y - HIP_Y);
/* H（体高）→ 归一化坐标：T = 0.29H → 0.27/0.29 */
const H2U = 0.27 / 0.29;

/* 中立站姿：肩髋膝踝在一条竖直线上，两腕自然下垂在身侧（评审 oracle 手算用的就是这组数） */
const NEUTRAL = makeLandmarks({
  0: [0.50, 0.12],
  11: [0.44, 0.25], 12: [0.56, 0.25],
  13: [0.43, 0.38], 14: [0.57, 0.38],
  15: [0.42, 0.53], 16: [0.58, 0.53],
  23: [0.45, 0.52], 24: [0.55, 0.52],
  25: [0.45, 0.72], 26: [0.55, 0.72],
  27: [0.45, 0.92], 28: [0.55, 0.92]
});
/* 双臂在身前捧住肚子：两腕贴中轴、抬到脐高（BELLY_Y = 0.439）。
   旧 fixture 把腕摆在髋线（0.52）上——那在真人身上是「手放在下腹/胯骨」，不是捧肚，
   正例因此一直「碰巧满分」，才没抓到基准点选错。 */
const BELLY = makeLandmarks({
  0: [0.50, 0.12],
  11: [0.44, SH_Y], 12: [0.56, SH_Y],
  13: [0.42, 0.39], 14: [0.58, 0.39],
  15: [0.47, BELLY_Y], 16: [0.53, BELLY_Y],
  23: [0.45, HIP_Y], 24: [0.55, HIP_Y],
  25: [0.45, 0.72], 26: [0.55, 0.72],
  27: [0.45, 0.92], 28: [0.55, 0.92]
});
/* 真人捧肚的「略分开」摆位：两腕在脐高、各偏中轴 dx = 0.055H（≈ 0.19T），dy 相对基准点 ≈ 0 */
const BELLY_REAL = makeLandmarks({
  0: [0.50, 0.12],
  11: [0.44, SH_Y], 12: [0.56, SH_Y],
  13: [0.42, 0.39], 14: [0.58, 0.39],
  15: [0.50 - 0.055 * H2U, BELLY_Y], 16: [0.50 + 0.055 * H2U, BELLY_Y],
  23: [0.45, HIP_Y], 24: [0.55, HIP_Y],
  25: [0.45, 0.72], 26: [0.55, 0.72],
  27: [0.45, 0.92], 28: [0.55, 0.92]
});
/* 旧正例位置：两腕贴在髋线高度（真人身上 = 手放在下腹/胯骨），横向仍贴中轴 */
const BELLY_OLD_HIPLINE = makeLandmarks({
  0: [0.50, 0.12],
  11: [0.44, SH_Y], 12: [0.56, SH_Y],
  13: [0.42, 0.39], 14: [0.58, 0.39],
  15: [0.47, HIP_Y], 16: [0.53, HIP_Y],
  23: [0.45, HIP_Y], 24: [0.55, HIP_Y],
  25: [0.45, 0.72], 26: [0.55, 0.72],
  27: [0.45, 0.92], 28: [0.55, 0.92]
});
/* 双手垂在身前腰际：腕在髋线（dy≈0），横向各偏中轴 dx = 0.09H —— 看起来「手在肚子前面」，但不是捧肚 */
const HANDS_HANG_FRONT = makeLandmarks({
  0: [0.50, 0.12],
  11: [0.44, SH_Y], 12: [0.56, SH_Y],
  13: [0.42, 0.39], 14: [0.58, 0.39],
  15: [0.50 - 0.09 * H2U, HIP_Y], 16: [0.50 + 0.09 * H2U, HIP_Y],
  23: [0.45, HIP_Y], 24: [0.55, HIP_Y],
  25: [0.45, 0.72], 26: [0.55, 0.72],
  27: [0.45, 0.92], 28: [0.55, 0.92]
});
/* 跪坐、双手都撑到地面（人体框底边 ≈ 0.95 的脚踝/膝高度） */
const FLOOR_BOTH = makeLandmarks({
  0: [0.50, 0.28],
  11: [0.44, 0.35], 12: [0.56, 0.35],
  13: [0.40, 0.55], 14: [0.60, 0.55],
  15: [0.40, 0.93], 16: [0.60, 0.93],
  23: [0.45, 0.62], 24: [0.55, 0.62],
  25: [0.45, 0.78], 26: [0.55, 0.78],
  27: [0.45, 0.95], 28: [0.55, 0.95]
});

/* ---- 1) 中立站姿不再被当成「站立捧肚」 ---- */
const neutralPose = {};
for (const p of POSES) neutralPose[p.id] = poseScoreOf(NEUTRAL, p.id);
const neutralIds = Object.keys(neutralPose);
let neutralMax = -1, neutralMaxId = '';
for (const id of neutralIds) if (neutralPose[id] > neutralMax) { neutralMax = neutralPose[id]; neutralMaxId = id; }
const neutralBellyMeasure = measureOf(NEUTRAL, 'handsOnBelly');
const neutralTotalBestAppearance = I.combineTotals({
  pose: neutralPose.stand_belly, appearance: 100, expression: null
}).score;

ok('中立站姿：handsOnBelly 拿不到分（改前 = 1，raw 1 → 100 分）',
  neutralBellyMeasure.score <= 0.35, 'score=' + neutralBellyMeasure.score + ' value=' + neutralBellyMeasure.value);
ok('中立站姿：stand_belly 姿势分 ≤ 85（改前 = 100）',
  neutralPose.stand_belly <= 85, 'score=' + neutralPose.stand_belly);
ok('中立站姿：总分 ≤ 85（外形按最宽松的 100 分兜底）',
  neutralTotalBestAppearance <= 85, 'total=' + neutralTotalBestAppearance);
ok('中立站姿：11 个动作里没有任何一个 ≥ 95',
  neutralMax < 95, 'max=' + neutralMax + ' @ ' + neutralMaxId);

/* ---- 2) 双手真的都捧在肚子上 → 满分；并锁住「基准点在脐部」的四摆位区分度 ---- */
const bellyMeasure = measureOf(BELLY, 'handsOnBelly');
near('双手捧肚（腕在脐高、贴中轴）：值 = 0.03 / 0.27（两腕到腹部基准点）',
  bellyMeasure.value, 0.03 / 0.27, 1e-9);
ok('双手捧肚：handsOnBelly ≥ 0.9', bellyMeasure.score >= 0.9, 'score=' + bellyMeasure.score);

const bellyFeat = I.extractFeatures(ptsOf(BELLY));
near('腹部基准点 y = 髋中点 + 0.30×(肩中点−髋中点) = 脐高（本 fixture 0.439）',
  bellyFeat.bellyMid.y, BELLY_Y, 1e-12);
near('腹部基准点 x 落在躯干中轴（肩髋对称时 = 0.50）', bellyFeat.bellyMid.x, 0.5, 1e-12);

const realBelly = measureOf(BELLY_REAL, 'handsOnBelly');
near('真人捧肚（两腕各偏中轴 0.055H）：值 = 0.055/0.29 = 0.19（旧基准点下是 0.335 → 只有 0.61 分）',
  realBelly.value, 0.055 / 0.29, 1e-9);
ok('真人捧肚：handsOnBelly ≥ 0.85（评审 blocker B1 的直接回归测试）',
  realBelly.score >= 0.85, 'score=' + realBelly.score);

const oldHipLine = measureOf(BELLY_OLD_HIPLINE, 'handsOnBelly');
ok('腕在髋线（旧正例位置）不再满分：0.5 < score < 0.9（锁住基准点确实移到了脐部）',
  oldHipLine.score > 0.5 && oldHipLine.score < 0.9,
  'score=' + oldHipLine.score + ' value=' + oldHipLine.value);

const hangFront = measureOf(HANDS_HANG_FRONT, 'handsOnBelly');
ok('双手垂在身前腰际（dx≈0.09H、dy≈0）：handsOnBelly ≤ 0.35',
  hangFront.score <= 0.35, 'score=' + hangFront.score + ' value=' + hangFront.value);
ok('…且就算忽略横向前置，光是距离 value≈0.43 也已超出 target[0,0.28]+tol 0.14 → 0'
  + '（锁住「不许把 target 放宽成 [0,0.42]」）',
  hangFront.value > 0.42 && I.scoreMeasure(hangFront.value, [0, 0.28], 0.14) === 0,
  'value=' + hangFront.value + ' raw=' + I.scoreMeasure(hangFront.value, [0, 0.28], 0.14));
ok('双手垂在身侧（中立站姿）：值≈0.45 → 0 分，与真捧肚的区分度 ≥ 2×',
  neutralBellyMeasure.score === 0 && neutralBellyMeasure.value > 0.42,
  'score=' + neutralBellyMeasure.score + ' value=' + neutralBellyMeasure.value);

/* 同一姿势下 handsOnHipFront（捂着肚子）也必须用腹部基准点：旧基准点下真捧肚只有 ≈0.04 分 */
const realBellyHip = measureOf(BELLY_REAL, 'handsOnHipFront');
ok('真人捧肚：handsOnHipFront 也 ≥ 0.9（旧基准点下 ≈ 0.04）',
  realBellyHip.score >= 0.9, 'score=' + realBellyHip.score);
ok('垂在身前腰际的手在 handsOnHipFront 上仍为 0',
  measureOf(HANDS_HANG_FRONT, 'handsOnHipFront').score === 0,
  'score=' + measureOf(HANDS_HANG_FRONT, 'handsOnHipFront').score);

/* 肩不可见 → 没有基准点，宁可算「没测到」（evaluated:false）也不硬凑一个假基准 */
const NO_SHOULDER = BELLY.slice();
NO_SHOULDER[11] = { x: 0.44, y: SH_Y, z: 0, visibility: 0.1 };
NO_SHOULDER[12] = { x: 0.56, y: SH_Y, z: 0, visibility: 0.1 };
ok('肩不可见 → bellyMid = null', I.extractFeatures(ptsOf(NO_SHOULDER)).bellyMid === null);
ok('肩不可见 → handsOnBelly 记为未评估，不当 0 分',
  measureOf(NO_SHOULDER, 'handsOnBelly').evaluated === false);

/* ---- 2b) 四摆位对照表（打印出来便于人工核对区分度） ---- */
const bellyTable = [
  ['真捧肚(脐高)', BELLY_REAL],
  ['旧正例(髋线)', BELLY_OLD_HIPLINE],
  ['垂手身前', HANDS_HANG_FRONT],
  ['垂手身侧', NEUTRAL]
];
console.log('\n  handsOnBelly 四摆位：');
for (const [name, lm] of bellyTable) {
  const m = measureOf(lm, 'handsOnBelly');
  console.log('    ' + name + '\t value=' + m.value.toFixed(4) + '\t score=' + m.score.toFixed(4));
}
console.log('');

/* ---- 3) 一只手在肚子上、另一只手没有 → 由「最差那只手」决定 ---- */
const ONE_HAND_SIDE = makeLandmarks({
  0: [0.50, 0.12],
  11: [0.44, SH_Y], 12: [0.56, SH_Y],
  13: [0.42, 0.39], 14: [0.58, 0.39],
  15: [0.47, BELLY_Y], 16: [0.58, 0.53],
  23: [0.45, HIP_Y], 24: [0.55, HIP_Y],
  25: [0.45, 0.72], 26: [0.55, 0.72],
  27: [0.45, 0.92], 28: [0.55, 0.92]
});
const oneSide = measureOf(ONE_HAND_SIDE, 'handsOnBelly');
near('单手靠肚 + 另一手垂在身侧：值取**最差那只手** = √(0.08²+0.091²) / 0.27（最小值会是 0.111）',
  oneSide.value, Math.sqrt(0.08 * 0.08 + (0.53 - BELLY_Y) * (0.53 - BELLY_Y)) / 0.27, 1e-9);
ok('单手靠肚 + 另一手垂在身侧：handsOnBelly ≤ 0.35（横向前置不过关 → 0）',
  oneSide.score <= 0.35, 'score=' + oneSide.score);
ok('单手确实明显低于双手', oneSide.score < bellyMeasure.score - 0.5,
  oneSide.score + ' vs ' + bellyMeasure.score);

const ONE_HAND_LOW = makeLandmarks({
  0: [0.50, 0.12],
  11: [0.44, SH_Y], 12: [0.56, SH_Y],
  13: [0.42, 0.39], 14: [0.58, 0.39],
  15: [0.47, BELLY_Y], 16: [0.53, 0.62],
  23: [0.45, HIP_Y], 24: [0.55, HIP_Y],
  25: [0.45, 0.72], 26: [0.55, 0.72],
  27: [0.45, 0.92], 28: [0.55, 0.92]
});
const oneLow = measureOf(ONE_HAND_LOW, 'handsOnBelly');
near('横向前置过关但一只手垂到腿侧：值仍取最大值 = √(0.03²+0.181²) / 0.27',
  oneLow.value, Math.sqrt(0.03 * 0.03 + (0.62 - BELLY_Y) * (0.62 - BELLY_Y)) / 0.27, 1e-9);
ok('横向前置过关但一只手垂到腿侧：handsOnBelly ≤ 0.35（旧实现取最小值会满分）',
  oneLow.score <= 0.35, 'score=' + oneLow.score);

/* ---- 4) 双手撑地 vs 单手撑地：较高的那只手决定分数 ---- */
const FLOOR_ONE = FLOOR_BOTH.slice();
FLOOR_ONE[16] = { x: 0.60, y: 0.55, z: 0, visibility: 1 };
const floorBoth = measureOf(FLOOR_BOTH, 'handsOnFloor');
const floorOne = measureOf(FLOOR_ONE, 'handsOnFloor');
near('双手撑地：值 = (0.95 - 0.93) / 0.67', floorBoth.value, 0.02 / 0.67, 1e-9);
ok('双手撑地：handsOnFloor ≥ 0.9', floorBoth.score >= 0.9, 'score=' + floorBoth.score);
near('单手撑地：值取较高的那只手 = (0.95 - 0.55) / 0.67', floorOne.value, 0.40 / 0.67, 1e-9);
ok('单手撑地：handsOnFloor ≤ 0.4', floorOne.score <= 0.4, 'score=' + floorOne.score);

/* ---- 5) 左右标签对调不改变任何结果（所以镜像第二遍是死代码） ---- */
const asym = [];
for (const [tag, lm] of [['NEUTRAL', NEUTRAL], ['BELLY', BELLY], ['FLOOR', FLOOR_BOTH]]) {
  const orig = {}, mir = {};
  for (const m of I.evaluateMeasures(ptsOf(lm), { id: 'x', measures: CONTRACT_MEASURES })) orig[m.id] = m;
  for (const m of I.evaluateMeasures(I.mirrorLandmarks(ptsOf(lm)), { id: 'x', measures: CONTRACT_MEASURES })) mir[m.id] = m;
  for (const id of CONTRACT_MEASURES) {
    const a = orig[id], b = mir[id];
    const sameValue = (a.value === null && b.value === null) ||
      (typeof a.value === 'number' && typeof b.value === 'number' && Math.abs(a.value - b.value) <= 1e-12);
    if (!sameValue || Math.abs(a.score - b.score) > 1e-12 || a.evaluated !== b.evaluated) asym.push(tag + ':' + id);
  }
}
ok('28 条 measure 换左右标签后值与分完全恒等（镜像不改变结果）', asym.length === 0, asym.join(', '));

let poseAsym = [];
for (const p of POSES) {
  const mirScore = I.scorePoseFromFrames([{ pts: I.mirrorLandmarks(ptsOf(NEUTRAL)), face: null }], p, 1, 1).info.score;
  if (mirScore !== neutralPose[p.id]) poseAsym.push(p.id + '(' + mirScore + '≠' + neutralPose[p.id] + ')');
}
ok('11 个动作：原版分 == 镜像分', poseAsym.length === 0, poseAsym.join(', '));

const spyRun = I.MEASURE_DEFS.handsOnBelly.run;
let spyCalls = 0;
I.MEASURE_DEFS.handsOnBelly.run = function (c) { spyCalls++; return spyRun.call(this, c); };
const spyOut = I.scorePoseFromFrames(
  [frameOf(BELLY), frameOf(ONE_HAND_SIDE), { pts: null, face: null }],
  poseOf('stand_belly'), 1, 1);
I.MEASURE_DEFS.handsOnBelly.run = spyRun;
ok('只算一遍：3 帧（其中 1 帧没关键点）里 handsOnBelly 恰好被算 2 次，不是 4 次',
  spyCalls === 2, String(spyCalls));
ok('scorePoseFromFrames 的 mirrored 恒为 false（字段保留，UI 可继续读）', spyOut.mirrored === false);
const analyzeBody = engineSource.slice(engineSource.indexOf('async function analyzeSource'));
ok('analyzeSource 里已没有 mirrorLandmarks(...) 调用（第二遍计算已删）',
  !/mirrorLandmarks\s*\(/.test(analyzeBody));
ok('mirrorLandmarks 纯函数仍保留并导出（本测试靠它验证对称性）', typeof I.mirrorLandmarks === 'function');

/* ---- 6) F4：未评估维度必须 evaluated:false / weight:0 / weightsApplied 0 ---- */
const dPoseOnly = I.scoreDimensions({ pose: 80, poseEvaluated: true, appearance: null });
ok('外形缺失 → appearance {score:0, weight:0, evaluated:false}',
  dPoseOnly.dimensions.appearance.score === 0 && dPoseOnly.dimensions.appearance.weight === 0 &&
  dPoseOnly.dimensions.appearance.evaluated === false);
ok('外形缺失 → weightsApplied.appearance = 0，权重并给姿势',
  dPoseOnly.weightsApplied.appearance === 0 && Math.abs(dPoseOnly.weightsApplied.pose - 1) < 1e-12,
  JSON.stringify(dPoseOnly.weightsApplied));
near('外形缺失 → 总分只按姿势 = 80', dPoseOnly.score, 80, 1e-12);

const dNoPose = I.scoreDimensions({ pose: 0, poseEvaluated: false, appearance: 70 });
ok('关键点覆盖不足 → pose {score:0, weight:0, evaluated:false}',
  dNoPose.dimensions.pose.score === 0 && dNoPose.dimensions.pose.weight === 0 &&
  dNoPose.dimensions.pose.evaluated === false && dNoPose.weightsApplied.pose === 0);
ok('关键点覆盖不足 → 总分只按外形 = 70（不再被 0 分的姿势拖成 42）', dNoPose.score === 70, String(dNoPose.score));

const dNeither = I.scoreDimensions({ pose: 0, poseEvaluated: false, appearance: null });
ok('两维度都不可评估 → 全 evaluated:false、weightsApplied 全 0、总分 0',
  ['pose', 'appearance'].every((k) => dNeither.dimensions[k].evaluated === false &&
    dNeither.dimensions[k].weight === 0 && dNeither.weightsApplied[k] === 0) && dNeither.score === 0);

const uiShowsScore = (d) => d.evaluated !== false && typeof d.score === 'number';
ok('UI 谓词（evaluated !== false && typeof score === number）：未评估不展示、已评估展示',
  uiShowsScore(dPoseOnly.dimensions.appearance) === false &&
  uiShowsScore(dNoPose.dimensions.pose) === false &&
  uiShowsScore(dPoseOnly.dimensions.pose) === true && dPoseOnly.dimensions.pose.score === 80);

/* ---- 7) 人脸相关能力已整体移除（不再有 readFace / 脸模型源 / blendshapes） ---- */
ok('readFace / faceModelSources / faceModelUrls / scoreExpression 均已从导出面删除',
  I.readFace === undefined && I.faceModelSources === undefined &&
  I.faceModelUrls === undefined && I.scoreExpression === undefined);
ok('ASSET_PATHS 只剩 bundle / wasmDir / poseLite / poseFull',
  Object.keys(I.ASSET_PATHS).sort().join(',') === 'bundle,poseFull,poseLite,wasmDir',
  Object.keys(I.ASSET_PATHS).join(','));
ok('MODEL_BYTES 里没有人脸模型',
  I.MODEL_BYTES.face === undefined && Object.keys(I.MODEL_BYTES).length === 3,
  JSON.stringify(I.MODEL_BYTES));
ok('引擎源码里已无 FaceLandmarker.createFromOptions / readFace( / faceBlendshapes / waitForFace(',
  !/FaceLandmarker\.createFromOptions|readFace\s*\(|faceBlendshapes|waitForFace\s*\(/.test(engineSource));

console.log('  · 中立站姿 11 个动作实测：' + neutralIds.map((id) => id + '=' + neutralPose[id]).join(' ')
  + ' → 最高 ' + neutralMax + ' (' + neutralMaxId + ')');

/* =========================================================================
   第 12 节：资源解析（本地 vendor 优先 / CDN 兜底）、MIME 与部署构建
   ========================================================================= */
section('12) 资源解析：assetBase 优先级与配置读法');

const CFG = 'MILK_FROG_ENGINE_CONFIG';
const G = globalThis;
const setCfg = (v) => { G[CFG] = v; };
const resetCfg = () => { delete G[CFG]; };

ok('引擎加载即把默认配置写回 window（assetBase=./vendor/，allowRemoteFallback=true）',
  !!G[CFG] && G[CFG].assetBase === './vendor/' && G[CFG].allowRemoteFallback === true,
  JSON.stringify(G[CFG]));

resetCfg();
const cfgDefault = I.getConfig();
ok('未设配置时 getConfig() 给出默认值（不凭空改变行为）',
  cfgDefault.assetBase === './vendor/' && cfgDefault.allowRemoteFallback === true, JSON.stringify(cfgDefault));

ok('normalizeAssetBase：补尾斜杠 / 去空白 / 空值表示不用本地源',
  I.normalizeAssetBase(' vendor ') === 'vendor/' &&
  I.normalizeAssetBase('./vendor') === './vendor/' &&
  I.normalizeAssetBase('./vendor/') === './vendor/' &&
  I.normalizeAssetBase('') === '' && I.normalizeAssetBase(null) === '' && I.normalizeAssetBase(undefined) === '',
  [I.normalizeAssetBase(' vendor '), I.normalizeAssetBase('./vendor'), I.normalizeAssetBase(null)].join(' | '));

ok('joinAsset：去掉相对路径的前导斜杠；base 为空返回空串',
  I.joinAsset('./vendor', '/tasks-vision') === './vendor/tasks-vision' &&
  I.joinAsset('', 'tasks-vision') === '' &&
  I.joinAsset(null, 'x') === '');

const srcDefault = I.bundleSources();
ok('默认第一个源是本地 vendor：bundle 与 wasm 目录都指向 ./vendor/tasks-vision',
  srcDefault[0].origin === 'local' &&
  srcDefault[0].bundle === './vendor/tasks-vision/vision_bundle.mjs' &&
  srcDefault[0].wasmDir === './vendor/tasks-vision',
  JSON.stringify(srcDefault[0]));

setCfg({ assetBase: 'https://cdn.example.com/assets', allowRemoteFallback: true });
const srcCustom = I.bundleSources();
ok('自定义 assetBase 会规范化并拼出本地源（https 前缀原样保留）',
  srcCustom[0].origin === 'local' &&
  srcCustom[0].bundle === 'https://cdn.example.com/assets/tasks-vision/vision_bundle.mjs' &&
  srcCustom[0].wasmDir === 'https://cdn.example.com/assets/tasks-vision',
  JSON.stringify(srcCustom[0]));

setCfg({ assetBase: '', allowRemoteFallback: true });
ok('assetBase 为空串 → 跳过本地源，只剩 CDN 两级',
  I.bundleSources().map((s) => s.origin).join(',') === 'jsdelivr,unpkg',
  I.bundleSources().map((s) => s.origin).join(','));

setCfg({ assetBase: null, allowRemoteFallback: true });
ok('assetBase 为 null → 同样跳过本地源（不拼出 "null/…"）',
  I.bundleSources().every((s) => s.bundle.indexOf('null') < 0) &&
  I.poseModelSources().every((s) => s.url.indexOf('null') < 0));

setCfg({ assetBase: './vendor/', allowRemoteFallback: false });
ok('allowRemoteFallback=false → 只有本地源，绝不含 jsdelivr/unpkg/storage',
  I.bundleSources().length === 1 && I.bundleSources()[0].origin === 'local' &&
  I.poseModelSources().length === 1 && I.bundleSources().length === 1 &&
  I.poseModelUrls().every((u) => u.indexOf('storage.googleapis.com') < 0),
  JSON.stringify(I.bundleSources()));

setCfg({ assetBase: './vendor/', allowRemoteFallback: true });
const firstLocal = I.bundleSources()[0].bundle;
I.bundleSources();
setCfg({ assetBase: './assets2/', allowRemoteFallback: true });
ok('每次解析都重读配置（改完不刷新脚本也立即生效）',
  firstLocal === './vendor/tasks-vision/vision_bundle.mjs' &&
  I.bundleSources()[0].bundle === './assets2/tasks-vision/vision_bundle.mjs',
  I.bundleSources()[0].bundle);

resetCfg();

section('13) 回退顺序与 bundle/wasm 成对性');

setCfg({ assetBase: './vendor/', allowRemoteFallback: true });
const order = I.bundleSources().map((s) => s.origin);
ok('bundle 源顺序 = 本地 → jsDelivr → unpkg', order.join(',') === 'local,jsdelivr,unpkg', order.join(','));

const cdnPairs = I.bundleSources().filter((s) => s.origin !== 'local');
const pairOk = (s) => s.bundle.slice(0, -'/vision_bundle.mjs'.length) === s.wasmDir.slice(0, -'/wasm'.length);
ok('CDN 源里 bundle 与 wasm 目录必须来自同一个 base（成对，不混用）',
  cdnPairs.length === 2 && cdnPairs.every(pairOk),
  cdnPairs.map((s) => s.bundle + ' <> ' + s.wasmDir).join(' | '));

const localSrc = I.bundleSources()[0];
ok('本地源的 wasmDir 就是 assetBase/tasks-vision，bundle 在其 tasks-vision 子目录',
  localSrc.wasmDir === './vendor/tasks-vision' &&
  localSrc.bundle === localSrc.wasmDir + '/vision_bundle.mjs');

ok('CDN 常量：一级 jsDelivr、二级 unpkg，版本锁在 @mediapipe/tasks-vision@1.2.3',
  I.CDN_PRIMARY.indexOf('cdn.jsdelivr.net') >= 0 && I.CDN_PRIMARY.indexOf('@mediapipe/tasks-vision@1.2.3') >= 0 &&
  I.CDN_FALLBACK.indexOf('unpkg.com') >= 0 && I.CDN_FALLBACK.indexOf('@mediapipe/tasks-vision@1.2.3') >= 0,
  I.CDN_PRIMARY + ' / ' + I.CDN_FALLBACK);

ok('每个源的 bundle 都是 .mjs、wasm 是目录（不是 .js 文件）',
  I.bundleSources().every((s) => /\/vision_bundle\.mjs$/.test(s.bundle) && !/\.js$/.test(s.wasmDir) && !/\.wasm$/.test(s.wasmDir)));

ok('每个源的 base 与 bundle 同源（本地 base=wasmDir；CDN 的 bundle 以 base 开头）',
  I.bundleSources().every((s) => s.origin === 'local'
    ? s.bundle.indexOf(s.wasmDir + '/') === 0
    : s.bundle.indexOf(s.base + '/') === 0),
  I.bundleSources().map((s) => s.origin + ':' + s.bundle + ' / ' + s.wasmDir).join(' | '));

ok('所有源字段都是非空字符串（不许 undefined/null）',
  I.bundleSources().every((s) => ['origin', 'base', 'bundle', 'wasmDir'].every((k) => typeof s[k] === 'string' && s[k].length > 0)));

section('14) 模型 URL：vendor 路径与 float16/1 段');

const poseSources = I.poseModelSources();
ok('pose 源顺序 = 本地 vendor → storage float16/1 → storage float16/latest',
  poseSources.map((s) => s.origin).join(',') === 'local,storage,storage-latest',
  poseSources.map((s) => s.origin).join(','));
ok('pose 本地路径 = ./vendor/models/pose_landmarker_lite.task',
  poseSources[0].url === './vendor/models/pose_landmarker_lite.task', poseSources[0].url);
ok('storage 第一条保留 /float16/1/ 段且路径为 pose_landmarker/pose_landmarker_lite/',
  poseSources[1].url === I.MODEL_ROOT + 'pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
  poseSources[1].url);
ok('latest 只在最后一条兜底，且不与 float16/1 重复',
  poseSources[2].url.indexOf('/float16/latest/') > 0 &&
  poseSources.filter((s) => s.url.indexOf('/float16/1/') > 0).length === 1,
  poseSources[2].url);

ok('所有模型 URL 以 .task 结尾、没有重复的 models/models 段',
  poseSources.every((s) => /\.task$/.test(s.url) && s.url.indexOf('models/models') < 0));

ok('字节常量与真实文件一致（wasm 14,665,716 / pose-lite 5,777,746）',
  I.MODEL_BYTES.wasm === 14665716 && I.MODEL_BYTES.poseLite === 5777746 &&
  I.MODEL_BYTES.poseFull === 9398198 &&
  I.ASSET_PATHS.wasmDir === 'tasks-vision' && I.ASSET_PATHS.bundle === 'tasks-vision/vision_bundle.mjs' &&
  I.ASSET_PATHS.poseLite === 'models/pose_landmarker_lite.task');

const attempts = [
  { origin: 'local', url: './vendor/models/pose_landmarker_lite.task', reason: '404' },
  { origin: 'storage', url: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task', reason: '网络错误' }
];
const desc = I.describeAttempts(attempts);
ok('describeAttempts 逐条编号列出 URL 与失败原因',
  desc.indexOf('1)') === 0 && desc.indexOf('./vendor/models/pose_landmarker_lite.task') > 0 &&
  desc.indexOf('float16/1/pose_landmarker_lite.task') > 0 && desc.indexOf('404') > 0 && desc.indexOf('网络错误') > 0,
  desc);

const mle = I.modelLoadError('姿势模型', attempts);
ok('modelLoadError → MODEL_LOAD_FAILED，message 带全部尝试 URL，e.attempted 可程序化读取',
  mle && mle.code === 'MODEL_LOAD_FAILED' &&
  mle.message.indexOf('./vendor/models/pose_landmarker_lite.task') > 0 &&
  mle.message.indexOf('float16/1/pose_landmarker_lite.task') > 0 &&
  Array.isArray(mle.attempted) && mle.attempted.length === 2);

const caps = ENGINE && typeof ENGINE.capabilities === 'function' ? ENGINE.capabilities() : null;
ok('capabilities() 是同步零下载的能力检测（downloaded=false、status=idle、首源 local）',
  !!caps && caps.downloaded === false && caps.status === 'idle' &&
  caps.config.assetBase === './vendor/' && caps.sources.runtime[0].origin === 'local' &&
  typeof caps.wasm === 'boolean' && typeof caps.fileProtocol === 'boolean',
  JSON.stringify(caps && { status: caps.status, downloaded: caps.downloaded, config: caps.config }));

section('15) MIME 判定（上线后 .wasm 配错会白下 14.6 MB）');

ok('contentTypeFor：.wasm → application/wasm（带 query 也能识别）',
  contentTypeFor('vendor/tasks-vision/vision_wasm_internal.wasm') === 'application/wasm' &&
  contentTypeFor('/a/b.WASM?v=3') === 'application/wasm');
ok('normalizeMime 去参数、转小写；mimeMatches 容忍 charset',
  normalizeMime('Application/WASM; charset=binary') === 'application/wasm' &&
  mimeMatches('application/wasm; charset=binary', 'x.wasm').ok === true &&
  mimeMatches('application/wasm; charset=binary', 'x.wasm').via === 'exact');
ok('.js：text/javascript 通过；application/javascript 记别名通过，--strict 下失败',
  mimeMatches('text/javascript', 'js/engine.js').ok === true &&
  mimeMatches('application/javascript', 'js/engine.js').via === 'alias' &&
  mimeMatches('application/javascript', 'js/engine.js', { strict: true }).ok === false);
ok('.js 被当成 application/octet-stream → 失败（浏览器会拒绝执行 module）',
  mimeMatches('application/octet-stream', 'js/engine.js').ok === false &&
  mimeMatches('', 'js/engine.js').ok === false);
ok('.wasm 被当成 application/octet-stream → 失败（会退回整包缓冲，白下 14.6 MB）',
  mimeMatches('application/octet-stream', 'x.wasm').ok === false &&
  mimeMatches('text/plain', 'x.wasm').ok === false);
ok('.task → application/octet-stream；.css → text/css；.gif → image/gif',
  contentTypeFor('vendor/models/pose_landmarker_lite.task') === 'application/octet-stream' &&
  contentTypeFor('css/style.css') === 'text/css' &&
  contentTypeFor('assets/hero.gif') === 'image/gif');
ok('needsCheck 只挑关键后缀（.wasm/.task/.js/.css/.html），.md/.png 不查',
  needsCheck('x.wasm') && needsCheck('x.task') && needsCheck('x.js') && needsCheck('x.css') && needsCheck('x.html') &&
  !needsCheck('README.md') && !needsCheck('assets/hero.png'));
ok('extOf 处理大写与查询串；fullContentTypeFor 给文本类补 charset=utf-8',
  extOf('A/B.WASM?x=1#y') === '.wasm' && extOf('noext') === '' &&
  fullContentTypeFor('index.html') === 'text/html; charset=utf-8' &&
  fullContentTypeFor('x.wasm') === 'application/wasm');

section('16) 部署构建：manifest 结构与 vendor 缺件可见');

ok('COPY_ENTRIES 固定五项且顺序稳定（index/css/js/assets/vendor）',
  COPY_ENTRIES.join(',') === 'index.html,css,js,assets,vendor', COPY_ENTRIES.join(','));

const fakeFiles = [
  { path: 'index.html', bytes: 19485, sha256: 'a' },
  { path: 'js/engine.js', bytes: 80000 },
  { path: 'css/style.css', bytes: 30000 },
  { path: 'vendor/tasks-vision/vision_wasm_internal.wasm', bytes: 14665716 },
  { path: 'vendor/tasks-vision/vision_wasm_internal.js', bytes: 336624 },
  { path: 'assets/ui/icon.png', bytes: 1200 }
];
const man = buildManifest(fakeFiles, { generatedAt: '2026-01-01T00:00:00.000Z', root: 'milk-frog-quiz' });
ok('buildManifest：fileCount / totalBytes 与输入一致',
  man.fileCount === fakeFiles.length && man.totalBytes === fakeFiles.reduce((s, f) => s + f.bytes, 0),
  man.fileCount + ' / ' + man.totalBytes);
ok('buildManifest：每个文件带预期 contentType，.wasm 是 application/wasm',
  man.files.length === fakeFiles.length &&
  man.files.find((f) => f.path.endsWith('.wasm')).contentType === 'application/wasm' &&
  man.files.find((f) => f.path.endsWith('.js')).contentType === 'text/javascript');
ok('buildManifest：contentTypes 预置关键后缀（本次没抓到也要列，便于控制台逐个设）',
  man.contentTypes['.wasm'] === 'application/wasm' && man.contentTypes['.task'] === 'application/octet-stream' &&
  man.contentTypes['.css'] === 'text/css' && man.contentTypeFull['.html'] === 'text/html; charset=utf-8');
ok('buildManifest：byExtension 统计数量',
  man.byExtension['.js'] === 2 && man.byExtension['.wasm'] === 1 && man.byExtension['.html'] === 1,
  JSON.stringify(man.byExtension));
ok('buildManifest：vendor 缺件与大小不符都要点名（缺件就是线上回退 CDN 的根因）',
  man.vendor.missing.indexOf('vendor/models/pose_landmarker_lite.task') >= 0 &&
  man.vendor.present.indexOf('vendor/tasks-vision/vision_wasm_internal.wasm') >= 0 &&
  man.vendor.sizeMismatch.length === 0,
  JSON.stringify(man.vendor));
const manBad = buildManifest([{ path: 'vendor/models/pose_landmarker_lite.task', bytes: 1000 }], {});
ok('buildManifest：.task 只下了一半（字节不符）会被标 sizeMismatch',
  manBad.vendor.sizeMismatch.length === 1 && manBad.vendor.sizeMismatch[0].expected === 5777746,
  JSON.stringify(manBad.vendor.sizeMismatch));
ok('VENDOR_EXPECTED 的期望字节与引擎 MODEL_BYTES 对齐（含 bundle，四件即离线自洽集合）',
  VENDOR_EXPECTED['vendor/tasks-vision/vision_wasm_internal.wasm'] === I.MODEL_BYTES.wasm &&
  VENDOR_EXPECTED['vendor/models/pose_landmarker_lite.task'] === I.MODEL_BYTES.poseLite &&
  VENDOR_REQUIRED.length === 4 && Object.keys(VENDOR_EXPECTED).length === 4,
  'required=' + VENDOR_REQUIRED.length);
ok('VENDOR_REQUIRED 含本地 bundle（缺了它连本地 wasm 都加载不起来，不能算可选）',
  VENDOR_REQUIRED.indexOf('vendor/tasks-vision/vision_bundle.mjs') >= 0 &&
  VENDOR_REQUIRED.every((p) => VENDOR_EXPECTED[p] > 0) &&
  VENDOR_REQUIRED.every((p) => COPY_ENTRIES.indexOf(p.split('/')[0]) >= 0));
ok('formatBytes 人类可读（B / KB / MB）',
  formatBytes(500) === '500 B' && formatBytes(14665716) === '13.99 MB' && formatBytes(2048) === '2.0 KB',
  formatBytes(14665716));

const real = await collectFiles(process.cwd());
const realPaths = real.files.map((f) => f.path);
ok('collectFiles 扫真实项目：≥20 个文件，含 index.html 与本地 wasm',
  real.files.length >= 20 &&
  realPaths.indexOf('index.html') >= 0 &&
  realPaths.indexOf('vendor/tasks-vision/vision_wasm_internal.wasm') >= 0,
  real.files.length + ' files');
const realManifest = buildManifest(real.files, { root: 'milk-frog-quiz' });
ok('真实项目 manifest：尚未落地的 vendor 必需件列进 vendor.missing（缺件不静默）',
  VENDOR_REQUIRED.every((p) => (realPaths.indexOf(p) >= 0
    ? realManifest.vendor.present.indexOf(p) >= 0
    : realManifest.vendor.missing.indexOf(p) >= 0)) &&
  real.files.every((f) => f.bytes > 0),
  '缺件：' + (realManifest.vendor.missing.join(', ') || '无') +
  '；大小不符：' + realManifest.vendor.sizeMismatch.length +
  '；vendor 文件数：' + realPaths.filter((p) => p.indexOf('vendor/') === 0).length);

ok('check-mime.joinUrl：根 URL 补斜杠、去掉文件前导斜杠',
  joinUrl('http://127.0.0.1:8136/', '/index.html') === 'http://127.0.0.1:8136/index.html' &&
  joinUrl('https://x.test', 'vendor/a.wasm') === 'https://x.test/vendor/a.wasm');
ok('check-mime.pickPaths：默认只挑关键后缀，--all 才全查',
  (() => {
    const src = { files: [{ path: 'index.html' }, { path: 'README.md' }, { path: 'vendor/m.task' }, { path: 'a.png' }] };
    const picked = pickPaths(src, {});
    const all = pickPaths(src, { all: true });
    return picked.join(',') === 'index.html,vendor/m.task' && all.length === 4;
  })(), pickPaths({ files: [{ path: 'index.html' }, { path: 'README.md' }] }, {}).join(','));
ok('check-mime 内置默认清单覆盖 index/engine/wasm/模型',
  DEFAULT_PATHS.indexOf('vendor/tasks-vision/vision_wasm_internal.wasm') >= 0 &&
  DEFAULT_PATHS.indexOf('vendor/models/pose_landmarker_lite.task') >= 0 &&
  DEFAULT_PATHS.indexOf('js/engine.js') >= 0);

section('17) vendor 抓取：分片 / magic / 字节校验 / 清单一致性');

ok('planChunks：按 1.5MB 切片、末片收窄、区间连续无空洞',
  (() => {
    const cs = planChunks(3359000, DEFAULT_CHUNK);
    let contiguous = true;
    for (let i = 1; i < cs.length; i++) if (cs[i].start !== cs[i - 1].end + 1) contiguous = false;
    const sizes = cs.reduce((s, c) => s + (c.end - c.start + 1), 0);
    return cs.length === 3 && cs[0].start === 0 && cs[0].end === DEFAULT_CHUNK - 1 &&
      cs[cs.length - 1].end === 3358999 && contiguous && sizes === 3359000;
  })(), JSON.stringify(planChunks(3359000, DEFAULT_CHUNK)));

ok('planChunks：total=0 / 负数 → 空数组；chunkSize<=0 抛错（防死循环）',
  planChunks(0, DEFAULT_CHUNK).length === 0 && planChunks(-5, DEFAULT_CHUNK).length === 0 &&
  (() => { try { planChunks(10, 0); return false; } catch (e) { return /chunkSize/.test(e.message); } })());

ok('parseContentRange：解析 206 的 bytes start-end/total，* 视作未知总长，垃圾返回 null',
  JSON.stringify(parseContentRange('bytes 0-1572863/14665716')) ===
    JSON.stringify({ start: 0, end: 1572863, total: 14665716 }) &&
  parseContentRange('bytes 100-199/*').total === null &&
  parseContentRange('no-range') === null && parseContentRange(null) === null);

ok('magicOk：.task 允许 zip 头前面有 2 字节前缀（MediaPipe 实测 00 00 PK），wasm 必须卡第 0 字节',
  magicOk(Buffer.from([0x00, 0x00, 0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), 'zip') &&
  magicOk(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'zip') &&
  magicOk(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00]), 'wasm') &&
  !magicOk(Buffer.from([0x00, 0x00, 0x00, 0x61, 0x73, 0x6d]), 'wasm'));

ok('magicOk：HTML 错误页不会被当成模型 / wasm；文本类不校验 magic',
  !magicOk(Buffer.from('<!DOCTYPE html>'), 'zip') &&
  !magicOk(Buffer.from('<html></html>'), 'wasm') &&
  magicOk(Buffer.alloc(0), 'text') && magicOffset(Buffer.from('anything'), 'text') === 0 &&
  magicOffset(Buffer.from('<!DOCTYPE html>'), 'zip') === -1);

ok('kindForPath：.task→zip、.wasm→wasm、.mjs/.js→text（大写也认）',
  kindForPath('vendor/models/pose_landmarker_lite.task') === 'zip' &&
  kindForPath('vendor/tasks-vision/X.WASM') === 'wasm' &&
  kindForPath('vendor/tasks-vision/vision_bundle.mjs') === 'text' &&
  kindForPath('js/engine.js') === 'text');

ok('verifySize / shouldSkip：字节数必须完全相等，--force 时不跳过',
  verifySize(14665716, 14665716).ok && !verifySize(14665715, 14665716).ok &&
  verifySize(1000, 5777746).delta === -5776746 &&
  shouldSkip(5777746, 5777746, false) && !shouldSkip(5777746, 5777746, true) &&
  !shouldSkip(null, 5777746, false) && !shouldSkip(0, 5777746, false));

ok('backoffDelay：300ms 起指数退避、封顶 10s、可改基数',
  backoffDelay(1) === 300 && backoffDelay(2) === 600 && backoffDelay(3) === 1200 &&
  backoffDelay(4) === 2400 && backoffDelay(20) === MAX_BACKOFF_MS && backoffDelay(1, 500) === 500,
  backoffDelay(1) + '/' + backoffDelay(3) + '/' + backoffDelay(20));

ok('percentOf：边界钳住，不出现 NaN 或超过 100%',
  percentOf(0, 0) === 0 && percentOf(1572864, 14665716) === 10.7 &&
  percentOf(99999999, 14665716) === 100 && percentOf(-5, 100) === 0,
  percentOf(1572864, 14665716) + '%');

ok('fetch-vendor 清单与 build-deploy 的 VENDOR_EXPECTED 完全对齐（4 项、字节一致、都有 https 源）',
  VENDOR_TARGETS.length === 4 &&
  VENDOR_TARGETS.every((t) => VENDOR_EXPECTED[t.path] === t.bytes && t.sources.length >= 1 &&
    t.sources.every((u) => /^https:\/\//.test(u))) &&
  Object.keys(VENDOR_EXPECTED).every((p) => VENDOR_TARGETS.some((t) => t.path === p)),
  VENDOR_TARGETS.map((t) => t.path.split('/').pop() + '=' + t.bytes).join(', '));

/* 真实落地的 vendor 文件：在就算校验（残缺或不符就说明下载/复制出了问题） */
const landed = [];
for (const t of VENDOR_TARGETS) {
  try {
    const buf = readFileSync(t.path);
    landed.push({ t, bytes: buf.length, head: buf.subarray(0, 8) });
  } catch (e) { /* 没落地，跳过（CI/新克隆可能没有） */ }
}
ok('vendor 已落地文件字节数与清单一致（残缺文件等于线上回退 CDN）',
  landed.every((x) => verifySize(x.bytes, x.t.bytes).ok),
  landed.map((x) => x.t.path.split('/').pop() + ':' + x.bytes).join(' ') || '（未落地）');
ok('vendor 已落地文件 magic 正确（.task 是 zip、wasm 是 0x00 61 73 6d）',
  landed.every((x) => magicOk(x.head, kindForPath(x.t.path))),
  landed.length + ' / ' + VENDOR_TARGETS.length + ' 个已落地');

section('18) Cloudflare Pages：_headers 生成');

const headersText = buildHeadersText();
ok('_headers 文件名固定为 _headers（Pages 只会找这个名字）', HEADERS_NAME === '_headers');
ok('_headers：/vendor/* 一年 immutable、/index.html no-cache、wasm 显式 application/wasm',
  headersText.indexOf('/vendor/*') >= 0 &&
  headersText.indexOf('  Cache-Control: public, max-age=31536000, immutable') >= 0 &&
  headersText.indexOf('/index.html') >= 0 &&
  headersText.indexOf('  Cache-Control: no-cache') >= 0 &&
  headersText.indexOf('/vendor/tasks-vision/vision_wasm_internal.wasm') >= 0 &&
  headersText.indexOf('  Content-Type: application/wasm') >= 0,
  headersText.split('\n').length + ' 行');
ok('_headers：同一个头不会被多条同时命中的规则重复声明（Pages 会把同名头逗号拼成一条）', (() => {
  // Pages 对多条规则命中的同名头是合并而非覆盖：Cache-Control 会拼成
  // "public, max-age=..., immutable, public, max-age=..., immutable"，
  // Content-Type 会拼成 "application/wasm, application/wasm"（后者可能被判非法 MIME，
  // 导致 wasm 流式编译失败、退化成整包重下 14.6MB）。所以每条探测路径上同名头只能出现一次。
  const probes = [
    '/',
    '/index.html',
    '/css/style.css',
    '/vendor/tasks-vision/vision_wasm_internal.wasm',
    '/vendor/tasks-vision/vision_wasm_internal.js',
    '/vendor/models/pose_landmarker_lite.task'
  ];
  const matches = (pattern, path) => {
    if (pattern === '/*') return true;
    if (pattern.endsWith('/*')) return path.startsWith(pattern.slice(0, -1));
    return path === pattern;
  };
  const offenders = [];
  for (const p of probes) {
    const names = HEADER_RULES.filter((r) => matches(r.pattern, p))
      .flatMap((r) => Object.keys(r.headers));
    const seen = new Set();
    for (const n of names) {
      if (seen.has(n)) offenders.push(p + ':' + n);
      seen.add(n);
    }
  }
  if (offenders.length) console.error('    重复头：' + offenders.join(', '));
  return offenders.length === 0;
})());
ok('_headers：全站 nosniff；wasm 的 Content-Type 只由一条规则声明',
  headersText.indexOf('  X-Content-Type-Options: nosniff') >= 0 &&
  HEADER_RULES.filter((r) => r.headers['Content-Type']).length === 1 &&
  HEADER_RULES.filter((r) => r.headers['Content-Type']).every((r) => r.headers['Content-Type'] === 'application/wasm') &&
  HEADER_RULES.every((r) => r.pattern.charAt(0) === '/'));
ok('_headers：纯 ASCII、以换行结尾（CDN 解析器只认 LF 段落）',
  /^[\x20-\x7e\n]*\n$/.test(headersText) && Buffer.byteLength(headersText, 'utf8') > 200,
  Buffer.byteLength(headersText, 'utf8') + ' 字节');

section('19) 离线自洽：allowRemoteFallback:false 时四个本地路径都对得上磁盘');

setCfg({ assetBase: './vendor/', allowRemoteFallback: false });
const offBundle = I.bundleSources();
const offPose = I.poseModelSources();
ok('离线模式：bundle / pose 各只剩一个本地源，且没有任何外网 URL',
  offBundle.length === 1 && offPose.length === 1 &&
  [offBundle[0].bundle, offBundle[0].wasmDir, offPose[0].url].every((u) => !/^https?:/.test(u)),
  JSON.stringify(offBundle));

const offlinePaths = [
  offBundle[0].bundle,
  offBundle[0].wasmDir + '/vision_wasm_internal.js',
  offBundle[0].wasmDir + '/vision_wasm_internal.wasm',
  offPose[0].url
].map((u) => u.replace(/^\.\//, ''));
ok('离线模式：引擎拼出的四条本地路径与 vendor 清单逐条同名（不多不少）',
  offlinePaths.length === 4 &&
  VENDOR_TARGETS.every((t) => offlinePaths.indexOf(t.path) >= 0),
  offlinePaths.join(' | '));

const readSize = (p) => { try { return readFileSync(p).length; } catch (e) { return -1; } };
const anyLanded = offlinePaths.some((p) => readSize(p) >= 0);
ok('离线模式：四个文件都在磁盘且字节数正确（有一个落地就要求全齐，否则线上本地源 404 后没有兜底）',
  !anyLanded || offlinePaths.every((p) => readSize(p) === VENDOR_EXPECTED[p]),
  anyLanded ? offlinePaths.map((p) => p.split('/').pop() + '=' + readSize(p)).join(' ') : '（vendor 未落地，跳过）');

/* 恢复默认，避免影响后续（当前无更多用例，但保持幂等） */
setCfg({ assetBase: './vendor/', allowRemoteFallback: true });

/* ========================================================================= */
console.log('');
if (fail === 0) {
  console.log('PASS ' + pass);
  process.exitCode = 0;
} else {
  console.error('FAIL ' + fail + ' / ' + (pass + fail));
  process.exitCode = 1;
}

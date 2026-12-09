# PLAN v1.1 — 「你是奶蛙吗？」

> 状态：实施中（designer / fixer 并行）｜版本 v1.1（依据 oracle ADR + librarian 实测事实校正）｜维护：编排者（root）
> 本文件是交付验收的唯一对照物：验收项（AC）、写域（Owner）、冻结契约（Contract）三者冲突时以本文件为准。

---

## 1. 目标与验收（AC）

**产品**：纯前端单页小游戏，用户模仿奶蛙经典动作拍照 → 系统匹配最像的奶蛙姿势并打分。零后端、零上传、零构建。

| # | 验收项 | 判定方式 |
|---|---|---|
| AC1 | 首屏有**真正在动**的奶蛙捧腹大笑动图 + 文案「测测你有几分像奶蛙」 | 人眼（GIF 帧数>1） |
| AC2 | 首屏两个按钮：「开始挑战」「查看排行榜」 | 人眼 |
| AC3 | 开始挑战 → 先输入昵称（非空校验、可回车、记住上次）→ 进入挑战 | 人眼 |
| AC4 | 挑战支持「上传照片」与「实时拍照」两条路径，且都经过摄像头/文件错误处理 | 人眼 + 代码 |
| AC5 | 出图后匹配到 11 条动作之一并显示对应奶蛙图 + 总分；两维度分并标注 **60%/40%**（v1.4 起表情维度下线） | 人眼 |
| AC6 | 结果页两个按钮「重新挑战」「查看排行榜」，重新挑战保留昵称 | 人眼 |
| AC7 | 排行榜持久化（localStorage，Top100，按分数降序、同分早者先），可从首页与结果页进入 | 人眼 + 刷新页面 |
| AC8 | 出错不白屏：引擎失败、file:// 打开、摄像头拒绝、无人在画面 → 均有中文提示且可继续 | 人眼 |

**非目标**：V 手势/拇指识别（33 点测不到）、吐舌精确识别（无原生 blendshape）、多人脸、移动端 Safari 专项适配、服务端存储。

---

## 2. 技术选型（已定，不再讨论）

- 识别：`@mediapipe/tasks-vision@1.2.3`（ESM，动态 import）+ PoseLandmarker(lite) + FaceLandmarker(blendshapes)，delegate `CPU`。
- CDN：`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.mjs`，wasm 目录 `.../tasks-vision@1.2.3/wasm`（14.0 MiB）。
- 模型：GCS `pose_landmarker_lite/float16/1/*.task`（5.5 MiB）、`face_landmarker/float16/1/face_landmarker.task`（3.6 MiB）。
- 首屏成本 ≈ 23 MiB；策略：先 pose，face 后台并行。
- 无框架、无构建；脚本 `<script defer>` 顺序 `contract → engine → camera → ui`。

---

## 3. 文件与写域（Owner）

| 文件 | Owner | 说明 |
|---|---|---|
| `index.html` `css/style.css` `js/ui.js` `js/camera.js` `js/contract.js` `assets/hero.gif` `assets/ui/*` | **designer** | UI/UX；`camera.js` 是全项目唯一允许调 `getUserMedia` 的文件 |
| `js/engine.js` `selftest.html` `tests/engine.test.mjs` `start.bat` `README.md` | **fixer** | 引擎与工程化；引擎零 DOM、零摄像头、零 localStorage |
| `assets/poses/*.png`（12 张） | 只读资产 | 任何角色不得修改 |
| `PLAN.md` | 编排者 | 本文件 |

---

## 4. 冻结契约（Contract）

```js
window.MILK_FROG_WEIGHTS = { pose: 0.6, appearance: 0.4 };   // v1.4：表情维度下线
window.MILK_FROG_STORAGE = { leaderboardKey:'milkfrog.leaderboard.v1',
                             nicknameKey:'milkfrog.nickname.v1', maxEntries:100 };
window.MILK_FROG_POSES   = [ /* 11 条，字段 id,image,altImage?,name,emoji,difficulty,requires,measures,tip */ ];

window.MilkFrogEngine = {
  version, status,                       // idle|loading|ready|error|unsupported
  init({onProgress}), probe(input),
  analyze(input, {targetPoseId, samples=10}), dispose()
};
```
- `analyze` 成功：`{ok:true, mode:'model', score, poseId, pose, dimensions:{pose,appearance}, weightsApplied, confidence:{pose,face:0,coverage}, lowConfidence, measures:[{id,label,value,target,score,evaluated}], warnings, advice}`
- `analyze` 失败：`{ok:false, error:{code,message}, warnings:[]}`
- 错误码：`MODEL_LOAD_FAILED | UNSUPPORTED_ENV | FILE_PROTOCOL | IMAGE_DECODE_FAILED | NO_PERSON | PARTIAL_BODY | NO_FACE | CAMERA_PERMISSION_DENIED | CAMERA_NOT_FOUND | CAMERA_BUSY | SUPERSEDED | TIMEOUT`

**11 条可匹配动作**（12 张图里 04/12 为同一动作的两个变体，已合并；`altImage` 保留供图鉴展示）

| id | 名称 | 难度 | 机位 | measures |
|---|---|---|---|---|
| split_think | 一字马思考 | 3 | full | legSpread, kneeStraight, handToChin, torsoUpright |
| heart_hands | 双手交叉比心 | 2 | upper | wristsCloseHigh, elbowOut, fingersDown |
| belly_laugh | 捧腹大笑 | 1 | upper | handsOnHipFront, torsoLean, mouthOpen |
| horse_palm | 马步推掌 | 2 | full | horseStance, palmPush, elbowStraight |
| stand_belly | 站立捧肚 | 1 | full | handsOnBelly, torsoUpright, kneeStraight |
| thumbs_up | 盘腿点赞 | 2 | full | crossLeg, hipLow, handAboveShoulder |
| prone_chin | 趴地托腮 | 2 | floor | bodyHorizontal, handOnFace, elbowSupport |
| peace_tongue | 剪刀手吐舌 | 1 | upper | handBesideFace, tongueOut, smile |
| kneel_tongue | 跪坐吐舌 | 2 | full | hipLow, handsOnFloor, tongueOut |
| side_lying | 侧躺托腮 | 2 | floor | bodyHorizontal, handNearEar, legsStacked |
| surprise_kick | 惊讶踢腿 | 2 | full | legAboveHip, armsUp, mouthOpen |

---

## 5. 评分算法

1. **尺度归一**：S = 肩宽（退化用髋宽×1.4 或 bbox 宽）；T = 躯干长。
2. **区间隶属度**：measure 给 `[min,max] + tol`，`s = clamp(1 - dist/tol, 0, 1)`。不用欧氏距离整矢比较（不可解释）。
   *（v1.2 追加）*「双手」类 measure（`handsOnBelly` / `handsOnHipFront` / `handsOnFloor`）必须按**最差那只手**聚合（两腕取 max），并带横向/高度前置约束；否则 target 区间会把「手臂自然下垂」整段覆盖，站着不动即拿 100 分（评审 blocker #1）。
   *（v1.3 修正）* 距离的**参照点不能用髋中点**：真人肚脐高于髋线约 `0.08H ≈ 0.28·T`，仅纵向分量就吃光 `[0,0.28]` 的配额，真捧肚只能拿 0.61 分。参照点改为腹部基准点 `bellyMid = hipMid + 0.30·(shMid − hipMid)`（`engine.js:327`），`target/tol/lateral/bandRatio` 全部不动。实测四摆位：真捧肚 `0.1897→1.00`、旧髋线位 `0.3199→0.71`、垂手身前 `0.4316→0`、垂手身侧 `0.4488→0`。
3. **镜像**（v1.2 调整）：28 条 measure 均为左右对称集合函数（min/max/mean/`abs(dx)`），镜像重算恒等 → **不做双遍计算**（省一半 CPU）；`mirrorLandmarks` 仅保留为对称性测试工具，`mirrored` 恒 `false`。
4. **缺失**：`visibility < 0.5` → 该 measure `evaluated:false` 且权重置 0、分母剔除；`coverage<0.5` → 姿势分封顶 60 + `lowConfidence`。
5. **姿势汇总**：`raw = Σws/Σw`，`pose = round(100·raw^0.8)`；**未全项 ≥0.9 则封顶 95**。
6. **多帧**：video 取 `samples`（10）帧，对同一 measure 取中位数。
7. **外形**（人体 bbox 内统计，0-100）：黄占比（HSV H 40°–70°, S>0.3, V>0.35）0.15–0.5 满分带；圆润度 = 33 点凸包面积/bbox 面积，0.45–0.75 满分；bbox 面积占比 0.25–0.6 满分。合成 0.6/0.25/0.15。
8. **表情（v1.4 已下线）**：原设计用 FaceLandmarker 的 jawOpen / 笑肌 / mouthPucker / eyeBlink 出第三维；因用户要求「只要姿势和外形、六四开」，整个维度与脸模型（3,758,596 B）移除，`mouthOpen`/`smile`/`tongueOut` 三条 measure 同步删除。`NO_FACE`/`TONGUE_APPROX`/`FACE_MODEL_UNAVAILABLE` 保留在错误码与警告枚举里但不再产生。
9. **总分**：`round(100·Σ(w_k·dim_k)/Σw_k)`，clamp 0–100。

---

## 6. 降级与容错矩阵

| 场景 | 行为 |
|---|---|
| `file://` 打开 | 顶部中文提示「请双击 start.bat 用本地服务器打开」；引擎返回 `FILE_PROTOCOL` |
| 模型/CDN 失败（两级兜底仍失败） | `status='error'`；挑战页给「自评模式」（用户自选动作，仅展示说明性结果，榜单标记 `manual`），**禁止编随机分冒充识别** |
| 摄像头拒绝/无设备/占用 | 中文分因提示，上传照片成为主路径 |
| 无人在画面 / 只有上半身但动作要求 full | `NO_PERSON` / `PARTIAL_BODY` + 可执行中文建议 |
| 外形不可评估（getImageData 失败等） | 姿势权重放大到 1.0，明示「外形未评估」 |
| 并发分析 | 新一代调用让旧调用返回 `SUPERSEDED` |

---

## 7. 验证计划（交付门禁）

| 门 | 内容 | 责任 |
|---|---|---|
| G1 | 静态一致性：所有 `src/href` 指向的文件存在；`ui.js` 选择器与 HTML 匹配；无顶层 `import` 混入普通脚本 | 编排者 |
| G2 | `node --check js/engine.js` + `node tests/engine.test.mjs` 全绿（权重和、封顶、镜像、缺失归一、外观边界、无脸、无 NaN） | fixer 自检 → 编排者复跑 |
| G3 | 本地 `python -m http.server` 全量 200 冒烟（html/css/js/12 张 png/hero.gif） | 编排者 |
| G4 | 真机浏览器实测：首页动图 → 昵称 → 上传一张参考图 → 分数与匹配动作合理 → 排行榜刷新后仍在 | 用户（本机无头浏览器被沙箱阻断，无法自动截图） |
| G5 | 独立评审（oracle，非实施者）：契约一致性、算法是否被削弱、AC 覆盖、风险 | oracle |

---

## 8. 风险与已知限制

1. **吐舌、V 手势、拇指**：33 点/52 blendshape 均无信号，只能靠代理与文案，用户可能觉得不准 → README 与页面均需明示。
2. **侧面/躺姿**：单目 2D 深度误差大，`prone_chin` / `side_lying` 最不稳 → 已给「把手机放低拍」的引导文案。
3. **首屏 23 MiB**：CDN 慢时体验差 → 进度提示 + pose 先就绪 + face 后台。
4. **CDN 可达性**：本机 shell 测不到 HTTPS 响应头，CORS 未抓包；若浏览器被拦，需自托管三件套（README 记录）。
5. **Safari/iOS**：未验证（官方文档站在本机不可达）。

---

## 9. 待确认（不阻塞交付）

- 鼻尖索引 1 为社区约定，仓库源码未命名（本方案未依赖鼻尖，只用 0 号鼻）。
- `detectForVideo` 时间戳单调递增的强校验（社区经验）；本方案单图分析为主，风险低。

---

## 10. 变更记录

**v1.4**（2026-12-10）表情维度下线：`MILK_FROG_WEIGHTS={pose:0.6, appearance:0.4}`；`dimensions` 只剩两键；FaceLandmarker 与 `vendor/models/face_landmarker.task`（3,758,596 B）整体移除；`mouthOpen`/`smile`/`tongueOut` 三 measure 删除（去重 measure 28→25）；`peace_tongue` 改名「剪刀手」并补 `elbowOut`，`kneel_tongue` 改名「跪坐撑地」；自评模式只算外形并重归一到 100；重建后 `dist/` 30 文件 27,562,399 B、zip 15,640,110 B / 30 条目、首载约 20.6 MB；单测 PASS 226。

**v1.0** 首版：技术选型（MediaPipe 1.2.3）、11 条动作、评分三维、降级矩阵。

**v1.1** 依据 librarian 实测校正：版本锁 `@mediapipe/tasks-vision@1.2.3`；`detect/detectForVideo` 为**同步**返回；`tongueOut` blendshape **不存在** → 改为代理判据并强挂 `TONGUE_APPROX` 警告；首载约 23 MiB，face 延迟加载。

**v1.2**（独立评审回炉，`VERDICT: needs_revision` → 修复中）

| 级别 | 问题 | 处置 |
|---|---|---|
| high | `handsOnBelly` 对「站直+手垂在身侧」满分 → 无关站姿照拿 100，95 封顶不触发 | 双手类 measure 改「最差那只手」+ 前置约束 + 收紧 target（§5.2） |
| high | 未评估维度被渲染成真实「0 分」（`0` 是 number，`evaluated:false` 分支成死代码） | UI 判据改为 `evaluated !== false && typeof score === 'number'`，未评估显示「未评估 / —」 |
| high | 维度标签打印重归一后的权重（63/38/0），违反 AC5 的 50/30/20 | 标签恒显示契约权重，另起小字说明实际折算 |
| medium | 镜像双遍计算恒等，白烧一半 CPU | 删除第二遍，保留纯函数做对称性测试 |
| medium | 自评成绩（滑块拉满 100）与识别成绩同榜霸榜 | 排行榜拆「识别榜（有名次）」+「自评成绩（不计名次）」 |
| medium | 浏览器后退回结果页不重渲染、排名文案陈旧 | 结果屏纳入 popstate 恢复 |
| low | `failAnalysis` 不 bump token，watchdog 后迟到结果可能覆盖错误页 | 失效化处理 |
| low | localStorage 写失败仍显示「没进前 100」 | 三种情况分别给文案 |
| low | 缺失 `time` 的榜单条目每次读取 `Date.now()`，名次漂移 | 固定兜底值 |
| low | `blink` 算了但无 measure 消费 | 删除或接入表情置信度 |

已确认无问题（评审逐项复核）：权重重归一/除零/放大、`coverage<0.5` 封顶 60 未被绕过、昵称 XSS（11 处 `innerHTML` 全程 `esc()`）、降级矩阵五条路径、文件真实存在性。

**v1.3**（复审回炉，第 2 轮；`VERDICT: needs_revision` → 已修）

| 级别 | 问题 | 处置 |
|---|---|---|
| blocker | 收紧后**基准点用髋中点**，真捧肚的纵向偏移已占满配额 → 真做只有 0.61 分；`handsOnHipFront` 更降到 0.04。测试正例把腕摆在髋线（对应「手放胯骨」），所以「碰巧满分」，绿测试掩盖了错误 | 参照点改 `bellyMid`（§5.2 v1.3）；正例抬到脐高，新增 Anthropometric 摆位回归；未用「放宽 target」的投机改法（已被测试反向锁死） |
| delivery | `start.bat` 先开浏览器再起服务，Edge 冷启动抢先 → 可能看到 `ERR_CONNECTION_REFUSED` | 先起 2s 延迟再开浏览器；`绝对路径 → py -3 → python` 三级兜底，全无则提示 + `pause` 而非闪退 |
| — | 复审确认 pass | 28 条 measure 全部左右对称（单遍镜像安全）；F4 的 `evaluated/weight/weightsApplied/score` 四者自洽；前置硬归零在 ≥2× 区分度下不误杀 |

补充口径：中立站姿最高 72 分 = `100·(2/3)^0.8`，是 `score^0.8` 加权均值的**结构性底分**（站立天然满足「上身直立 + 膝盖伸直」两项），非缺陷；压低它需要引入「关键度量门槛」，属重构，不在本轮范围。

**最终门禁（实测）**：`PASS 145 / 0 fail`、`node --check` 4/4 exit 0、HTTP 8/8 = 200、契约 11 条动作与 `badRefs=0`、`start.bat` 641 B ASCII+CRLF。



# 你是奶蛙吗？ · Milk Frog Quiz

模仿奶蛙的经典姿势拍一张照片，本地 AI 给你打分，看你离奶蛙有多近。

**所有推理都在你自己的浏览器里跑**：照片不会上传、不会离开这台电脑，也没有任何服务器、账号或埋点。

| 维度 | 权重 | 看什么 |
| --- | --- | --- |
| 姿势 | 60% | 11 个奶蛙动作里最像哪个：开腿幅度、膝盖角度、手放哪、身体朝向 |
| 外形 | 40% | 黄色占身体面积的比例（穿黄加分）、姿势圆润度、你在画面里占多大 |

> **本版不计表情。** 早先的 0.5 / 0.3 / 0.2 三维修正版已经退役：表情依赖的 Face Landmarker 已从代码与 `vendor/` 里彻底移除（删了 `readFace`、blendshapes、5 秒等待、`FACE_MODEL_UNAVAILABLE` 那条链路），只保留**姿势 + 外形**两个维度，权重 0.6 : 0.4。两个维度都评估时权重和恒为 1；某一维不可评估时按剩余权重重归一（例如外形没法评 → `pose: 1.0`）。

---

## 1. 一键运行

双击项目根目录下的 **`start.bat`**。

它会做三件事：

1. 切到脚本所在目录（所以不用管你从哪双击的）；
2. 用系统 Python 起一个静态文件服务器，端口 **8123**（**前台**运行：窗口还在，服务就在）；
3. 挂一个 2 秒的延迟任务去开浏览器，然后才在前台起服务器——等端口绑好再访问 `http://127.0.0.1:8123/`。顺序反过来（先开浏览器、再起服务）两者会赛跑，冷启动的浏览器偶尔抢在前面，先看到一页 `ERR_CONNECTION_REFUSED`。

第一次打开会看到进度条在下载模型（约 **20.6 MB**，见第 4 节），等它跑完就能玩了。之后同一个浏览器会走 HTTP 缓存，再打开基本是秒进。

> 玩完后，关掉那个黑色的命令行窗口就是关服务器。
> 如果 8123 被别的软件占了，Windows 会提示「通常每个套接字地址只允许使用一次」——先关掉占用它的程序再双击一次。

`start.bat` 里默认写死了这台机器的 Python 路径 `C:\Users\17492\AppData\Local\Programs\Python\Python314\python.exe`；这个路径不存在时会依次退回 `py -3` 和 `python`。三个都找不到就打印一行 `Python 3 not found. Install it or edit PY= in this file.` 并 `pause` 等你按键，不会让窗口一闪而过。换电脑要自己改文件里的 `PY=`。

---

## 2. 为什么必须用 `http://`，不能双击 `index.html`

直接双击 `index.html`，地址栏是 `file:///C:/...`。在这种协议下浏览器会拦掉两件事：

- **`file://` 下的 ES module 动态 import 被 CORS 拦**——引擎拿不到 MediaPipe 运行时；
- **`file://` 下 wasm 不能实例化**——就算脚本加载成功，模型也跑不起来。

所以引擎对 `file://` 是显式拦截的：`analyze()` 会立刻返回错误码 **`FILE_PROTOCOL`**，提示信息让你去用 `start.bat`。这不是 bug，是浏览器的安全规则，任何网页都绕不过去。

`127.0.0.1` / `localhost` 属于「安全上下文」，和 `https://` 同级，摄像头、wasm、canvas 读像素都能用。所以本机起个静态服务器是最省事的办法——不需要 Node、不需要 npm、不需要联网就能起服务（只是模型本身要联网下一遍）。

手动起服务（不想用 bat 时）：

```bat
cd /d C:\Users\17492\Desktop\rtf\milk-frog-quiz
python -m http.server 8123
```

然后浏览器自己开 `http://127.0.0.1:8123/`。

---

## 3. 浏览器与环境要求

- **Chrome / Edge 新版**（2023 年以后的基本都行）。桌面端最稳。
- 需要 **WebAssembly**（跑模型）、**ES Module**（动态 import 本地 vendor 或 CDN 上的 bundle）、**Canvas 2D**（抽帧和统计像素）。
- 计算用的是 **CPU 推理**（`delegate: 'CPU'`），**不要求独立显卡**，也不用开硬件加速。代价是笔记本上单张图大约几百毫秒到两秒。
- 摄像头功能额外需要 `getUserMedia` 和**安全上下文**（`http://127.0.0.1` 满足）。
- **Safari 未验证**：Safari 对 `task` 模型和 wasm 多线程的行为跟 Chromium 系不同，可能加载失败。Firefox 理论上能跑，但未专门测过。
- 首次加载模型**默认读仓库里的 `vendor/`**（本地优先，不需要外网）；`vendor/` 缺件时才回退 jsDelivr / unpkg / `storage.googleapis.com`。想强制只用本地：`window.MILK_FROG_ENGINE_CONFIG = { assetBase: './vendor/', allowRemoteFallback: false }`（要在 `js/engine.js` 之前或第一次 `init()` 之前设好）。

---

## 4. 首次加载的 20+ MB 是什么

引擎第一次 `init()` 会加载这几样东西（**优先读仓库里的 `vendor/`，本地文件不进网络面板**），都是**公开的模型文件**，不包含任何用户数据：

| 内容 | 大小 | 用途 |
| --- | --- | --- |
| MediaPipe vision wasm | 14.0 MB | 推理运行时（`@mediapipe/tasks-vision@1.2.3`，`vendor/tasks-vision/`） |
| `pose_landmarker_lite.task` | 5.5 MB | 33 个人体关键点（用 lite 版，快） |
| 合计 | **≈ 20.6 MB**（20,936,076 字节） | 四个文件；另有 `vision_bundle.mjs`（156 KB 胶水 JS）与 `vision_wasm_internal.js`（337 KB 加载器）。人脸模型 `face_landmarker.task`（3.6 MB）**已删除** |

加载策略：

- **先加载 wasm + bundle，再加载姿势模型**（没有姿势模型就没法评分）；本版**不再下载任何人脸模型**，也没有并行的第二个模型；
- **本地优先**：bundle+wasm 依次尝试 `vendor/tasks-vision/` → jsDelivr → unpkg（bundle 与 wasm 目录**成对**取自同一个源，不混用）；模型依次尝试 `vendor/models/` → `storage.googleapis.com/.../float16/1/` → `.../float16/latest/`。任何一步 404/网络错都**静默换下一个源**，只有全部失败才算 `MODEL_LOAD_FAILED`，`error.message` 里带完整的尝试 URL 清单（`e.attempted` 是数组）。
- 首屏**不下载**：引擎加载时只做能力检测（`MILK_FROG_ENGINE_CONFIG`、wasm/协议探测），20.6 MB 是 `init()` 被调用后才开始下。`probe()` 不会自动 init；`analyze()` 第一次调用会自动 init。
- 下载完就进浏览器 HTTP 缓存，刷新页面不会重新下载（清缓存/无痕模式才会）。

进度通过 `init({ onProgress })` 回调报出来：`{ phase, loaded, total, message, progress }`。`phase` 依次是 `wasm` → `pose` → `ready`（**没有 `face` 阶段了**）。`progress` 是按字节折算的**整体进度 0–1**（分母只算 wasm + 姿势模型 = 20,443,462 字节；单调不回退），可以直接拿去画进度条；`loaded/total` 是当前这个阶段的字节数。注意它是**按文件推进**的，不是逐字节流式的——每个文件下完才跳一次，所以中间会停在一个数字上等一会儿，这是正常的。`selftest.html` 里能看到逐条日志。

---

## 5. 隐私：照片不出本机

- 引擎（`js/engine.js`）**零上传**：代码里没有任何 `fetch`/`XMLHttpRequest` 指向「上传图片」的接口，唯一的网络请求就是上面那几个模型文件的下载。
- 图片处理流程全程在内存里：`File/Blob → ImageBitmap → 离屏 canvas → 像素数组 → 丢弃`。不会写进 `localStorage`、不会进 IndexedDB、不会发到任何服务器。
- 页面**不写 localStorage**（排行榜/昵称是 UI 层的功能，用的是 `MILK_FROG_STORAGE` 定义的 key，与引擎无关）。
- 关掉标签页，内存里的照片就没了。
- 想彻底确认：打开开发者工具的 Network 面板，选一张照片点分析，你会看到**没有任何新增请求**。

> 唯一的例外提醒：如果 `vendor/` 缺件走了 CDN 兜底，或者你把页面挂到公网服务器上，模型文件仍可能从 CDN 下载——那时 CDN 会看到你的 IP，但**照片依然不出你的浏览器**。

---

## 6. 评分是怎么算的

### 姿势（60 分维度）

1. 对每一帧取 33 个人体关键点，用**肩宽**做尺度归一化（肩不可见时退化为髋宽 ×1.4，再退化用人体框宽度）；所有距离都除以这个尺度，所以离镜头远近不影响分数。
2. 每个动作由 2–4 个 **measure** 描述，每个 measure 有目标区间 `[min, max]` 和容差 `tol`，单指标得分 `s = clamp(1 - 到区间的距离 / tol, 0, 1)`——落在区间内就是 1 分，偏出 `tol` 就是 0 分。
3. **「双手」类 measure 只认最差的那只手**：`handsOnBelly`（捧肚）、`handsOnHipFront`（捂肚子）、`handsOnFloor`（撑地）都要求**两只手同时**到位，取值是「离目标最远 / 位置最高的那只手」，一只手偷懒就拿不到分（旧实现取两只手里的最好值，于是站直、手臂自然下垂也能在「站立捧肚」上拿 100 分）。这三项还有前置约束，不满足就**直接 0 分**，而不是「差一点扣分」：
   - `handsOnBelly`：距离参照点是**腹部基准点**而非髋中点——`bellyMid = 髋中点 + 0.30×(肩中点 − 髋中点)`，正好落在脐高（真人脐在髋中点上方 0.08H ≈ 0.28T；若拿髋中点当原点，真人捧肚时**光纵向分量就吃光了整个 `[0, 0.28]` 区间**，真做反而只拿 0.61 分）。两腕到 `bellyMid` 距离的**最大值** / 躯干长 `T` 落在 `[0, 0.28]`，容差 0.14；且两只手都要贴中轴（`max|腕.x − 髋中点.x| / 肩宽 ≤ 0.55`）、都要在髋线上下 18% 体高以内。手臂自然下垂时横向约 0.67 肩宽、手举到下巴时高度超出，都判为「手没放在肚子上」；双手垂在身前腰际（腕在髋线、两手各偏中轴约 0.09H）distance ≈ 0.43T 也直接 0 分，而真捧肚 ≈ 0.19T → 满分。
   - `handsOnHipFront`：同样取最大值，参照点同样是上面的 `bellyMid`，区间 `[0, 0.22]`、容差 0.12，横向前置 `max|腕.x − 髋中点.x| / 肩宽 ≤ 0.50`。
   - `handsOnFloor`：取**较高的那只手**离人体框底边（≈ 地面）的距离 / 体高，区间 `[0, 0.12]`、容差 0.10——两只手都撑到地上才满分。
4. **镜像不做双遍计算**：25 条 measure 全是左右对称的集合函数（`min` / `max` / 平均 / `|Δx|`），把左右成对的关键点（肩、肘、腕、髋、膝、踝）交换后再算一遍，每一项的值与分都恒等，第二遍纯属白烧一半 CPU，因此已删除。结果里的 `mirrored` 字段保留、恒为 `false`；`mirrorLandmarks()` 纯函数仍在（单测用它验证对称性）。对着镜子拍、左右做反了照样按对称后的关键点给分。
5. **缺失**：某个 measure 依赖的关键点 `visibility < 0.5`，这一项就 `evaluated: false`、权重归零、从分母里剔除（不是当 0 分算），并缩小分母。覆盖率 `coverage = 可用权重 / 总权重`。
6. 汇总：`raw = Σ(w·s)/Σw`，`姿势分 = round(100 × raw^0.8)`。
7. **两个封顶规则**：
   - 只要有任何一项没到 0.9，姿势分**最高 95**（满分要全项接近完美，避免随手一拍就 100）；
   - `coverage < 0.5`（能看清的部位太少）→ 姿势分**最高 60**，并置 `lowConfidence: true`。
8. 11 个动作各算一遍姿势分，**取最高者**作为 `poseId`；`measures` 数组返回的就是这个动作的各指标明细，UI 直接展示。

### 视频/摄像头

传入 `HTMLVideoElement` 时按 `samples`（默认 10）等间隔抽帧，每帧单独算 measure，**同一个 measure 跨帧取中位数**再汇总——比只看一帧稳得多。传入图片只取 1 帧。

### 外形（40 分维度）

只在**人体框内**统计像素（背景的黄墙不算）：

- **黄色占比**（HSV：H 40°–70°，S > 0.3，V > 0.35）：0.15–0.5 满分，低于 0.15 线性衰减到 0（0.02 以下视为没穿黄），高于 0.5 线性扣到 0（0.8 归零）。权重 0.6。
- **圆润度** = 33 点凸包面积 / 人体框面积：0.45–0.75 满分，两侧各 0.25 线性衰减。权重 0.25。
- **构图占比** = 人体框面积 / 画面面积：0.25–0.6 满分，两侧各 0.2 衰减。权重 0.15。

### 表情（本版已移除）

**本版不计表情。** 早先这一节记录的是 Face Landmarker 的 `jawOpen` / 笑肌 / `mouthPucker` 三项打分，以及「没脸就跳过表情维度」的降级逻辑——它们连同人脸模型（`face_landmarker.task`）、`readFace()`、blendshapes 解析、`waitForFace()` 和 5 秒等待一起，**已从代码与 vendor 里彻底删除**。`MODEL_BYTES` 和 `ASSET_PATHS` 里不再有 face 相关项，`init()` 不发起任何面部模型请求，`_headers` 的 wasm 精确路径规则也不受影响。

`dimensions` 现在只有 `pose` 与 `appearance` 两个键；`weightsApplied` 也只有这两个键，合计恒为 1（任一维度不可评估时按剩余权重重归一）。历史结果里的 `expression` 键不再产生。

### 总分

`总分 = round(100 × Σ(wᵢ·维度分ᵢ) / Σwᵢ)`，`w` 取 `weightsApplied`（会随「某维度没评估」而重归一），最后夹到 0–100。

### 平均分参考

- 30–45：像在跳广场舞，但方向是对的；
- 45–65：有内味了；
- 65–80：奶蛙本人看了会点头；
- 80+：请把奶蛙的衣服脱下来还回去。

---

## 7. 已知限制（请先读这里，别把锅甩给算法）

1. **本版完全不计表情，因此也没有「吐舌」这一项。** 早先靠 `jawOpen` 推测吐舌的 `tongueOut` measure、以及它的 `TONGUE_APPROX` 警告都已删除。改名后的「剪刀手」动作只看「手在脸旁边 + 手肘外张」这类身体侧指标，不再要求张嘴。
2. **33 点测不到手指。** 只有腕、拇指根/食指根/小指根、指尖方向这一级别，**没有逐指关节**。所以「剪刀手（V 手势）」的 V 本身检测不出来——`peace_tongue` 只靠「手在脸旁 + 手肘往外张」，**手指比不比 V 不影响分数**。同理，「点赞」只按「手举过肩」算，大拇指是否真的竖起来看不到。
3. **深度是估的。** `z` 是相对深度，不是真实三维坐标。前后方向的动作（前倾、推掌、趴地）误差明显大于左右方向。
4. **侧面和躺姿误差大。** 侧躺、趴地这类动作会被自遮挡挡住半边身体，关键点抖动大，分数不稳定；`requires: 'full'` 的动作如果只拍到上半身，会直接返回 `PARTIAL_BODY` 而不是硬打分。
5. **`visibility` 不是「准不准」，只是「模型有多确信它看得见」。** 宽松衣服、半个身子出画、逆光剪影都可能让某些点掉到 0.5 以下，于是那些 measure 被剔除、`coverage` 变低、分数被封顶。
6. **纯黄照片不占便宜，反而可能拉低分数。** 外形只奖励「身上有黄」而不是「画面全是黄」——黄色占比超过 0.5（比如整个人糊成一片黄）会开始扣分；而且整张图纯黄时模型根本找不到人，会先返回 `NO_PERSON`。
7. **Safari 未验证**，可能加载失败。iOS 上摄像头方向、`playsinline` 行为也没专门处理。
8. **单帧照片的姿势分波动比视频大。** 想要稳定分数，用摄像头的多帧模式（默认 10 帧取中位数）。
9. **模型是 lite 版。** 精度换速度。需要更准可以把 `js/engine.js` 顶部的 `POSE_MODEL = 'lite'` 改成 `'full'`（多下 3.6 MB，慢一些）。

---

## 8. 常见问题

**Q：点「拍照」没反应 / 摄像头一直转圈？**
先看浏览器地址栏左侧的摄像头图标，确认权限是「允许」。Windows 还要检查「设置 → 隐私和安全性 → 摄像头」里允许桌面应用访问摄像头。如果别的软件（腾讯会议、微信视频、OBS）正占着摄像头，会拿到 `CAMERA_BUSY`，关掉它再试。也可以直接用「上传照片」绕过摄像头。

**Q：卡在「加载模型 0%」/ 报 `MODEL_LOAD_FAILED`？**
引擎按「本地 `vendor/` → jsDelivr → unpkg」（模型按「本地 `vendor/models/` → `float16/1/` → `float16/latest/`」）的顺序静默重试，全部失败才报错，`error.message` 里列了每个尝试过的 URL。常见原因：
- `vendor/` 里文件没下全（见 `deploy/build-deploy.mjs` 的输出，它会点名缺哪个、期望多少字节）；
- 部署到对象存储后 `.wasm` 的 Content-Type 不是 `application/wasm`（用 `node deploy/check-mime.mjs https://你的域名/` 一键查）；
- 公司网络拦了 CDN：换手机热点，或把 `vendor/` 补齐后设 `window.MILK_FROG_ENGINE_CONFIG = { assetBase: './vendor/', allowRemoteFallback: false }` 只用本地。

**Q：报 `404` / `Failed to fetch dynamically imported module`？**
`FilesetResolver.forVisionTasks` 只接受**目录**，传 `.js` 文件名会 404；模型 URL 少了 `float16/1` 这段也会 404。这两个坑已经写进代码了。如果你改过 `MILK_FROG_ENGINE_CONFIG` 或 `ASSET_PATHS`，检查 URL 是否完整。另外 `@mediapipe/tasks-vision` 已经从 0.10.x 升到 **1.2.3**，老教程里的 `wasm/vision_wasm_internal.js` 写法在新版不适用。

**Q：我明明穿了一身黄，外形分却很低？**
三个可能：① 光太暗，V 值掉到 0.35 以下，黄色没被认出来——开灯；② 人体框里有大片不是衣服的东西（比如抱着黄被子），把占比稀释了；③ 黄色占比超过 0.5 反而开始扣分（见已知限制 6）。

**Q：提示「只看到上半身」（`PARTIAL_BODY`）？**
这个动作需要全身（`requires: 'full'` 或 `'floor'`），但你照片里膝盖/脚踝的可见度都低于 0.5。**这是硬失败，不会给你一个打折的分数**——把手机放低到腰部甚至地面、退后两步，把腿和脚拍进去。上半身动作（`heart_hands` / `belly_laugh` / `peace_tongue`）不受影响。

**Q：分数怎么比上次低？**
单帧结果的正常波动。同一张照片重测应当完全一致；如果换了角度、光线、距离，姿势关键点会有几个像素的抖动，经过 `^0.8` 放大后可能差几分。用视频模式更稳。

**Q：`SUPERSEDED` 是什么？**
同一时刻只允许一个分析在跑。你又点了一次，旧的那次就会返回 `SUPERSEDED` 作废，以最新那次为准。这是设计行为，不是错误。

**Q：`TIMEOUT` 怎么办？**
分析 20 秒、加载模型 30 秒。超时通常意味着照片太大或机器太慢——换张小一点的图（长边 1024 就够），或者关掉其他吃 CPU 的程序。

**Q：`FILE_PROTOCOL`？**
你是双击 `index.html` 打开的。看第 2 节，用 `start.bat`。

---

## 9. 目录结构

```
milk-frog-quiz/
├── start.bat              ← 双击这个：起 8123 静态服务器 + 开浏览器（改端口/换 Python 就改这里）
├── index.html             ← 产品页面（UI 层写的，别改）
├── selftest.html          ← 引擎调试台：看加载进度、上传照片打 JSON、摄像头抓 10 帧
├── README.md              ← 本文件
├── PLAN.md                ← 项目计划（历史文档）
├── css/
│   └── style.css          ← 全部样式
├── js/
│   ├── contract.js        ← 冻结契约：权重 / 11 个动作 / storage key（谁都不许改）
│   ├── camera.js          ← 摄像头封装：start / stop / capture（不评分）
│   ├── engine.js          ← 识别引擎：MediaPipe 加载 + 33 点特征 + 打分 + 建议文案
│   └── ui.js              ← 页面流程：选动作、拍照/上传、排行榜
├── assets/
│   ├── hero.gif
│   ├── hero-still.png
│   ├── poses/             ← 01–12 参考图（04 与 12 是同一动作的两个变体）
│   └── ui/                ← 图标、噪点、favicon
├── vendor/                ← 本地化的运行资产（引擎默认读这里，不再依赖 CDN）
│   ├── tasks-vision/      ← vision_bundle.mjs + vision_wasm_internal.js/.wasm（只解析这两个）
│   └── models/            ← pose_landmarker_lite.task（人脸模型已移除）
├── deploy/
│   ├── fetch-vendor.mjs   ← 下载 vendor/ 四个文件（Range 分片 + 多源 + magic 校验，纯 Node）
│   ├── build-deploy.mjs   ← 构建 dist/ + deploy-manifest.json + _headers（纯 Node，零依赖）
│   ├── check-mime.mjs     ← 上线后逐个 HEAD 校验 Content-Type
│   ├── mime-types.mjs     ← 后缀 → Content-Type 唯一真源
│   ├── cloudflare.md      ← Cloudflare Pages 直传部署步骤（推荐，最快上线）
│   └── upload.md          ← 腾讯云 COS / 阿里云 OSS 上传步骤
├── dist/                  ← 构建产物（不入库、不手改；根上含 _headers）
├── milk-frog-quiz-cloudflare.zip  ← dist/ 打好的 Cloudflare Pages 上传包（体积/条目数以 build 输出为准）
└── tests/
    └── engine.test.mjs    ← 引擎纯数学单测 + 部署脚本纯函数（Node 跑，不联网）
```

**改代码前请先看这行**：`js/contract.js` 是冻结契约，`weights`、`POSES`、`storage` 的字段和数值都不能动——引擎、UI、排行榜三边都按它对齐。要加动作或调权重，三边得一起改并重新对齐。

---

## 10. 给开发者

### 引擎 API

```js
window.MilkFrogEngine = {
  version: '1.0.0',
  status: 'idle' | 'loading' | 'ready' | 'error' | 'unsupported',
  init({ onProgress } = {}) -> Promise<void>,
  probe(input) -> { ok, coverage, hasPerson, hasFace, message },   // hasFace 恒 false（保留字段兼容，不再做人脸检测）
  analyze(input, { targetPoseId, samples = 10 } = {}) -> Promise<AnalyzeResult>,
  dispose() -> void,
  capabilities() -> { supported, wasm, promise, dom, fileProtocol, contract, status, ready, downloaded, config, sources }  // v1.1 追加，同步、零下载；faceReady 已随人脸模型移除
};
```

`input` 支持：`HTMLVideoElement` | `HTMLCanvasElement` | `HTMLImageElement` | `ImageBitmap` | `File` | `Blob` | `string(URL)`。

- **引擎不 throw。** 所有内部异常都被转成 `{ ok: false, error: { code, message } }`。
- **引擎零 DOM 依赖**（只用 `document.createElement('canvas')` 做离屏解码）、**零 `getUserMedia`**、**零 `localStorage`**、不碰任何页面元素。摄像头与存储都在 UI 层。
- 首次 `analyze` 前若 `status !== 'ready'`，会自动 `await init()`；失败则返回 `MODEL_LOAD_FAILED`。`probe()` 不会触发下载。
- **首屏懒加载**：脚本加载时只做能力检测（`capabilities()`，零网络），20.6 MB 模型只在 `init()` 被调用后才开始下载。
- **资源可配**（每次解析都重读，改完不用刷新脚本）：
  ```js
  window.MILK_FROG_ENGINE_CONFIG = {
    assetBase: './vendor/',      // 本地资产前缀；''/null = 跳过本地源
    allowRemoteFallback: true    // false = 只用本地，绝不碰 jsDelivr/unpkg/storage.googleapis.com
  };
  ```

### 结果形状

```js
// 成功
{
  ok: true, mode: 'model', score: 78, poseId: 'split_think', pose: { /* 契约对象 */ },
  dimensions: {
    pose:       { score: 82, weight: 0.6, evaluated: true },
    appearance: { score: 71, weight: 0.4, evaluated: true }
  },
  weightsApplied: { pose: 0.6, appearance: 0.4 },
  confidence: { pose: 0.87, face: 0, coverage: 0.92 },   // face 恒 0：不再检测人脸
  lowConfidence: false,
  measures: [{ id: 'legSpread', label: '开腿幅度', value: 2.4, target: [1.2, 3.0], score: 1, evaluated: true }],
  warnings: [],
  advice: '手再往上抬一点，抬到下巴高度。',
  mirrored: false,             // 恒为 false：25 条 measure 左右对称，不做镜像第二遍（字段保留给 UI）
  bestMatchPoseId: 'split_think', // 纯姿势分最高的动作（指定 targetPoseId 时可能与此不同）
  bestMatchScore: 82
}

// 失败
{ ok: false, error: { code: 'PARTIAL_BODY', message: '...' }, warnings: [] }
```

**维度没评估时的统一语义**（UI 用 `d.evaluated !== false && typeof d.score === 'number'` 判断要不要展示分数）：

| 情况 | 结果 |
| --- | --- |
| `getImageData` 失败 / canvas 被污染，外形算不出来 | `dimensions.appearance = { score: 0, weight: 0, evaluated: false }`，`weightsApplied.appearance = 0`，姿势权重重归一到 1.0 |
| 关键点覆盖不足，这个动作的 measure 全都不可评估 | `dimensions.pose = { score: 0, weight: 0, evaluated: false }`，`weightsApplied.pose = 0`，外形权重重归一到 1.0 |
| 自评模式（`mode: 'manual'`，只上传本人照片、不摆动作） | 只算外形：`weightsApplied = { pose: 0, appearance: 1 }`，总分 = 外形分 |

未评估维度的权重由 `combineTotals` 按比例并给其它维度（所以展示出来的维度权重仍占满 100%）；`score` 始终是数字，不是 `null`。

### 错误码（枚举固定，只用这些）

| 码 | 什么时候 | 怎么办 |
| --- | --- | --- |
| `MODEL_LOAD_FAILED` | 本地 vendor 与所有 CDN 源都失败 | 检查 `vendor/` 是否齐全、`.wasm` 的 Content-Type，message 里列了每个尝试过的 URL |
| `UNSUPPORTED_ENV` | 环境不满足（无 wasm / 无 canvas / Node 里跑 / contract.js 未加载） | 换浏览器或用 `start.bat` |
| `FILE_PROTOCOL` | 页面是 `file://` 打开的 | 用 `start.bat` |
| `IMAGE_DECODE_FAILED` | 图片解不开、视频还没起播、跨域 canvas 污染 | 换 JPG/PNG，等视频 `loadeddata` |
| `NO_PERSON` | 没检测到人 | 靠中间、光线足、换全身照 |
| `PARTIAL_BODY` | 该动作要全身但下半身看不见 | 手机放低、退后 |
| `NO_FACE` | **已废弃、不再返回**（枚举保留仅为向后兼容；本版不计表情） | — |
| `CAMERA_PERMISSION_DENIED` | 摄像头权限被拒（由 camera.js 抛） | 浏览器地址栏允许 |
| `CAMERA_NOT_FOUND` | 没有可用摄像头 | — |
| `CAMERA_BUSY` | 摄像头被别的程序占用 | 关掉会议软件 |
| `SUPERSEDED` | 有更新的一次分析抢先了 | 正常行为，以最新结果为准 |
| `TIMEOUT` | init > 30s 或 analyze > 20s | 换小图、关后台程序 |

### 警告码（`warnings[]`，不影响 `ok`）

| 码 | 含义 |
| --- | --- |
| `LOW_COVERAGE` | 关键点可见度过低，`coverage < 0.5`，姿势分被压到 60 以内 |

（`TONGUE_APPROX` / `NO_FACE` / `FACE_MODEL_UNAVAILABLE` 三条警告随表情维度一起**已删除/不再产生**；`NO_FACE` 仅作为错误码枚举保留向后兼容。）

### 跑单测（纯数学，不联网、不需要浏览器）

```bat
cd /d C:\Users\17492\Desktop\rtf\milk-frog-quiz
node tests\engine.test.mjs
```

全绿输出 `PASS 226`（旧版 145 + 资源解析/部署构建 49 + 第 17–19 组 21 条 + 本轮「两维度权重与重归一」与「vendor 四件」相关 11 条：`fetch-vendor` 的分片/magic/字节校验、`dist/_headers` 内容、四件齐备时的离线路径自查）；有失败打印具体断言并 `exit code 1`。覆盖：权重和恒 1、只有 pose/appearance 两个维度键、外形单独存在时重归一到 1.0、满分/零分边界、缺失项重归一（分母）、镜像对称性、`coverage < 0.5` 封顶、黄色占比四个边界值、300 组随机输入的 NaN/范围不变量、`legSpread` 等 measure 的手算对照、加载进度的单调性（分母只算 wasm+姿势模型，`face` 阶段返回 0）、25 条 measure 的实现表全覆盖、每个动作 ≥2 条身体侧 measure、无悬空 measure 名；以及第 11 节「评审回归」：中立站姿在 11 个动作上的上限（旧版会给「站立捧肚」100 分）、双手 vs 单手捧肚（腕在**脐高**，旧 fixture 摆在髋线才一直被「碰巧满分」蒙过去）、双手垂在身前/身侧都要 0 分、`bellyMid` 基准点的四摆位区分度与「肩不可见 → 未评估」、双手 vs 单手撑地、25 条 measure 的镜像恒等 + 只算一遍、维度未评估时的 `evaluated:false / weight:0 / weightsApplied:0`、导出面已无 `readFace`/`faceModelSources`/`scoreExpression`、引擎源码里没有人脸模型的调用形态。第 12 节起还覆盖：`assetBase` 优先级与 `allowRemoteFallback` 开关、bundle/wasm 成对性与回退顺序、`float16/1` 段不被吞、`MODEL_LOAD_FAILED` 的 URL 清单、MIME 判定、部署 manifest 结构、`_headers` 规则顺序、以及 `allowRemoteFallback:false` 下四条本地路径与 `vendor/` 实际字节逐条对齐。

### 调试引擎

打开 `http://127.0.0.1:8123/selftest.html`：

- 看 `status` / 版本 / `MILK_FROG_ENGINE_CONFIG` / 模型的实际尝试源（本地在前）/ 预计下载量；
- 点「初始化引擎」看逐条加载日志和进度条；
- 选一张照片 → 打印完整 `analyze` JSON、耗时、错误码；
- 「摄像头抓 3 秒 10 帧」→ 走多帧中位数路径；
- `probe()` → 只报「有没有人、覆盖率多少」，几百毫秒返回，不触发下载。

### 换模型 / 换资源源

运行期配置（推荐，改浏览器里的值即可排查）：

```js
window.MILK_FROG_ENGINE_CONFIG = { assetBase: './vendor/', allowRemoteFallback: true };
```

源码里的兜底常量在 `js/engine.js` 第 14 节：

```js
var POSE_MODEL = 'lite';   // 'lite'（5.5 MB，快）| 'full'（9.0 MB，准）
// CDN_PRIMARY / CDN_FALLBACK：vision_bundle.mjs 与 wasm 目录（必须成对取自同一源）
// MODEL_ROOT：模型前缀（默认 https://storage.googleapis.com/mediapipe-models/，URL 里的 float16/1 段不能省）
```

---

## 11. 部署

### 11.1 最快上线：Cloudflare Pages 直传（免费版）

完整步骤见 **[`deploy/cloudflare.md`](deploy/cloudflare.md)**（含打包时 `Compress-Archive` 会把条目名写成反斜杠的坑、Direct Upload 点选路径、上线后复验、更新/回滚）。

```bat
node deploy\fetch-vendor.mjs        :: 只在 vendor\ 缺件时需要；齐了自动跳过（幂等）
node deploy\build-deploy.mjs        :: 重建 dist\，同时生成 dist\_headers
:: 把 milk-frog-quiz-cloudflare.zip（体积/条目数以 build 输出为准，根目录直接是 index.html）拖到 Pages
node deploy\check-mime.mjs https://你的项目名.pages.dev/
```

四条必须知道的事：

1. **zip 解压后的根目录必须直接是 `index.html`**，不能多一层 `dist/`；单个文件上限 **25 MiB**（本项目最大 13.99 MiB）。
2. `dist/_headers` 会被 Pages 读取：`/vendor/*` 一年 `immutable`、`/index.html` `no-cache`、`.wasm` 显式 `Content-Type: application/wasm`、全站 `nosniff`。**模型文件名不带哈希**，以后换模型要换文件名，否则老访客一年内都在用旧缓存。
3. `*.pages.dev` 在国内**可访问但偏慢**、偶发抖动；免费版只有 production 一档，要预览就新建一个项目。
4. 更新 = 重新打包再上传（生成新的 Deployment）；回滚 = 项目页 **Deployments** 里切回旧版本，秒级生效。

### 11.2 国内静态托管：COS / OSS

完整步骤见 **[`deploy/upload.md`](deploy/upload.md)**（腾讯云 COS 与阿里云 OSS 两份，含建桶、上传、静态网站默认首页、自定义域名与备案、缓存策略）。最短路径：

```bat
node deploy\build-deploy.mjs                     :: 复制到 dist\，生成 dist\deploy-manifest.json
:: 把 dist\ 整个传到 COS/OSS（.wasm 必须是 application/wasm）
node deploy\check-mime.mjs https://你的域名/      :: 逐个 HEAD 校验 Content-Type，有错退出码 1
```

三条必须知道的事：

1. **`.wasm` 必须是 `application/wasm`。** 配错不会白屏，但 MediaPipe 会退回整包缓冲下载——白下 14.6 MB，手机上就是「进度条卡死很久」。
2. **两家控制台都没有按后缀批量设 Content-Type 的入口**，只能在命令行（`coscmd --content-type` / `ossutil --meta`）按批传，或在控制台逐个文件改自定义 Headers。
3. **绑自定义域名要 ICP 备案**；没备案时用默认域名（`*.myqcloud.com` / `*.aliyuncs.com`）访问 HTML 会被强制下载，微信里打不开。

**体积提示**：本地 vendor 后首屏要下约 **20.6 MB**（wasm 14.0 MB + 姿势模型 5.5 MB，素材另算；人脸模型 3.6 MB 已移除），国内手机 4G 上很慢——建议在对象存储/CDN 侧对 `.js`/`.mjs`/`.css` 开 **gzip 或 br**（`.wasm` 通常也能压掉 30%~50%，`.task` 不必压），并把 `vendor/*` 设长缓存、`index.html` 设 `no-cache`。首屏本身不下载：引擎只在 `init()` 被调用后才拉模型。

---

## 12. 第三方组件

- **MediaPipe Tasks Vision `@mediapipe/tasks-vision@1.2.3`**（Apache-2.0）：只用 Pose Landmarker（33 点）。运行资产已 vendor 到 `vendor/tasks-vision/`（bundle + wasm）与 `vendor/models/`（`pose_landmarker_lite.task` 一个 `.task`），**本地优先加载**；只有本地缺件时才回退 jsDelivr / unpkg / `storage.googleapis.com`。Face Landmarker 与 `face_landmarker.task` 在本版已移除。
- 除此之外**无任何第三方库**：没有构建步骤、没有 npm 依赖、没有框架。`js/` 下全是普通脚本，直接用浏览器打开就能跑（前提是过了 `http://` 那一关）。`deploy/` 下的脚本也只用 Node 内置模块（`fetch-vendor.mjs` 下载时依赖 Node 18+ 的全局 `fetch`）。

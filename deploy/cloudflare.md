# Cloudflare Pages 直传部署（免费版）

**一句话**：把 `dist/` 里的**内容**打成 zip，拖进 Cloudflare Dashboard 的 **Direct Upload**，得到 `https://<项目名>.pages.dev`。不用 Git、不用命令行、不用信用卡。

> **事实基准：2026-11-28 对本机磁盘与线上的一次核对；本轮移除表情维度（删掉 `vendor/models/face_landmarker.task`，3,758,596 字节）后的数字为推算值。**
> `dist/` 实测 = **30 个文件 / 27,562,399 字节**（本轮重建）；`vendor/` = **20,936,076 字节 / 4 个文件**。
> 上传包 `milk-frog-quiz-cloudflare.zip` 的**字节数与条目数以 `node deploy\build-deploy.mjs` 重建输出为准**，本文不再写死（旧包 18,974,536 字节 / 31 条目，含已删除的人脸模型）。
> 产物有任何改动，都先跑 `node deploy\build-deploy.mjs` 重建，再按本文重打、重传。
>
> `dist/` 里的文件**不要手改**（包括 `_headers`）：它们由 `deploy/build-deploy.mjs` 生成，下次构建会整份覆盖。要改规则就改脚本。

**六步走**：构建 → 打包 → 网页拖 zip → Deploy → `check-mime` 复验 →（可选）绑自有域名。

---

## 0. 为什么是这套组合

- 本站是**纯静态**：没有构建步骤、没有 npm 依赖、没有框架（见 [README §12](../README.md)），`dist/` 本身就是可部署产物。Direct Upload 只吃「一堆文件」，正好对上。
- Cloudflare Pages 免费版：**静态请求不限量**、**500 次部署/月**、单文件上限 **25 MiB**、拖拽上传上限 **1,000 个文件**。本项目约 30 个文件、最大 14.0 MiB，都远在限内。
- 不需要 Git 仓库，也不需要命令行；代价是**项目建好之后不能改成 Git 集成**——要 Git 就新建项目重来。
- 唯一真实的成本是**体积**：点「开始」后要下约 20.6 MB（`vendor/` 占 20,936,076 字节），这既是移动网络的痛点，也是国内体验的瓶颈（见 §10）。

---

## 1. 上传前：核对产物

`dist/` 应该长这样，共 **30 个文件 / 27,562,399 字节**（本轮重建实测值，以 `build-deploy` 输出为准）：

```text
dist/
├── index.html                            23,613
├── _headers                                 586
├── deploy-manifest.json                   5,850
├── css/                                  48,107
├── js/                                  185,693
├── assets/                            6,370,638
└── vendor/                           20,936,076
    ├── tasks-vision/
    │   ├── vision_bundle.mjs            155,990
    │   ├── vision_wasm_internal.js      336,624
    │   └── vision_wasm_internal.wasm 14,665,716  ← 单文件最大
    └── models/
        └── pose_landmarker_lite.task  5,777,746
```

> 人脸模型 `vendor/models/face_landmarker.task`（3,758,596 字节）**已删除**，本版不计表情维度；`dist/` 里不应再出现它。

**上传包规格**（项目根 `milk-frog-quiz-cloudflare.zip`）：

| 项 | 期望值 |
| --- | --- |
| 字节 | **以 `build-deploy` 重建输出为准**（本轮实测 15,640,110 字节 / 30 条目；旧包含人脸模型时为 18,974,536） |
| 条目 | 30（与 `dist/` 文件数一致；重建后以输出为准） |
| 反斜杠条目 | 0 |
| 根目录 | 直接是 `index.html`（没有 `dist/` 层） |
| 最大条目 | 14,665,716 字节（`vendor/tasks-vision/vision_wasm_internal.wasm`，远低于单文件 25 MiB 上限） |

根上只有三个文件：`index.html`、`_headers`（5 条规则，MIME 与缓存的全部依据）、`deploy-manifest.json`（文件清单含 sha256，`check-mime` 用它；会随包一起上传，内容不含任何密钥）。其余全在 `css/`、`js/`、`assets/`、`vendor/` 里。

**在哪做什么**：在项目根目录（`milk-frog-quiz\`，与 `dist\` 同级）打开命令行，执行：

```bat
node deploy\build-deploy.mjs
```

输出里应当能看到（数字原样打印）：

```text
[build-deploy] 文件数：30，总字节：27562399（…）        ← 随产物变化，以实际输出为准
[build-deploy] vendor 4 项齐全，无警告
[build-deploy] _headers：5 条规则，586 字节（Cloudflare Pages / 任意静态服务器均可读取）
```

- 文件数/总字节对不上 → 先别上传，看是不是 `dist\` 里有上一轮的残留（`build-deploy` 会重建）。
- 出现 `警告 N 条` 和 `! …` 行 → `vendor/` 缺件，按提示的期望字节数跑 `node deploy\fetch-vendor.mjs` 补齐（幂等，齐了自动跳过）。

---

## 2. 打包上传包（zip）

### 2.1 先看两种会让全站 404 的打包方式

**不要用**这两个 API 生成上传包：

- `Compress-Archive`（PowerShell 内置 cmdlet）
- `[System.IO.Compression.ZipFile]::CreateFromDirectory(...)`

它们会把条目名写成 **Windows 反斜杠**：`vendor\tasks-vision\vision_wasm_internal.wasm`。

Pages 解压后会把整串当成**一个文件名里带反斜杠的普通文件**。结果：根下的 `index.html` 能打开（它的名字里没有反斜杠），但 `js\…`、`css\…`、`vendor\…` 全部 **404** ——打开首页后白屏、点「开始」无反应。这个坑在 Cloudflare 侧无法补救，只能在打包阶段避免。

### 2.2 正确做法：`ZipArchive` + 手动把 `\` 换成 `/`

**在哪做什么**：在**项目根目录**（含 `dist\` 的那一层）打开 PowerShell 5.1，整段粘贴：

```powershell
# 在项目根目录执行（与 dist\ 同级）。路径用相对名，不要传中文绝对路径。
if (Test-Path 'milk-frog-quiz-cloudflare.zip') { Remove-Item 'milk-frog-quiz-cloudflare.zip' }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# 以 dist 的“内容”为 zip 根：zip 里直接是 index.html，不能多一层 dist/
$distRoot = (Resolve-Path -LiteralPath 'dist').Path.TrimEnd('\')
$zipPath  = Join-Path (Get-Location).Path 'milk-frog-quiz-cloudflare.zip'

$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem -LiteralPath $distRoot -Recurse -File | ForEach-Object {
    # 关键一行：条目名用相对路径，且分隔符必须是 '/'
    $name  = $_.FullName.Substring($distRoot.Length + 1).Replace('\', '/')
    $entry = $zip.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
    $out   = $entry.Open()
    try {
      $src = [System.IO.File]::OpenRead($_.FullName)
      try { $src.CopyTo($out) } finally { $src.Dispose() }
    } finally {
      $out.Dispose()
    }
  }
} finally {
  $zip.Dispose()
}

'打包完成：' + (Get-Item -LiteralPath $zipPath).Length + ' 字节'
```

要点：

- **先在项目根目录里打开 PowerShell**（`cd` 或 `Set-Location` 过去都行），脚本里只用相对名 `dist`、`milk-frog-quiz-cloudflare.zip`。带中文的绝对路径当参数传，容易在 GBK/UTF-8 之间被弄坏。
- 打包结果会随 `dist/` 变化：旧的 31 文件产物打过 **18,974,536 字节**；删除人脸模型后的新产物为 **15,640,110 字节 / 30 条目**（以脚本最后打印的字节数为准）。
- 拖**文件夹**也行（在 Dashboard 里选 `dist` 这一层），但 zip 更利于离线复核——条目数和字节数可以先在本地验死。

### 2.3 打完立刻验（4 个数 + 1 个布尔）

```powershell
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipPath = Join-Path (Get-Location).Path 'milk-frog-quiz-cloudflare.zip'
$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  $entries = $zip.Entries
  '条目数            : ' + $entries.Count                                    # 期望 30（以 build 输出为准）
  '反斜杠条目        : ' + @($entries | Where-Object { $_.FullName -like '*\*' }).Count  # 期望 0
  '根上有 index.html : ' + [bool]($entries | Where-Object { $_.FullName -eq 'index.html' })  # 期望 True
  '最大条目字节      : ' + ($entries | Measure-Object Length -Maximum).Maximum  # 期望 14665716
  'zip 字节          : ' + (Get-Item -LiteralPath $zipPath).Length              # 重建后才知道，不写死
} finally {
  $zip.Dispose()
}
```

五项全对再上传（其中「条目数」与「zip 字节」以 `build-deploy` 重建后的输出为准；下文 §11 的速查串也已同步）。任何一项不对：`反斜杠条目` > 0 说明混进了 `Compress-Archive` 的产物；`根上有 index.html` 为 False 说明多套了一层（比如把 `dist` 目录本身压进去了，而不是它的内容）。

---

## 3. 上传：Direct Upload 点哪里

**在哪点什么**（新版 Dashboard 文案可能略有出入，按括号里的意思找）：

1. 浏览器打开 `https://dash.cloudflare.com/` 并登录。免费账号即可，不需要绑卡、不需要有域名。
2. 左侧栏点 **Workers & Pages**。
3. 右上角 **Create**（也可能写作 *Create application*）。
4. 在创建页面选 **Pages** 标签，然后选 **Upload assets**（**不要**选 *Connect to Git*）。
5. 填 **Project name**：小写字母/数字/连字符（以页面校验提示为准）。这个名字就是最终域名的前缀 → `https://<项目名>.pages.dev`。
6. 把 `milk-frog-quiz-cloudflare.zip` 拖进虚线框；或点 **select from computer** 选文件。**拖文件夹要选 `dist` 这一层**（拖它的父目录会多一层，`_headers` 与 `index.html` 都会落到子目录里，等于没传）。
7. 点 **Deploy**（旧文案 *Deploy site*），等十几秒到一分钟。
8. 成功后页面给出生效域名 `https://<项目名>.pages.dev`，点 **Visit site** 打开。

补充：

- Direct Upload **不需要** Git 仓库；一个 zip 就是一次完整部署。
- **不能**把 Direct Upload 项目改成 Git 集成（信息单向）。要 Git 工作流就新建一个项目。
- 每次上传 = 一个新的 Deployment（新部署），URL 不变。

---

## 4. 上线后复验（必做）

**在哪做什么**：项目根目录执行（把域名换成你自己的）：

```bat
node deploy\check-mime.mjs https://<项目名>.pages.dev/
```

它会逐个 `HEAD` 关键文件，核对 `Content-Type`：

- 默认只查 `.html` / `.css` / `.js` / `.wasm` / `.task` 这些关键后缀；加 `--all` 则按 `deploy-manifest.json` 把 29 个文件全查一遍。
- 默认允许等价别名；加 `--strict` 则只认主类型（更严）。
- **退出码 0 = 全过**；**1 = 有文件不符合预期**（含 404 / 请求失败）；**2 = 用法错误或脚本异常**（比如没给 URL）。
- 全过时最后一行是 `[check-mime] 通过 N / 失败 0`；有错会逐条打印 `FAIL`，并给出「期望 X，实际 Y」。

再手工确认两件事（浏览器 F12 → Network）：

1. 刷新页面，筛 `wasm`，`vendor/tasks-vision/vision_wasm_internal.wasm` 的响应头是 `content-type: application/wasm`，且状态 200。
2. 同一个文件的 `cache-control` 是 `public, max-age=31536000, immutable`；文档 `/` 的 `cache-control` 是 `no-cache`。

两项都对，才说明 `_headers` 真的生效了。**没跑这一步就宣称上线成功是不可接受的**——MIME 错了页面不会白屏，只会悄悄多下 14.6 MB（见 §5.3）。

---

## 5. `_headers`：为什么是这 5 条

`dist/_headers` 必须躺在**上传根**（zip 根就是 `_headers`），Pages 才会读它。本项目由 `deploy/build-deploy.mjs` 的 `HEADER_RULES` 生成，全文件 **586 字节 / LF 换行 / 5 条规则**（前 3 行是 `#` 注释、第 4 行空行，Pages 会忽略 `#` 注释）：

```text
# Cloudflare Pages custom response headers. Must sit at the upload root.
# Direct Upload honors this file. Docs: https://developers.cloudflare.com/pages/configuration/headers/
# Generated by milk-frog-quiz/deploy/build-deploy.mjs from HEADER_RULES. Do not edit dist/_headers by hand.

/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin

/
  Cache-Control: no-cache

/index.html
  Cache-Control: no-cache

/vendor/*
  Cache-Control: public, max-age=31536000, immutable

/vendor/tasks-vision/vision_wasm_internal.wasm
  Content-Type: application/wasm
```

### 5.1 五条规则各管什么

| # | 匹配路径 | 设置的头 | 作用 |
| --- | --- | --- | --- |
| 1 | `/*` | `X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin` | 全站安全头；不碰 `Content-Type`、不碰 `Cache-Control` |
| 2 | `/` | `Cache-Control: no-cache` | 首页文档每次回源校验，发新版立刻可见 |
| 3 | `/index.html` | `Cache-Control: no-cache` | 同上，给直接访问 `/index.html` 的请求兜住 |
| 4 | `/vendor/*` | `Cache-Control: public, max-age=31536000, immutable` | wasm / 模型 / 胶水 JS 一年强缓存，省掉 20.6 MB 的重复下载 |
| 5 | `/vendor/tasks-vision/vision_wasm_internal.wasm` | `Content-Type: application/wasm` | **只给这一个文件**钉死 MIME |

免费版 `_headers` 上限 **100 条规则**，这里用了 5 条。

### 5.2 一条硬约束：同一个头，只允许一条规则命中

Cloudflare Pages 对**同名响应头是「逗号合并」，不是「后者覆盖前者」**。所以同一个头绝不能出现在**两条能同时命中同一个请求**的规则里，否则会拼出这种值：

```text
Content-Type: application/wasm, application/wasm
Cache-Control: public, max-age=31536000, immutable, public, max-age=31536000, immutable
```

前者会让浏览器判为**非法 MIME**，后者是无效缓存指令。上一版的规则就是因为重复设置同一个头才被改成现在这样的——**别再加回去**。

本文件的拆分逻辑（改规则时按这个想）：

- `/*` 只放 `X-Content-Type-Options` 与 `Referrer-Policy`：这两个头没有第二个人写，永远不可能重复。
- `Cache-Control` 拆成 3 条互不同时命中的路径：`/`（只命中文档根）、`/index.html`（只命中这一条显式路径）、`/vendor/*`（只命中 `vendor/` 下的文件）。三条都命中同一个请求的情况不存在。
- `Content-Type` **只写在 wasm 那一条精确路径上**：`/vendor/*` 命中的还有 `.js`、`.mjs`、`.task`，如果给整条规则设 `Content-Type`，会把它们一起设错。

### 5.3 `.wasm` 的 `Content-Type` 不能靠默认值

Cloudflare 官方文档**没有**给出「扩展名 → Content-Type」的映射表，Pages 对 `.wasm` 的默认类型**没有承诺**。所以必须靠 `_headers` 的精确路径显式钉死 `application/wasm`。

写错的后果要说清楚：**不会白屏**。浏览器拒绝 `WebAssembly.instantiateStreaming`，MediaPipe 退化成先 `arrayBuffer()` 整包缓冲，等于把 **14,665,716 字节（14.0 MiB）的 wasm 重下一遍**——在手机上表现为「进度条长时间卡在一个数字上」。这正是 `check-mime.mjs` 存在的理由：`application/wasm` 在它里面**没有任何等价别名**，别名一律算失败。

### 5.4 要改规则，改脚本，不改产物

1. 编辑 `deploy/build-deploy.mjs` 里的 `HEADER_RULES`（每条规则只放「一个头 + 一条路径」，遵守 §5.2）。
2. `node deploy\build-deploy.mjs` 重建 `dist/_headers`。
3. `node tests\engine.test.mjs` —— 里面有断言逐行比对 `_headers` 的内容与规则顺序（全绿输出 `PASS 215`）。
4. 重打包（§2.2）→ 重新上传（§3）→ 重新复验（§4）。

---

## 6. 免费版限制对照（2026-11 官方口径）

| 限制项 | 免费版上限 | 本项目实测 | 余量 |
| --- | --- | --- | --- |
| 单文件大小 | 25 MiB | 最大 14,665,716 字节（13.99 MiB，`vision_wasm_internal.wasm`） | 约 11 MiB |
| 拖拽上传文件数 | 1,000 | 31 | 余 969 |
| 命令行（wrangler）文件数 | 20,000 | 31（走 wrangler 时用目录，不用 zip） | — |
| 静态请求数 | 不限量、免费 | — | — |
| 部署次数 | 500 次/月 | — | — |
| 部署保留 | 30 天 | 回滚窗口 = 30 天 | — |
| 每项目自定义域名 | 100 个 | 0（可后绑） | 100 |
| `_headers` 规则数 | 100 条 | 5 条 | 95 |

---

## 7. 更新与回滚

**更新（发新版）**

1. 改源码 → `node deploy\build-deploy.mjs` 重建 `dist/`。
2. 按 §2.2 重打 zip（**别复用旧 zip**：`dist/` 变了，包里必须跟着变）。
3. 进项目 → **Deployments** → 右上 **Create new deployment**（或 **Upload assets**）→ 拖新 zip → **Deploy**。
4. 再跑一遍 §4 的 `check-mime`。

**回滚**

项目 → **Deployments** → 找到要回到的那次 → 该行右侧 **⋯** → **Rollback to this deployment**。秒级生效，URL 不变。超过 **30 天**的部署已被清理，回不去，只能重传旧产物。

**缓存注意**：`index.html` 是 `no-cache`，新 HTML 立刻可见；但 `vendor/*` 是 **一年 `immutable`**，而这几个文件名**不带内容哈希**。所以换模型/换 wasm 时**必须换文件名（或换目录）**，否则老访客一年内都会拿旧缓存，症状是「我明明更新了，别人还是旧模型」。

---

## 8. 路由与 404：别画蛇添足

- 本站是 **hash 路由**（`#/xxx`），服务端看到的路径永远是 `/`。**不需要 `_redirects`，也不需要任何 SPA 回退规则**。
- **不要在 `dist/` 根放 `404.html`**：Pages 会把它当成自定义 404 页接管未命中路径，同时**关掉 SPA 回退**。对 hash 路由的项目这是纯损失（本来没有路径需要回退），只会多出一种「某些路径突然 404」的差异。
- 结论：`dist/` 根只保留 `index.html`、`_headers`、`deploy-manifest.json` 三个文件，其余都在子目录里。

---

## 9. 命令行部署（可选，免交互）

不想点网页，或者要写进 CI，用 wrangler：

```powershell
$env:CLOUDFLARE_API_TOKEN  = '<你的 API Token>'
$env:CLOUDFLARE_ACCOUNT_ID = '<你的 Account ID>'

npx --yes wrangler pages deploy dist --project-name=<项目名>
```

要点：

- **wrangler 不吃 zip，只吃目录**。所以这条路径直接指 `dist`（`dist` 里已经是最终产物），不用先打包。
- `--project-name` 必须与 Dashboard 里的项目名一致；项目还不存在时，wrangler 会要求先创建/确认创建。
- Token 在 **My Profile → API Tokens → Create Token** 生成。权限不够时 wrangler 会直接报 403，按报错提示补 Cloudflare Pages 的编辑权限即可。
- Account ID 在 Dashboard 右侧栏或 **Workers & Pages** 概览页可以复制。
- 免交互的关键就是这两个环境变量都在：缺 `CLOUDFLARE_ACCOUNT_ID` 时它会转去交互式提问。

---

## 10. 国内访问实测（2026-11-28，单机抽样）

**实测（这台机器，国内网络，真实 `pages.dev` 站点）**：

| 站点 | 首字节（TTFB） |
| --- | --- |
| 真实 `pages.dev` 站点 A | 6.9 秒 |
| 真实 `pages.dev` 站点 B | 14.4 秒 |
| 真实 `pages.dev` 站点 C | 直接 `fetch failed`（连不上） |

结论按事实写，不美化：

- 默认 `*.pages.dev` 域名在国内**能访问但偏慢，而且抖动明显**——同一轮测试里从 6.9 秒到直接失败都有。
- 本站点「开始」后要下约 **20.6 MB**（wasm 14.0 MiB + 姿势模型 5.5 MiB，素材另算；人脸模型已移除）。挂在 6.9 秒首字节的链路上，首次体验就是很差；这是域名与链路问题，**打包方式和 `_headers` 都救不了**。
  （补充：首屏本身不下载这 20.6 MB，引擎只在 `init()` 被调用后才拉模型；`css/` 48 KB + `js/` 186 KB 才是首屏成本。）
- 绑**自有域名**是可尝试的改善手段（社区口径，**未证实**）——要自己挂域名实测 TTFB 再决定，别当成保证。绑域名还要额外配 DNS 与证书。
- 上面是**单机、单次抽样**，不能代表普遍水平；换网络、换时段结果可能完全不同。要判断「现在到底多快」，就用同一台机器重新测一遍，而不是引用这里的历史数字。
- 若国内访问是硬指标，另一条路是 `deploy/upload.md` 里的 COS / OSS（代价：自定义域名要 ICP 备案）。

---

## 11. 故障对照表

| 症状 | 最可能原因 | 怎么处理 |
| --- | --- | --- |
| 首页能开，但 JS/CSS/模型全 404（白屏、点「开始」没反应） | zip 条目名是反斜杠（`Compress-Archive` / `CreateFromDirectory`），或多套了一层 `dist/` | 用 §2.2 重打，§2.3 验 `反斜杠条目 = 0`、`根上有 index.html = True` |
| `check-mime` 报 wasm 的 `Content-Type` 是 `application/octet-stream` 或 `text/plain` | `_headers` 没生效：不在上传根 / 第 5 条规则丢了 / zip 里没带 `_headers` | 解压 zip 确认根上有 `_headers`；确认第 5 条规则存在；重新 Deploy |
| `check-mime` 报 `application/wasm, application/wasm` | 同一个头被两条规则同时命中（逗号合并，§5.2） | 只保留一条 owner：`Content-Type` 只写在 wasm 精确路径上 |
| 首载极慢，进度条卡在 wasm | MIME 不对导致整包重下 14.6 MB；或链路本身慢（§10） | 先跑 `check-mime`；MIME 正确后仍慢，就是域名/链路问题 |
| 自己更新了，别人还是旧模型 | `vendor/*` 一年 `immutable` + 文件名不带哈希 | 换文件名或目录，并同步改引用路径 |
| 想在 Deployments 里回滚，找不到旧部署 | 免费版只保留 30 天 | 30 天内可回滚；超期只能重传旧产物 |
| `wrangler pages deploy xxx.zip` 报错 | wrangler 只吃目录 | 去掉 zip，直接 `wrangler pages deploy dist --project-name=<项目名>` |
| 某些路径莫名其妙 404 / 回退不对 | `dist/` 根放了 `404.html`，或加了不需要的 `_redirects` | 删掉这两个文件，hash 路由不需要它们（§8） |
| `_headers` 改了但线上没变 | 只改了 `dist/_headers`、没重新部署；或下次构建把它覆盖回去了 | 改 `HEADER_RULES` → 重建 → 重打包 → 重部署（§5.4） |

---

## 12. 一次上线的完整清单

1. `node deploy\build-deploy.mjs` → 输出 `文件数：30，总字节：27562399`（以实际输出为准）、`5 条规则，586 字节`、`vendor 4 项齐全`、无警告。
2. 打包（§2.2）→ 验 5 项（§2.3）：`30 / 0 / True / 14665716 / <重建后的 zip 字节>`（条目数与 zip 字节以 `build-deploy` 输出为准）。
3. Dashboard：**Workers & Pages → Create → Pages → Upload assets** → 填项目名 → 拖 zip → **Deploy**。
4. `node deploy\check-mime.mjs https://<项目名>.pages.dev/` → 退出码 **0**。
5. F12 抽查：wasm 的 `content-type: application/wasm` + `cache-control` 长缓存；`/` 的 `cache-control: no-cache`。
6. 记下部署时间——从现在起 **30 天**内可以回滚。

---

相关文档：[`deploy/upload.md`](upload.md)（COS / OSS 国内托管）、[`README.md §11`](../README.md)（部署总览）、[`deploy/build-deploy.mjs`](build-deploy.mjs)（产物与 `HEADER_RULES` 的唯一来源）。

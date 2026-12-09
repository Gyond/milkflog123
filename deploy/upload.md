# 部署上传指南（腾讯云 COS / 阿里云 OSS）

目标：把这个纯静态站点连同样例模型一起放到国内对象存储上，微信里点开就能用——**不依赖 storage.googleapis.com，也不依赖公共 CDN**。

```
node deploy/build-deploy.mjs          # 产物在 dist/
node deploy/check-mime.mjs https://你的域名/   # 上线后自检 Content-Type
```

预期体积：`dist/` 约 **28 MB**（`vendor/tasks-vision/vision_wasm_internal.wasm` 14.0 MB + 两个 `.task` 模型 9.1 MB + 页面素材 6.1 MB）。国内手机 4G 首次加载会明显等待，见文末「体积与压缩」。

---

## 0. 先说三条最容易踩的坑

1. **`.wasm` 必须是 `application/wasm`。**
   浏览器只有在 `Content-Type: application/wasm` 时才会用 `WebAssembly.instantiateStreaming` 流式编译；否则 MediaPipe 的胶水 JS 会 catch 住、退回先 `arrayBuffer()` 整包下载再编译。**它不会白屏，但会额外多下一次 14.6 MB**，手机上就是「进度条卡住很久」。
   `.task` 模型文件建议 `application/octet-stream`（`binary/octet-stream` 也能过），不要设成 `text/plain`。

2. **两家控制台都没有「按后缀批量设置 Content-Type」的入口。**
   上传时能按扩展名批量指定的只有命令行工具（`coscmd` / `ossutil` 的 `--content-type`），**网页控制台只能**：上传时逐个文件在「设置 HTTP 头 / 自定义 Headers」里填，或上传完再逐个文件改元信息。文件不多（关键就 5 类扩展名），逐个改是可行的，但**别指望一键全局规则**。

3. **绑定自定义域名需要 ICP 备案，没备案就用默认域名。**
   国内对象存储的默认域名（`*.cos.ap-xxx.myqcloud.com` / `*.oss-cn-xxx.aliyuncs.com`）访问 **HTML 会被强制下载**（响应头带 `Content-Disposition: attachment`），页面打不开。所以：
   - 只是自己/同事测试：用默认域名也能验证 `vendor/` 的 MIME，但 HTML 会被下载下来；
   - 要发微信群：**必须绑已备案的自定义域名 + HTTPS 证书**，并在静态网站配置里指定默认首页。

---

## 1. 腾讯云 COS

### 1.1 建桶

1. 控制台 → 对象存储 → 存储桶列表 → **创建存储桶**。
2. 地域选离用户近的（如 `ap-shanghai`）；访问权限选 **公有读私有写**（静态站点要匿名可读）。
3. 记下桶名与地域，得到访问域名：`https://<桶名>.cos.<地域>.myqcloud.com`。

### 1.2 上传

**方式 A：控制台（文件少时）**

1. 进入桶 → **文件列表** → 上传文件 / 上传文件夹，把 `dist/` 里的内容**按目录结构**传上去（`index.html` 要在根，`js/`、`css/`、`assets/`、`vendor/` 保持层级）。
2. 上传时展开「设置 HTTP 头」→ 自定义 Headers，按后缀填 `Content-Type`：

   | 扩展名 | Content-Type |
   | --- | --- |
   | `.wasm` | `application/wasm` |
   | `.js` / `.mjs` | `text/javascript` |
   | `.css` | `text/css` |
   | `.task` | `application/octet-stream` |
   | `.html` | `text/html; charset=utf-8` |
   | `.json` | `application/json` |
   | `.gif` | `image/gif` |
   | `.png` | `image/png` |
   | `.svg` | `image/svg+xml` |

   已经传上去的文件：文件列表 → 右侧「更多」→ **修改 HTTP 头**（或「详情」里的自定义 Headers）逐个补。

**方式 B：命令行（推荐，能批量按扩展名设 Content-Type）**

```bash
pip install coscmd            # 或下载官方二进制，不需要 npm
coscmd config -a <SecretId> -b <桶名-APPID> -r <地域> -s <SecretKey>

# 先传小文件（页面/样式/脚本/素材），指定 Content-Type
coscmd upload -r dist/ / \
  --ignore "*.wasm,*.task" \
  --content-type "text/html; charset=utf-8"   # 注意：coscmd 的 --content-type 是整批统一值，按目录分批传更稳

# 更稳的做法：分目录、分类型传
coscmd upload dist/index.html /            # 控制台或 headers 里补 text/html
coscmd upload -r dist/js/ /js/
coscmd upload -r dist/css/ /css/
coscmd upload -r dist/assets/ /assets/
coscmd upload -r dist/vendor/ /vendor/
# 传完对 .wasm 单独确认（见下方校验）
```

> 不同版本 `coscmd` 的参数名略有差异（`--content-type` / `-H "Content-Type: ..."`）。若命令行不好使，就回到控制台逐个改——关键是 **`.wasm` 与 `.task` 这两个后缀一定要对上**。

### 1.3 静态网站 + 默认首页

1. 桶 → **基础配置** → **静态网站** → 开启。
2. **索引文档**填 `index.html`，**错误文档**也填 `index.html`（前端路由/404 都回首页）。
3. 保存后拿到静态网站访问节点：`https://<桶名>.cos-website.<地域>.myqcloud.com`。

### 1.4 自定义域名（发微信群必须做）

1. **域名管理** → 添加自定义域名 → 上传/选择已签发的 HTTPS 证书（COS 支持托管证书）。
2. 到域名 DNS 加 CNAME 指向 COS 提供的目标域名。
3. **域名必须已完成 ICP 备案**（大陆地域）。未备案时 COS 会拒绝该域名访问；此时用默认域名访问 HTML 会被强制下载，无法作为网页打开。

### 1.5 缓存

桶 → **基础配置** → **缓存配置**（或对单文件设 `Cache-Control` 元信息）：

| 路径 | Cache-Control |
| --- | --- |
| `index.html` | `no-cache, must-revalidate` |
| `deploy-manifest.json` | `no-cache` |
| `js/*`、`css/*` | `public, max-age=300`（改了要能尽快生效） |
| `vendor/*`、`assets/*` | `public, max-age=31536000, immutable` |

`vendor/*` 里的 wasm 与模型带版本号语义、内容不会变，可以放心长缓存；`index.html` 必须 `no-cache`，否则用户永远看到旧版本。

---

## 2. 阿里云 OSS

### 2.1 建桶

1. 控制台 → 对象存储 OSS → Bucket 列表 → **创建 Bucket**。
2. 地域就近；读写权限选 **公共读**。
3. 访问域名：`https://<bucket>.oss-cn-<地域>.aliyuncs.com`。

### 2.2 上传

**方式 A：控制台**

1. Bucket → **文件管理** → 上传文件/文件夹，保持 `dist/` 的目录层级（`index.html` 在根）。
2. 上传面板里展开「**更多设置 → 设置 HTTP 头 → Content-Type**」；控制台同样**没有按后缀批量设置**的入口，只能：
   - 上传时按批（先传 `.wasm`，统一选 `application/wasm`；再传 `.task`，选 `application/octet-stream`；再传 `.js`…），或
   - 上传后在文件列表里对单个文件「**设置元信息 / HTTP 头**」逐个改。

   对照表同 COS 一节。

**方式 B：命令行（`ossutil`，可按扩展名批量）**

```bash
ossutil config      # 填 endpoint / AccessKeyId / AccessKeySecret

# 按类型分批上传，每批统一 Content-Type
ossutil cp -r dist/js/        oss://<bucket>/js/        --meta "Content-Type:text/javascript"
ossutil cp -r dist/css/       oss://<bucket>/css/       --meta "Content-Type:text/css"
ossutil cp -r dist/assets/    oss://<bucket>/assets/    --meta "Content-Type:image/png"
ossutil cp -r dist/vendor/    oss://<bucket>/vendor/    --meta "Content-Type:application/octet-stream"

# 单独修正关键两个后缀（--meta 会整批统一，所以分开放最稳）
ossutil cp -r dist/vendor/tasks-vision/ oss://<bucket>/vendor/tasks-vision/ --include "*.wasm" --meta "Content-Type:application/wasm"
ossutil cp -r dist/vendor/tasks-vision/ oss://<bucket>/vendor/tasks-vision/ --include "*.js"   --meta "Content-Type:text/javascript"
ossutil cp -r dist/vendor/models/       oss://<bucket>/vendor/models/       --include "*.task" --meta "Content-Type:application/octet-stream"
ossutil cp dist/index.html    oss://<bucket>/index.html --meta "Content-Type:text/html; charset=utf-8"
```

（`ossutil` 1.x/2.x 的 `--meta`、`--include` 语义一致；2.x 命令名叫 `ossutil` 但参数风格更接近 `ossutil api`。）

### 2.3 静态页面 + 默认首页

1. Bucket → **数据管理 → 静态页面** → 开启。
2. **默认首页**填 `index.html`，**默认 404 页**填 `index.html`，子目录首页可选 `index.html`。
3. 得到静态页面访问地址：`https://<bucket>.oss-cn-<地域>.aliyuncs.com/`（或绑定域名后用自己的域名）。

### 2.4 自定义域名（发微信群必须做）

1. Bucket → **传输管理 → 域名管理** → **绑定自定义域名**。
2. 若走 HTTPS：开启 **HTTPS 证书**并上传证书（或用 CDN 加速域名带证书）。
3. DNS 加 CNAME 到 OSS 给的目标域名。
4. **域名需完成 ICP 备案**（大陆地域）。未备案的域名 OSS 不让你绑定；直接用默认域名打开 HTML 会被强制下载（`Content-Disposition: attachment`）。

### 2.5 缓存

Bucket → **数据管理 → 缓存配置**（或文件元信息里设 `Cache-Control`）：

| 路径 | Cache-Control |
| --- | --- |
| `index.html` | `no-cache` |
| `js/*`、`css/*` | `public, max-age=300` |
| `vendor/*`、`assets/*` | `public, max-age=31536000, immutable` |

---

## 3. 上线后自检（必做）

```bash
node deploy/check-mime.mjs https://你的域名/
```

它会去拉 `deploy-manifest.json`，对 `.wasm` / `.task` / `.js` / `.css` / `.html` 逐个发 HEAD 请求核对 `Content-Type`，打印 PASS/FAIL 清单；有失败就退出码 1。修复后再跑一遍。

只看某一个文件时：

```bash
node deploy/check-mime.mjs https://你的域名/ --exts=.wasm
```

## 4. 体积与压缩

- `vendor/` 本地化后，首屏要下 **约 20.6 MB**（wasm 14.7 MB + pose 5.8 MB，素材另算；人脸模型已移除）；**建议在对象存储/CDN 侧开启 gzip 或 br**（`.wasm` 压缩率通常 30%~50%，`.mjs`/`.js`/`.css` 更高）。COS 的 CDN 加速域名与 OSS 的 CDN 都支持「智能压缩」/br。
- 已经在 `index.html` 里用 `defer` 加载脚本，但**引擎的 20.6 MB 是 `init()` 触发后才下载**；如果页面加载就调 `init()`，等于首屏即下载 20.6 MB。手机上建议等用户点「开始」再 `init({ onProgress })`。
- `.task` 模型不要开 gzip（已经是二进制、压缩收益小且会多一次解压等待），只对文本类开压缩。

## 5. 微信里打开

- 微信内置浏览器（X5/WKWebView）支持 `WebAssembly`，但**只允许 https + 已备案域名**；`file://` 打开会命中引擎的 `FILE_PROTOCOL` 提示，属预期。
- 分享链接用绑定后的自定义域名，别用默认域名（会被下载）。
- 首次打开慢是正常的（20.6 MB）；进度条来自 `init({ onProgress })` 的 `{ phase, loaded, total, progress, message }` 回调。

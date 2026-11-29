# SAM 2 与可灵 4.0 Flash 图片转台 · 独立 API 技术方案

| 项目 | 内容 |
| --- | --- |
| 适用仓库 | `bria-video-cutout`（`@bria-cutout/api`，Fastify 5.6 / TypeScript / Node ≥ 22.12） |
| 核对代码基线 | HEAD `ab3cc53`（含 Bria 视频/图片白底、主体构图、可灵 3.0 轻转及 429 显式恢复） |
| 整理日期 | 2026-11-28 |
| 配套需求文档 | `043_2dplayer/docs/SAM2与可灵Flash图片转台技术方案.md` · `043_2dplayer/docs/图片抠图与360度转台视频设计.md` |
| 实施状态 | **仅技术设计**（本轮未修改任何业务代码、未部署、未执行真实上游付费调用） |

> **事实分层约定（遵循仓库 `AGENTS.md`）**：
> - **[官方约束]**：来自 fal.ai / 可灵开放平台官方文档的接口路径、字段或公开计费口径，附直达链接。
> - **[产品需求]**：来自产品/客户端联调方案的交互与交付目标。
> - **[工程决策]**：本项目在 `bria-video-cutout` 内的路由设计、数据结构、阈值起点、并发/防重与验收策略。
> - **[待实测验证]**：需在真实测试账号与样片联调阶段核实的上游字段、权限、实扣价格与阈值校准项。

---

## 1. 目标与边界

### 1.1 业务目标 [产品需求]

在独立业务 API 中新增「多角度商品图 → SAM 2 选区与补图候选筛选 → 二维白底与接触阴影合成 → 可灵 4.0 Flash 360° 转台视频导出」完整链路：

- 交付规格：**9:16 竖屏、720×1280、6 秒、SDR、无音轨、H.264（yuv420p）MP4**。
- 顺利路径（正面 + 两侧 + 背面共 4 张清晰图）：首图点选或框选 1 次分割 → 3 张补图并行自动分割与几何筛选 → 整组白底预览（正常补图确认点击数为 0）→ 用户确认后提交 1 次 Flash 生成。
- 单图模式允许创建并保存草稿，但不直接提交转台视频生成（提示补图）。
- 首版**仅依赖 fal SAM 2 与可灵 4.0 Flash**，候选筛选和二维白底阴影合成均在服务端确定性实现，不引入三维建模或额外多模态判别模型。

### 1.2 与现有能力的兼容红线 [工程决策]

- 现有 `/api/videos`、`/api/jobs`、`/api/exports`、`/api/images`（Bria/Tripo 单图处理）及 `/api/image-videos`（单图 Bria → 可灵 3.0 1080p 轻转）**保持原有路由、持久化格式和行为不变**。
- 转台流程使用独立的草稿与任务路由（`/api/turntable-drafts`、`/api/turntable-jobs`）及独立存储目录，避免同一主图搭配不同侧图或选区时误命中旧单图成片。
- 转台能力默认按环境变量配置独立开关：未配置 `FAL_API_KEY` 或未开启 Flash 时，`/api/health` 如实上报能力为 `false`，**不得阻断原有视频抠图与单图轻转服务启动**。
- 供应商密钥（`FAL_API_KEY`、`KLING_API_KEY`）、上游签名 URL、内部磁盘路径与原始上游异常正文**绝不返回客户端或写入普通日志**。

---

## 2. 现有代码复用与模块拆分

### 2.1 现有模块复用与增量改动

| 现有文件 | 复用内容 | 需新增/调整内容 |
| --- | --- | --- |
| `apps/api/src/app.ts` | Fastify 实例、64 KiB JSON 限额、`onRequest` 认证/Origin/`X-Cutout-Client` 守卫、错误处理、二进制上传解析 | 1) CORS 允许 `PATCH` 与 `X-HTTP-Method-Override`；<br>2) `onRequest` 对 `PATCH` 施加与 `POST` 相同的客户端标识与浏览器来源校验，并提取认证主体 `principal` 挂到请求上下文；<br>3) `GET /api/health` 新增 `turntable` 能力对象；<br>4) 注册转台草稿、转台任务及（如启用）受限短期素材路由 |
| `apps/api/src/deployment.ts` | `verifyBasicAuth`、`verifyProxyToken`、`deploymentSettings` | 扩展认证辅助函数返回当前认证主体标识（如 `basic:admin` / `proxy:default` / `local:default`），用于后续文件与记录归属隔离；支持多账号或未来主体扩展而不破坏现有单密码配置 |
| `apps/api/src/store.ts` | 原子写盘（`.tmp` + Windows `EPERM/EBUSY` 重试 `rename`）、UUID 校验 | `StoreKind` 新增 `"turntable-drafts" \| "turntable-jobs" \| "turntable-ops"`；新增按 `kind` 扫描目录列表支持 |
| `apps/api/src/images.ts` | `POST /api/images` 流式上传（≤20 MiB）、静态 PNG/JPG 动图拦截、`normalizeImage()`（FFmpeg 自动应用 EXIF 旋转并输出正向 `source.png` + `meta{width,height,alpha}`） | 1) `ImageRecord` 增加可选 `owner?: string`，新上传记录写入当前认证主体，查询/引用校验归属（历史无 `owner` 记录按单人兼容）；<br>2) 补充单测核验 FFmpeg 对 EXIF 8 种方向（含镜像）的正向烘焙一致性 |
| `apps/api/src/kling.ts` | 中国区/海外区基址、Bearer 鉴权、`GET /tasks?task_ids=...` / `external_task_ids=...`、`KlingHttpError`、`downloadFile()` | 扩展 `KlingClient` 与 `KlingGateway` 增加 `submitOmniFlash()`（调用 `POST /omni-video/kling-4.0-flash`）并在 `query()` 返回可选 `usage`（如 `output_duration` / 计费信息）供计量记录 |
| `apps/api/src/bria/client.ts` | `downloadFile()`（`trustedMediaUrl` SSRF 防护、120s 空闲超时、最多 3 次 GET 重连、10 分钟总预算、大小上限） | 直接复用为 fal 蒙版与可灵 Flash 成片下载器；按需将通用下载器抽离或直接从现有模块导出复用 |
| `apps/api/src/media.ts` / `image-framing.ts` | `command('ffmpeg' \| 'ffprobe', ...)`、安全 `-protocol_whitelist file,pipe`、raw 灰度缓冲区像素扫描模式 | 复用 `command()`；抽出公用 HTTP Range 206/416 响应辅助函数，避免在 `app.ts` / `image-videos.ts` / `turntable-jobs.ts` 重复编写 Range 逻辑 |
| `apps/api/src/pipeline.ts` / `server.ts` | `Pipeline` 统一持有各子引擎并在启动时 `initialize()` 恢复未终态任务 | 挂载 `turntableDrafts` 与 `turntableJobs`，启动时恢复未完成的分割操作查询与转台视频任务推进，`idle()` 等待两者排空 |

### 2.2 建议新增模块

| 新增文件 | 职责说明 |
| --- | --- |
| `apps/api/src/fal.ts` | fal.ai 队列客户端（`FalGateway` 接口 + `FalClient` 实现 + `falSettings(env)`）：支持 `fal-ai/sam2/image`（点/框/混合）、`fal-ai/sam2/auto-segment`（自动候选）、队列状态轮询、结果拉取及实扣计量采集 |
| `apps/api/src/turntable-assets.ts` | 供应商素材供给适配层：支持 Data URI / fal Storage 上传 / 服务端短期 HMAC 签名公开素材端点（`GET /api/public-assets/:token`）三种策略切换，隔离认证主体且禁止客户端直接获取 |
| `apps/api/src/turntable-filter.ts` | 纯函数候选蒙版几何筛选引擎（无 IO，可独立高频单测）：二值化、IoU 去重、细长延伸（如杯把）保留、满幅背景与跨物体大蒙版排查、局部嵌套归组、默认选区与异常原因决策 |
| `apps/api/src/turntable-compose.ts` | 多视图白底构图与接触阴影合成引擎：公共画幅/中轴/统一地面线求解（保留正侧面自然宽窄差）、底部连续支撑边与多脚分区着地检测、接触软影绘制与白底 PNG 合成 |
| `apps/api/src/turntable-drafts.ts` | 草稿管理与视图分割状态机（`TurntableDraftPipeline`）及 Fastify 路由：乐观锁 `revision`、`viewRevision` 防乱序覆盖、账号+`operationId` 幂等、可配置并发度的并行分割池、蒙版与预览图二进制流输出 |
| `apps/api/src/turntable-jobs.ts` | 转台视频生成任务状态机（`TurntableJobPipeline`）及 Fastify 路由：草稿冻结快照、异常视图阻断、付费前持久化 `external_task_id`、超时/响应丢失查回、只映射视频轨去音轨 + 按需转码 H.264 + FFprobe 严格验收、Range 下载 |
| `apps/api/src/turntable-metrics.ts` | 成本与质量计量落盘器：按端点、`operationId`、供应商请求 ID 追加 JSONL（`data/turntable-metrics/YYYY-MM.jsonl`），统计请求次数、耗时、计费量、实扣金额及可灵积分消耗 |

---

## 3. 安全、认证主体隔离与客户端兼容设计

### 3.1 认证主体隔离 [产品需求 + 工程决策]

- 每次认证通过的请求在 `onRequest` 中解析 `request.principal`：
  - `access.mode === "basic"`：从 `Authorization: Basic ...` 提取用户名，生成 `basic:<username>`（当前单人配置为 `basic:admin`，若后续扩展多用户凭据表则自然隔离）。
  - `access.mode === "proxy"`：记为 `proxy:default`（或可信代理头注入的主体 ID）。
  - 本地开发无 `access`：记为 `local:default`。
- 所有转台草稿、转台任务、分割幂等记录、新上传图片记录均写入 `owner: request.principal`。
- 读取、修改、触发分割、拉取蒙版/预览、创建任务、下载视频前**强制校验归属**：若 `record.owner && record.owner !== request.principal`，统一返回 `404 NOT_FOUND`（不泄露其他主体资源是否存在）。
- 临时工作文件统一存放在各记录隔离目录（`data/turntable-drafts/<draftId>/...`、`data/turntable-jobs/<jobId>/...`），权限 `0o600`，任务失败/结束后清理中间 `.part` / `.raw` 临时文件。

### 3.2 Android 低版本 `PATCH` 兼容与 64 KiB 响应约束 [工程决策]

1. **HTTP `PATCH` 兼容**：Android 播放器（`minSdk 21`）使用原生 `HttpURLConnection`，在部分 API 21–28 设备上调用 `setRequestMethod("PATCH")` 会抛 `ProtocolException`。
   - API 端同时提供标准 `PATCH /api/turntable-drafts/:id`，并允许客户端发送 `POST /api/turntable-drafts/:id` 携带请求头 `X-HTTP-Method-Override: PATCH`（需在 `onRequest` 同样校验 `X-Cutout-Client: 1` 与来源），两者共享同一校验与处理函数。
   - CORS 配置：`methods: ["GET", "POST", "PATCH", "OPTIONS"]`，`allowedHeaders` 追加 `"X-HTTP-Method-Override"`。
2. **轻量 JSON 原则**：Fastify `bodyLimit` 维持 `64 KiB`，Android 客户端 `CutoutWebApi.read()` 响应上限也为 `64 KiB`。因此：
   - 所有草稿、候选、任务 JSON **禁止内嵌 base64 图片或蒙版字节**；
   - 候选蒙版与白底预览图一律返回相对路径（如 `/api/turntable-drafts/:id/views/:viewId/candidates/:candidateId/mask`），由客户端按需认证拉取并本地缓存。

---

## 4. API 契约详细设计

所有业务接口均要求既有认证（Basic / Proxy）与 `Cache-Control: no-store`；所有写操作（`POST` / `PATCH`）必须携带 `X-Cutout-Client: 1`。所有路径参数 ID 均须通过 `validId()`（UUID v4/v5 规则）校验。

### 4.1 路由总览

| 方法与路径 | 用途 | 状态码 |
| --- | --- | --- |
| `GET /api/health` | 健康检查与转台能力/协议版本探测 | 200 |
| `POST /api/images` | 复用现有二进制静态图上传；返回 `id` 与正向归一化尺寸 `meta` | 201 |
| `POST /api/turntable-drafts` | 创建转台草稿（按序视图、主图、起始视角） | 201 |
| `GET /api/turntable-drafts` | 列出当前主体最近草稿（默认最多 20 条，便于断线重开恢复） | 200 |
| `GET /api/turntable-drafts/:id` | 查询草稿全量视图状态、选区、候选摘要、预览路径及异常原因 | 200 |
| `PATCH /api/turntable-drafts/:id` | 更新视图排序、角色、主图、起始视角、选中 `candidateId`、增删/替换视图（带乐观锁 `expectedRevision`；兼容 `POST` + `X-HTTP-Method-Override: PATCH`） | 200 / 409 |
| `POST /api/turntable-drafts/:id/views/:viewId/segment` | 触发单视图 SAM 2 分割（`point` / `box` / `auto`），支持账号+`operationId` 幂等与异步执行 | 202 / 200 |
| `GET /api/turntable-drafts/:id/views/:viewId/candidates/:candidateId/mask` | 获取缓存候选的二值 PNG 蒙版（供客户端本地高亮叠加切换） | 200 |
| `GET /api/turntable-drafts/:id/views/:viewId/preview` | 获取该视图按当前草稿公共构图生成的白底+接触阴影 PNG 预览图（`?size=thumb\|full`） | 200 / 409 |
| `POST /api/turntable-jobs` | 按 `draftId + revision + operationId` 冻结快照并创建转台视频任务 | 202 / 200 / 409 / 422 |
| `GET /api/turntable-jobs` | 列出当前主体最近转台视频任务（最多 20 条） | 200 |
| `GET /api/turntable-jobs/:id` | 查询转台视频进度、可恢复标记、脱敏错误与成片元数据 | 200 |
| `POST /api/turntable-jobs/:id/resume` | 显式恢复服务端标记 `canResume=true` 的原转台任务 | 202 / 409 |
| `GET /api/turntable-jobs/:id/file` | 认证下载成片 MP4，支持 HTTP Range（206/416）与 `?download=1` | 200 / 206 / 409 / 416 |

---

### 4.2 关键接口请求与响应 Schema [工程决策]

#### 1) `GET /api/health`

保留全部已有顶层字段，新增 `turntable` 对象：

```json
{
  "ok": true,
  "service": "bria-cutout-api",
  "phase": "pipeline",
  "tokenConfigured": true,
  "processingReady": true,
  "imageWhiteEnabled": true,
  "imageWhiteProviders": { "bria": true, "tripo": false },
  "klingVideoEnabled": true,
  "turntable": {
    "protocolVersion": 1,
    "enabled": true,
    "capabilities": {
      "sam2PointBox": true,
      "sam2AutoSegment": true,
      "klingFlash720p": true
    },
    "limits": {
      "maxViews": 8,
      "minViewsForGeneration": 2,
      "recommendedViews": 4,
      "maxPointsPerRequest": 64
    }
  }
}
```

- `turntable.enabled` 仅当 `sam2PointBox && sam2AutoSegment && klingFlash720p` 全部配置就绪时为 `true`（仅代表服务端配置开关，不承诺上游余额或外网连通）。

#### 2) `POST /api/turntable-drafts`

请求体：

```json
{
  "name": "陶瓷马克杯",
  "views": [
    { "imageId": "<uuid-1>", "role": "front" },
    { "imageId": "<uuid-2>", "role": "side1" },
    { "imageId": "<uuid-3>", "role": "back" },
    { "imageId": "<uuid-4>", "role": "side2" }
  ],
  "primaryViewIndex": 0,
  "startViewIndex": 0
}
```

- `views` 至少 1 张、最多 8 张；校验每个 `imageId` 存在、归属当前主体、尺寸满足静态图与可灵要求（宽高 ≥ 300px、单边 ≤ 8192px、总像素 ≤ 2400 万、宽高比 `0.4–2.5`）。
- `role` 可选枚举：`"front" | "side1" | "back" | "side2" | "extra"`，未传按索引自动分配默认角色（0→`front`，1→`side1`，2→`back`，3→`side2`，其余→`extra`）。
- 响应 `201`：返回标准 `TurntableDraftView`（含 `draftId`、`revision: 1`、自动生成的每个视图 `viewId`、`viewRevision: 1` 及 `meta`）。

#### 3) `PATCH /api/turntable-drafts/:id`（兼容 `POST` + `X-HTTP-Method-Override: PATCH`）

请求体（均可选，按需组合，但必须带 `expectedRevision`）：

```json
{
  "expectedRevision": 2,
  "name": "陶瓷马克杯-修改",
  "primaryViewId": "<view-uuid>",
  "startViewId": "<view-uuid>",
  "order": ["<view-1>", "<view-2>", "<view-3>", "<view-4>"],
  "addViews": [{ "imageId": "<uuid-5>", "role": "extra", "insertAfterViewId": "<view-2>" }],
  "removeViewIds": ["<view-4>"],
  "replaceViews": [{ "viewId": "<view-2>", "imageId": "<uuid-6>" }],
  "viewRoles": [{ "viewId": "<view-1>", "role": "front" }],
  "selectCandidates": [{ "viewId": "<view-2>", "candidateId": "<cand-id>" }]
}
```

- **版本与并发规则**：
  - 若 `expectedRevision !== draft.revision`，返回 `409`：
    ```json
    {
      "code": "REVISION_CONFLICT",
      "message": "草稿已被其他更新修改，请加载最新版本后重试。",
      "latestDraft": { "...": "..." }
    }
    ```
  - 每次变更使草稿 `revision += 1`；若变更涉及某视图的 `replaceViews` 或 `selectCandidates`，同时递增该视图的 `viewRevision += 1`（`replaceViews` 清空旧候选与选区，`selectCandidates` 校验 `candidateId` 属于该视图缓存候选并更新 `selectionVersion += 1`、清除 `needsAttention`）。
  - 若变更影响公共构图（增删视图、替换视图、切换候选选区），递增草稿 `compositionVersion += 1`，并在后续预览拉取或异步预合成时重新生成白底预览图。

#### 4) `POST /api/turntable-drafts/:id/views/:viewId/segment`

请求体：

```json
{
  "mode": "point",
  "imageId": "<uuid>",
  "viewRevision": 1,
  "operationId": "<client-uuid>",
  "prompts": [
    { "x": 0.512, "y": 0.438, "label": 1 },
    { "x": 0.120, "y": 0.210, "label": 0 }
  ],
  "box": { "xMin": 0.18, "yMin": 0.14, "xMax": 0.84, "yMax": 0.97 }
}
```

- 参数校验：
  - `mode`: `"point" | "box" | "auto"`。
  - `mode === "point"`：至少 1 个 `prompts` 且含至少 1 个 `label === 1`（保留点）；允许同时附带已有 `box`（对应「框选后再加正负点修边」）。
  - `mode === "box"`：必填 `box`，服务端将任意顺序对角归一化为 `xMin < xMax`、`yMin < yMax` 并 clamp 至 `[0, 1]`；映射为像素后宽或高 `< 4px` 则返回 `422 EMPTY_BOX` 拒绝。
  - `mode === "auto"`：忽略 `prompts` 与 `box`。
  - `imageId` 必须匹配当前 `view.imageId`，否则返回 `409 VIEW_IMAGE_MISMATCH`。
  - `viewRevision` 必须为正整数；若小于当前 `view.viewRevision`，返回 `409 VIEW_REVISION_STALE`（附最新草稿）。
- **账号 + `operationId` 幂等**：
  - 键为 `${owner}:${operationId}`（SHA-256 映射到存储目录）。
  - 同账号同 `operationId` 重放：校验目标 `draftId`/`viewId`/`mode`/入参摘要一致后，直接返回原操作状态（HTTP `200` 或 `202`），**绝不再次向 fal 发起计费请求**；若同 `operationId` 绑定不同参数，返回 `409 OPERATION_CONFLICT`。
- **异步响应（`202`）**：
  ```json
  {
    "operationId": "<client-uuid>",
    "draftId": "<draft-uuid>",
    "viewId": "<view-uuid>",
    "mode": "point",
    "inputViewRevision": 1,
    "state": "queued",
    "createdAt": "2026-11-28T09:20:00.000Z"
  }
  ```

#### 5) `GET /api/turntable-drafts/:id`

响应 `200`（`TurntableDraftView`）：

```json
{
  "id": "<draft-uuid>",
  "name": "陶瓷马克杯",
  "revision": 4,
  "compositionVersion": 3,
  "primaryViewId": "<view-1>",
  "startViewId": "<view-1>",
  "createdAt": "...",
  "updatedAt": "...",
  "warnings": [
    { "code": "MISSING_BACK_VIEW", "message": "缺少背面视图，建议补拍背面以提高 360° 一致性。" }
  ],
  "readyForGeneration": false,
  "unresolvedViewIds": ["<view-3>"],
  "views": [
    {
      "viewId": "<view-1>",
      "imageId": "<img-1>",
      "role": "front",
      "viewRevision": 2,
      "selectionVersion": 1,
      "meta": { "width": 1440, "height": 1920 },
      "sourceUrl": "/api/images/<img-1>/source",
      "segmentState": "ready",
      "activeOperationId": null,
      "lastError": null,
      "needsAttention": false,
      "attentionReason": null,
      "selectedCandidateId": "cand-1",
      "selectionPrompts": {
        "mode": "point",
        "prompts": [{ "x": 0.512, "y": 0.438, "label": 1 }],
        "box": null
      },
      "candidates": [
        {
          "candidateId": "cand-1",
          "source": "point_box",
          "kind": "primary",
          "areaRatio": 0.284,
          "bbox": { "x": 0.21, "y": 0.19, "width": 0.56, "height": 0.62 },
          "subCandidateIds": [],
          "variantOf": null,
          "maskUrl": "/api/turntable-drafts/<draft-uuid>/views/<view-1>/candidates/cand-1/mask"
        }
      ],
      "previewUrl": "/api/turntable-drafts/<draft-uuid>/views/<view-1>/preview?cv=3&sv=1"
    }
  ]
}
```

- `readyForGeneration` 为 `true` 的条件：视图数 ≥ 2、所有视图 `segmentState === "ready"`、所有视图均已确定 `selectedCandidateId` 且 `needsAttention === false`。
- 若仅剩 1 张视图，草稿仍可正常保存与读取，`readyForGeneration: false`，`warnings` 返回 `SINGLE_VIEW_DRAFT`。

#### 6) `POST /api/turntable-jobs`

请求体：

```json
{
  "draftId": "<draft-uuid>",
  "revision": 4,
  "operationId": "<generation-uuid>"
}
```

- **校验顺序**：
  1. 校验 `turntable.capabilities.klingFlash720p === true`，否则 `503 TURNTABLE_FLASH_UNAVAILABLE`。
  2. 先按账号 + `operationId` 查幂等映射：若已创建过对应 `jobId`，校验参数匹配后直接返回原任务视图（防止双击生成重复付费）；参数不匹配返回 `409 OPERATION_CONFLICT`。
  3. 读取草稿并校验归属、`draft.revision === revision`（不匹配返回 `409 REVISION_CONFLICT` 附最新草稿）。
  4. 校验视图数 ≥ 2（单图返回 `422 TURNTABLE_MIN_VIEWS_REQUIRED`）；校验无正在分割中的视图（返回 `409 SEGMENTATION_IN_PROGRESS`）；校验所有视图均已选定有效蒙版且无未处理的 `needsAttention`（否则返回 `422 UNRESOLVED_VIEWS`，响应体附 `unresolvedViews: [{ viewId, reason }]`）。
  5. **冻结不可变快照**：将当前草稿的视图顺序（以 `startViewId` 旋转至首位作为 `front`）、每个视图的 `imageId`、`selectedCandidateId`、`selectionVersion`、蒙版副本与构图参数写入新任务目录 `data/turntable-jobs/<jobId>/`，之后修改草稿不再影响该任务。
  6. 持久化 `TurntableJobRecord`（含稳定 `externalTaskId = "tt-" + jobId`），入队推进并返回 `202`。

#### 7) `GET /api/turntable-jobs/:id` & `POST /api/turntable-jobs/:id/resume` & `GET /api/turntable-jobs/:id/file`

`GET /api/turntable-jobs/:id` 响应 `200`：

```json
{
  "id": "<job-uuid>",
  "draftId": "<draft-uuid>",
  "draftRevision": 4,
  "state": "processing",
  "stage": "kling_processing",
  "providerStatus": "processing",
  "lastCheckedAt": "2026-11-28T09:25:10.000Z",
  "canResume": false,
  "error": null,
  "outputSpec": { "width": 720, "height": 1280, "duration": 6, "fps": null, "audio": false, "codec": "h264" },
  "meta": null,
  "createdAt": "...",
  "updatedAt": "...",
  "videoUrl": null
}
```

- `state` 枚举：`queued | composing | submitting | processing | downloading | exporting | completed | failed`（保持与现有 `image-videos` 语义高度一致，新增 `composing` 与 `exporting` 以反映多图构图和去音轨/转码阶段；不返回虚构百分比）。
- `completed` 时返回 `meta: { width: 720, height: 1280, duration: 6.0, codec: "h264", hasAudio: false, bytes: 1234567 }` 与 `videoUrl: "/api/turntable-jobs/<job-uuid>/file"`。
- `GET /api/turntable-jobs/:id/file`：未完成返回 `409 TURNTABLE_VIDEO_NOT_READY`；已完成返回 `video/mp4`，支持单段 HTTP Range（`206` / `416`）与 `?download=1` 附件头。
- `POST /api/turntable-jobs/:id/resume`：仅当 `state === "failed" && canResume === true` 时将任务重新入队（`202`）；否则 `409 TURNTABLE_CANNOT_RESUME`。

---

## 5. 持久化数据结构与磁盘布局 [工程决策]

### 5.1 核心 TypeScript 类型

```ts
export type TurntableViewRole = "front" | "side1" | "back" | "side2" | "extra";
export type TurntableSegmentMode = "point" | "box" | "auto";
export type TurntableAttentionReason =
  | "MULTIPLE_OBJECTS"
  | "NO_VALID_MASK"
  | "ONLY_FRAGMENTS"
  | "TRUNCATED"
  | "SEGMENT_FAILED";

export interface NormalizedPoint { x: number; y: number; label: 0 | 1 }
export interface NormalizedBox { xMin: number; yMin: number; xMax: number; yMax: number }
export interface PixelBox { x: number; y: number; width: number; height: number }

export interface TurntableCandidateRecord {
  candidateId: string;
  source: "point_box" | "auto";
  maskFile: string;          // 相对 draft 目录路径，不暴露给客户端
  pixelBox: PixelBox;
  areaPixels: number;
  areaRatio: number;
  kind: "primary" | "sub" | "variant" | "background" | "fragment";
  parentCandidateId?: string;
  variantOf?: string;
  subCandidateIds: string[];
  createdAt: string;
}

export interface TurntableViewRecord {
  viewId: string;
  imageId: string;
  role: TurntableViewRole;
  meta: { width: number; height: number };
  viewRevision: number;
  selectionVersion: number;
  segmentState: "idle" | "queued" | "processing" | "ready" | "failed";
  activeOperationId?: string;
  selectedCandidateId?: string;
  selectionPrompts?: { mode: TurntableSegmentMode; prompts?: NormalizedPoint[]; box?: NormalizedBox };
  needsAttention: boolean;
  attentionReason?: TurntableAttentionReason;
  lastError?: { code: string; message: string };
  candidates: TurntableCandidateRecord[];
  previewCompositionVersion?: number;
  previewSelectionVersion?: number;
}

export interface TurntableDraftRecord {
  id: string;
  owner: string;
  name: string;
  revision: number;
  compositionVersion: number;
  primaryViewId: string;
  startViewId: string;
  views: TurntableViewRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface TurntableSegmentOpRecord {
  id: string;                 // sha256(owner + ":" + operationId) 的稳定 UUID 映射
  owner: string;
  operationId: string;
  kind: "segment" | "job";
  requestHash: string;
  draftId: string;
  viewId?: string;
  jobId?: string;
  mode?: TurntableSegmentMode;
  inputViewRevision?: number;
  state: "queued" | "submitting" | "processing" | "completed" | "failed";
  submissionAttempted?: boolean;
  falEndpoint?: "fal-ai/sam2/image" | "fal-ai/sam2/auto-segment";
  falRequestId?: string;
  falStatusUrl?: string;
  falResponseUrl?: string;
  error?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}

export interface TurntableJobSnapshotView {
  slotId: string;             // "front" | "side1" | "back" | "side2" | "extra1" ...
  viewId: string;
  imageId: string;
  role: TurntableViewRole;
  selectedCandidateId: string;
  selectionVersion: number;
  sourceMeta: { width: number; height: number };
}

export interface TurntableJobRecord {
  id: string;
  owner: string;
  draftId: string;
  draftRevision: number;
  operationId: string;
  snapshotHash: string;       // 多图 + 选区版本 + 顺序 + 输出规格哈希
  snapshot: {
    views: TurntableJobSnapshotView[];
    prompt: string;
    settings: { resolution: "720p"; duration: 6; aspect_ratio: "9:16" };
  };
  state: "queued" | "composing" | "submitting" | "processing" | "downloading" | "exporting" | "completed" | "failed";
  region: "china" | "global";
  model: "kling-4.0-flash";
  externalTaskId: string;     // "tt-" + id，提交前持久化
  submissionAttempted?: boolean;
  requestId?: string;         // 可灵返回的任务 ID
  providerStatus?: "submitted" | "processing" | "succeeded" | "failed";
  providerResultUrl?: string; // 仅落盘供下载/导出续作，绝不暴露客户端
  providerRawReady?: boolean;
  lastCheckedAt?: string;
  exportRoute?: "remux_strip_audio" | "transcode_h264";
  meta?: { width: number; height: number; duration: number; codec: string; hasAudio: boolean; bytes: number };
  canResume: boolean;
  error?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}
```

### 5.2 磁盘目录布局

```text
data/
├── images/<imageId>/
│   └── source.png                         # 已由 POST /api/images 正向归一化（EXIF 已烘焙）
├── turntable-drafts/<draftId>/
│   ├── record.json                        # TurntableDraftRecord（原子覆盖）
│   └── views/<viewId>/
│       ├── candidates/<candidateId>.png   # 映射回原图尺寸的二值灰度 PNG 蒙版
│       ├── preview-full.png               # 720×1280 白底+接触阴影合成图
│       └── preview-thumb.png              # 360×640 白底缩略图（按需生成缓存）
├── turntable-ops/<opUuid>/
│   └── record.json                        # TurntableSegmentOpRecord（账号+operationId 幂等与 fal 队列恢复）
├── turntable-jobs/<jobId>/
│   ├── record.json                        # TurntableJobRecord
│   ├── masks/<slotId>.png                 # 冻结的蒙版快照（与草稿解耦）
│   ├── inputs/<slotId>.png                # 冻结的 720×1280 白底+接触阴影合成输入图
│   ├── provider-raw.mp4                   # 可灵原始返回 MP4（保留供导出失败续作）
│   └── result.mp4                         # FFprobe 验收通过的最终 720×1280 无音轨 H.264 MP4
└── turntable-metrics/
    └── YYYY-MM.jsonl                      # 计量日志（无密钥、无路径、无签名 URL）
```

---

## 6. 核心子系统详细设计

### 6.1 fal SAM 2 队列适配器（`apps/api/src/fal.ts`）

#### 官方接口与入参映射

- **[官方约束]** 点框接口：`fal-ai/sam2/image`（[API 文档](https://fal.ai/models/fal-ai/sam2/image/api)）
  - 队列提交地址：`POST https://queue.fal.run/fal-ai/sam2/image`
  - 鉴权头：`Authorization: Key ${FAL_API_KEY}`
  - 请求体：
    ```json
    {
      "image_url": "<normalized-image-url-or-fal-storage-url>",
      "box_prompts": [{ "x_min": 180, "y_min": 140, "x_max": 840, "y_max": 970 }],
      "prompts": [{ "x": 743, "y": 416, "label": 1 }],
      "apply_mask": false,
      "output_format": "png"
    }
    ```
  - **[工程决策]** 归一化坐标映射：
    - `px = Math.max(0, Math.min(width - 1, Math.round(normX * (width - 1))))`
    - `py = Math.max(0, Math.min(height - 1, Math.round(normY * (height - 1))))`
    - 框坐标自动归整 `x_min = Math.min(x1, x2)`、`x_max = Math.max(x1, x2)`，宽或高 `< 4px` 拒绝提交。
  - 返回解析：读取 `image.url`，用 `downloadFile()` 下载至临时文件，再经 FFmpeg 缩放到原图 `(width, height)` 并转单通道灰度 PNG，检查非空前景像素。

- **[官方约束]** 自动候选接口：`fal-ai/sam2/auto-segment`（[API 文档](https://fal.ai/models/fal-ai/sam2/auto-segment/api)）
  - 队列提交地址：`POST https://queue.fal.run/fal-ai/sam2/auto-segment`
  - 请求体：`{ "image_url": "<normalized-image-url-or-fal-storage-url>", "output_format": "png" }`
  - 返回解析：读取 `individual_masks` 数组（每项取 `url`），上限保护（如最多取前 32 个候选防异常膨胀），逐个下载并映射到原图尺寸的灰度二值 PNG，全部缓存后交由 `turntable-filter.ts` 筛选。
  - **[待实测验证]** `fal-ai/sam2/auto-segment` 返回中 `individual_masks` 的实际尺寸是否与送模图完全一致、是否带 alpha 通道或灰度通道、以及响应头/体中计费字段（`X-Fal-Billing-Units` 等）的具体名称，需在联调时记录实测样本并做兼容解析。

#### 队列持久化、恢复与并发控制 [工程决策]

1. **先落盘后提交**：在向 fal 发 `POST` 前，先将 `TurntableSegmentOpRecord` 持久化为 `state = "submitting", submissionAttempted = true`。
2. **队列 ID 恢复**：收到队列响应中的 `request_id`、`status_url`、`response_url` 后立即落盘；轮询间隔默认 `1500ms`（可配置），单操作超时默认 `180_000ms`。服务重启或网络抖动时，凡已保存 `falRequestId` 的操作**优先查询状态和拉取结果，绝不重新发起推理**。
3. **不覆盖新选区（防乱序）**：分割异步完成后，在草稿互斥锁内读取最新 `draft` 和 `view`：
   - 所有有效蒙版均写入 `view.candidates` 缓存（避免浪费已付费结果）；
   - **仅当 `view.viewRevision === op.inputViewRevision` 且 `view.imageId === op.imageId` 时**，才更新 `selectedCandidateId`、`needsAttention`、`attentionReason`、`selectionVersion` 和 `segmentState = "ready"`；
   - 若用户在此期间已重新编辑（`view.viewRevision` 已递增），迟到结果只记入缓存，不覆盖用户新选择。
4. **并行补图并发池**：在 `TurntableDraftPipeline` 内部维护独立信号量（默认并发 `FAL_SAM2_CONCURRENCY = 3`，允许范围 `1–6`），多张补图可并行执行自动分割并逐张更新草稿状态，互不阻塞，且不占用旧串行 Bria 视频处理队列。

---

### 6.2 候选蒙版几何筛选引擎（`apps/api/src/turntable-filter.ts`）

纯函数设计：`filterCandidates(masks: BinaryMask[], ctx: FilterContext, config?: TurntableFilterConfig): FilterDecision`，所有比较在**同一张图的原图正向坐标系**中完成，输出结构仅决定默认选区与异常提示，不删除原始缓存候选。

#### 筛选步骤与起点阈值 [工程决策 + 待实测验证]

默认参数（`DEFAULT_FILTER_CONFIG`，作为阶段 5 样片校准起点）：

```ts
export interface TurntableFilterConfig {
  maskThreshold: number;              // 二值化灰度阈值，默认 128
  minValidAreaRatio: number;          // 最小有效前景占比，默认 0.002
  dedupeIouThreshold: number;         // 近重复去重 IoU 起点，默认 0.90
  protrusionDiffRatio: number;        // 显著轮廓延伸差异（如杯把）的外部非重叠占比阈值，默认 0.03
  protrusionBboxExpandRatio: number;  // 显著轮廓延伸的包围盒单向扩张比阈值，默认 0.08
  subCoverageThreshold: number;       // 局部覆盖率 |S∩L|/|S| 起点，默认 0.95
  subMaxAreaRatio: number;            // 局部相对面积 |S|/|L| 上限起点，默认 0.80
  bgAreaRatioThreshold: number;       // 疑似满幅背景面积占比阈值，默认 0.65
  bgMinTouchedEdges: number;          // 疑似背景至少触及画布边数，默认 3
  multiObjectGapRatio: number;        // 可疑跨多物体合并的包围盒跨度占比，默认 0.88
  fragmentHeightRatioOfPrimary: number; // 同机位下相对主图高度的碎片阈值，默认 0.18
  fragmentAbsoluteAreaRatio: number;  // 无主图参考时的绝对碎片面积阈值，默认 0.012
  truncatedEdgeCoverage: number;      // 单边贴边截断告警占比，默认 0.45
}
```

执行管线：

1. **预处理与有效性过滤**：读取每个候选灰度缓冲，统计前景像素数、包围盒 `pixelBox`、四边触边像素比例（上/下/左/右边缘接触长度占该边总长比例）。面积占比 `< minValidAreaRatio` 的噪点直接丢弃。
2. **排查背景与可疑跨多物体大蒙版（前置步骤，防止桌面或整图吞掉商品）**：
   - 满足「面积占比 ≥ `bgAreaRatioThreshold` 且触及 ≥ `bgMinTouchedEdges` 条边」或「上下/左右对边均大面积贴边且面积占比 ≥ `0.55`」的候选标记为 `kind = "background"`；
   - 若某超大候选包含 ≥ 2 个彼此分离（IoU < 0.05）且各自达到合理商品大小的子候选、且该大候选自身充满度极低或横跨近整幅画面（≥ `multiObjectGapRatio`），将其降级为可疑合并大蒙版，不吞并下方独立商品候选。
   - 明确**不把「居中」「面积最大」「单侧触边」作为选中条件**。
3. **近重复去重与延伸变体保留**：
   - 在非背景候选中按面积降序两两计算 `IoU = |A ∩ B| / |A ∪ B|`；
   - 若 `IoU >= 0.90`，进一步检查 `|A \ B| / |A|` 或 `|B \ A| / |B|` 以及包围盒在任一方向扩张比：若超过延伸阈值（典型如带杯把 vs 漏杯把），保留较大完整轮廓为主候选，另一轮廓标为 `kind = "variant", variantOf = mainId`（保留切换入口）；否则折叠去重。
4. **局部与整物归组**：
   - 对任意小候选 $S$ 与非背景大候选 $L$（$|S| < |L|$），计算覆盖率 $c = |S \cap L| / |S|$ 与面积比 $r = |S| / |L|$；
   - 若 $c \ge 0.95$ 且 $r \le 0.80$，把 $S$ 标为 `kind = "sub", parentCandidateId = L.id` 并挂入 `L.subCandidateIds`（例如杯身徽标归入整杯备选）。
5. **碎片降级与默认决策**：
   - 对剩余顶层候选检查碎片信号：面积占比 `< fragmentAbsoluteAreaRatio`，或（存在主图参考高度时）候选高度 `< primaryHeightRatio * fragmentHeightRatioOfPrimary`，标为 `kind = "fragment"`。
   - 统计最终顶层合理整物候选集合 `primaries`：
     - `primaries.length === 1`：再检查是否严重多边截断（如底边+侧边均大段贴边且高度异常压缩），若正常则**直接设为 `selectedCandidateId`，`needsAttention = false`**；若明显截断则仍可给默认预览但设 `needsAttention = true, attentionReason = "TRUNCATED"`。
     - `primaries.length >= 2`：不自动猜测同款商品身份，`selectedCandidateId = undefined`，`needsAttention = true, attentionReason = "MULTIPLE_OBJECTS"`。
     - `primaries.length === 0`：若存在碎片则 `attentionReason = "ONLY_FRAGMENTS"`，否则 `attentionReason = "NO_VALID_MASK"`，`needsAttention = true`。
   - **明确不自动合并分离部件**：若杯把与杯身仅存在两个独立分离蒙版，绝不自动拼接，交由用户点选/框选修边。

---

### 6.3 多视图白底构图与接触阴影合成（`apps/api/src/turntable-compose.ts`）

#### 1) 公共画幅、轴心与地面线 [产品需求 + 工程决策]

- 目标画布固定 `W = 720, H = 1280`（9:16 竖屏，纯白背景 `#FFFFFF`），安全区设定为：最大宽度 `0.72 * W = 518px`，最大高度 `0.56 * H = 716px`，统一竖向中轴 `centerX = 360`，统一地面线 `groundY = 1000`（约画布高度 78%，下方留白容纳接触阴影与底边呼吸空间）。
- 计算整组所有已选定视图的前景精确像素包围盒 `(bx, by, bw, bh)`：
  - `maxBw = max(view.bw)`，`maxBh = max(view.bh)`；
  - `groupScale = min(518 / maxBw, 716 / maxBh)`；
  - **关键约束**：整组视图**共用同一个 `groupScale`**，确保正面与侧面保留自然的真实宽窄差（例如扁包装盒侧面自然比正面窄，不会被单独放大失真）。
  - 每个视图缩放后尺寸：`tw = max(1, round(bw * groupScale))`、`th = max(1, round(bh * groupScale))`；
  - 摆放坐标：`dx = round(centerX - tw / 2)`、`dy = groundY - th`（所有视图底边统一落在 `groundY`）。
  - 当仅在预览单张视图（尚无其他有效视图）时，退化为用该视图自身包围盒求解 `groupScale`，待其他视图完成分割后随 `compositionVersion` 递增自动按整组公共画幅刷新。

#### 2) 底部支撑边与接触阴影生成 [产品需求 + 工程决策]

纯 Node 灰度缓冲 + FFmpeg 实现（零额外原生图像库依赖）：

1. 将当前视图已缩放的前景二值蒙版（`tw × th`）扫描最底部接触带（例如底边向上 `bandH = max(4, round(th * 0.05))` 行）：
   - 对每一列 `x ∈ [0, tw)`，若接触带内存在前景像素，标记该列为「着地列」；
   - 对着地列执行一维形态学闭运算（填平 ≤ `max(3, round(tw * 0.02))` 的微小锯齿间隙），提取连续区间集合 `contacts = [{ x0, x1 }, ...]`（过滤宽度过小的孤立噪点）。
2. 分区绘制接触阴影蒙版（`720 × 1280` 灰度图，直接在 Node `Buffer` 中渲染后交给 FFmpeg 合成，避免复杂滤镜拼接脆弱）：
   - **连续支撑边**（如瓶底/包装盒，`contacts.length === 1`）：在 `[dx + x0, dx + x1]`、中心纵坐标 `groundY` 处绘制双层椭圆阴影——
     - 近地核心影（较深、较扁：垂直半径 `ry1 = clamp(round(th * 0.012), 4, 10)`，不透明度约 `0.30`，轻微水平外扩 2%）；
     - 外层漫射软影（较淡、较柔：垂直半径 `ry2 = clamp(round(th * 0.032), 10, 26)`，不透明度约 `0.13`，水平外扩 6%）。
   - **多脚分离着地**（如四脚摆件，`contacts.length >= 2`）：对每个着地区间 `[dx + c.x0, dx + c.x1]` 独立绘制上述双层局部接触影，并叠加一层极淡的整体底投影（不透明度 ≤ `0.06`），保证各脚贴地清晰且脚间悬空处自然留白。
3. 使用 FFmpeg 将：
   - 纯白画布 `color=c=white:s=720x1280`；
   - 阴影灰度层经 `gblur` 平滑后以黑色透明度叠底；
   - 原图 `source.png` 与 `mask.png` 经 `alphamerge`（边缘可做 0.5px 微羽化防锯齿）裁切并 `scale=${tw}:${th}:flags=lanczos` 后叠加至 `(dx, dy)`；
   - 输出纯 RGB 24-bit PNG（`preview-full.png` / `inputs/<slotId>.png`），并按需生成 `360×640` 的 `preview-thumb.png`。

---

### 6.4 供应商限时素材供给策略（`apps/api/src/turntable-assets.ts`）

fal SAM 2 与中国区可灵 4.0 Flash 均需要输入图片地址。结合当前仓库的私有部署架构（内网 Docker + Nginx 网关，见 `docs/NGINX_GATEWAY.md`），设计两种模式并通过环境变量配置：

| 模式 | 适用条件 | 工作方式 | 安全边界 |
| --- | --- | --- | --- |
| **模式 A：直传 / 上游临时存储**（默认优先） | - fal：支持 `data:image/png;base64,...` 或 fal Storage API 上传；<br>- 可灵 Flash：若实测与 `kling-3.0` 一样支持 `url` 传纯 Base64 字符串 **[待实测验证]** | 不依赖公网回调域名，本地开发、离线内网穿透部署即可直接跑通 | 零公网暴露面；图片大小受 20 MiB 限制 |
| **模式 B：服务端短期签名公网地址**（标准外链模式） | 上游接口要求可公网直连的 HTTP(S) `url`（如主技术方案示例） | 配置 `PUBLIC_ASSET_BASE_URL` 与 `ASSET_SIGNING_SECRET`（≥32 字节）；服务端注册无 Basic 认证但强签名的受限路由 `GET /api/public-assets/:token`：<br>- Token 仅内存/短时签名绑定 `{ kind, owner, id, file, exp }`（HMAC-SHA256，默认 TTL 15 分钟）；<br>- 仅允许读取白名单文件（正向 `source.png` 或冻结 `inputs/<slotId>.png`）；<br>- 过期或校验失败返回 `404`；不返回目录/错误信息；该 URL 仅注入上游请求，绝不返回客户端或写入日志 | 需外部网关对 `/bria-cutout/api/public-assets/` 放行 GET 且外网可达；严格限时与单文件绑定 |

> **[待实测验证]**：阶段 0 首要验证项之一即确认 `POST /omni-video/kling-4.0-flash` 与 `fal-ai/sam2/*` 对 Base64 / Data URI / fal Storage / 公网 URL 的实际支持情况，再确定默认生产模式。

---

### 6.5 可灵 4.0 Flash 接入、防重恢复与成片导出（`apps/api/src/kling.ts` & `turntable-jobs.ts`）

#### 1) Flash 请求构造 [官方约束 + 产品需求]

- **[官方约束]** 中国区接口：`POST https://api-beijing.klingai.com/omni-video/kling-4.0-flash`（[Flash 全能参考文档](https://klingai.com/document-api/api/video/4-0-flash/video-omni.md)）。
- 视图槽位映射：将冻结快照中的起始视角映射为 `front`（`type: "first_frame"`），其余视角按旋转顺序依次映射为 `refer_image`（如 `side1`、`back`、`side2`，超出 4 张时依次为 `extra1`…）。
- 请求体示例（4 视图标准路径）：
  ```json
  {
    "contents": [
      { "type": "first_frame", "id": "front", "url": "<front-asset-url>" },
      { "type": "refer_image", "id": "side1", "url": "<side1-asset-url>" },
      { "type": "refer_image", "id": "back", "url": "<back-asset-url>" },
      { "type": "refer_image", "id": "side2", "url": "<side2-asset-url>" },
      {
        "type": "prompt",
        "text": "固定镜头，白底。由 @front 开始，商品绕竖轴沿同一方向匀速转满一圈，依次展示 @side1、@back、@side2 的外观，再回到起始正面。保留标识与比例，底部接触阴影连续。"
      }
    ],
    "settings": { "resolution": "720p", "duration": 6, "aspect_ratio": "9:16" },
    "options": {
      "external_task_id": "tt-<job-uuid>",
      "watermark_info": { "enabled": false }
    }
  }
  ```
- **[工程决策]** 当视图数非 4 张（如 2 张、3 张或 5–8 张）时，提示词动态按实际 `refer_image` ID 列表拼接「依次展示 `@...` 的外观」，保持与 `contents` 中的 `@id` 严格一一对应。
- **[待实测验证]**
  - 确认目标账号已开通 `kling-4.0-flash` 全能参考权限；
  - 确认 `GET /tasks?task_ids=...` 与 `GET /tasks?external_task_ids=...` 对 `kling-4.0-flash` 返回字段（含 `usage.output_duration` 或实际积分消耗字段）与现有 `kling-3.0` 一致性。

#### 2) 付费提交保护与故障恢复状态机 [产品需求 + 工程决策]

严格延续本仓库已有 `image-videos.ts` 的付费防重原则，确保**同一次生成操作最多发起 1 次付费提交**：

| 阶段 / 故障场景 | 持久化状态与处理行为 | `canResume` | 恢复行为 |
| --- | --- | --- | --- |
| 发起 POST 前 | 先落盘 `externalTaskId = "tt-" + jobId`、`submissionAttempted = true`、`state = "submitting"` | — | — |
| POST 明确返回 HTTP 429 且无 `requestId` | 置 `submissionAttempted = false`、`error.code = "KLING_HTTP_429"` | `true` | 仅用户显式调 `/resume` 时重新提交（沿用现有 429 规则，提示可能产生费用） |
| POST 超时 / 408 / 5xx / 网络断开 / 响应丢失 / 进程崩溃 | 保持 `submissionAttempted = true`、`requestId = undefined` | `true` | 服务重启或显式恢复进入 `processing`，仅调用 `GET /tasks?external_task_ids=<externalTaskId>` 查回原任务；若查无记录报 `KLING_SUBMISSION_UNCERTAIN`，**绝不重新 POST** |
| 轮询阶段网络错误 / 429 / 5xx / 超时（30 分钟上限） | 保留已取得的 `requestId` | `true` | 仅继续查询原 `requestId`，绝不重提 |
| 可灵返回 `status = "failed"` | 记录 `KLING_TASK_FAILED` | `false` | 不允许自动重试；需用户回到草稿另建新生成操作 |
| 下载中断 / FFmpeg 导出失败 | 保留 `requestId`、`providerResultUrl`（及已落盘 `provider-raw.mp4`） | `true` | 若 `providerRawReady === true` 直接从导出阶段续作；否则优先从 `providerResultUrl` 重新下载（过期则再查一次 `requestId` 获取新地址），**绝不重新提交 Flash** |

#### 3) 导出去音轨与 FFprobe 严格验收 [官方约束 + 工程决策]

由于 **[官方约束]** Flash 的 `settings` 音频枚举未提供 `off`，供应商返回视频可能携带音轨，服务端在 `exporting` 阶段必须执行：

1. 用 `ffprobe` 探测 `provider-raw.mp4`（流信息、旋转、色彩范围/色域、编码、像素格式、分辨率、时长）。
2. **路径判断**：
   - 若视频流已满足：`codec_name === "h264"`、`pix_fmt === "yuv420p"`、SDR（`color_transfer` 非 `smpte2084`/`arib-std-b67`）、无旋转（`rotation === 0`）、显示尺寸 `720×1280`、时长在 `6.0 ± 0.5s` 内：
     - 执行 **无损去音轨重封装（`remux_strip_audio`）**：
       `ffmpeg -i provider-raw.mp4 -map 0:v:0 -an -c:v copy -movflags +faststart result.part.mp4`
   - 否则执行 **规范化转码（`transcode_h264`）**：
     - `ffmpeg -i provider-raw.mp4 -map 0:v:0 -an -vf "scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1,scale=in_range=auto:out_range=tv,format=yuv420p" -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p -color_range tv -colorspace bt709 -color_trc bt709 -color_primaries bt709 -movflags +faststart result.part.mp4`
     - 注：若原始视频宽高比明显偏离 9:16（如 `|aspect - 9/16| > 0.05`），直接报 `TURNTABLE_VIDEO_ASPECT_INVALID` 拒绝交付而非隐式变形。
3. **最终 FFprobe + 全帧解码验收**：
   - 容器包含 `mp4`；
   - `streams.length === 1`（单视频轨，严格无音轨）；
   - `codec_name === "h264"`、`pix_fmt === "yuv420p"`、无 10-bit/HDR 标记、无旋转元数据；
   - `width === 720 && height === 1280`；
   - 时长符合约 6 秒（按媒体时间基允许帧级舍入，默认 `Math.abs(duration - 6) <= 0.5`）；
   - 执行 `ffmpeg -xerror -i result.part.mp4 -map 0:v:0 -f null -` 确认无坏帧后，原子 `rename` 为 `result.mp4` 并标记 `completed`。

---

## 7. 成本计量与日志规范（`apps/api/src/turntable-metrics.ts`）

对照主技术方案第 6 节（[fal 计费口径](https://fal.ai/docs/documentation/model-apis/pricing) · [可灵视频定价](https://klingai.com/document-api/pricing/base/video.md)），服务端按月追加 `data/turntable-metrics/YYYY-MM.jsonl`，每条记录严格脱敏（不含密钥、路径、签名 URL）：

```json
{
  "ts": "2026-11-28T09:30:00.000Z",
  "owner": "basic:admin",
  "provider": "fal",
  "endpoint": "fal-ai/sam2/image",
  "operationId": "<client-uuid>",
  "providerRequestId": "<fal-request-id>",
  "draftId": "<draft-uuid>",
  "viewId": "<view-uuid>",
  "status": "succeeded",
  "elapsedMs": 1840,
  "billingUnits": 1,
  "costUsd": null,
  "notes": "headers_present"
}
```

对于可灵 Flash，额外记录：
- `provider: "kling"`、`endpoint: "/omni-video/kling-4.0-flash"`、`jobId`、`providerRequestId`、`externalTaskId`、`outputDuration`（来自 `usage.output_duration` 若有）、`creditsUsed`（实际积分，公开价 720p 6s 为 **3.6 积分** **[官方约束]**）、`elapsedMs`、`exportRoute`。

便于试点后直接用脚本聚合统计：点框均价 $P$、自动候选均价 $A$、Flash 单次费用 $V$、默认选错率、补点比例与合格入库单条成本。

---

## 8. 环境变量与配置清单 [工程决策]

| 环境变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `FAL_API_KEY` | 启用转台时必填 | 空 | fal.ai 密钥，仅服务端使用；未配置时 `sam2PointBox` / `sam2AutoSegment` 为 `false` |
| `FAL_SAM2_CONCURRENCY` | 否 | `3` | 补图并行调用 fal 的最大并发数（限制范围 `1–6`） |
| `FAL_POLL_MS` | 否 | `1500` | fal 队列状态轮询间隔（毫秒） |
| `FAL_TIMEOUT_MS` | 否 | `180000` | 单次 fal 分割操作等待上限（毫秒） |
| `KLING_API_KEY` | 启用转台时必填 | 复用已有 | 与现有 `kling-3.0` 共享；需确认该账户具备 `kling-4.0-flash` 权限 |
| `KLING_API_REGION` | 否 | `china` | 复用已有；转台 Flash 首版走中国区 `china` |
| `KLING_FLASH_ENABLED` | 否 | `false`（显式开启） | 独立控制 `turntable.capabilities.klingFlash720p`，避免仅配置旧 `KLING_API_KEY` 但无 Flash 权限时误对客户端开放入口 |
| `TURNTABLE_ASSET_MODE` | 否 | `inline` | `inline`（Data URI / Base64 或 fal Storage）或 `signed_url`（短期签名外链） |
| `PUBLIC_ASSET_BASE_URL` | `signed_url` 模式必填 | 空 | 外部网关基址（如 `https://.../bria-cutout`），用于拼接供应商可抓取的 `/api/public-assets/:token` |
| `ASSET_SIGNING_SECRET` | `signed_url` 模式必填 | 空 | ≥32 字符随机密钥，用于短期素材 URL HMAC 签名 |

---

## 9. 本地全链路测试与验证方案

在本仓库先行测通完整 API 链路，分两层验证：

### 9.1 第一层：零费用自动化测试（模拟上游 + 真实 FFmpeg/Store/Fastify）

运行命令：`node --import tsx --test tests/turntable-*.test.ts` 与全量 `npm run test:local`、`npm run typecheck`。

1. **`tests/turntable-filter.test.ts`（纯算法单测）**：
   - 正常单一整物候选 → 自动选中、`needsAttention: false`（零确认）。
   - IoU ≥ 0.90 的近重复蒙版折叠；带杯把 vs 漏杯把（轮廓显著延伸差异）保留 `variant` 切换入口。
   - 徽标（覆盖率 ≥ 95%、面积比 ≤ 80%）归组为整杯的 `subCandidateIds`。
   - 满幅且触及多侧边缘的桌面/背景大蒙版优先降级，不吞并商品候选。
   - 同框两件独立商品 → `needsAttention: true`、`attentionReason: "MULTIPLE_OBJECTS"`。
   - 仅剩碎片或空蒙版 → 分别标记 `ONLY_FRAGMENTS` / `NO_VALID_MASK`。
   - 确认「居中」「面积最大」「单侧触边」不会单独触发误选。

2. **`tests/turntable-compose.test.ts`（真实 FFmpeg 合成测试）**：
   - 构造宽正面图（如 400×500 主体）+ 窄侧面图（如 180×500 主体）验证公共 `groupScale` 与统一地面线：输出均为 `720×1280` 纯 RGB PNG，侧面合成后实际宽度显著窄于正面且底边对齐同一 `groundY`。
   - 连续底部支撑边（瓶底/方盒）与双/四脚分离着地（摆件）合成图校验：对应着地区域下方存在连续/分区软影像素，远离着地的悬空区域保持纯白。

3. **`tests/turntable-api.test.ts`（全链路 Fastify + 模拟 fal/可灵集成测试）**：
   - **认证与隔离**：无认证 401、缺 `X-Cutout-Client: 1` 403、跨主体访问草稿/蒙版/任务返回 404。
   - **健康检查**：分别测试未配置、部分配置、完整配置下 `/api/health` 的 `turntable` 能力开关。
   - **`PATCH` 兼容与乐观锁**：验证 `PATCH /api/turntable-drafts/:id` 与 `POST` + `X-HTTP-Method-Override: PATCH` 等效；过期 `expectedRevision` 返回 `409 REVISION_CONFLICT` 附最新草稿。
   - **选区与并发保护**：
     - 归一化坐标与反向拖框规整、空框返回 `422 EMPTY_BOX`；
     - 4 图并发自动分割与单图失败独立恢复（不影响其余 3 张）；
     - 模拟旧 `viewRevision` 的迟到分割响应：写入候选缓存但不覆盖用户新选区；
     - 同一账号重复提交同一 `operationId` 仅调用 fal 1 次；
     - 改选已有缓存候选调用 fal 次数增量 = 0。
   - **视频任务、防重与导出验收**：
     - 仅单图草稿提交返回 `422 TURNTABLE_MIN_VIEWS_REQUIRED`；
     - 存在 `needsAttention` 视图时提交返回 `422 UNRESOLVED_VIEWS` 附未处理视图列表；
     - 双击 `POST /api/turntable-jobs`（同 `operationId`）仅创建 1 个任务、调用可灵 1 次；
     - 提交后修改草稿不影响已冻结的任务快照；
     - 模拟提交 POST 响应丢失 / 进程重启：`initialize()` 与恢复路径只按 `external_task_ids` 查询，不重发 POST；
     - 模拟可灵提交明确 HTTP 429：仅显式 `/resume` 才重提；
     - 模拟可灵返回含音轨 MP4：验证 `remux_strip_audio` 去除音轨后通过 FFprobe 验收；模拟返回非规格分辨率/编码：验证自动走 `transcode_h264` 并输出合规 `720×1280` 无音轨 H.264；
     - 验证 `GET /api/turntable-jobs/:id/file` 的完整下载、`?download=1`、Range `206` 与越界 `416`；
     - 确认返回 JSON 绝不包含密钥、磁盘路径、`externalTaskId`、`providerResultUrl` 或上游原始错误；
     - 确认已有 `tests/images.test.ts` 与 `tests/kling.test.ts` 零回归。

### 9.2 第二层：真实上游联调冒烟（手动执行，不进默认 CI）

参照现有 `tests/private-image-smoke.mjs` 新增手动脚本 `scripts/turntable-smoke.mjs`：

1. 启动本地测试实例，读取 `.env.local` 中的真实 `FAL_API_KEY` 与 `KLING_API_KEY`；
2. 传入三类实拍样本目录（包装盒 / 带把手杯子 / 四脚摆件，各 4 张图）；
3. 默认模式仅跑到「上传 → 建草稿 → 首图分割 → 3 张补图自动分割与几何筛选 → 输出白底合成预览 PNG 到 `.tmp/turntable-smoke/`」，便于人工先验看选区与阴影质量，不产生视频费用；
4. 传入 `--submit-flash` 后才执行 1 次真实 Flash 生成、导出验收与计量汇总输出（记录 `P`、`A`、`V` 与各阶段耗时）。

---

## 10. 推荐实施顺序（供下一会话直接执行）

1. **契约与存储基础**：更新 `store.ts`、`deployment.ts`（principal 提取）、`errors.ts`、通用 Range helper、`app.ts`（`PATCH` 兼容 + `/api/health` 转台能力），确保现有测试全绿。
2. **纯算法与媒体核心**：实现 `turntable-filter.ts` + `tests/turntable-filter.test.ts`，随后实现 `turntable-compose.ts` + `tests/turntable-compose.test.ts`。
3. **上游适配与计量**：实现 `turntable-assets.ts`、`turntable-metrics.ts`、`fal.ts`，并扩展 `kling.ts` 的 `submitOmniFlash()` 与 `usage` 解析。
4. **草稿与任务状态机**：实现 `turntable-drafts.ts`、`turntable-jobs.ts`，接入 `pipeline.ts`、`app.ts`、`server.ts`。
5. **端到端模拟测试与回归**：编写 `tests/turntable-api.test.ts`，运行 `npm run typecheck`、`npm run test:local`、`npm run build:server`，更新 `docs/API_CONTRACT.md` 与 `docs/PROGRESS.md`。
6. **真实上游打样验证**：编写并手动运行 `scripts/turntable-smoke.mjs`，核验上游字段、成本计量与筛选阈值，再同步定稿供 `043_2dplayer` Android 客户端对接。

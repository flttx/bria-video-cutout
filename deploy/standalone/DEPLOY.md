# 独立 API 服务包

本目录包含独立 API 的私有运行包。版本和平台见 RELEASE.txt。images.tar 内含 Bria Token 以及构建时配置的 Tripo、可灵、fal.ai 凭据。PRIVATE_ACCESS.txt 保存客户端访问 API 的凭据。请私有保存和交付。

## 启动

目标 Linux 主机安装 Docker Engine 和 Compose 插件后，将完整目录复制到主机，在该目录执行：

```sh
sha256sum -c SHA256SUMS
docker load -i images.tar
docker compose up -d
docker compose ps
```

默认映射到宿主机回环 `127.0.0.1:3001`。公司 Nginx 的上游为 `127.0.0.1:28084`，使用本模板时在 Compose 项目目录的 `.env` 写入 `CUTOUT_HOST_PORT=28084`。容器内 API 和健康检查始终使用 3001。可用 `docker compose config --quiet` 校验配置，启动后用 `docker compose port api 3001` 确认实际绑定。

## 健康检查

API 使用 HTTP Basic，用户名为 admin。对默认端口运行 `curl -u admin http://127.0.0.1:3001/api/health`，应提示输入接口密码。使用公司网关的宿主机可把命令中的端口换成 28084。

## 转台与蒙版精修

使用 SAM 2 与可灵 4.0 Flash 转台时，服务端私有配置需有 `FAL_API_KEY`、`KLING_API_KEY` 和 `KLING_FLASH_ENABLED=true`，`KLING_API_REGION` 与账号区域一致。默认 `TURNTABLE_ASSET_MODE=inline` 可直接向平台发送参考图。如选用 `signed_url`，另需供应商可访问的 HTTPS 基址和至少 32 字符的 `ASSET_SIGNING_SECRET`。公司路径前缀为 `/bria-cutout`，基址应包含此前缀。主机代理和外层网关均应对签名素材路径省略请求 URI 日志。

在认证后的 `/api/health` 中，完整转台配置应看到 `turntable.capabilities` 下的 `sam2PointBox`、`sam2AutoSegment`、`klingFlash720p` 和 `localMaskRepair` 为 `true`。这些值反映本地代码与配置。原尺寸蒙版精修随 API 镜像运行，原图、修复选区与成片使用同一数据卷。历史视频逐帧对照是开发机离线工具。

## 客户端连接

网页来源默认 `http://localhost:8080`。部署其他网页地址时，修改 compose.yaml 的 WEB_ORIGIN 并运行 `docker compose up -d`。网页服务器代理附加认证，平台 Key 不得放入浏览器。当前项目的网页启动配置示例：

```dotenv
CUTOUT_API_BASE_URL=http://127.0.0.1:3001
CUTOUT_API_PATH_PREFIX=
CUTOUT_API_USERNAME=admin
CUTOUT_API_PASSWORD=填写PRIVATE_ACCESS.txt中的Password
```

这里的 BASE_URL 相对于网页代理所在主机；远端 API 应通过受控代理或隧道接入。前端需使用支持 Bria 白底→可灵视频的新版。图生 3D 及模型渲染已移除，服务器无需安装 Chromium、GPU 或 Blender。

API 包含 `/api/videos`、`/api/jobs`、`/api/images`、`/api/image-videos`、`/api/turntable-drafts` 和 `/api/turntable-jobs`。业务接口使用 Basic 认证，写请求还需 `X-Cutout-Client: 1`。签名模式下的 `GET /api/public-assets/:token` 以短期签名校验访问。浏览器携带配置的准确 Origin。真实生成可能计费。

## 更新与数据

旧镜像需要换成由当前源码构建的新镜像才能运行蒙版精修。已有部署应保留 Compose 项目名、数据卷、宿主机端口和现场的 `env_file: ./runtime.env` 等覆盖配置，只更新镜像标签。默认配置使用新包的 PRIVATE_ACCESS.txt。已通过私有 runtime.env 固定接口密码的实例继续使用现场密码。更新前等待任务完成并备份数据卷。

`docker compose stop` 可停止服务并保留数据。不要执行 `docker compose down -v`，它会删除数据卷。查看日志用 `docker compose logs --tail=100 api`。本包不会自动部署、推送、清理历史或备份数据。

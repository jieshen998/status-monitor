# 站点状态监控页

轻量状态监控：单文件 Node.js（内置 `http`/`https`，无第三方依赖），内存占用小，
适合 DeployVera 免费档（0.5 vCPU / 512MB / 2GB，1 个应用，不休眠，无 WebSocket）。

## 监控目标（公开 HTTP GET，无任何密钥）

| 名称 | 地址 | 判活规则 |
| --- | --- | --- |
| 拾光集 | https://jieshen.alwaysdata.net/ | 状态码 200–399 |
| 聊天 PWA | https://jieshen.alwaysdata.net/chat/ | 状态码 200–399 |
| Prisma 云盘 | https://v4zgqmpf75e139480ryw2lfy.ewr.prisma.build/ | 状态码 200–399 |
| ChatAnywhere API | https://api.chatanywhere.tech/v1/models | 200 / 401 / 403（无 Key 返回 401 也算活着） |
| DoCode | https://docode.cc/ | 状态码 200–399 |
| 熊猫 API | https://api520.pro/ | 状态码 200–399 |

## 功能

- 每 5 分钟自动检测一次（启动后立即检测一次）
- 中文、手机友好页面：每个目标的状态、响应毫秒、状态码、最近检测时间
- 近 24 小时可用率：检测历史存内存并持久化到 `/tmp/status-history.json`
  （可用环境变量 `DATA_FILE` 改路径；服务重启后可丢失，重新累计）
- 「立即检测」按钮手动触发
- 接口：
  - `GET /` — 状态页
  - `GET /healthz` — 健康检查，返回 `{"ok":true,...}`
  - `GET /api/status` — JSON 状态
  - `POST /api/check` — 立即检测并返回 JSON 状态

## 本地运行

需要 Node.js 18+（无依赖，无需 `npm install`）：

```bash
cd deployvera-status
node app.js
# 打开 http://localhost:3000
```

指定端口：

```bash
PORT=8080 node app.js
```

Docker 本地运行：

```bash
docker build -t status-monitor .
docker run --rm -p 3000:3000 -e PORT=3000 status-monitor
```

## 部署到 DeployVera

1. 把本目录推到 GitHub 仓库（`app.js`、`Dockerfile`、`README.md`）。
2. 在 DeployVera 面板连接该仓库，构建方式选 Dockerfile。
3. 应用监听 `0.0.0.0:$PORT`（平台注入 `PORT`），无需配置环境变量、无需密钥。
4. 部署完成后访问平台分配的子域名即可；健康检查路径可用 `/healthz`。

注意：免费档无 WebSocket，本项目只用普通 HTTP；检测请求为公开 GET，不携带任何凭据。

## 登录保护（可选）

设置环境变量 `ADMIN_PASSWORD` 后启用登录面板：未登录访问 `/` 跳登录页，
`/api/status`、`/api/check` 需登录；`/healthz` 保持公开。
不设置则不启用登录（本地测试方便）。部署时在平台环境变量里设置，勿写进代码。

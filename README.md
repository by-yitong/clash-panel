# clash-panel · 路由台

Clash / mihomo 可视化配置面板：多订阅管理、每个网站单独选出口、订阅自带规则自动合并，一键应用到 OpenClash。

Go 单二进制内嵌 React + TailwindCSS + Radix UI 前端，手机打开网页就能配，不用手写 YAML。

<!-- 截图占位：docs/screenshot.png -->

## 功能

- **多订阅管理**：添加多个机场订阅，节点按地区分组；流量/到期进度、自动更新间隔、手动刷新、排除关键词、节点名前缀、User-Agent、健康检查开关
- **网站规则**：域名或 IP/CIDR → 直连 / 策略组 / 整个订阅 / 订阅某地区 / 钉死某个具体节点，级联下拉选择，节点可搜索并显示延迟
- **订阅规则自动合并**：拉订阅时解析其 `rules` 段，生成配置时合并（网站规则 > X 平台 > Tailscale 直连 > 订阅规则 > 默认分流兜底），组名自动映射到面板组，多订阅去重；每订阅可开关
- **默认分流开关**：AI、流媒体、Telegram、GitHub、国内直连、X 平台；Tailscale 始终直连
- **链式代理**：通用 socks5/http 链式节点管理，前置出口可选全部节点/策略组/订阅/地区/具体节点/直连（dialer-proxy）
- **一键应用**：生成 mihomo YAML，经 Docker exec 写入 OpenClash 容器并重启；校验失败自动回滚
- **zashboard 式实时页**：活跃连接（点任意连接弹窗配出口）、策略组切换/固定、节点测速、生效规则、实时日志。后端代理 mihomo external-controller，secret 不下发前端
- **配置备份/恢复**：每次应用成功自动快照（保留 20 份），可恢复、导出/导入 JSON
- **DNS 处理**：节点域名使用订阅自带的 `proxy-server-nameserver` DoH 解析，避免普通 DNS 返回不可达 IP

## 构建

```bash
npm install && npm run build          # 前端构建到 server/dist
cd server && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o clash-panel .
```

## 部署

面板需要能通过 Docker socket exec 进运行 OpenClash 的容器，并能访问 mihomo external-controller。

```bash
docker run -d --name clash-panel --restart unless-stopped -p 3002:3002 \
  -e DATA_DIR=/data \
  -e SELF_BASE=http://<面板所在机器的局域网IP>:3002 \
  -e OPENCLASH_CONTAINER=<OpenClash 容器名> \
  -e MIHOMO_BASE=http://<OpenClash 机器IP>:9090 \
  -v ~/clash-panel/data:/data \
  -v ~/clash-panel/clash-panel:/clash-panel:ro \
  -v /var/run/docker.sock:/var/run/docker.sock \
  alpine:latest /clash-panel
```

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3002` | 面板监听端口 |
| `DATA_DIR` | `./data` | 配置数据目录（订阅链接、链式凭据存这里，务必只放本机） |
| `SELF_BASE` | `http://localhost:3002` | 面板自身地址，生成的 proxy-provider URL 用它，须为 OpenClash 能访问到的地址 |
| `OPENCLASH_CONTAINER` | `openclash` | 运行 OpenClash 的 Docker 容器名 |
| `MIHOMO_BASE` | `http://127.0.0.1:9090` | mihomo external-controller 地址 |
| `MIHOMO_SECRET` | （自动读取） | controller secret；不设则经 docker exec 从 OpenClash 运行配置读取 |
| `DOCKER_SOCK` | `/var/run/docker.sock` | Docker socket 路径 |
| `SEED_SUBS` | — | 首次运行种子导入订阅：`name\|url\|ua;name\|url\|ua` |

## 安全说明

- 订阅链接、链式代理凭据只存 `DATA_DIR` 本机文件（0600），不进源码、不上云
- 面板无登录鉴权，**只应部署在局域网/Tailscale 内，不要暴露到公网**
- 导出备份 JSON 含订阅链接与凭据明文，妥善保管
- 挂载 docker.sock 等同宿主机 root 权限，只在自己可信的机器上部署

## 限制

- 目前针对「Docker 里跑 OpenClash（mihomo 内核）」的部署形态；其他形态（裸机 mihomo、Clash for Windows 等）需自行适配应用方式
- 生成配置写入容器内 `/etc/openclash/config/substore.yaml` 并重启 OpenClash，路径写死
- 不支持规则拖拽排序；网站规则按添加顺序匹配

## License

[MIT](LICENSE)

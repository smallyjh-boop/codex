# QNAP 部署（TS-453D / QTS 5.x）

目标：QNAP TS-453D，Intel Celeron J4125（x86_64），QTS 5.211.3683，使用 `amd64` 镜像。

本流程已在 Docker 29 + Compose 上用真实 `deluan/navidrome:0.65.0` 跑通：
建管理员 → 扫描 → Web 登录 → 专辑 → 播放 → 拖动进度（HTTP 206）→ 搜索 → 封面，
以及 Navidrome 容器重启后代理仍可用。尚未在真实 QNAP 上验证。

## 0. 前置条件

1. App Center 安装 **Container Station**（3.x 自带 `docker compose`）。
2. 控制台 → 网络与文件服务 → Telnet/SSH → 开启 SSH。
3. 用管理员账号 SSH 登录：`ssh admin@NAS-IP`。

确认 Docker 可用：

```sh
docker version
docker compose version   # 若不存在，改用 docker-compose
```

## 1. 放置代码

```sh
mkdir -p /share/Container/qnap-music
cd /share/Container/qnap-music
git clone <本仓库地址> src          # 或在电脑上 scp 整个 qnap-music-player 目录过来
cd src/qnap-music-player/deploy
```

`web` 镜像会在 NAS 上构建，需要能拉取 `nginx:1.27-alpine` 和 `deluan/navidrome`。

## 2. 准备目录与权限

```sh
mkdir -p /share/Container/qnap-music/data
id admin                                 # 或你打算使用的 QNAP 账号
```

把 `id` 输出的 uid/gid 填入 `.env` 的 `PUID`/`PGID`，并让该账号拥有数据目录：

```sh
chown -R <uid>:<gid> /share/Container/qnap-music/data
```

音乐目录只读挂载，但该账号必须能**读**所有音乐文件。

## 3. 配置

```sh
cp .env.example .env
vi .env
```

| 变量 | 说明 |
|---|---|
| `MUSIC_DIR` | 音乐共享目录的绝对路径，如 `/share/Music` |
| `DATA_DIR` | Navidrome 数据库目录，如 `/share/Container/qnap-music/data` |
| `WEB_PORT` | Web 播放器端口，默认 `18090`。**不要用 8080**：QTS 管理界面默认占用 8080。启动前先检查是否被占用（见下） |
| `NAVIDROME_PORT` | Navidrome 原生界面与 Subsonic API，默认 `4533` |
| `PUID` / `PGID` | 第 2 步查到的 uid/gid |

检查端口是否空闲（没有输出就是空闲）：

```sh
netstat -tln | grep -E ':(18090|4533) '
```

被占用就在 `.env` 换一个，例如 `WEB_PORT=18091`；4533 被占用则改 `NAVIDROME_PORT`。

## 4. 启动

```sh
docker compose up -d --build
docker compose ps
docker compose logs -f navidrome    # 观察首次扫描，Ctrl+C 退出
```

## 5. 首次初始化（必须先做）

1. 浏览器打开 **`http://NAS-IP:4533`**（Navidrome 原生界面），创建管理员账号。
   自研 Web 播放器不能创建管理员，所以这一步必须在 4533 完成。
2. 等待首次扫描结束（大曲库可能要几十分钟，日志会显示进度）。
3. 建议在 Navidrome 的“用户”里另建一个普通账号给手机使用。

## 6. 测试

打开 Web 播放器：

```text
http://NAS-IP:18090
```

“服务地址”保持默认的同源地址，输入第 5 步的账号登录。验收清单：

- [ ] 首页显示最近添加的专辑和封面，向下滚动自动加载更多，可切换排序
- [ ] “艺术家”页能列出、筛选艺术家，进入后“播放全部”
- [ ] 刷新页面后仍保持登录；“断开”后需要重新登录
- [ ] “设置”页显示歌曲总数，管理员可点“扫描新歌曲”
- [ ] 听过一首歌后，“最常播放/最近播放”排序里能看到它
- [ ] 进入专辑，点击“播放整张专辑”能出声
- [ ] 拖动进度条能跳转
- [ ] 搜索歌曲 / 专辑 / 中文标题能命中
- [ ] 一首结束后自动播放下一首
- [ ] 手机浏览器竖屏布局正常，锁屏媒体控制可用

页面通过 `/rest/*` 同源代理到 Navidrome，不依赖 CORS。

## 大曲库（5 万首以上）

已用 52,000 首合成曲库（2,000 位艺术家、5,200 张专辑）测试，Navidrome 限制为
2 核 CPU、2 GB 内存，结果见 [PROJECT_STATUS.md](../PROJECT_STATUS.md)。部署建议：

- 首次扫描在 HDD 上会明显慢于测试值（测试文件很小），可能需要几十分钟，属正常。
  扫描期间可以正常播放，已扫描的部分会陆续出现。
- `DATA_DIR` 放在 SSD/缓存卷上更好：它是 SQLite 数据库，随机读写多。
- 日常增量扫描（`ND_SCANSCHEDULE: 1h`）只处理变化的文件夹，5 万首无变化时约 1 秒。
- 想在真实 NAS 上复测，用 `tests/scale/`（独立的测试库，不要指向真实曲库）。

## 7. Android 端点

Android 客户端可直连 `http://NAS-IP:4533`，也可连 Web 端口（同样转发 Subsonic）。

## 8. 远程访问：Tailscale Serve

确认局域网正常后，在 NAS 上：

```sh
tailscale serve --bg 18090
tailscale serve status
```

用生成的 `https://nas-name.tailnet-name.ts.net` 从外网手机访问。HTTPS 下 PWA 离线外壳才会启用。
不要把 QNAP 管理界面或 4533 端口直接映射到公网。

## 故障排查

| 现象 | 处理 |
|---|---|
| `port is already allocated` / `address already in use` | 端口被占用，用上面的 `netstat` 找空闲端口，在 `.env` 改 `WEB_PORT` 后重新 `docker compose up -d` |
| Navidrome 日志 `permission denied` 写 `/data` | `DATA_DIR` 所有者与 `PUID`/`PGID` 不一致，重新 `chown` |
| 登录成功但首页无专辑 | 扫描尚未完成；看 `docker compose logs navidrome` |
| 部分歌曲缺失 | 该账号对文件无读权限，或格式不被支持 |
| 登录提示“用户名或密码错误” | 先确认能在 `:4533` 用同一账号登录 |
| 更新代码后页面没变 | 浏览器强制刷新；Service Worker 已改为网络优先 |

## 升级与回滚

1. 备份 `DATA_DIR`。
2. 修改 `.env` 中 `NAVIDROME_IMAGE` 为新版本号（不要用 `latest`）。
3. `docker compose pull && docker compose up -d --build`。
4. 回归第 6 步清单。
5. 有问题就把版本号改回去，恢复 `DATA_DIR` 备份后重启。

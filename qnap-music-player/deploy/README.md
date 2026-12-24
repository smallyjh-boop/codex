# QNAP 部署（TS-453D / QTS 5.x）

目标：QNAP TS-453D，Intel Celeron J4125（x86_64），QTS 5.211.3683，使用 `amd64` 镜像。

一个容器装下全部：播放器网页、曲库、转码。本流程已在 Docker 29 上实测：首次建账号、
自动加目录、扫描、播放和拖动各种格式、重启、从旧的两容器版本升级。尚未在真实 QNAP 上验证。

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

镜像在 NAS 上构建，需要能拉取 `golang:1.24-alpine` 和 `deluan/navidrome:0.65.0`，第一次要几分钟。

## 2. 准备目录与权限

```sh
mkdir -p /share/Container/qnap-music/data
id admin                                 # 或你打算使用的 QNAP 账号
```

把 `id` 输出的 uid/gid 填入 `.env` 的 `PUID`/`PGID`，并让该账号拥有数据目录：

```sh
chown -R <uid>:<gid> /share/Container/qnap-music/data
```

该账号必须能**读**所有音乐文件；要用“清理重复”，还要能**写**音乐目录。平时不写，只在你点了清理、放回、清空，或打开了自动清理时才移动或删除文件。不想给，就在 `docker-compose.yml` 的那一行末尾加 `:ro`。

## 3. 配置

```sh
cp .env.example .env
vi .env
```

| 变量 | 说明 |
|---|---|
| `MUSIC_DIR` | 音乐目录的绝对路径，如 `/share/Music` |
| `MUSIC_DIR_2` ～ `MUSIC_DIR_8` | 可选，更多音乐目录 |
| `SHARE_DIR` | 可选，默认 `/share`：播放器里能添加哪个文件夹下面的目录。只想给一部分就填小一点的 |
| `DATA_DIR` | 账号、收藏、歌单、播放次数，如 `/share/Container/qnap-music/data` |
| `WEB_PORT` | 播放器端口，默认 `18090`。**不要用 8080**：QTS 管理界面默认占用 |
| `PUID` / `PGID` | 第 2 步查到的 uid/gid |

检查端口是否空闲（没有输出就是空闲）：

```sh
netstat -tln | grep -E ':18090 '
```

被占用就在 `.env` 换一个，例如 `WEB_PORT=18190`。

## 4. 启动

```sh
docker compose up -d --build --remove-orphans
docker compose ps
docker compose logs -f music        # 看运行情况，Ctrl+C 退出
```

## 5. 第一次打开

浏览器打开 `http://NAS-IP:18090`，按提示定一个用户名和密码，就会直接进入并开始扫描。
启动后请马上做这一步：谁先打开，谁就建立管理员账号。

大曲库第一次扫描可能要几十分钟，期间可以先听已扫到的歌。

给家人单独开账号：设置 → 家人账号，还能限制他能听哪些目录。每个人的收藏、歌单、推荐互不影响。

## 6. 测试

- [ ] 登录后直接看到全部歌曲
- [ ] 点歌手 / 类型 / 专辑 / 年代，列表立即只剩对应的歌；勾选框可多选，分类可叠加
- [ ] 点歌名播放；“播放全部”“随机播放”播放当前列表
- [ ] “全选”或勾选几首后，可播放所选、下一首播放、加入队列、收藏；电脑上按住 Shift 可连选
- [ ] APE、DSD、WMA 等格式能播放（自动转码），进度条能拖动
- [ ] 右上角设置里的“更新曲库”能找到新拷入的歌

### 多个音乐目录

在播放器的“设置 → 音乐目录 → 添加目录”里点选，或输入地址（`/share/Music`、File Station 里的 `/Music`、
电脑上的 `\\NAS\Music` 都认），不用改配置。也在那里改名、停用、移除。播放器只读这些文件夹，不会写入。
较旧的 QTS 内核可能只把 `/share` 本身挂成只读，管不到下面的各个卷；想要系统层面也保证只读，
就填具体的卷，如 `SHARE_DIR=/share/CACHEDEV1_DATA`。

也可以写在配置里：在 `.env` 里填 `MUSIC_DIR_2=/share/另一个目录`（最多到 `MUSIC_DIR_8`），执行
`docker compose up -d`，重启后自动加入并扫描。播放器里会多出“目录”筛选，设置里能看到
每个目录有多少首。

从配置里去掉一个目录不会删它的播放记录，重新填回来就恢复。

### 歌曲格式

实测能放（5 秒以上的样本都测了拖动；APE、TAK、RealAudio 的样本太短，拖动没测到）：MP3、FLAC、APE、WAV、WMA、M4A/AAC、ALAC、OGG、Opus、AIFF、DSD（DSF、DFF）、
WavPack、TTA、Musepack、MKA、WebM、MP2、TAK、AU、CAF、RealAudio、DTS、AC3。
设备自己放不了的，由 NAS 转成 MP3（最高 320k）。

**整轨 + CUE**（一个大 APE/FLAC 配一个 .cue）会自动拆成一首首歌，不改动也不复制原文件，
国标编码的中文 CUE 也认。它们归在“整轨与特殊格式”目录下。

放不了的：SACD 的 ISO 镜像、OptimFROG，以及网易云、QQ 音乐等加密下载的文件（ncm、qmc、mgg）。

### 可选：Feishin

按专辑浏览、带歌词的另一个播放器，默认不启动。需要时执行
`docker compose --profile feishin up -d`，打开 `http://NAS-IP:18091`。
以前启动过、现在不用了：`docker compose --profile feishin rm -sf feishin`。

## 大曲库（5 万首以上）

已用 52,000 首合成曲库（2,000 位艺术家、5,200 张专辑）测试，Navidrome 限制为
2 核 CPU、2 GB 内存，结果见 [PROJECT_STATUS.md](../PROJECT_STATUS.md)。部署建议：

- 首次扫描在 HDD 上会明显慢于测试值（测试文件很小），可能需要几十分钟，属正常。
  扫描期间可以正常播放，已扫描的部分会陆续出现。
- `DATA_DIR` 放在 SSD/缓存卷上更好：它是 SQLite 数据库，随机读写多。
- 日常增量扫描（`ND_SCANSCHEDULE: 1h`）只处理变化的文件夹，5 万首无变化时约 1 秒。
- 想在真实 NAS 上复测，用 `tests/scale/`（独立的测试库，不要指向真实曲库）。

## 7. 手机

手机先装 Tailscale 并登录（在家只用局域网可以不装）。

**iPhone / iPad**：Safari 打开 `http://<NAS 的 Tailscale IP>:18090`，登录后点
“分享 → 添加到主屏幕”。

**安卓、手表、电脑**：安卓和手表的安装包在播放器“设置 → 升级和下载 App”里下载（第一个版本发布以后），
电子书阅读器用同一个安卓 App；电脑版在 `desktop/`。App 登录时填两个地址：

- 在家：`192.168.x.x:18090`
- 在外面：`<NAS 的 Tailscale IP>:18090`

之后自动切换，见 [手机客户端方案](../04-手机客户端方案.md)。

## 8. 远程访问：Tailscale Serve

确认局域网正常后，在 NAS 上：

```sh
tailscale serve --bg 18090
tailscale serve status
```

用生成的 `https://nas-name.tailnet-name.ts.net` 从外网手机访问。不要把 QNAP 管理界面或 18090 端口直接映射到公网。

## 故障排查

| 现象 | 处理 |
|---|---|
| `port is already allocated` / `address already in use` | 端口被占用，用上面的 `netstat` 找空闲端口，在 `.env` 改 `WEB_PORT` 后重新 `docker compose up -d` |
| 日志里说数据目录不能写 | `DATA_DIR` 所有者与 `PUID`/`PGID` 不一致，重新 `chown` |
| 登录成功但没有歌 | 扫描尚未完成；看 `docker compose logs music` |
| 部分歌曲缺失 | 该账号对文件无读权限，或格式不被支持 |
| 登录提示“用户名或密码错误” | 管理员可在 设置 → 家人账号 里给别人改密码 |
| 更新代码后页面没变 | 浏览器强制刷新；网页先用缓存打开，新版在第二次打开时生效 |

## 升级与回滚

1. 备份 `DATA_DIR`。
2. 更新代码（`git pull`）。
3. `docker compose up -d --build --remove-orphans`。
4. 回归第 6 步清单。
5. 有问题就退回原来的代码版本，恢复 `DATA_DIR` 备份后重启。

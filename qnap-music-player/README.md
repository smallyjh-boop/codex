# QNAP Music Player

自己用的音乐软件：歌放在 QNAP 上，手机、电脑、手表都能听，并按你的口味每天推荐。

## 功能

| 菜单 | 有什么 |
|---|---|
| 推荐 | 今日推荐、你可能喜欢、好久没听、最近常听、这个时段常听、新加的歌、常听的歌手；写一句话生成歌单 |
| 歌曲 | 全部歌曲一张表；按歌手、类型、专辑、年代、目录、收藏、缓存筛选；全选、批量播放、加到歌单、缓存 |
| 歌单 | 新建、改名、删除、加歌、移出；存在 NAS 上，每台设备一样 |
| 播放页 | 上下首、随机、循环、收藏、队列、相似歌曲、加到歌单、不想听；放完自动接着推荐 |
| 设置 | 在家 / Tailscale 地址、音质、缓存音质和空间、更新曲库、退出 |

推荐怎么算、数据放在哪里，见 [06-智能推荐.md](06-智能推荐.md)。

## 各端

| 端 | 目录 | 说明 |
|---|---|---|
| 网页 / iPhone | `web/` | 添加到主屏幕使用；可缓存歌曲，断网打开需要 HTTPS |
| 安卓手机 | `android-app/app` | 后台播放，在家 / Tailscale 自动切换，缓存到手机 |
| 三星手表 | `android-app/wear` | 单独播放，缓存到手表，见 [手表说明](android-app/手表.md) |
| Windows 电脑 | `desktop/` | 托盘、媒体键，在家 / Tailscale 自动切换，缓存 |
| NAS | `deploy/` | Navidrome 和网页的 Docker 部署，支持多个音乐目录 |

手机、电脑、iPhone 用的是同一套界面（`web/`）；手表单独做。`demo/` 把界面打成一个
不需要 NAS 的演示网页，`tests/` 是自动化测试，`android/` 是早期 Flutter 源码，从未编译，
已由 `android-app/` 取代。

目标 NAS：QNAP TS-453D（Intel Celeron J4125，x86_64，QTS 5.211.3683）。

## 推荐架构

```text
安卓手机 ─┐
手表 ─────┤
电脑 ─────┼─ Subsonic API ─ Navidrome ─ /share/Music 等目录（只读）
iPhone ───┘        │
                   ├─ 曲库索引、收藏、歌单、播放次数
                   ├─ 转码
                   └─ Tailscale（在外面用）
```

Tailscale 只负责访问与传输，不进入业务代码。播放器应把服务器地址当作可配置
端点，并支持以下形式：

```text
http://192.168.1.10:4533
https://nas-name.tailnet-name.ts.net
https://music.example.com
```

## 进度

做了什么、测了什么、没测什么，见 [PROJECT_STATUS.md](PROJECT_STATUS.md)。

详见[候选项目与架构决策](01-开源基线与架构决策.md)和[手机客户端方案](04-手机客户端方案.md)。

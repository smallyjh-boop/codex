# QNAP Music Player

面向 QNAP 曲库的轻量音乐服务与多端播放器。

## 目标设备

| 项目 | 已确认 |
|---|---|
| NAS | QNAP TS-453D |
| CPU | Intel Celeron J4125，x86_64 |
| QTS | 5.211.3683 |
| 服务端路线 | Docker + Navidrome + 服务端转码 |

该架构可直接使用 x86_64 Linux 容器。部署前仍需确认 Container Station
已安装、音乐共享路径可读，以及容器数据目录具有持久化写权限。

## 当前交付

本目录已包含可运行的 Web/PWA、NAS 部署文件、Android WebView 壳、Flutter
原生客户端源码和自动化测试。完整进度与未验证项见
[PROJECT_STATUS.md](PROJECT_STATUS.md)。

| 目录 | 内容 |
|---|---|
| `web/` | 已实现的响应式 Web 播放器 |
| `deploy/` | Navidrome 与 Web 的 Docker 部署 |
| `android/` | Flutter 原生客户端源码 |
| `android-shell/` | 可快速验证 NAS 的原生 WebView 壳 |
| `tests/` | 模拟 Subsonic 端到端测试 |

## 产品边界

| 端 | 首版形态 | 目标 |
|---|---|---|
| Android | 原生 Flutter 客户端 | 后台播放、离线缓存、局域网优先 |
| iPhone / iPad | 响应式 Web App | 打开即用、安装到主屏幕、在线播放 |
| NAS | Docker 容器 | 只读挂载音乐目录，提供 Subsonic API 与 Web UI |

首版不直接调用 Music Station 的私有 CGI。客户端统一使用 Subsonic
兼容协议，数据源与播放器解耦；后续是否支持 Music Station 不影响客户端。

## 选型结论

**NAS 基线：Navidrome。**

- 单二进制 Go 服务，常驻内存较低，适合 QNAP。
- 已有成熟的 Subsonic 兼容 API、SQLite 索引和 Web 播放器。
- Docker 部署简单，可只读挂载`/share/Music`。
- 不需要先自研索引服务就能验证真实曲库、转码和移动端播放。

**Web 基线：先交付自有轻量实现，Aonsoku 作为后续评估项。**

- 当前 Web 端已实现登录、最近专辑、专辑详情、搜索、队列与媒体控制。
- iOS Safari 可以直接访问`*.ts.net`的 HTTPS 服务，无需原生播放器即可先行验证。
- Web 端不是完整离线播放器；iOS 首版只承诺在线播放。
- Aonsoku 的许可证与功能尚未在线核验，获取源码前必须先确认。

**Android 基线：新 Flutter 客户端。**

- 使用`just_audio`和`audio_service`，接入系统媒体通知与锁屏控制。
- 使用`drift`保存曲库、播放列表和缓存元数据。
- 先实现 Subsonic 的最小可用子集，不复制服务器管理后台。
- 离线固定下载与 LRU 缓存放在 Android 版本，Web 端不承担完整离线职责。

## 推荐架构

```text
Android Flutter ─┐
                 ├─ Subsonic API ─ Navidrome ─ /share/Music (read-only)
iOS Safari/Web ──┘        │
                          ├─ SQLite index
                          ├─ transcode cache (optional)
                          └─ Tailscale Serve (HTTPS)
```

Tailscale 只负责访问与传输，不进入业务代码。播放器应把服务器地址当作可配置
端点，并支持以下形式：

```text
http://192.168.1.10:4533
https://nas-name.tailnet-name.ts.net
https://music.example.com
```

## 推荐里程碑

| 阶段 | 时间预算 | 验收标准 |
|---|---:|---|
| M0 可行性 | 0.5 天 | Docker 服务启动；浏览器能登录、搜歌并播放 |
| M1 Android MVP | 3–5 天 | 登录、浏览、搜索、播放、队列、通知栏控制 |
| M2 离线播放 | 4–7 天 | 固定下载、断点续传、离线启动、播放进度恢复 |
| M3 发布整理 | 2–4 天 | 自动构建、签名说明、隐私说明、部署 Runbook |

不要在 M0 之前编写缓存、同步或 Music Station 适配器。先证明真实 NAS 和真实
曲库能够被 Navidrome 正确索引，再优化移动端。

## 暂不采用

- **直接逆向 Music Station CGI**：升级脆弱，接口未公开，不应作为主路径。
- **自研 Go 索引服务作为首版**：会把产品验证时间浪费在重复实现上。
- **默认打包 libmpv**：体积增长明显；DSD/APE 等特殊情况交给服务端转码。
- **首版追求 iOS 长时间离线**：Web 存储会被系统回收，不能作出可靠承诺。

## 已完成的验证

本地模拟 Subsonic 服务的 Playwright 手机视口测试已通过：

```json
{"result":"E2E_OK","albums":2,"playback":"Lights","search":"Sunrise"}
```

测试覆盖登录、专辑列表、专辑播放、音频开始推进和搜索。Web 端所有资源均返回
HTTP 200，JavaScript 与测试脚本通过语法检查。

## 尚未验证

- 本机没有 Flutter、JDK 与 Android SDK，原生工程尚未编译成 APK。
- 没有你的 QNAP 地址、曲库和 Tailscale 环境，尚未完成真实设备联调。
- Navidrome、Gonic、Aonsoku 的许可证与最新发布状态尚未在线核验。

因此目前可以立即部署和验证 Web 端；Android 需要先补齐构建工具。

## 继续开发前必须确认

1. NAS CPU 架构和可运行的 Docker 版本。
2. 曲库实际路径、数量、格式和是否存在多艺术家/多碟结构。
3. 家庭宽带上行速度。
4. 是否允许 Navidrome 生成并保存转码缓存。
5. Aonsoku 与 Navidrome 的实际许可证和发布方式。
6. 是否需要保留 Music Station 作为独立数据的兼容源。

详见[候选项目与架构决策](01-开源基线与架构决策.md)。

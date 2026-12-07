# Android 实现路线

## 当前状态

已交付两套 Android 工程：

- `android-shell/`：原生 WebView 壳，便于马上验证 NAS Web 地址。
- `android/`：Flutter 客户端源码，包含登录、曲库、专辑、搜索、媒体播放
  和顺序下载实现。

当前机器没有 Flutter、JDK 或 Android SDK，因此这两套原生工程尚未在本机
编译。Web 客户端已经通过真实浏览器端到端测试。

## 工程结构

```text
app/
  lib/
    core/
      endpoints/
      errors/
      preferences/
    data/
      db/
      subsonic/
      cache/
    playback/
      audio_handler.dart
      queue_controller.dart
    features/
      login/
      library/
      album/
      artist/
      search/
      downloads/
      settings/
```

## Subsonic 最小接口集

首版只实现实际用到的端点：

| 能力 | Subsonic 端点 |
|---|---|
| 登录验证 | `ping.view` |
| 曲库扫描 | `getMusicFolders`、`getIndexes` |
| 专辑列表 | `getAlbumList2` |
| 专辑详情 | `getAlbum` |
| 艺术家 | `getArtists`、`getArtist` |
| 搜索 | `search3` |
| 播放 | `stream` |
| 封面 | `getCoverArt` |
| 播放列表 | 按服务端能力逐步增加 |

所有请求通过一个源适配器发出，界面层不直接拼接 Subsonic 查询参数。

## 播放器状态

播放器应区分：

- **队列状态**：当前曲目、下一首、播放模式、随机状态。
- **播放状态**：加载、缓冲、播放、暂停、完成、失败。
- **来源状态**：LAN、远程、缓存文件、不可用。
- **持久状态**：上次曲目、队列与位置。

状态机不得把“端点成功连接”等同于“音频成功播放”。只有在播放器报告
`playing`后才更新实际播放状态。

## 缓存顺序

首版先做流式播放，再做固定下载：

1. 服务器流式播放。
2. 内存预读下一首。
3. 普通 LRU 缓存。
4. 用户固定下载。

不要一开始同时实现四级缓存。先确认播放器、HTTP Range 和服务端兼容性，再增加
磁盘层。

## 下载文件要求

- 使用临时`.part`文件。
- 写入后执行`flush`，完成校验后原子改名。
- 服务端支持 ETag 时记录 ETag；不支持时记录大小和最后修改时间。
- 不把半成品文件暴露给播放器。
- 删除缓存和删除固定下载是两个独立操作。

## 包体策略

- 不默认加入 libmpv 或大型本地转码库。
- 使用 Android App Bundle，按架构分发。
- 检查音频插件是否重复引入解码器或 FFmpeg。
- 正式包开启 R8 和资源压缩后再测量真实体积。
- 不把曲库、封面或演示音频打进安装包。

## 测试

至少覆盖：

- 登录成功、错误密码、服务器离线。
- LAN 到远程端点的切换。
- 连续下一首和队列末尾。
- 通知栏、锁屏和耳机按键。
- 进程被杀后的播放状态恢复。
- 下载被中断后的续传。
- 服务器删除文件后的缓存失效。

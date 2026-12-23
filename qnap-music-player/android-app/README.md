# 安卓手机和手表 App

方案和操作说明见 [04-手机客户端方案.md](../04-手机客户端方案.md)。

- 界面是 `../web`，编译时自动打包进 App；改网页后重新编译即可。
- 播放、通知栏、锁屏、网络切换、缓存在 `core/`，手机和手表共用；`app/` 是手机，`wear/` 是[手表](手表.md)。

## 编译

需要 JDK 17+、Android SDK 35、Gradle 8.11+，并设置 `ANDROID_HOME`：

```sh
gradle :core:testDebugUnitTest :app:assembleDebug :wear:assembleDebug
```

产物：`app/build/outputs/apk/debug/app-debug.apk` 和 `wear/build/outputs/apk/debug/wear-debug.apk`
（测试版）。正式版由 GitHub 打包、NAS 签名，见 [09](../09-核对歌词与升级.md)。手机和手表必须用同一个签名，否则互相找不到。

界面和安卓之间的对接由 `../tests/player.mjs` 的“安卓 App”部分检查，不需要手机。

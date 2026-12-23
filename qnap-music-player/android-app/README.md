# 安卓 App

方案和操作说明见 [04-手机客户端方案.md](../04-手机客户端方案.md)。

- 界面是 `../web`，编译时自动打包进 App；改网页后重新编译即可。
- 播放、通知栏、锁屏、网络切换在 `app/src/main/java/dev/qnapmusic/app/`。

## 编译

需要 JDK 17+、Android SDK 35、Gradle 8.11+，并设置 `ANDROID_HOME`：

```sh
gradle :app:testDebugUnitTest :app:assembleDebug
```

产物：`app/build/outputs/apk/debug/app-debug.apk`（测试版，没有正式签名）。

界面和安卓之间的对接由 `../tests/player.mjs` 的“安卓 App”部分检查，不需要手机。

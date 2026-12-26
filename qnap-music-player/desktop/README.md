# 电脑版

界面就是 `../web`，加上电脑需要的：在家 / Tailscale 地址自动切换、关窗后留在托盘继续放、
键盘媒体键、打开后接着上次放、把歌缓存到电脑、播放电脑里的歌（[说明](../10-本机音乐.md)）。

```sh
npm install
npm start          # 直接运行
npm run build      # 生成 dist/QNAP Music-win32-x64.zip
```

用法：在网页 设置 → 升级和下载 App 里点“下载电脑版（Windows）”，解压 zip，运行 `QNAP Music.exe`。没有代码签名，Windows 第一次会提示“未知发布者”。

之后自动升级：`start.js` 打开 `versions/` 里最新的版本，两次打不开就退回自带的。新版本从自己的 NAS 取（`update.js`），用 NAS 的钥匙验签，第一次见到的钥匙会记住。Electron 本身换版本时（`package.json` 的 `shell` 加一）要重新下载 zip。

`node pack.js <目录>` 生成升级包，发版流程会自动做。

测试：`NODE_PATH=$(npm root -g) xvfb-run -a node test.cjs`（Linux）。

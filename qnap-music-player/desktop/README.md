# 电脑版

界面就是 `../web`，加上电脑需要的：在家 / Tailscale 地址自动切换、关窗后留在托盘继续放、
键盘媒体键、打开后接着上次放、把歌缓存到电脑、播放电脑里的歌（[说明](../10-本机音乐.md)）。

```sh
npm install
npm start          # 直接运行
npm run build      # 生成 dist/QNAP Music-win32-x64.zip
```

用法：解压 zip，运行 `QNAP Music.exe`。没有代码签名，Windows 第一次会提示“未知发布者”。

测试：`NODE_PATH=$(npm root -g) xvfb-run -a node test.cjs`（Linux）。

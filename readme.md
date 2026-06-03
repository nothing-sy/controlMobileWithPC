# Android Remote Control

通过网页 USB 连接控制安卓手机 — 实时屏幕镜像与远程操控。

## 功能

- 📱 实时屏幕镜像（基于 scrcpy，延迟 35-70ms）
- 👆 鼠标点击/拖拽模拟触控操作
- ⌨️ 键盘输入映射
- 🎮 导航按钮（Home、Back、Recent、电源、音量）
- 🔄 屏幕旋转

## 前置要求

1. **Node.js** 16+
2. **ADB** — 下载 [Android SDK Platform Tools](https://developer.android.com/studio/releases/platform-tools) 并加入 PATH
3. **scrcpy-server** — 从 [scrcpy Releases](https://github.com/Genymobile/scrcpy/releases) 下载 `scrcpy-server`，放到 `vendor/` 目录
4. **安卓手机** — 开启 USB 调试模式（设置 → 开发者选项 → USB 调试）
5. **浏览器** — Chrome 或 Edge（需要 Media Source Extensions 支持）

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 下载 scrcpy-server
# 从 https://github.com/Genymobile/scrcpy/releases 下载最新版 scrcpy-server
# 放到 vendor/scrcpy-server（无后缀）

# 3. USB 连接手机，确保 USB 调试已开启

# 4. 检查环境
npm run check-adb

# 5. 启动服务
npm start
```

然后浏览器打开 http://localhost:3000

## 使用说明

1. 用 USB 线连接手机到电脑
2. 手机弹出 USB 调试授权时，点击「允许」
3. 网页上选择设备，点击「连接设备」
4. 手机屏幕画面会出现在网页中
5. 在画面上点击/滑动即可控制手机

## 项目结构

```
├── server/
│   ├── index.js              # Express + WebSocket 服务入口
│   ├── adb-client.js         # ADB 设备管理（adbkit 封装）
│   ├── scrcpy-server.js      # scrcpy-server 启停与协议握手
│   └── connection-manager.js # 视频流转发 + 控制消息中继
├── public/
│   ├── index.html            # 主页面
│   ├── style.css             # 样式
│   └── js/
│       ├── app.js            # 前端应用入口
│       ├── video-player.js   # H.264 MSE 视频播放器
│       └── device-control.js # 触控/键盘事件捕获与编码
├── vendor/
│   └── scrcpy-server         # scrcpy-server 二进制
└── scripts/
    └── check-adb.js          # 环境检查脚本
```

## 技术架构

```
Android 手机  ←─USB/ADB─→  Node.js 服务  ←─WebSocket─→  浏览器
scrcpy-server                端口转发                     MSE 播放器
(屏幕采集+输入注入)          控制消息中继                  触控事件捕获
```

- **scrcpy-server** 在手机上采集 H.264 视频流，延迟极低
- **Node.js** 通过 ADB 端口转发连接 scrcpy，将视频流和控制消息通过 WebSocket 中继
- **浏览器** 用 Media Source Extensions 解码 H.264 并实时播放

## License

MIT

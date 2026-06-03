# Android Remote Control

通过网页 USB 连接控制安卓手机 — 实时屏幕镜像与远程操控。

## 功能

- 📱 实时屏幕镜像（基于 scrcpy，延迟 35-70ms）
- 👆 鼠标点击/拖拽模拟触控操作
- ⌨️ 键盘输入映射
- 🎮 导航按钮（Home、Back、Recent、电源、音量）
- 🔄 屏幕旋转

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 准备 vendor 目录

项目依赖两个工具放在 `vendor/` 目录下：

- **adb.exe** — ADB 调试工具
- **scrcpy-server** — 屏幕采集服务端

最简单的方式：从 [scrcpy Releases](https://github.com/Genymobile/scrcpy/releases) 下载 Windows 版压缩包（`scrcpy-win64-vX.XX.zip`），解压后将 **所有文件** 放入 `vendor/` 目录。

目录结构应如下：

```
vendor/
├── adb.exe              ← ADB 工具
├── scrcpy-server        ← 采集服务端（核心）
├── scrcpy.exe           ← 不需要，但放着没关系
└── ...其他 dll 文件
```

> 如果系统 PATH 中已有 adb，vendor 目录里只需要 `scrcpy-server` 即可。

### 3. 手机设置

在安卓手机上操作：

1. **开启开发者选项**：设置 → 关于手机 → 连续点击「版本号」7 次
2. **开启 USB 调试**：设置 → 开发者选项 → 打开「USB 调试」
3. **USB 连接电脑**：用数据线连接手机和电脑
4. **切换 USB 模式**：手机下拉通知栏，将 USB 连接模式从「仅充电」改为 **「文件传输 / MTP」**
5. **允许调试授权**：手机弹出「允许 USB 调试？」对话框时，勾选「始终允许」，点击 **「允许」**

### 4. 检查连接

```bash
# 方式一：用项目脚本检查
npm run check-adb

# 方式二：手动检查
cd vendor
./adb.exe devices
```

应该看到类似输出：

```
List of devices attached
XXXXXXXX    device
```

如果显示 `unauthorized`，说明手机上还没点「允许 USB 调试」。如果列表为空，参考下方[常见问题](#常见问题)。

### 5. 启动服务

```bash
npm start
```

浏览器打开 **http://localhost:3000** ，选择设备 → 点击「连接设备」→ 即可看到手机画面并操控。

## 使用说明

| 操作 | 说明 |
|------|------|
| 鼠标左键点击 | 模拟触屏点击 |
| 鼠标左键拖拽 | 模拟滑动 |
| 鼠标滚轮 | 模拟滚动 |
| 键盘按键 | 映射到手机按键（字母、数字、方向键等） |
| 控制栏按钮 | Home / 返回 / 最近任务 / 电源 / 音量 / 旋转 |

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
│   ├── adb.exe               # ADB 工具（Windows）
│   └── scrcpy-server         # scrcpy 服务端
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

## 常见问题

### 找不到设备（adb devices 列表为空）

1. **确认 USB 模式**：手机下拉通知栏 → USB 连接 → 切换为 **「文件传输 / MTP」**（不能是「仅充电」）
2. **确认授权**：手机上是否弹出了「允许 USB 调试」对话框？如果没有，拔掉数据线重连
3. **重启 ADB 服务**：
   ```bash
   cd vendor
   ./adb.exe kill-server
   ./adb.exe start-server
   ./adb.exe devices
   ```
4. **换数据线**：有些线只能充电不能传输数据，请使用支持数据传输的线
5. **换 USB 口**：尝试电脑背面的 USB 口（主板直出），避免使用集线器

### 设备显示 unauthorized

手机上弹出授权对话框时，点「允许」。如果没有弹出，执行：
```bash
./adb.exe kill-server && ./adb.exe start-server
```
然后重新插拔 USB 线。

### 设备显示 offline

```bash
./adb.exe disconnect
./adb.exe kill-server
./adb.exe start-server
```
重新插拔 USB 线。

### 连接后黑屏/无画面

- 确认 `vendor/scrcpy-server` 文件存在且大小 > 100KB
- 确认使用 Chrome 或 Edge 浏览器
- 按 F12 打开开发者工具，查看 Console 是否有报错

## License

MIT

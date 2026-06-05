# Android Remote Control

通过浏览器和 USB 连接控制安卓手机，提供实时屏幕镜像、鼠标触控、键盘映射和常用导航按键。

项目基于 ADB 与 `scrcpy-server` v4.0。Node.js 服务负责启动手机端采集进程、转发 H.264 视频帧和控制消息；浏览器端通过 WebSocket 接收数据，并使用 WebCodecs 解码渲染。

## 功能

- 实时屏幕镜像：基于 `scrcpy-server` 输出 H.264 视频流。
- 鼠标控制：支持点击、拖拽滑动、滚轮滚动。
- 键盘映射：支持字母、数字、方向键、回车、删除等常用按键。
- 快捷控制：Home、返回、最近任务、电源、音量、旋转屏幕。
- 设备监听：设备插拔后自动刷新可连接设备列表。

## 环境要求

- Node.js 18+。
- Chrome 94+ 或 Edge 94+，浏览器需要支持 WebCodecs。
- 安卓手机已开启开发者选项和 USB 调试。
- ADB 可用：可以放在 `vendor/adb.exe`，也可以安装到系统 `PATH`。
- `vendor/scrcpy-server` 必须来自 scrcpy v4.0，并保持文件名为 `scrcpy-server`。

> 当前服务端启动参数固定为 `SCRCPY_VERSION = 4.0`。如果更换其他版本的 `scrcpy-server`，可能需要同步调整协议参数。

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 准备 `vendor/`

项目运行至少需要：

- `vendor/scrcpy-server`：手机端屏幕采集和输入注入服务。
- `vendor/adb.exe`：可选。如果系统 `PATH` 已有 `adb`，可以不放。

推荐从 [scrcpy Releases](https://github.com/Genymobile/scrcpy/releases) 下载 v4.0 的 Windows 压缩包，解压后将 `scrcpy-server` 放到 `vendor/` 目录。如果需要随项目携带 ADB，也可以把 `adb.exe` 一并放入。

目录示例：

```text
vendor/
├── adb.exe
├── scrcpy-server
└── ...其他 scrcpy/adb 相关文件
```

### 3. 配置手机

1. 打开「设置」→「关于手机」，连续点击「版本号」7 次以开启开发者选项。
2. 打开「设置」→「开发者选项」→「USB 调试」。
3. 用支持数据传输的数据线连接电脑。
4. 将 USB 模式切换为「文件传输 / MTP」。
5. 手机上出现「允许 USB 调试？」时，点击「允许」。

### 4. 检查连接

```bash
npm run check-adb
```

也可以手动检查：

```bash
adb devices
```

正常情况下会看到：

```text
List of devices attached
XXXXXXXX    device
```

如果显示 `unauthorized`，需要在手机上允许 USB 调试授权；如果列表为空，优先检查数据线、USB 模式和驱动。

### 5. 启动服务

```bash
npm start
```

浏览器打开 `http://localhost:3000`，选择设备后点击「连接设备」即可开始镜像和控制。

默认端口是 `3000`，可以通过环境变量调整：

```bash
PORT=8080 npm start
```

Windows PowerShell：

```powershell
$env:PORT=8080; npm start
```

## 使用说明

| 操作 | 说明 |
| --- | --- |
| 鼠标左键点击 | 模拟触屏点击 |
| 鼠标左键拖拽 | 模拟滑动 |
| 鼠标滚轮 | 模拟滚动 |
| 键盘按键 | 映射到 Android KeyCode |
| 控制栏按钮 | Home / 返回 / 最近任务 / 电源 / 音量 / 旋转 |

## 可用脚本

```bash
npm start
```

启动 Express + WebSocket 服务。

```bash
npm run check-adb
```

检查本机 ADB、设备连接状态和 `vendor/scrcpy-server` 是否存在。

> `check-adb` 当前调用的是系统 `PATH` 中的 `adb`。如果只在 `vendor/` 中放了 `adb.exe`，请直接运行 `vendor\adb.exe devices` 或先把 `vendor/` 加入 `PATH`。

## 项目结构

```text
├── server/
│   ├── index.js              # Express + WebSocket 服务入口
│   ├── adb-client.js         # ADB 设备管理与 scrcpy 启动
│   ├── scrcpy-server.js      # scrcpy socket 握手与连接管理
│   └── connection-manager.js # 视频帧转发和控制消息编码
├── public/
│   ├── index.html            # 主页面
│   ├── style.css             # 页面样式
│   └── js/
│       ├── app.js            # 前端应用入口和 WebSocket 管理
│       ├── video-player.js   # WebCodecs H.264 解码与 Canvas 渲染
│       └── device-control.js # 鼠标/键盘事件捕获与坐标映射
├── scripts/
│   └── check-adb.js          # 环境检查脚本
├── vendor/
│   ├── adb.exe               # 可选，本地 ADB 工具
│   └── scrcpy-server         # 必需，scrcpy v4.0 服务端
├── package.json
└── readme.md
```

## 技术架构

```text
Android 手机      ← USB / ADB →      Node.js 服务      ← WebSocket →      浏览器
scrcpy-server                         端口转发                          WebCodecs
屏幕采集 / 输入注入                   视频帧和控制消息中继               Canvas 渲染 / 事件捕获
```

核心流程：

1. 服务端通过 ADB 将 `vendor/scrcpy-server` 推送到手机。
2. 服务端建立本地 TCP 端口到手机 `localabstract:scrcpy_<scid>` 的转发。
3. `scrcpy-server` 输出 H.264 视频帧，并接收控制 socket 上的输入消息。
4. Node.js 将视频帧封装后通过 WebSocket 发给浏览器。
5. 浏览器使用 WebCodecs 解码 H.264，并把鼠标、键盘事件编码后发回服务端。

## 常见问题

### 找不到设备

1. 确认手机 USB 模式是「文件传输 / MTP」，不是「仅充电」。
2. 确认手机上已允许 USB 调试授权。
3. 尝试重新插拔数据线，或更换支持数据传输的数据线。
4. 尝试使用主板直连 USB 口，避免使用集线器。
5. 重启 ADB：

```bash
adb kill-server
adb start-server
adb devices
```

### 设备显示 `unauthorized`

在手机授权弹窗中点击「允许」。如果弹窗没有出现，可以先撤销 USB 调试授权，再重新插拔数据线。

```bash
adb kill-server
adb start-server
adb devices
```

### 设备显示 `offline`

```bash
adb disconnect
adb kill-server
adb start-server
adb devices
```

然后重新插拔 USB 线。

### 启动时报 `vendor/scrcpy-server` 不存在

下载 scrcpy v4.0 的发布包，取出其中的 `scrcpy-server` 文件并放到 `vendor/` 目录。文件名需要保持为 `scrcpy-server`，不要加扩展名。

### 连接后黑屏或无画面

- 确认使用 Chrome 或 Edge，并且浏览器支持 WebCodecs。
- 确认 `vendor/scrcpy-server` 是 v4.0 版本。
- 打开浏览器开发者工具查看 Console 中的 `VideoPlayer` 日志。
- 查看终端中 `scrcpy-server`、`ConnectionManager` 的日志，确认是否持续转发视频帧。

## License

ISC

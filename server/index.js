const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');
const adbClient = require('./adb-client');
const connectionManager = require('./connection-manager');

const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// 静态文件服务
app.use(express.static(path.resolve(__dirname, '..', 'public')));

// ========== REST API ==========

// 获取已连接设备列表
app.get('/api/devices', async (req, res) => {
    try {
        const devices = await adbClient.listDevices();
        // 获取每个设备的详细信息
        const enriched = [];
        for (const device of devices) {
            if (device.state === 'device') {
                try {
                    const props = await adbClient.getDeviceProps(device.serial);
                    enriched.push({ ...device, ...props });
                } catch (_) {
                    enriched.push(device);
                }
            } else {
                enriched.push(device);
            }
        }
        res.json({ devices: enriched });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ========== WebSocket ==========

const deviceClients = new Set();

wss.on('connection', (ws) => {
    console.log('[WS] Client connected');
    deviceClients.add(ws);

    // 所有消息处理委托给 connectionManager
    connectionManager.handleConnection(ws);

    ws.on('close', () => {
        console.log('[WS] Client disconnected');
        deviceClients.delete(ws);
    });

    ws.on('error', (err) => {
        console.error('[WS] Error:', err.message);
    });
});

// ========== 设备变更通知 ==========

adbClient.trackDevices((devices) => {
    const msg = JSON.stringify({ type: 'devices_changed', data: devices });
    for (const client of deviceClients) {
        if (client.readyState === 1) {
            client.send(msg);
        }
    }
}).catch(err => {
    console.warn('[ADB] Device tracking failed:', err.message);
});

// ========== 启动前检查 ==========

function preFlightCheck() {
    // 检查 scrcpy-server 文件是否存在
    if (!adbClient.checkServerFile()) {
        console.error(`\n`);
        console.error(`  ╔═══════════════════════════════════════════════════════╗`);
        console.error(`  ║  ⚠️  错误: vendor/scrcpy-server 文件不存在!          ║`);
        console.error(`  ║                                                      ║`);
        console.error(`  ║  请下载 scrcpy-server v4.0 并放入 vendor/ 目录:      ║`);
        console.error(`  ║                                                      ║`);
        console.error(`  ║  下载地址:                                           ║`);
        console.error(`  ║  https://github.com/Genymobile/scrcpy/releases       ║`);
        console.error(`  ║                                                      ║`);
        console.error(`  ║  下载 scrcpy-server-v4.0 文件后重命名为:             ║`);
        console.error(`  ║  vendor/scrcpy-server                                ║`);
        console.error(`  ╚═══════════════════════════════════════════════════════╝`);
        console.error(`\n`);
        process.exit(1);
    }
}

// ========== 启动服务 ==========

preFlightCheck();

server.listen(PORT, () => {
    console.log(`\n`);
    console.log(`  ╔═══════════════════════════════════════════╗`);
    console.log(`  ║   Android Remote Control Server           ║`);
    console.log(`  ║   http://localhost:${PORT}                    ║`);
    console.log(`  ╚═══════════════════════════════════════════╝`);
    console.log(`\n  等待手机通过 USB 连接 (请确保已开启 USB 调试)...\n`);
});

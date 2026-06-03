const net = require('net');
const adbClient = require('./adb-client');

/**
 * scrcpy-server 连接管理
 *
 * scrcpy v4.0 协议 (tunnel_forward=true):
 * 1. 服务端监听 localabstract:scrcpy_<SCID>
 * 2. 客户端依次连接: video socket → control socket
 * 3. 第一个 socket 会先收到 1 字节 dummy byte (0x00)
 * 4. 第一个 socket 上接着发送设备元数据 (device name)
 * 5. Video socket: codec_meta(12B) + frames
 * 6. Control socket: 接收控制消息
 */
class ScrcpyServer {
    constructor() {
        this.activeConnections = new Map(); // serial → { videoSocket, controlSocket, port, serverProcess, scid }
    }

    /**
     * 启动 scrcpy 并建立连接
     */
    async start(serial, options = {}) {
        // 如果已有连接，先停止
        if (this.activeConnections.has(serial)) {
            await this.stop(serial);
        }

        // 生成 scid（31-bit 随机数，传给服务器和 socket 名都用十六进制）
        const scid = (require('crypto').randomBytes(4).readUInt32BE(0) & 0x7FFFFFFF);

        // 1. 推送 scrcpy-server.jar 到设备
        await adbClient.pushServer(serial);

        // 2. 清理旧的端口转发，建立新的
        await adbClient.removeForward(serial);
        const port = await adbClient.forward(serial, scid);

        // 3. 启动 scrcpy-server
        const serverProcess = await adbClient.startScrcpyServer(serial, scid, options);

        // 4. 等待并连接 video socket
        const videoSocket = await this._connectWithRetry(port);
        await this._readDummyByte(videoSocket, 'video');

        // 5. 连接 control socket（v4.0 只有第一个 socket 发 dummy byte）
        const controlSocket = await this._connectWithRetry(port);

        // 6. 两个 socket 都连上后，服务器才开始发设备信息和视频数据
        const deviceInfo = await this._readDeviceInfo(videoSocket);

        const connection = {
            videoSocket,
            controlSocket,
            port,
            serverProcess,
            deviceInfo,
            serial,
            scid,
        };

        this.activeConnections.set(serial, connection);

        // 监听断开
        videoSocket.on('close', () => {
            console.log(`[ScrcpyServer] Video socket closed for ${serial}`);
            this._cleanup(serial);
        });
        videoSocket.on('error', (err) => {
            console.error(`[ScrcpyServer] Video socket error for ${serial}:`, err.message);
            this._cleanup(serial);
        });

        console.log(`[ScrcpyServer] Connected to ${serial} (${deviceInfo.deviceName} ${deviceInfo.width}x${deviceInfo.height})`);
        return connection;
    }

    /**
     * 停止 scrcpy 连接
     */
    async stop(serial) {
        this._cleanup(serial);
        await adbClient.killScrcpyServer(serial);
        await adbClient.removeForward(serial);
    }

    /**
     * 获取活跃连接
     */
    getConnection(serial) {
        return this.activeConnections.get(serial);
    }

    /**
     * 连接到转发的端口（带重试）
     */
    _connectWithRetry(port, maxRetries = 10, delay = 500) {
        return new Promise((resolve, reject) => {
            let attempts = 0;

            const tryConnect = () => {
                const socket = net.connect({ port, host: '127.0.0.1' }, () => {
                    resolve(socket);
                });

                socket.on('error', (err) => {
                    attempts++;
                    if (attempts >= maxRetries) {
                        reject(new Error(`Failed to connect to port ${port} after ${maxRetries} attempts: ${err.message}`));
                        return;
                    }
                    setTimeout(tryConnect, delay);
                });
            };

            tryConnect();
        });
    }

    /**
     * 读取 dummy byte (scrcpy 协议握手)
     */
    _readDummyByte(socket, label) {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error(`Timeout reading dummy byte on ${label} socket`));
            }, 5000);

            const handler = (data) => {
                clearTimeout(timeout);
                socket.removeListener('data', handler);
                const dummy = data.readUInt8(0);
                if (dummy !== 0) {
                    console.warn(`[ScrcpyServer] Unexpected dummy byte on ${label}: ${dummy}`);
                }
                // 如果数据超过 1 字节，放回剩余数据
                if (data.length > 1) {
                    socket.unshift(data.slice(1));
                }
                resolve();
            };

            socket.once('data', handler);
        });
    }

    /**
     * 读取设备信息 (scrcpy v2 设备元数据)
     *
     * 格式:
     *   [64 bytes] 设备名称 (null-padded)
     *   [4 bytes]  视频编码 ID (big-endian int32)
     *   [4 bytes]  视频宽度 (big-endian int32)
     *   [4 bytes]  视频高度 (big-endian int32)
     */
    _readDeviceInfo(socket) {
        return new Promise((resolve, reject) => {
            const DEVICE_NAME_SIZE = 64;
            const CODEC_META_SIZE = 12; // codecId(4) + width(4) + height(4)
            const TOTAL_SIZE = DEVICE_NAME_SIZE + CODEC_META_SIZE;

            let buffer = Buffer.alloc(0);

            const timeout = setTimeout(() => {
                reject(new Error('Timeout reading device info'));
            }, 10000);

            const handler = (data) => {
                buffer = Buffer.concat([buffer, data]);

                if (buffer.length >= TOTAL_SIZE) {
                    clearTimeout(timeout);
                    socket.removeListener('data', handler);

                    // 放回多余数据
                    if (buffer.length > TOTAL_SIZE) {
                        socket.unshift(buffer.slice(TOTAL_SIZE));
                    }

                    const nameBuf = buffer.slice(0, DEVICE_NAME_SIZE);
                    // 找到 null 终止符
                    const nullIdx = nameBuf.indexOf(0);
                    const deviceName = nameBuf.slice(0, nullIdx !== -1 ? nullIdx : DEVICE_NAME_SIZE).toString('utf-8');

                    const codecId = buffer.readInt32BE(DEVICE_NAME_SIZE);
                    const width = buffer.readInt32BE(DEVICE_NAME_SIZE + 4);
                    const height = buffer.readInt32BE(DEVICE_NAME_SIZE + 8);

                    resolve({
                        deviceName,
                        codecId, // 0x68323634 = "h264"
                        width,
                        height,
                    });
                }
            };

            socket.on('data', handler);
        });
    }

    /**
     * 清理连接资源
     */
    _cleanup(serial) {
        const conn = this.activeConnections.get(serial);
        if (!conn) return;

        try {
            if (conn.videoSocket && !conn.videoSocket.destroyed) {
                conn.videoSocket.destroy();
            }
        } catch (_) { /* ignore */ }

        try {
            if (conn.controlSocket && !conn.controlSocket.destroyed) {
                conn.controlSocket.destroy();
            }
        } catch (_) { /* ignore */ }

        this.activeConnections.delete(serial);
        console.log(`[ScrcpyServer] Cleaned up connection for ${serial}`);
    }
}

module.exports = new ScrcpyServer();

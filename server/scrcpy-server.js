const net = require('net');
const adbClient = require('./adb-client');

/**
 * scrcpy-server 连接管理
 *
 * scrcpy v4.0 协议 (tunnel_forward=true):
 * 1. 服务端监听 localabstract:scrcpy_<SCID>
 * 2. 客户端依次连接: video socket → control socket
 * 3. 第一个 socket (video) 会先收到 1 字节 dummy byte (0x00)
 * 4. video socket 上接着发送设备名称 (64 字节, null-padded)
 * 5. video socket 上发送编码元数据: codec_id (4B) + width (4B) + height (4B)
 * 6. video socket: 帧数据 (12B header: PTS+flags 8B + size 4B + payload)
 * 7. Control socket: 接收控制消息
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

        console.log(`[ScrcpyServer] Starting connection for ${serial} (scid=${scid})`);

        // 1. 推送 scrcpy-server.jar 到设备
        console.log(`[ScrcpyServer] Step 1/6: Pushing scrcpy-server to device...`);
        await adbClient.pushServer(serial);

        // 2. 清理旧的端口转发，建立新的
        console.log(`[ScrcpyServer] Step 2/6: Setting up port forwarding...`);
        await adbClient.removeForward(serial);
        const port = await adbClient.forward(serial, scid);

        // 3. 启动 scrcpy-server
        console.log(`[ScrcpyServer] Step 3/6: Starting scrcpy-server process...`);
        const serverProcess = await adbClient.startScrcpyServer(serial, scid, options);

        // 4. 等待并连接 video socket
        console.log(`[ScrcpyServer] Step 4/6: Connecting video socket (port ${port})...`);
        const videoSocket = await this._connectWithRetry(port);
        await this._readDummyByte(videoSocket, 'video');

        // 5. 连接 control socket（v4.0 只有第一个 socket 发 dummy byte）
        console.log(`[ScrcpyServer] Step 5/6: Connecting control socket...`);
        const controlSocket = await this._connectWithRetry(port);
        controlSocket.setNoDelay(true); // 禁用 Nagle 算法，控制消息立即发送
        controlSocket.setKeepAlive(true);

        // 6. 读取设备元数据 (name + width + height = 72 bytes)
        console.log(`[ScrcpyServer] Step 6/6: Reading device info...`);
        const deviceMeta = await this._readDeviceMeta(videoSocket);

        // 获取屏幕分辨率（用于触控坐标映射）
        // 注意: videoWidth/videoHeight 是编码后的视频尺寸 (受 max_size 约束)，
        // 触控需要用物理屏幕尺寸
        let screenWidth = 1080, screenHeight = 1920;
        try {
            const size = await adbClient.getScreenSize(serial);
            screenWidth = size.width;
            screenHeight = size.height;
        } catch (err) {
            console.warn(`[ScrcpyServer] Failed to get screen size, using default: ${err.message}`);
        }

        const deviceInfo = {
            deviceName: deviceMeta.deviceName,
            width: screenWidth,
            height: screenHeight,
            videoWidth: deviceMeta.videoWidth,
            videoHeight: deviceMeta.videoHeight,
        };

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

        // 监听控制通道断开
        controlSocket.on('close', () => {
            console.log(`[ScrcpyServer] Control socket closed for ${serial}`);
        });
        controlSocket.on('error', (err) => {
            console.error(`[ScrcpyServer] Control socket error for ${serial}:`, err.message);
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
            let settled = false;

            const tryConnect = () => {
                if (settled) return;

                const socket = net.connect({ port, host: '127.0.0.1' }, () => {
                    if (settled) {
                        // 已经 settled（可能被 reject 了），关闭这个 socket
                        socket.destroy();
                        return;
                    }
                    settled = true;
                    resolve(socket);
                });

                socket.on('error', (err) => {
                    if (settled) return;
                    attempts++;
                    if (attempts >= maxRetries) {
                        settled = true;
                        reject(new Error(`无法连接到端口 ${port}（已重试 ${maxRetries} 次）: ${err.message}`));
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
                reject(new Error(`读取 ${label} socket 握手字节超时`));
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
     * 读取设备元数据
     *
     * video socket 上的数据流 (send_device_meta + send_codec_meta):
     *   [64 bytes]  设备名称 (null-padded)
     *   [4 bytes]   codec_id (例如 'avc1' for H.264)
     *   [4 bytes]   视频宽度 (big-endian uint32)
     *   [4 bytes]   视频高度 (big-endian uint32)
     * 共 76 字节
     */
    _readDeviceMeta(socket) {
        return new Promise((resolve, reject) => {
            const DEVICE_NAME_SIZE = 64;
            const CODEC_ID_SIZE = 4;
            const VIDEO_WIDTH_SIZE = 4;
            const VIDEO_HEIGHT_SIZE = 4;
            const TOTAL_SIZE = DEVICE_NAME_SIZE + CODEC_ID_SIZE + VIDEO_WIDTH_SIZE + VIDEO_HEIGHT_SIZE; // 76
            let buffer = Buffer.alloc(0);

            const timeout = setTimeout(() => {
                socket.removeListener('data', handler);
                reject(new Error('读取设备元数据超时'));
            }, 10000);

            const handler = (data) => {
                buffer = Buffer.concat([buffer, data]);

                if (buffer.length >= TOTAL_SIZE) {
                    clearTimeout(timeout);
                    socket.removeListener('data', handler);

                    // 放回多余数据（视频帧数据）
                    if (buffer.length > TOTAL_SIZE) {
                        socket.unshift(buffer.subarray(TOTAL_SIZE));
                    }

                    const nameBuf = buffer.subarray(0, DEVICE_NAME_SIZE);
                    // 找到 null 终止符
                    const nullIdx = nameBuf.indexOf(0);
                    const deviceName = nameBuf.subarray(0, nullIdx !== -1 ? nullIdx : DEVICE_NAME_SIZE).toString('utf-8');

                    const codecId = buffer.subarray(DEVICE_NAME_SIZE, DEVICE_NAME_SIZE + CODEC_ID_SIZE).toString('ascii');
                    const videoWidth = buffer.readUInt32BE(DEVICE_NAME_SIZE + CODEC_ID_SIZE);
                    const videoHeight = buffer.readUInt32BE(DEVICE_NAME_SIZE + CODEC_ID_SIZE + VIDEO_WIDTH_SIZE);

                    console.log(`[ScrcpyServer] Device: ${deviceName}, Codec: ${codecId}, Video: ${videoWidth}x${videoHeight}`);

                    resolve({ deviceName, videoWidth, videoHeight });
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

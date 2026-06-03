const scrcpyServer = require('./scrcpy-server');
const adbClient = require('./adb-client');

/**
 * 管理浏览器 WebSocket 与 scrcpy 服务端之间的数据中继
 *
 * 职责:
 * - 处理所有 WebSocket 消息（控制消息 + 管理命令）
 * - 将 scrcpy video socket 的 H.264 视频帧转发到浏览器 WebSocket
 * - 将浏览器 WebSocket 发来的控制消息转发到 scrcpy control socket
 * - 管理连接生命周期
 */
class ConnectionManager {
    constructor() {
        // ws → scrcpy 的映射
        this.sessions = new Map(); // ws → { serial, running }
    }

    /**
     * 处理新 WebSocket 连接（由 server/index.js 调用）
     */
    handleConnection(ws) {
        ws.on('message', (raw) => this._onMessage(ws, raw));
        ws.on('close', () => this._onClose(ws));
        ws.on('error', (err) => {
            console.error(`[ConnectionManager] WebSocket error:`, err.message);
            this._onClose(ws);
        });
    }

    /**
     * 统一消息处理入口
     */
    async _onMessage(ws, raw) {
        // 二进制消息 = 仅在镜像会话中有效（控制消息预编码）
        if (Buffer.isBuffer(raw) || raw instanceof ArrayBuffer) {
            const session = this.sessions.get(ws);
            if (session && session.running) {
                const conn = scrcpyServer.getConnection(session.serial);
                if (conn && conn.controlSocket && !conn.controlSocket.destroyed) {
                    conn.controlSocket.write(raw);
                }
            }
            return;
        }

        // JSON 文本消息
        try {
            const message = JSON.parse(raw.toString());

            switch (message.type) {
                case 'start_mirror':
                    await this.startMirror(ws, message.data.serial);
                    break;
                case 'stop_mirror':
                    await this.stopMirror(ws);
                    break;
                case 'get_devices': {
                    const devices = await adbClient.listDevices();
                    ws.send(JSON.stringify({ type: 'devices', data: devices }));
                    break;
                }
                // 控制消息类型（仅在镜像会话中有效）
                case 'keycode':
                case 'touch':
                case 'text':
                case 'scroll':
                case 'command':
                    this._forwardControl(ws, message);
                    break;
                default:
                    console.warn(`[ConnectionManager] Unknown message type: ${message.type}`);
            }
        } catch (err) {
            console.error('[ConnectionManager] Message handling error:', err.message);
        }
    }

    /**
     * 转发控制消息到 scrcpy
     */
    _forwardControl(ws, message) {
        const session = this.sessions.get(ws);
        if (!session || !session.running) return;

        const conn = scrcpyServer.getConnection(session.serial);
        if (!conn || !conn.controlSocket || conn.controlSocket.destroyed) return;

        let binaryData = null;
        switch (message.type) {
            case 'keycode': binaryData = this._encodeKeyCode(message); break;
            case 'touch':   binaryData = this._encodeTouch(message); break;
            case 'text':    binaryData = this._encodeText(message); break;
            case 'scroll':  binaryData = this._encodeScroll(message); break;
            case 'command': binaryData = this._encodeCommand(message); break;
        }

        if (binaryData) {
            conn.controlSocket.write(binaryData);
        }
    }

    /**
     * WebSocket 关闭处理
     */
    async _onClose(ws) {
        if (this.sessions.has(ws)) {
            await this.stopMirror(ws);
        }
    }

    /**
     * 启动镜像会话
     */
    async startMirror(ws, serial) {
        if (this.sessions.has(ws)) {
            ws.send(JSON.stringify({ type: 'error', data: 'Already mirroring' }));
            return;
        }

        console.log(`[ConnectionManager] Starting mirror for ${serial}`);

        try {
            // 启动 scrcpy-server 并建立连接
            const connection = await scrcpyServer.start(serial);

            const session = { serial, running: true };
            this.sessions.set(ws, session);

            // 发送设备信息给浏览器
            ws.send(JSON.stringify({
                type: 'device_info',
                data: {
                    serial,
                    deviceName: connection.deviceInfo.deviceName,
                    width: connection.deviceInfo.width,
                    height: connection.deviceInfo.height,
                    codecId: connection.deviceInfo.codecId,
                }
            }));

            // 开始转发视频流
            this._startVideoForwarding(ws, connection);

        } catch (err) {
            console.error(`[ConnectionManager] Failed to start mirror:`, err.message);
            ws.send(JSON.stringify({ type: 'error', data: err.message }));
        }
    }

    /**
     * 停止镜像会话
     */
    async stopMirror(ws) {
        const session = this.sessions.get(ws);
        if (!session) return;

        session.running = false;
        this.sessions.delete(ws);

        console.log(`[ConnectionManager] Stopping mirror for ${session.serial}`);

        try {
            await scrcpyServer.stop(session.serial);
        } catch (err) {
            console.error(`[ConnectionManager] Error stopping scrcpy:`, err.message);
        }

        if (ws.readyState === 1) { // WebSocket.OPEN
            ws.send(JSON.stringify({ type: 'mirror_stopped' }));
        }
    }

    /**
     * 转发视频流: scrcpy video socket → WebSocket
     *
     * scrcpy v2 视频帧格式 (send_frame_meta=true):
     *   [8 bytes] PTS + flags (big-endian int64)
     *     - Bit 63 (0x8000000000000000): CONFIG packet (SPS/PPS)
     *     - Bit 62 (0x4000000000000000): KEY_FRAME
     *     - Bits 0-61: PTS value
     *   [4 bytes] 数据包大小 (big-endian int32)
     *   [N bytes] H.264 数据
     */
    _startVideoForwarding(ws, connection) {
        const { videoSocket } = connection;
        let frameBuffer = Buffer.alloc(0);
        const FRAME_HEADER_SIZE = 12; // PTS(8) + size(4)

        const processData = (data) => {
            frameBuffer = Buffer.concat([frameBuffer, data]);

            while (frameBuffer.length >= FRAME_HEADER_SIZE) {
                const ptsFlags = frameBuffer.readBigInt64BE(0);
                const frameSize = frameBuffer.readInt32BE(8);

                // 检查是否有完整的帧数据
                if (frameBuffer.length < FRAME_HEADER_SIZE + frameSize) {
                    break; // 数据不完整，等待更多数据
                }

                // 防止异常大的帧（可能是数据错位）
                if (frameSize < 0 || frameSize > 10 * 1024 * 1024) {
                    console.warn(`[ConnectionManager] Invalid frame size: ${frameSize}, resetting buffer`);
                    frameBuffer = Buffer.alloc(0);
                    break;
                }

                const frameData = frameBuffer.slice(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + frameSize);

                // 提取标志位
                const isConfig = (ptsFlags & BigInt(0x8000000000000000)) !== BigInt(0);
                const isKeyFrame = (ptsFlags & BigInt(0x4000000000000000)) !== BigInt(0);

                // 只在 WebSocket 开启时发送
                if (ws.readyState === 1) { // WebSocket.OPEN
                    const header = Buffer.alloc(5);
                    header.writeUInt8(isConfig ? 1 : (isKeyFrame ? 2 : 0), 0); // frame type
                    header.writeUInt32BE(frameData.length, 1); // frame size

                    // 合并头和帧数据，作为二进制消息发送
                    const message = Buffer.concat([header, frameData]);
                    ws.send(message);
                }

                // 移除已处理的数据
                frameBuffer = frameBuffer.slice(FRAME_HEADER_SIZE + frameSize);
            }
        };

        videoSocket.on('data', processData);

        videoSocket.on('close', () => {
            videoSocket.removeListener('data', processData);
        });
    }

    // ========== scrcpy 控制消息编码 ==========

    /**
     * KeyCode 消息 (14 bytes)
     * [1] type=0 | [1] action | [4] keycode | [4] repeat | [4] metastate
     */
    _encodeKeyCode(msg) {
        const buf = Buffer.alloc(14);
        buf.writeUInt8(0, 0); // TYPE_KEYCODE = 0
        buf.writeUInt8(msg.action, 1); // ACTION_DOWN=0, ACTION_UP=1
        buf.writeInt32BE(msg.keycode, 2);
        buf.writeInt32BE(msg.repeat || 0, 6);
        buf.writeInt32BE(msg.metastate || 0, 10);
        return buf;
    }

    /**
     * Touch 消息 (29 bytes)
     * [1] type=2 | [1] action | [8] pointerId | [4] x | [4] y
     * | [2] screenWidth | [2] screenHeight | [2] pressure | [4] buttons
     */
    _encodeTouch(msg) {
        const buf = Buffer.alloc(29);
        buf.writeUInt8(2, 0); // TYPE_TOUCH = 2
        buf.writeUInt8(msg.action, 1); // ACTION_DOWN=0, ACTION_UP=1, ACTION_MOVE=2
        buf.writeInt32BE(0, 2); // pointerId high
        buf.writeInt32BE(msg.pointerId || 0, 6); // pointerId low
        buf.writeInt32BE(Math.round(msg.x), 10);
        buf.writeInt32BE(Math.round(msg.y), 14);
        buf.writeUInt16BE(msg.screenWidth, 18);
        buf.writeUInt16BE(msg.screenHeight, 20);
        buf.writeUInt16BE(msg.pressure || 0xFFFF, 22); // 默认最大压力
        buf.writeInt32BE(msg.buttons || 0, 25);
        return buf;
    }

    /**
     * Text 消息 (变长)
     * [1] type=1 | [4] length | [N] utf8 text
     */
    _encodeText(msg) {
        const textBuf = Buffer.from(msg.text, 'utf-8');
        const buf = Buffer.alloc(5 + textBuf.length);
        buf.writeUInt8(1, 0); // TYPE_TEXT = 1
        buf.writeInt32BE(textBuf.length, 1);
        textBuf.copy(buf, 5);
        return buf;
    }

    /**
     * Scroll 消息 (21 bytes)
     * [1] type=3 | [4] x | [4] y | [2] screenWidth | [2] screenHeight
     * | [4] hScroll | [4] vScroll
     */
    _encodeScroll(msg) {
        const buf = Buffer.alloc(21);
        buf.writeUInt8(3, 0); // TYPE_SCROLL = 3
        buf.writeInt32BE(Math.round(msg.x), 1);
        buf.writeInt32BE(Math.round(msg.y), 5);
        buf.writeUInt16BE(msg.screenWidth, 9);
        buf.writeUInt16BE(msg.screenHeight, 11);
        buf.writeInt32BE(msg.hScroll || 0, 13);
        buf.writeInt32BE(msg.vScroll || 0, 17);
        return buf;
    }

    /**
     * Command 消息（简单动作）
     * 4 = BACK_OR_SCREEN_ON, 5 = EXPAND_NOTIFICATION_PANEL
     * 6 = EXPAND_SETTINGS_PANEL, 7 = COLLAPSE_PANELS
     * 11 = ROTATE_DEVICE
     */
    _encodeCommand(msg) {
        const buf = Buffer.alloc(1);
        const commandMap = {
            'back': 4,
            'screen_on': 4,
            'expand_notification': 5,
            'expand_settings': 6,
            'collapse_panels': 7,
            'rotate': 11,
        };
        buf.writeUInt8(commandMap[msg.action] || 0, 0);
        return buf;
    }
}

module.exports = new ConnectionManager();

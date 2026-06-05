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
        this.sessions = new Map(); // ws → { serial, running, connecting }
    }

    /**
     * 处理新 WebSocket 连接（由 server/index.js 调用）
     */
    handleConnection(ws) {
        ws.on('message', (raw, isBinary) => this._onMessage(ws, raw, isBinary));
        ws.on('close', () => this._onClose(ws));
        ws.on('error', (err) => {
            console.error(`[ConnectionManager] WebSocket error:`, err.message);
            this._onClose(ws);
        });
    }

    /**
     * 统一消息处理入口
     */
    async _onMessage(ws, raw, isBinary) {
        // ★ 调试：追踪每条入站消息
        if (!this._msgDebugCount) this._msgDebugCount = 0;
        this._msgDebugCount++;
        if (this._msgDebugCount <= 20) {
            const preview = isBinary
                ? `binary ${raw.length}B`
                : raw.toString().substring(0, 120);
            console.log(`[ConnectionManager] 收到消息 #${this._msgDebugCount}: isBinary=${isBinary}, data=${preview}`);
        }

        // 二进制消息 = 仅在镜像会话中有效（控制消息预编码）
        // 注意: ws v8+ 所有消息都是 Buffer，必须用 isBinary 参数区分
        if (isBinary) {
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
                    await this.startMirror(ws, message.data?.serial);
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
            // 确保错误也发送到前端
            this._sendError(ws, `消息处理失败: ${err.message}`);
        }
    }

    /**
     * 安全地发送错误消息到前端
     */
    _sendError(ws, message) {
        try {
            if (ws.readyState === 1) { // WebSocket.OPEN
                ws.send(JSON.stringify({ type: 'error', data: message }));
            }
        } catch (err) {
            console.error('[ConnectionManager] Failed to send error to client:', err.message);
        }
    }

    /**
     * 转发控制消息到 scrcpy
     */
    _forwardControl(ws, message) {
        const session = this.sessions.get(ws);
        if (!session) {
            console.warn(`[ConnectionManager] ❌ 控制消息被丢弃: 无 session (ws 可能未 start_mirror), type=${message.type}`);
            return;
        }
        if (!session.running) {
            console.warn(`[ConnectionManager] ❌ 控制消息被丢弃: session.running=false, connecting=${session.connecting}, serial=${session.serial}, type=${message.type}`);
            return;
        }

        const conn = scrcpyServer.getConnection(session.serial);
        if (!conn) {
            console.warn(`[ConnectionManager] ❌ 控制通道不可用: scrcpy 无活跃连接, serial=${session.serial}, type=${message.type}`);
            return;
        }
        if (!conn.controlSocket) {
            console.warn(`[ConnectionManager] ❌ 控制通道不可用: controlSocket=null, serial=${session.serial}, type=${message.type}`);
            return;
        }
        if (conn.controlSocket.destroyed) {
            console.warn(`[ConnectionManager] ❌ 控制通道不可用: controlSocket 已销毁, serial=${session.serial}, type=${message.type}`);
            return;
        }

        this._logPositionalControl(message, conn);

        let binaryData = null;
        switch (message.type) {
            case 'keycode': binaryData = this._encodeKeyCode(message); break;
            case 'touch':   binaryData = this._encodeTouch(message); break;
            case 'text':    binaryData = this._encodeText(message); break;
            case 'scroll':  binaryData = this._encodeScroll(message); break;
            case 'command': binaryData = this._encodeCommand(message); break;
        }

        if (binaryData) {
            if (!this._controlMsgCount) this._controlMsgCount = 0;
            this._controlMsgCount++;
            if (this._controlMsgCount <= 20) {
                const hex = binaryData.toString('hex').match(/.{1,2}/g).join(' ');
                console.log(`[ConnectionManager] ✅ 控制消息 #${this._controlMsgCount}: type=${message.type}, bytes=${binaryData.length}, hex=${hex}`);
            }
            const flushed = conn.controlSocket.write(binaryData);
            if (!flushed) {
                console.warn(`[ConnectionManager] ⚠️ 控制消息写入缓冲 (socket 背压), type=${message.type}`);
            }
        } else {
            console.warn(`[ConnectionManager] ❌ 控制消息编码失败: binaryData=null, type=${message.type}`);
        }
    }

    /**
     * 打印坐标类控制消息，重点观察 scrcpy PositionMapper 需要的 video size 是否匹配。
     */
    _logPositionalControl(message, conn) {
        if (message.type !== 'touch' && message.type !== 'scroll') return;

        if (!this._positionalMsgCount) this._positionalMsgCount = 0;
        this._positionalMsgCount++;
        if (this._positionalMsgCount > 30 && this._positionalMsgCount % 100 !== 0) return;

        const info = conn.deviceInfo || {};
        const expected = `${info.videoWidth || '?'}x${info.videoHeight || '?'}`;
        const actual = `${message.screenWidth || '?'}x${message.screenHeight || '?'}`;
        const coord = `${Math.round(message.x || 0)},${Math.round(message.y || 0)}`;
        const extra = message.type === 'touch'
            ? `action=${message.action}, pointerId=${message.pointerId ?? 0}`
            : `hScroll=${message.hScroll || 0}, vScroll=${message.vScroll || 0}`;

        console.log(`[ConnectionManager] 坐标消息 #${this._positionalMsgCount}: type=${message.type}, ${extra}, pos=${coord}, screen=${actual}, video=${expected}`);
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
        if (!serial) {
            this._sendError(ws, '未指定设备序列号');
            return;
        }

        const existingSession = this.sessions.get(ws);
        if (existingSession) {
            if (existingSession.connecting) {
                this._sendError(ws, '正在连接中，请勿重复点击');
                return;
            }
            this._sendError(ws, '已有镜像会话在运行');
            return;
        }

        console.log(`[ConnectionManager] Starting mirror for ${serial}`);

        // 先标记为 "正在连接" 状态，防止并发
        this.sessions.set(ws, { serial, running: false, connecting: true });

        try {
            // 启动 scrcpy-server 并建立连接
            const connection = await scrcpyServer.start(serial);

            // 检查 session 是否还存在（可能已被 close 清理）
            const session = this.sessions.get(ws);
            if (!session) {
                // WebSocket 已关闭，清理 scrcpy 连接
                console.log(`[ConnectionManager] WebSocket closed during setup, cleaning up`);
                await scrcpyServer.stop(serial);
                return;
            }

            session.running = true;
            session.connecting = false;

            // 发送设备信息给浏览器
            const deviceInfo = {
                serial,
                deviceName: connection.deviceInfo.deviceName,
                width: connection.deviceInfo.width,
                height: connection.deviceInfo.height,
                videoWidth: connection.deviceInfo.videoWidth,
                videoHeight: connection.deviceInfo.videoHeight,
            };
            console.log(`[ConnectionManager] 📱 设备信息:`, JSON.stringify(deviceInfo));
            ws.send(JSON.stringify({
                type: 'device_info',
                data: deviceInfo,
            }));

            // 开始转发视频流
            this._startVideoForwarding(ws, connection);

        } catch (err) {
            console.error(`[ConnectionManager] Failed to start mirror:`, err.message);
            // 清理 session
            this.sessions.delete(ws);
            // 发送错误到前端
            this._sendError(ws, `连接失败: ${err.message}`);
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
        let firstData = true;
        let forwardedCount = 0;

        const processData = (data) => {
            if (firstData) {
                firstData = false;
                console.log(`[ConnectionManager] First video data: ${data.length} bytes`);
            }
            frameBuffer = Buffer.concat([frameBuffer, data]);

            while (frameBuffer.length >= FRAME_HEADER_SIZE) {
                const ptsFlags = frameBuffer.readBigInt64BE(0);
                const frameSize = frameBuffer.readInt32BE(8);

                // 诊断：打印前几帧的 header 信息
                if (forwardedCount < 3 || frameSize < 0 || frameSize > 10 * 1024 * 1024) {
                    const hex = Array.from(frameBuffer.slice(0, Math.min(20, frameBuffer.length)))
                        .map(b => b.toString(16).padStart(2, '0')).join(' ');
                    console.log(`[ConnectionManager] Header after #${forwardedCount}: frameSize=${frameSize}, bufLen=${frameBuffer.length}, hex=${hex}`);
                }

                // 检查是否有完整的帧数据
                if (frameBuffer.length < FRAME_HEADER_SIZE + frameSize) {
                    break; // 数据不完整，等待更多数据
                }

                // 防止异常大的帧（可能是数据错位）
                if (frameSize < 0 || frameSize > 10 * 1024 * 1024) {
                    console.warn(`[ConnectionManager] Invalid frame size: ${frameSize}, bufferLen=${frameBuffer.length}, trying to resync...`);
                    frameBuffer = frameBuffer.slice(1);
                    continue;
                }

                const frameData = frameBuffer.slice(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + frameSize);

                // 提取标志位
                const isConfig = (ptsFlags & BigInt(0x8000000000000000)) !== BigInt(0);
                const isKeyFrame = (ptsFlags & BigInt(0x4000000000000000)) !== BigInt(0);

                forwardedCount++;
                // 前 5 帧和之后每 100 帧打印一次
                if (forwardedCount <= 5 || forwardedCount % 100 === 0) {
                    console.log(`[ConnectionManager] Forwarded frame #${forwardedCount}: ${isConfig ? 'CONFIG' : isKeyFrame ? 'KEY' : 'P'} ${frameData.length}B, buffer=${frameBuffer.length}B`);
                }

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
            console.log(`[ConnectionManager] Video socket CLOSED. Forwarded ${forwardedCount} frames total.`);
            videoSocket.removeListener('data', processData);
        });

        videoSocket.on('error', (err) => {
            console.error(`[ConnectionManager] Video socket ERROR:`, err.message);
        });

        videoSocket.on('end', () => {
            console.log(`[ConnectionManager] Video socket END (remote closed). Forwarded ${forwardedCount} frames.`);
        });

        // 5秒后检查状态
        setTimeout(() => {
            console.log(`[ConnectionManager] 5s status: forwarded=${forwardedCount}, socketDestroyed=${videoSocket.destroyed}, bufferLen=${frameBuffer.length}`);
        }, 5000);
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
     * Touch 消息 (32 bytes) — scrcpy v4.0 协议
     * [1] type=2 | [1] action | [8] pointerId | [4] x | [4] y
     * | [2] screenWidth | [2] screenHeight | [2] pressure | [4] actionButton | [4] buttons
     */
    _encodeTouch(msg) {
        const screenWidth = Math.min(0xFFFF, Math.max(0, msg.screenWidth || 0));
        const screenHeight = Math.min(0xFFFF, Math.max(0, msg.screenHeight || 0));
        const buf = Buffer.alloc(32);
        buf.writeUInt8(2, 0); // TYPE_TOUCH = 2
        buf.writeUInt8(msg.action, 1); // ACTION_DOWN=0, ACTION_UP=1, ACTION_MOVE=2
        buf.writeInt32BE(0, 2); // pointerId high
        buf.writeInt32BE(msg.pointerId || 0, 6); // pointerId low
        buf.writeInt32BE(Math.round(msg.x), 10);
        buf.writeInt32BE(Math.round(msg.y), 14);
        buf.writeUInt16BE(screenWidth, 18);
        buf.writeUInt16BE(screenHeight, 20);
        buf.writeUInt16BE(Math.min(0xFFFF, msg.pressure || 0xFFFF), 22); // 默认最大压力
        buf.writeInt32BE(msg.actionButton || 0, 24); // actionButton
        buf.writeInt32BE(msg.buttons || 0, 28); // buttons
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
     * Scroll 消息 (21 bytes) — scrcpy v4.0 协议
     * [1] type=3 | [4] x | [4] y | [2] screenWidth | [2] screenHeight
     * | [2] hScroll | [2] vScroll | [4] buttons
     *
     * 注意: hScroll/vScroll 使用 int16 fixed-point 编码，
     * 服务端解码为 float: value / 32768.0 * 16
     */
    _encodeScroll(msg) {
        const screenWidth = Math.min(0xFFFF, Math.max(0, msg.screenWidth || 0));
        const screenHeight = Math.min(0xFFFF, Math.max(0, msg.screenHeight || 0));
        const buf = Buffer.alloc(21);
        buf.writeUInt8(3, 0); // TYPE_SCROLL = 3
        buf.writeInt32BE(Math.round(msg.x), 1);
        buf.writeInt32BE(Math.round(msg.y), 5);
        buf.writeUInt16BE(screenWidth, 9);
        buf.writeUInt16BE(screenHeight, 11);
        // 将滚动增量归一化到 int16 范围并编码为 fixed-point
        // scrcpy 期望值在 [-32768, 32767] 范围，解码后 *16 得到实际滚动量
        const hScroll = Math.max(-32768, Math.min(32767, Math.round((msg.hScroll || 0) * 100)));
        const vScroll = Math.max(-32768, Math.min(32767, Math.round((msg.vScroll || 0) * 100)));
        buf.writeInt16BE(hScroll, 13);
        buf.writeInt16BE(vScroll, 15);
        buf.writeInt32BE(msg.buttons || 0, 17); // buttons
        return buf;
    }

    /**
     * Command 消息（简单动作）— scrcpy v4.0 协议
     * 4 = BACK_OR_SCREEN_ON (需要额外 1 字节 action)
     * 5 = EXPAND_NOTIFICATION_PANEL (仅 type 字节)
     * 6 = EXPAND_SETTINGS_PANEL (仅 type 字节)
     * 7 = COLLAPSE_PANELS (仅 type 字节)
     * 11 = ROTATE_DEVICE (仅 type 字节)
     */
    _encodeCommand(msg) {
        const commandMap = {
            'back': 4,
            'screen_on': 4,
            'expand_notification': 5,
            'expand_settings': 6,
            'collapse_panels': 7,
            'rotate': 11,
        };
        const type = commandMap[msg.action] || 0;

        // TYPE_BACK_OR_SCREEN_ON (4) 需要额外 1 字节 action
        if (type === 4) {
            const buf = Buffer.alloc(2);
            buf.writeUInt8(4, 0);
            buf.writeUInt8(0, 1); // action = 0 (BACK press / SCREEN_ON)
            return buf;
        }

        // 其他命令仅 1 字节 (type)
        const buf = Buffer.alloc(1);
        buf.writeUInt8(type, 0);
        return buf;
    }
}

module.exports = new ConnectionManager();

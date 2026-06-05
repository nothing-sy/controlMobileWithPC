/**
 * H.264 视频播放器 (WebCodecs 模式) — v4 诊断版
 *
 * 使用 WebCodecs API 直接解码 H.264 视频帧，渲染到 Canvas。
 *
 * 视频帧通过 WebSocket 接收，格式:
 *   [1 byte]  帧类型 (0=普通, 1=CONFIG/SPS+PPS, 2=关键帧)
 *   [4 bytes] 帧数据大小 (big-endian uint32)
 *   [N bytes] H.264 Annex B 数据
 */
class VideoPlayer {
    constructor(videoElement) {
        this.video = videoElement;
        this.canvas = null;
        this.ctx = null;
        this.decoder = null;
        this.onStats = null;
        this.onVideoSize = null;
        this.frameCount = 0;
        this.lastStatsTime = 0;
        this.width = 0;
        this.height = 0;
        this._lastNotifiedSize = null;
        this.initialized = false;
        this.pendingFrames = [];
        this.sps = null;
        this.pps = null;
        this.timestamp = 0;
        this._decodedFrameCount = 0;
        this._waitingForKeyFrame = true;
        this._totalFramesReceived = 0;
        this._configFrameCount = 0;
        this._keyFrameCount = 0;
        this._pFrameCount = 0;
        this._debugState = 'init'; // 可见状态标记
        this._debugEl = null;      // 页面调试信息元素
    }

    /**
     * 在页面上显示调试状态
     */
    _updateDebugState(state, detail) {
        this._debugState = state;
        const msg = `[VideoPlayer] ${state}${detail ? ': ' + detail : ''}`;
        console.log(msg);

        if (this._debugEl) {
            this._debugEl.textContent = `${state}${detail ? ' — ' + detail : ''}`;
        }
    }

    /**
     * 通知外层真实解码尺寸，触控协议必须使用这个尺寸做 screenWidth/screenHeight。
     */
    _notifyVideoSize() {
        if (!this.width || !this.height || !this.canvas || !this.onVideoSize) return;

        const key = `${this.width}x${this.height}`;
        if (this._lastNotifiedSize === key) return;
        this._lastNotifiedSize = key;

        this.onVideoSize({
            width: this.width,
            height: this.height,
            canvas: this.canvas,
        });
    }

    /**
     * 初始化播放器
     */
    init() {
        if (!('VideoDecoder' in window)) {
            throw new Error('浏览器不支持 WebCodecs，请使用 Chrome 94+ 或 Edge 94+');
        }

        // 创建 canvas 替代 video 元素显示
        this.canvas = document.createElement('canvas');
        this.canvas.style.display = 'block';
        this.canvas.style.maxHeight = '70vh';
        this.canvas.style.maxWidth = '100%';
        this.canvas.style.backgroundColor = '#222';
        this.ctx = this.canvas.getContext('2d');

        // 在 canvas 下方加一个调试信息 div
        this._debugEl = document.createElement('div');
        this._debugEl.style.cssText = 'background:#111;color:#0f0;padding:8px 12px;font:12px monospace;border-radius:6px;margin-top:4px;min-height:20px;';
        this._debugEl.textContent = 'VideoPlayer v4 等待帧数据...';

        const parent = this.video.parentElement;
        parent.insertBefore(this.canvas, this.video);
        parent.insertBefore(this._debugEl, this.video);
        this.video.style.display = 'none';

        // 创建 VideoDecoder
        this.decoder = new VideoDecoder({
            output: (frame) => this._onFrame(frame),
            error: (e) => {
                this._updateDebugState('DECODER ERROR', e.message);
            },
        });

        this._updateDebugState('INIT', 'WebCodecs ready, 等待视频帧');
        return Promise.resolve();
    }

    /**
     * 处理从 WebSocket 接收的二进制视频帧
     */
    handleVideoFrame(buffer) {
        const data = new Uint8Array(buffer);
        if (data.length < 5) {
            console.warn(`[VideoPlayer] 收到过短的数据包: ${data.length}B`);
            return;
        }

        const frameType = data[0]; // 0=普通, 1=CONFIG, 2=关键帧
        const frameSize = (data[1] << 24) | (data[2] << 16) | (data[3] << 8) | data[4];
        const frameData = data.slice(5, 5 + frameSize);

        this._totalFramesReceived++;
        if (frameType === 1) this._configFrameCount++;
        else if (frameType === 2) this._keyFrameCount++;
        else this._pFrameCount++;

        // 前 10 帧逐帧打印，之后每 200 帧打印一次
        if (this._totalFramesReceived <= 10 || this._totalFramesReceived % 200 === 0) {
            const typeName = frameType === 1 ? 'CONFIG' : frameType === 2 ? 'KEY' : 'P';
            console.log(`[VideoPlayer] Frame #${this._totalFramesReceived}: type=${frameType}(${typeName}), size=${frameSize}, dataLen=${frameData.length}, init=${this.initialized}, waitKey=${this._waitingForKeyFrame}, dec=${this.decoder?.state}, decoded=${this._decodedFrameCount}`);
        }

        // ★ CONFIG 帧（SPS/PPS）必须立即处理以配置解码器
        if (frameType === 1) {
            this._handleConfigFrame(frameData);
            return;
        }

        if (!this.initialized) {
            // ★ KEY 帧可能包含嵌入的 SPS/PPS（某些 scrcpy 版本不发送独立的 CONFIG 帧）
            if (frameType === 2) {
                this._tryExtractConfig(frameData);
            }
            // 仍未初始化则缓存
            if (!this.initialized) {
                this.pendingFrames.push({ type: frameType, data: frameData });
                if (this.pendingFrames.length > 30) this.pendingFrames.shift();
                return;
            }
            // SPS/PPS 提取成功，但这帧本身只是配置数据，不需要解码
            // 等待下一个帧（真正的 IDR 切片）作为第一帧
            return;
        }

        // 解码器已配置，等待关键帧
        if (this._waitingForKeyFrame) {
            if (frameType === 2) {
                // 正常 KEY 帧
            } else if (this._decodedFrameCount === 0) {
                // 刚配置完解码器，SPS/PPS 后的第一帧一定是 IDR 切片，
                // 即使编码器没有标记 KEY_FRAME 标志，强制当作关键帧
            } else {
                return; // 真正的 P 帧，丢弃
            }
            this._updateDebugState('FIRST KEY', `开始解码, 已收到 ${this._totalFramesReceived} 帧, frameType=${frameType}`);
            this._waitingForKeyFrame = false;
            this._decodeFrame(frameData, true); // ★ 强制传 true
        } else {
            this._decodeFrame(frameData, frameType === 2);
        }

        // 统计帧率
        this.frameCount++;
        const now = performance.now();
        if (now - this.lastStatsTime >= 1000) {
            const fps = Math.round(this.frameCount * 1000 / (now - this.lastStatsTime));
            this.frameCount = 0;
            this.lastStatsTime = now;
            if (this.onStats) {
                this.onStats({ fps });
            }
        }
    }

    /**
     * 从 KEY 帧数据中尝试提取 SPS/PPS 并配置解码器
     *
     * 某些 scrcpy 版本/Android 编码器不会为 SPS/PPS 设置 CONFIG 标志，
     * 而是把它们嵌入到第一个 KEY 帧中发送。
     */
    _tryExtractConfig(data) {
        const nalus = this._parseAnnexB(data);
        let foundSps = false, foundPps = false;
        for (const nalu of nalus) {
            const naluType = nalu[0] & 0x1F;
            if (naluType === 7) { this.sps = nalu; foundSps = true; }
            else if (naluType === 8) { this.pps = nalu; foundPps = true; }
        }
        if (foundSps || foundPps) {
            console.log(`[VideoPlayer] 从 KEY 帧中提取到: ${foundSps ? 'SPS' : ''} ${foundPps ? 'PPS' : ''} (NALUs: ${nalus.map(n => `type${n[0] & 0x1F}(${n.length}B)`).join(' ')})`);
        }
        if (this.sps && this.pps) {
            this._configureDecoder();
        }
    }

    /**
     * 处理 CONFIG 帧 — 提取 SPS/PPS 配置解码器
     */
    _handleConfigFrame(data) {
        if (data.length === 0) {
            console.warn('[VideoPlayer] CONFIG 帧数据为空！');
            this._updateDebugState('ERROR', 'CONFIG 帧数据为空');
            return;
        }

        const nalus = this._parseAnnexB(data);
        const naluInfo = nalus.map(n => `type${n[0] & 0x1F}(${n.length}B)`).join(' ');
        console.log(`[VideoPlayer] CONFIG 解析: ${nalus.length} NALUs: ${naluInfo}`);

        if (nalus.length === 0) {
            // Annex B 解析失败 — 可能不是 Annex B 格式
            // 尝试直接把整个数据当作单个 NALU
            const naluType = data[0] & 0x1F;
            console.warn(`[VideoPlayer] CONFIG 无 start code, 尝试直接读取: 首字节=0x${data[0].toString(16)}, NALU type=${naluType}`);
            // 如果首字节看起来像 NALU header
            if (naluType === 7 || naluType === 8) {
                nalus.push(data);
            } else {
                this._updateDebugState('ERROR', `CONFIG 无法解析, 首字节=0x${data[0].toString(16)}`);
                return;
            }
        }

        for (const nalu of nalus) {
            const naluType = nalu[0] & 0x1F;
            if (naluType === 7) this.sps = nalu;
            else if (naluType === 8) this.pps = nalu;
        }

        if (this.sps && this.pps) {
            this._configureDecoder();
        } else {
            const hasSps = !!this.sps;
            const hasPps = !!this.pps;
            console.warn(`[VideoPlayer] CONFIG 缺少 SPS/PPS: sps=${hasSps}, pps=${hasPps}`);
            this._updateDebugState('ERROR', `CONFIG 缺少 SPS(${hasSps})/PPS(${hasPps})`);
        }
    }

    /**
     * 配置 VideoDecoder
     */
    _configureDecoder() {
        try {
            const description = this._buildAvcC(this.sps, this.pps);
            const dims = this._parseSPS(this.sps);
            const codec = `avc1.${this.sps[1].toString(16).padStart(2, '0')}${this.sps[2].toString(16).padStart(2, '0')}${this.sps[3].toString(16).padStart(2, '0')}`;

            console.log(`[VideoPlayer] 配置解码器: codec=${codec}, SPS=${this.sps.length}B, PPS=${this.pps.length}B, dims=${dims ? dims.width + 'x' + dims.height : 'null'}`);

            this.decoder.configure({
                codec,
                description,
                optimizeForLatency: true,
            });

            if (dims) {
                this.width = dims.width;
                this.height = dims.height;
            }
            if (this.width && this.height) {
                this.canvas.width = this.width;
                this.canvas.height = this.height;
                this.canvas.style.aspectRatio = `${this.width} / ${this.height}`;
                this._notifyVideoSize();
            }

            this.initialized = true;

            this._updateDebugState('CONFIGURED', `${codec} ${this.width}x${this.height}, dec=${this.decoder.state}`);

            // 刷新缓存的帧（只发送关键帧）
            const keyFrames = this.pendingFrames.filter(f => f.type === 2);
            const pCount = this.pendingFrames.length - keyFrames.length;
            this.pendingFrames = [];
            if (keyFrames.length > 0) {
                console.log(`[VideoPlayer] 刷新 ${keyFrames.length} 缓存关键帧, 丢弃 ${pCount} P帧`);
                this._waitingForKeyFrame = false;
                for (const frame of keyFrames) {
                    this._decodeFrame(frame.data, true);
                }
            } else {
                console.log(`[VideoPlayer] 没有缓存的关键帧, 等待新的关键帧...`);
            }

        } catch (e) {
            console.error('[VideoPlayer] 解码器配置失败:', e.message, e);
            this._updateDebugState('ERROR', `配置失败: ${e.message}`);
            this.initialized = false;
        }
    }

    /**
     * 解码一帧视频
     */
    _decodeFrame(data, isKeyFrame) {
        if (this.decoder.state === 'closed') {
            console.warn('[VideoPlayer] 解码器已关闭, 尝试重新配置');
            this._reconfigureDecoder();
            if (this.decoder.state === 'closed') return;
        }

        // 解码队列过长时丢帧
        if (this.decoder.decodeQueueSize > 5) return;

        try {
            const avccData = this._annexBToAvcc(data);
            this.timestamp += 33333;

            const chunk = new EncodedVideoChunk({
                type: isKeyFrame ? 'key' : 'delta',
                timestamp: this.timestamp,
                data: avccData,
            });
            this.decoder.decode(chunk);
        } catch (e) {
            console.error('[VideoPlayer] 解码错误:', e.message, 'state:', this.decoder.state);
            this._updateDebugState('DECODE ERR', e.message);
        }
    }

    /**
     * 重新配置解码器
     */
    _reconfigureDecoder() {
        if (!this.sps || !this.pps) return;

        try {
            this.decoder = new VideoDecoder({
                output: (frame) => this._onFrame(frame),
                error: (e) => {
                    this._updateDebugState('DECODER ERROR', e.message);
                },
            });

            const description = this._buildAvcC(this.sps, this.pps);
            const codec = `avc1.${this.sps[1].toString(16).padStart(2, '0')}${this.sps[2].toString(16).padStart(2, '0')}${this.sps[3].toString(16).padStart(2, '0')}`;

            this.decoder.configure({ codec, description, optimizeForLatency: true });
            this._waitingForKeyFrame = true;
            this._updateDebugState('RECONFIGURED', codec);
        } catch (e) {
            console.error('[VideoPlayer] 重新配置失败:', e.message);
        }
    }

    /**
     * 解码输出回调：渲染到 Canvas
     */
    _onFrame(frame) {
        if (!this.ctx) { frame.close(); return; }

        this._decodedFrameCount++;
        if (this._decodedFrameCount <= 5) {
            console.log(`[VideoPlayer] ★ 解码输出帧 #${this._decodedFrameCount}: ${frame.displayWidth}x${frame.displayHeight}, duration=${frame.duration}`);
        }

        if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
            this.canvas.width = frame.displayWidth;
            this.canvas.height = frame.displayHeight;
            this.width = frame.displayWidth;
            this.height = frame.displayHeight;
            this.canvas.style.aspectRatio = `${this.width} / ${this.height}`;
            this._notifyVideoSize();
        }

        this.ctx.drawImage(frame, 0, 0);
        frame.close();

        // 更新调试信息
        if (this._decodedFrameCount <= 5 || this._decodedFrameCount % 60 === 0) {
            this._updateDebugState('PLAYING', `已解码 ${this._decodedFrameCount} 帧, ${this.width}x${this.height}`);
        }
    }

    // ========== NALU 解析工具 ==========

    _parseAnnexB(data) {
        const nalus = [];
        let i = 0;
        const len = data.length;

        while (i < len) {
            let scLen = 0;
            if (i + 2 < len && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
                scLen = 3;
            } else if (i + 3 < len && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
                scLen = 4;
            } else {
                i++;
                continue;
            }

            const start = i + scLen;
            let end = len;

            for (let j = start + 1; j < len - 2; j++) {
                if (data[j] === 0 && data[j + 1] === 0 &&
                    (data[j + 2] === 1 || (j + 3 < len && data[j + 2] === 0 && data[j + 3] === 1))) {
                    end = j;
                    break;
                }
            }

            if (start < end) {
                nalus.push(data.slice(start, end));
            }
            i = end;
        }
        return nalus;
    }

    _annexBToAvcc(data) {
        const nalus = this._parseAnnexB(data);
        if (nalus.length === 0) {
            // 没有 start code, 直接当作单个 NALU
            const result = new Uint8Array(4 + data.length);
            const dv = new DataView(result.buffer);
            dv.setUint32(0, data.length);
            result.set(data, 4);
            return result;
        }

        let totalSize = 0;
        for (const nalu of nalus) totalSize += 4 + nalu.length;

        const result = new Uint8Array(totalSize);
        const dv = new DataView(result.buffer);
        let offset = 0;

        for (const nalu of nalus) {
            dv.setUint32(offset, nalu.length);
            offset += 4;
            result.set(nalu, offset);
            offset += nalu.length;
        }
        return result;
    }

    _buildAvcC(sps, pps) {
        const size = 6 + 2 + sps.length + 1 + 2 + pps.length;
        const buf = new Uint8Array(size);
        buf[0] = 1;
        buf[1] = sps[1];
        buf[2] = sps[2];
        buf[3] = sps[3];
        buf[4] = 0xFF;
        buf[5] = 0xE1;
        buf[6] = (sps.length >> 8) & 0xFF;
        buf[7] = sps.length & 0xFF;
        buf.set(sps, 8);
        buf[8 + sps.length] = 1;
        buf[9 + sps.length] = (pps.length >> 8) & 0xFF;
        buf[10 + sps.length] = pps.length & 0xFF;
        buf.set(pps, 11 + sps.length);
        return buf;
    }

    _parseSPS(sps) {
        try {
            let pos = 0;
            const bits = (len) => {
                let val = 0;
                for (let i = 0; i < len; i++) {
                    const byteIdx = pos >> 3;
                    const bitIdx = 7 - (pos & 7);
                    val = (val << 1) | ((sps[byteIdx] >> bitIdx) & 1);
                    pos++;
                }
                return val;
            };
            const expGolomb = () => {
                let leadingZeros = 0;
                while (pos < sps.length * 8 && ((sps[pos >> 3] >> (7 - (pos & 7))) & 1) === 0) {
                    leadingZeros++;
                    pos++;
                    if (leadingZeros > 32) return 0;
                }
                pos++;
                return (1 << leadingZeros) - 1 + bits(leadingZeros);
            };

            pos = 8;
            const profileIdc = bits(8);
            bits(8); bits(8);
            expGolomb();

            if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc)) {
                const chromaFormatIdc = expGolomb();
                if (chromaFormatIdc === 3) bits(1);
                expGolomb(); expGolomb();
                bits(1);
                if (bits(1)) {
                    const count = chromaFormatIdc !== 3 ? 8 : 12;
                    for (let i = 0; i < count; i++) {
                        if (bits(1)) {
                            const size = i < 6 ? 16 : 64;
                            let lastScale = 8, nextScale = 8;
                            for (let j = 0; j < size; j++) {
                                if (nextScale !== 0) nextScale = (lastScale + expGolomb() + 256) % 256;
                                lastScale = nextScale === 0 ? lastScale : nextScale;
                            }
                        }
                    }
                }
            }

            expGolomb();
            const picOrderCntType = expGolomb();
            if (picOrderCntType === 0) expGolomb();
            else if (picOrderCntType === 1) {
                bits(1); expGolomb(); expGolomb();
                const n = expGolomb();
                for (let i = 0; i < n; i++) expGolomb();
            }

            expGolomb(); bits(1);
            const picW = expGolomb();
            const picH = expGolomb();
            const mbsOnly = bits(1);

            let width = (picW + 1) * 16;
            let height = (picH + 1) * 16 * (2 - mbsOnly);

            if (!mbsOnly) bits(1);
            bits(1);

            if (bits(1)) {
                width -= (expGolomb() + expGolomb()) * 2;
                height -= (expGolomb() + expGolomb()) * 2;
            }
            return { width, height };
        } catch (e) {
            return null;
        }
    }

    async play() { }

    destroy() {
        if (this.decoder) {
            if (this.decoder.state !== 'closed') this.decoder.close();
            this.decoder = null;
        }
        if (this.canvas && this.canvas.parentElement) {
            this.canvas.parentElement.removeChild(this.canvas);
        }
        if (this._debugEl && this._debugEl.parentElement) {
            this._debugEl.parentElement.removeChild(this._debugEl);
        }
        if (this.video) this.video.style.display = '';
        this.canvas = null;
        this.ctx = null;
        this._debugEl = null;
        this.initialized = false;
        this.pendingFrames = [];
        this.sps = null;
        this.pps = null;
    }
}

if (typeof window !== 'undefined') {
    window.VideoPlayer = VideoPlayer;
}

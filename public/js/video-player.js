/**
 * H.264 视频播放器
 *
 * 使用 Media Source Extensions (MSE) 解码从 scrcpy 接收的 H.264 视频流。
 * 视频帧通过 WebSocket 以二进制消息接收，格式为:
 *   [1 byte]  帧类型 (0=普通, 1=CONFIG/SPS/PPS, 2=关键帧)
 *   [4 bytes] 帧数据大小 (big-endian uint32)
 *   [N bytes] H.264 数据
 */
class VideoPlayer {
    constructor(videoElement) {
        this.video = videoElement;
        this.mediaSource = null;
        this.sourceBuffer = null;
        this.queue = [];           // 待追加的帧数据
        this.isAppending = false;  // 是否正在追加数据
        this.isReady = false;      // SourceBuffer 是否就绪
        this.hasFirstIFrame = false;
        this.codec = 'avc1.64001F'; // H.264 Main Profile Level 3.1
        this.onStats = null;       // 统计回调
        this.frameCount = 0;
        this.lastStatsTime = 0;
    }

    /**
     * 初始化 MSE 播放器
     */
    init() {
        if (!('MediaSource' in window)) {
            throw new Error('浏览器不支持 Media Source Extensions，请使用 Chrome 或 Edge');
        }

        this.mediaSource = new MediaSource();
        this.video.src = URL.createObjectURL(this.mediaSource);

        return new Promise((resolve, reject) => {
            this.mediaSource.addEventListener('sourceopen', () => {
                try {
                    // 检查 codec 支持
                    if (!MediaSource.isTypeSupported(`video/mp4; codecs="${this.codec}"`)) {
                        // 尝试 Baseline Profile
                        this.codec = 'avc1.42001E';
                        if (!MediaSource.isTypeSupported(`video/mp4; codecs="${this.codec}"`)) {
                            reject(new Error('浏览器不支持 H.264 解码'));
                            return;
                        }
                    }

                    this.sourceBuffer = this.mediaSource.addSourceBuffer(`video/mp4; codecs="${this.codec}"`);
                    this.sourceBuffer.mode = 'segments';
                    this.isReady = true;

                    this.sourceBuffer.addEventListener('updateend', () => {
                        this.isAppending = false;
                        this._processQueue();
                    });

                    this.sourceBuffer.addEventListener('error', (e) => {
                        console.error('[VideoPlayer] SourceBuffer error:', e);
                    });

                    resolve();
                } catch (err) {
                    reject(err);
                }
            });

            this.mediaSource.addEventListener('error', (e) => {
                reject(new Error('MediaSource error'));
            });
        });
    }

    /**
     * 处理从 WebSocket 接收的二进制视频帧
     * @param {ArrayBuffer} buffer
     */
    handleVideoFrame(buffer) {
        const data = new Uint8Array(buffer);

        if (data.length < 5) return;

        const frameType = data[0]; // 0=普通, 1=CONFIG, 2=关键帧
        const frameSize = (data[1] << 24) | (data[2] << 16) | (data[3] << 8) | data[4];
        const frameData = data.slice(5, 5 + frameSize);

        if (frameData.length !== frameSize) {
            console.warn(`[VideoPlayer] Frame size mismatch: expected ${frameSize}, got ${frameData.length}`);
            return;
        }

        // 在收到第一个关键帧/CONFIG 帧之前，丢弃所有数据
        if (!this.hasFirstIFrame) {
            if (frameType === 1 || frameType === 2) {
                this.hasFirstIFrame = true;
            } else {
                return; // 等待关键帧
            }
        }

        // 添加到处理队列
        this.queue.push({
            type: frameType,
            data: frameData,
        });

        this._processQueue();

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
     * 处理帧数据队列
     */
    _processQueue() {
        if (!this.isReady || this.isAppending || this.queue.length === 0) {
            return;
        }

        // 控制缓冲区大小，避免内存增长过快
        this._trimBuffer();

        const item = this.queue.shift();
        this._appendToSourceBuffer(item.data);
    }

    /**
     * 追加数据到 SourceBuffer
     */
    _appendToSourceBuffer(data) {
        if (!this.sourceBuffer || this.mediaSource.readyState !== 'open') return;

        try {
            this.isAppending = true;
            this.sourceBuffer.appendBuffer(data);
        } catch (err) {
            console.error('[VideoPlayer] appendBuffer error:', err.message);
            this.isAppending = false;
            if (err.name === 'QuotaExceededError') {
                this._trimBuffer(true);
                this.queue.unshift(data);
                setTimeout(() => this._processQueue(), 100);
            }
        }
    }

    /**
     * 清理已播放的缓冲区数据，防止内存溢出
     */
    _trimBuffer(force = false) {
        if (!this.sourceBuffer || this.isAppending) return;

        try {
            const buffered = this.sourceBuffer.buffered;
            if (buffered.length > 0) {
                const start = buffered.start(0);
                const end = buffered.end(0);
                const duration = end - start;

                // 缓冲超过 3 秒，清理前 2 秒
                if (duration > 3 || force) {
                    const removeEnd = end - 1; // 保留最近 1 秒
                    if (removeEnd > start) {
                        this.isAppending = true;
                        this.sourceBuffer.remove(start, removeEnd);
                    }
                }

                // 自动追赶到最新位置
                const currentTime = this.video.currentTime;
                if (end - currentTime > 0.5) {
                    this.video.currentTime = end - 0.1;
                }
            }
        } catch (err) {
            // 忽略清理错误
        }
    }

    /**
     * 播放视频
     */
    async play() {
        try {
            await this.video.play();
        } catch (err) {
            console.warn('[VideoPlayer] Autoplay blocked:', err.message);
        }
    }

    /**
     * 销毁播放器
     */
    destroy() {
        this.queue = [];
        this.isAppending = false;
        this.isReady = false;
        this.hasFirstIFrame = false;

        try {
            if (this.sourceBuffer && this.mediaSource && this.mediaSource.readyState === 'open') {
                this.mediaSource.removeSourceBuffer(this.sourceBuffer);
            }
        } catch (_) { /* ignore */ }

        try {
            if (this.mediaSource && this.mediaSource.readyState === 'open') {
                this.mediaSource.endOfStream();
            }
        } catch (_) { /* ignore */ }

        this.video.src = '';
        this.sourceBuffer = null;
        this.mediaSource = null;
    }
}

// 浏览器全局导出
if (typeof window !== 'undefined') {
    window.VideoPlayer = VideoPlayer;
}

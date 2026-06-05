/**
 * 应用入口
 *
 * 管理 WebSocket 连接、设备选择、整合 VideoPlayer 和 DeviceControl 模块
 */
class App {
    constructor() {
        this.ws = null;
        this.player = null;
        this.control = null;
        this.deviceInfo = null;
        this.connected = false;
        this.reconnectTimer = null;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 5;
        this.connectingTimer = null;     // 连接设备超时计时器
        this.isConnectingDevice = false; // 是否正在连接设备（防止重复点击）
        this.videoViewport = null;

        // DOM 引用
        this.elements = {
            connectBtn: document.getElementById('btn-connect'),
            disconnectBtn: document.getElementById('btn-disconnect'),
            deviceSelect: document.getElementById('device-select'),
            refreshDevicesBtn: document.getElementById('btn-refresh-devices'),
            videoContainer: document.getElementById('video-container'),
            video: document.getElementById('device-screen'),
            overlay: document.getElementById('touch-overlay'),
            controlBar: document.getElementById('control-bar'),
            statusBar: document.getElementById('status-bar'),
            statusText: document.getElementById('status-text'),
            fpsText: document.getElementById('fps-text'),
            deviceInfoText: document.getElementById('device-info-text'),
            loadingOverlay: document.getElementById('loading-overlay'),
        };

        this._bindUI();
        this._connectWebSocket();
    }

    /**
     * 绑定 UI 事件
     */
    _bindUI() {
        this.elements.refreshDevicesBtn.addEventListener('click', () => this._refreshDevices());
        this.elements.connectBtn.addEventListener('click', () => this._onConnect());
        this.elements.disconnectBtn.addEventListener('click', () => this._onDisconnect());

        // 导航按钮
        document.getElementById('btn-home').addEventListener('click', () => this.control?.sendHome());
        document.getElementById('btn-back').addEventListener('click', () => this.control?.sendBack());
        document.getElementById('btn-recent').addEventListener('click', () => this.control?.sendRecentApps());
        document.getElementById('btn-power').addEventListener('click', () => this.control?.sendPower());
        document.getElementById('btn-vol-up').addEventListener('click', () => this.control?.sendVolumeUp());
        document.getElementById('btn-vol-down').addEventListener('click', () => this.control?.sendVolumeDown());
        document.getElementById('btn-rotate').addEventListener('click', () => this.control?.sendRotate());
    }

    /**
     * 建立 WebSocket 连接
     */
    _connectWebSocket() {
        const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${location.host}`;

        this.ws = new WebSocket(wsUrl);
        this.ws.binaryType = 'arraybuffer';
        this._updateStatus('connecting', '连接服务器...');

        this.ws.onopen = () => {
            console.log('[App] WebSocket connected');
            this.reconnectAttempts = 0;
            this._updateStatus('connected', '已连接服务器');
            this._refreshDevices();
        };

        this.ws.onmessage = (event) => {
            // 二进制消息 = 视频帧
            if (event.data instanceof ArrayBuffer) {
                if (this.player) {
                    this.player.handleVideoFrame(event.data);
                }
                return;
            }

            // 文本消息 = JSON 控制消息
            try {
                const msg = JSON.parse(event.data);
                this._handleMessage(msg);
            } catch (err) {
                console.error('[App] Failed to parse message:', err);
            }
        };

        this.ws.onclose = () => {
            console.log('[App] WebSocket closed');
            this._updateStatus('disconnected', '连接断开');
            this._onMirrorStopped();
            this._scheduleReconnect();
        };

        this.ws.onerror = (err) => {
            console.error('[App] WebSocket error:', err);
            this._updateStatus('error', '连接错误');
        };
    }

    /**
     * 处理服务端消息
     */
    _handleMessage(msg) {
        switch (msg.type) {
            case 'devices':
            case 'devices_changed':
                this._updateDeviceList(msg.data);
                break;

            case 'device_info':
                this._clearConnectingTimer();
                this._onDeviceInfo(msg.data);
                break;

            case 'error':
                this._clearConnectingTimer();
                this._onError(msg.data);
                break;

            case 'mirror_stopped':
                this._clearConnectingTimer();
                this._onMirrorStopped();
                break;
        }
    }

    /**
     * 刷新设备列表
     */
    async _refreshDevices() {
        try {
            const resp = await fetch('/api/devices');
            const data = await resp.json();
            this._updateDeviceList(data.devices);
        } catch (err) {
            console.error('[App] Failed to refresh devices:', err);
        }
    }

    /**
     * 更新设备下拉列表
     */
    _updateDeviceList(devices) {
        const select = this.elements.deviceSelect;
        const prevValue = select.value;
        select.innerHTML = '';

        const readyDevices = devices.filter(d => d.state === 'device');

        if (readyDevices.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '未检测到设备';
            select.appendChild(opt);
            this.elements.connectBtn.disabled = true;
        } else {
            for (const device of readyDevices) {
                const opt = document.createElement('option');
                opt.value = device.serial;
                opt.textContent = `${device.model || device.serial} (${device.serial})`;
                select.appendChild(opt);
            }
            this.elements.connectBtn.disabled = false;
        }

        // 恢复之前的选择
        if (prevValue && [...select.options].some(o => o.value === prevValue)) {
            select.value = prevValue;
        }
    }

    /**
     * 连接按钮点击
     */
    async _onConnect() {
        const serial = this.elements.deviceSelect.value;
        if (!serial) return;

        // 防止重复点击
        if (this.isConnectingDevice) {
            console.log('[App] Already connecting, ignoring click');
            return;
        }
        this.isConnectingDevice = true;
        this.elements.connectBtn.disabled = true;

        this._updateStatus('connecting', `正在连接 ${serial}...`);
        this.elements.loadingOverlay.classList.remove('hidden');

        // 设置连接超时 (30 秒)
        this.connectingTimer = setTimeout(() => {
            console.error('[App] Connection timeout');
            this._onError('连接超时，请检查设备连接和 ADB 调试是否正常');
        }, 30000);

        // 初始化视频播放器
        try {
            this.player = new VideoPlayer(this.elements.video);
            await this.player.init();

            this.player.onStats = (stats) => {
                this.elements.fpsText.textContent = `${stats.fps} FPS`;
            };
            this.player.onVideoSize = ({ width, height, canvas }) => {
                this.videoViewport = { width, height, canvas };
                if (this.control) {
                    this.control.setViewportElement(canvas);
                    this.control.updateDeviceSize(width, height);
                }
            };

            // 发送开始镜像请求
            this.ws.send(JSON.stringify({
                type: 'start_mirror',
                data: { serial }
            }));
        } catch (err) {
            this._clearConnectingTimer();
            this._onError(err.message);
        }
    }

    /**
     * 清除连接超时计时器
     */
    _clearConnectingTimer() {
        if (this.connectingTimer) {
            clearTimeout(this.connectingTimer);
            this.connectingTimer = null;
        }
        this.isConnectingDevice = false;
        this.elements.connectBtn.disabled = false;
    }

    /**
     * 断开连接
     */
    _onDisconnect() {
        this._clearConnectingTimer();
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'stop_mirror' }));
        }
        this._onMirrorStopped();
    }

    /**
     * 收到设备信息 (scrcpy 连接成功)
     */
    _onDeviceInfo(info) {
        console.log('[App] Device info:', info);
        this.deviceInfo = info;
        this.connected = true;

        // 更新设备信息显示
        this.elements.deviceInfoText.textContent =
            `${info.deviceName} · ${info.width}×${info.height}`;

        // 初始化控制器
        // ★ 关键：使用 videoWidth/videoHeight（视频编码尺寸）而非物理分辨率
        // scrcpy 的 PositionMapper 会校验触控消息中的 screenWidth/screenHeight 是否等于视频尺寸
        this.control = new DeviceControl(
            this.elements.overlay,
            this.ws,
            {
                width: this.videoViewport?.width || info.videoWidth || info.width,
                height: this.videoViewport?.height || info.videoHeight || info.height,
            },
            this.videoViewport?.canvas || this.player?.canvas || this.elements.video
        );
        if (this.videoViewport?.canvas) {
            this.control.setViewportElement(this.videoViewport.canvas);
        }

        // 显示控制界面
        this.elements.videoContainer.classList.remove('hidden');
        this.elements.controlBar.classList.remove('hidden');
        this.elements.statusBar.classList.remove('hidden');
        this.elements.loadingOverlay.classList.add('hidden');
        this.elements.connectBtn.classList.add('hidden');
        this.elements.disconnectBtn.classList.remove('hidden');
        requestAnimationFrame(() => {
            const viewport = this.videoViewport?.canvas || this.player?.canvas || this.elements.video;
            this.control?.setViewportElement(viewport);
        });

        this._updateStatus('mirroring', `正在镜像 ${info.deviceName}`);

        // 开始播放
        this.player.play();
    }

    /**
     * 镜像停止
     */
    _onMirrorStopped() {
        this.connected = false;

        if (this.player) {
            this.player.destroy();
            this.player = null;
        }
        if (this.control) {
            this.control.destroy();
            this.control = null;
        }
        this.videoViewport = null;

        this.elements.videoContainer.classList.add('hidden');
        this.elements.controlBar.classList.add('hidden');
        this.elements.statusBar.classList.add('hidden');
        this.elements.loadingOverlay.classList.add('hidden');
        this.elements.connectBtn.classList.remove('hidden');
        this.elements.disconnectBtn.classList.add('hidden');
        this.elements.fpsText.textContent = '';

        // 恢复连接按钮状态
        this.isConnectingDevice = false;
        this.elements.connectBtn.disabled = !this.elements.deviceSelect.value;

        this._updateStatus('connected', '已连接服务器');
    }

    /**
     * 错误处理
     */
    _onError(message) {
        console.error('[App] Error:', message);
        this._updateStatus('error', `错误: ${message}`);
        this.elements.loadingOverlay.classList.add('hidden');

        // 恢复连接按钮状态
        this.isConnectingDevice = false;
        this.elements.connectBtn.disabled = !this.elements.deviceSelect.value;

        // 显示错误提示
        const toast = document.getElementById('error-toast');
        if (toast) {
            toast.textContent = message;
            toast.classList.remove('hidden');
            setTimeout(() => toast.classList.add('hidden'), 5000);
        }
    }

    /**
     * 更新状态显示
     */
    _updateStatus(state, text) {
        this.elements.statusText.textContent = text;

        // 状态指示灯
        const indicator = this.elements.statusText.parentElement.querySelector('.status-indicator');
        if (indicator) {
            indicator.className = 'status-indicator';
            switch (state) {
                case 'connected':
                case 'mirroring':
                    indicator.classList.add('green');
                    break;
                case 'connecting':
                    indicator.classList.add('yellow');
                    break;
                case 'disconnected':
                case 'error':
                    indicator.classList.add('red');
                    break;
            }
        }
    }

    /**
     * WebSocket 重连
     */
    _scheduleReconnect() {
        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            this._updateStatus('error', '重连失败，请刷新页面');
            return;
        }

        this.reconnectAttempts++;
        const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 10000);

        console.log(`[App] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
        this._updateStatus('connecting', `重连中 (${this.reconnectAttempts}/${this.maxReconnectAttempts})...`);

        setTimeout(() => {
            this._connectWebSocket();
        }, delay);
    }
}

// 页面加载后启动
document.addEventListener('DOMContentLoaded', () => {
    window.app = new App();
});

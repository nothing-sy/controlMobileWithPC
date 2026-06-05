/**
 * 设备控制器
 *
 * 捕获浏览器中的鼠标/键盘事件，编码为 scrcpy 控制消息，
 * 通过 WebSocket 发送到服务端。
 *
 * scrcpy Android MotionEvent 常量:
 *   ACTION_DOWN = 0
 *   ACTION_UP = 1
 *   ACTION_MOVE = 2
 */
class DeviceControl {
    /**
     * @param {HTMLElement} overlayEl - 事件捕获覆盖层（覆盖在视频上方）
     * @param {WebSocket} ws - WebSocket 连接
     * @param {Object} deviceInfo - { width, height } 设备屏幕分辨率
     * @param {HTMLElement} viewportEl - 实际显示视频的元素（Canvas）
     */
    constructor(overlayEl, ws, deviceInfo, viewportEl = null) {
        this.overlay = overlayEl;
        this.ws = ws;
        this.deviceWidth = deviceInfo.width;
        this.deviceHeight = deviceInfo.height;
        this.viewportEl = viewportEl || overlayEl;
        this.isTouching = false;
        this.enabled = true;
        this._sendCount = 0;
        this._lastMoveTime = 0;
        this._moveThrottle = 16; // ~60fps

        // 创建光标指示器
        this._cursor = document.createElement('div');
        this._cursor.className = 'touch-cursor';
        this.overlay.appendChild(this._cursor);

        this._onMouseDown = this._onMouseDown.bind(this);
        this._onMouseMove = this._onMouseMove.bind(this);
        this._onMouseUp = this._onMouseUp.bind(this);
        this._onWheel = this._onWheel.bind(this);
        this._onKeyDown = this._onKeyDown.bind(this);
        this._onKeyUp = this._onKeyUp.bind(this);
        this._onContextMenu = this._onContextMenu.bind(this);
        this._onMouseEnter = this._onMouseEnter.bind(this);
        this._onMouseLeave = this._onMouseLeave.bind(this);
        this._onResize = () => this._syncOverlayToViewport();

        this._bind();
        this._syncOverlayToViewport();

        console.log(`[DeviceControl] 初始化完成, 设备分辨率: ${this.deviceWidth}x${this.deviceHeight}, overlay: ${this.overlay ? this.overlay.id : 'null'}`);
    }

    /**
     * 绑定事件监听
     */
    _bind() {
        this.overlay.addEventListener('mousedown', this._onMouseDown);
        this.overlay.addEventListener('mousemove', this._onMouseMove);
        this.overlay.addEventListener('mouseup', this._onMouseUp);
        this.overlay.addEventListener('wheel', this._onWheel, { passive: false });
        this.overlay.addEventListener('contextmenu', this._onContextMenu);
        this.overlay.addEventListener('mouseenter', this._onMouseEnter);
        this.overlay.addEventListener('mouseleave', this._onMouseLeave);
        // mouseup 绑定到 document，防止拖出 overlay 后丢失事件
        document.addEventListener('mouseup', this._onMouseUp);
        document.addEventListener('keydown', this._onKeyDown);
        document.addEventListener('keyup', this._onKeyUp);
        window.addEventListener('resize', this._onResize);
    }

    /**
     * 解绑事件
     */
    destroy() {
        this.overlay.removeEventListener('mousedown', this._onMouseDown);
        this.overlay.removeEventListener('mousemove', this._onMouseMove);
        this.overlay.removeEventListener('mouseup', this._onMouseUp);
        this.overlay.removeEventListener('wheel', this._onWheel);
        this.overlay.removeEventListener('contextmenu', this._onContextMenu);
        this.overlay.removeEventListener('mouseenter', this._onMouseEnter);
        this.overlay.removeEventListener('mouseleave', this._onMouseLeave);
        document.removeEventListener('mouseup', this._onMouseUp);
        document.removeEventListener('keydown', this._onKeyDown);
        document.removeEventListener('keyup', this._onKeyUp);
        window.removeEventListener('resize', this._onResize);
        if (this._cursor && this._cursor.parentElement) {
            this._cursor.parentElement.removeChild(this._cursor);
        }
        this.enabled = false;
    }

    /**
     * 更新 scrcpy 期望的视频尺寸。PositionMapper 会用这个尺寸校验触控事件。
     */
    updateDeviceSize(width, height) {
        const nextWidth = Math.round(width);
        const nextHeight = Math.round(height);
        if (!nextWidth || !nextHeight) return;

        if (this.deviceWidth !== nextWidth || this.deviceHeight !== nextHeight) {
            console.log(`[DeviceControl] 更新触控视频尺寸: ${this.deviceWidth}x${this.deviceHeight} → ${nextWidth}x${nextHeight}`);
            this.deviceWidth = nextWidth;
            this.deviceHeight = nextHeight;
        }
    }

    /**
     * 绑定实际渲染视频的元素，overlay 和坐标映射都跟随它。
     */
    setViewportElement(viewportEl) {
        if (!viewportEl || this.viewportEl === viewportEl) {
            this._syncOverlayToViewport();
            return;
        }

        this.viewportEl = viewportEl;
        this._syncOverlayToViewport();
    }

    _getViewportRect() {
        const rect = this.viewportEl?.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) return rect;
        return this.overlay.getBoundingClientRect();
    }

    _syncOverlayToViewport() {
        if (!this.overlay || !this.viewportEl || this.viewportEl === this.overlay) return;

        this.overlay.style.left = `${this.viewportEl.offsetLeft}px`;
        this.overlay.style.top = `${this.viewportEl.offsetTop}px`;
        this.overlay.style.width = `${this.viewportEl.offsetWidth}px`;
        this.overlay.style.height = `${this.viewportEl.offsetHeight}px`;
        this.overlay.style.right = 'auto';
        this.overlay.style.bottom = 'auto';
    }

    /**
     * 将浏览器坐标映射到设备坐标
     */
    _mapCoords(clientX, clientY) {
        this._syncOverlayToViewport();
        const rect = this._getViewportRect();
        const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
        return {
            x: Math.round(x * this.deviceWidth),
            y: Math.round(y * this.deviceHeight),
        };
    }

    /**
     * 发送 JSON 消息（带调试日志）
     */
    _send(message) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            if (this._sendCount < 5) {
                console.warn(`[DeviceControl] WebSocket 未就绪, readyState=${this.ws?.readyState}`);
            }
            return;
        }
        if (!this.enabled) return;

        this._sendCount++;
        if (this._sendCount <= 10) {
            console.log(`[DeviceControl] 发送 #${this._sendCount}:`, JSON.stringify(message));
        }

        this.ws.send(JSON.stringify(message));
    }

    /**
     * 显示点击涟漪效果
     */
    _showRipple(clientX, clientY) {
        this._syncOverlayToViewport();
        const rect = this.overlay.getBoundingClientRect();
        const ripple = document.createElement('div');
        ripple.className = 'touch-ripple';
        ripple.style.left = (clientX - rect.left) + 'px';
        ripple.style.top = (clientY - rect.top) + 'px';
        this.overlay.appendChild(ripple);
        setTimeout(() => {
            if (ripple.parentElement) ripple.parentElement.removeChild(ripple);
        }, 400);
    }

    // ========== 鼠标/触控事件 ==========

    _onMouseDown(e) {
        if (e.button !== 0 || !this.enabled) return; // 仅左键
        e.preventDefault();
        this.isTouching = true;
        const { x, y } = this._mapCoords(e.clientX, e.clientY);

        // 涟漪反馈
        this._showRipple(e.clientX, e.clientY);
        // 光标按下状态
        this._cursor.classList.add('active');

        console.log(`[DeviceControl] mousedown → touch ACTION_DOWN at (${x}, ${y}), device: ${this.deviceWidth}x${this.deviceHeight}`);
        this._send({
            type: 'touch',
            action: 0, // ACTION_DOWN
            pointerId: 0,
            x, y,
            screenWidth: this.deviceWidth,
            screenHeight: this.deviceHeight,
            pressure: 0xFFFF,
        });
    }

    _onMouseMove(e) {
        this._syncOverlayToViewport();
        // 更新光标位置（无论是否在触摸）
        const rect = this.overlay.getBoundingClientRect();
        this._cursor.style.left = (e.clientX - rect.left) + 'px';
        this._cursor.style.top = (e.clientY - rect.top) + 'px';

        if (!this.isTouching || !this.enabled) return;

        // 节流：16ms 内只发送一次
        const now = performance.now();
        if (now - this._lastMoveTime < this._moveThrottle) return;
        this._lastMoveTime = now;

        e.preventDefault();
        const { x, y } = this._mapCoords(e.clientX, e.clientY);
        this._send({
            type: 'touch',
            action: 2, // ACTION_MOVE
            pointerId: 0,
            x, y,
            screenWidth: this.deviceWidth,
            screenHeight: this.deviceHeight,
            pressure: 0xFFFF,
        });
    }

    _onMouseUp(e) {
        if (e.button !== 0 || !this.isTouching || !this.enabled) return;
        e.preventDefault();
        this.isTouching = false;

        // 光标恢复
        this._cursor.classList.remove('active');

        const { x, y } = this._mapCoords(e.clientX, e.clientY);
        this._send({
            type: 'touch',
            action: 1, // ACTION_UP
            pointerId: 0,
            x, y,
            screenWidth: this.deviceWidth,
            screenHeight: this.deviceHeight,
            pressure: 0,
        });
    }

    _onMouseEnter() {
        this._cursor.style.display = 'block';
    }

    _onMouseLeave() {
        this._cursor.style.display = 'none';
        // 鼠标离开时如果正在触摸，发送 ACTION_UP
        if (this.isTouching) {
            this.isTouching = false;
            this._cursor.classList.remove('active');
            this._send({
                type: 'touch',
                action: 1, // ACTION_UP
                pointerId: 0,
                x: 0, y: 0,
                screenWidth: this.deviceWidth,
                screenHeight: this.deviceHeight,
                pressure: 0,
            });
        }
    }

    _onWheel(e) {
        if (!this.enabled) return;
        e.preventDefault();
        const { x, y } = this._mapCoords(e.clientX, e.clientY);
        // 将滚轮增量映射到 scrcpy 的滚动值
        const vScroll = Math.round(-e.deltaY);
        const hScroll = Math.round(e.deltaX);
        this._send({
            type: 'scroll',
            x, y,
            screenWidth: this.deviceWidth,
            screenHeight: this.deviceHeight,
            hScroll,
            vScroll,
        });
    }

    _onContextMenu(e) {
        e.preventDefault();
    }

    // ========== 键盘事件 ==========

    _onKeyDown(e) {
        if (!this.enabled) return;
        // 处理特殊按键
        const keycode = this._mapKeyToAndroid(e.key, e.code);
        if (keycode !== null) {
            e.preventDefault();
            this._send({
                type: 'keycode',
                action: 0, // ACTION_DOWN
                keycode,
                repeat: e.repeat ? 1 : 0,
                metastate: this._getMetaState(e),
            });
        }
    }

    _onKeyUp(e) {
        if (!this.enabled) return;
        const keycode = this._mapKeyToAndroid(e.key, e.code);
        if (keycode !== null) {
            e.preventDefault();
            this._send({
                type: 'keycode',
                action: 1, // ACTION_UP
                keycode,
                repeat: 0,
                metastate: this._getMetaState(e),
            });
        }
    }

    /**
     * 映射浏览器按键到 Android KeyCode
     */
    _mapKeyToAndroid(key, code) {
        const map = {
            'Backspace': 67,     // KEYCODE_DEL
            'Enter': 66,         // KEYCODE_ENTER
            'Escape': 111,       // KEYCODE_ESCAPE
            'Tab': 61,           // KEYCODE_TAB
            'Delete': 112,       // KEYCODE_FORWARD_DEL
            'ArrowUp': 19,       // KEYCODE_DPAD_UP
            'ArrowDown': 20,     // KEYCODE_DPAD_DOWN
            'ArrowLeft': 21,     // KEYCODE_DPAD_LEFT
            'ArrowRight': 22,    // KEYCODE_DPAD_RIGHT
            'Home': 3,           // KEYCODE_HOME
            'End': 123,          // KEYCODE_MOVE_END
            'PageUp': 92,        // KEYCODE_PAGE_UP
            'PageDown': 93,      // KEYCODE_PAGE_DOWN
            'Space': 62,         // KEYCODE_SPACE
        };

        // 功能键映射
        if (key === 'F1') return 131;  // KEYCODE_F1
        if (key === 'F2') return 132;
        if (key === 'F3') return 133;
        if (key === 'F4') return 134;
        if (key === 'F5') return 135;
        if (key === 'F6') return 136;
        if (key === 'F7') return 137;
        if (key === 'F8') return 138;
        if (key === 'F9') return 139;
        if (key === 'F10') return 140;
        if (key === 'F11') return 141;
        if (key === 'F12') return 142;

        // 字母键 A-Z → KEYCODE_A(29) 到 KEYCODE_Z(54)
        if (key.length === 1 && key >= 'a' && key <= 'z') {
            return key.charCodeAt(0) - 97 + 29;
        }
        if (key.length === 1 && key >= 'A' && key <= 'Z') {
            return key.charCodeAt(0) - 65 + 29;
        }

        // 数字键 0-9 → KEYCODE_0(7) 到 KEYCODE_9(16)
        if (key.length === 1 && key >= '0' && key <= '9') {
            return key.charCodeAt(0) - 48 + 7;
        }

        return map[key] ?? null;
    }

    /**
     * 获取 Android meta state
     */
    _getMetaState(e) {
        let meta = 0;
        if (e.shiftKey) meta |= 1;   // META_SHIFT_ON
        if (e.ctrlKey) meta |= 4096; // META_CTRL_ON
        if (e.altKey) meta |= 2;     // META_ALT_ON
        return meta;
    }

    // ========== 快捷命令 ==========

    sendHome() {
        this._send({ type: 'keycode', action: 0, keycode: 3, repeat: 0, metastate: 0 });
        setTimeout(() => {
            this._send({ type: 'keycode', action: 1, keycode: 3, repeat: 0, metastate: 0 });
        }, 50);
    }

    sendBack() {
        this._send({ type: 'keycode', action: 0, keycode: 4, repeat: 0, metastate: 0 });
        setTimeout(() => {
            this._send({ type: 'keycode', action: 1, keycode: 4, repeat: 0, metastate: 0 });
        }, 50);
    }

    sendRecentApps() {
        this._send({ type: 'keycode', action: 0, keycode: 187, repeat: 0, metastate: 0 });
        setTimeout(() => {
            this._send({ type: 'keycode', action: 1, keycode: 187, repeat: 0, metastate: 0 });
        }, 50);
    }

    sendPower() {
        this._send({ type: 'keycode', action: 0, keycode: 26, repeat: 0, metastate: 0 });
        setTimeout(() => {
            this._send({ type: 'keycode', action: 1, keycode: 26, repeat: 0, metastate: 0 });
        }, 50);
    }

    sendVolumeUp() {
        this._send({ type: 'keycode', action: 0, keycode: 24, repeat: 0, metastate: 0 });
        setTimeout(() => {
            this._send({ type: 'keycode', action: 1, keycode: 24, repeat: 0, metastate: 0 });
        }, 50);
    }

    sendVolumeDown() {
        this._send({ type: 'keycode', action: 0, keycode: 25, repeat: 0, metastate: 0 });
        setTimeout(() => {
            this._send({ type: 'keycode', action: 1, keycode: 25, repeat: 0, metastate: 0 });
        }, 50);
    }

    sendText(text) {
        this._send({ type: 'text', text });
    }

    sendRotate() {
        this._send({ type: 'command', action: 'rotate' });
    }
}

// 浏览器全局导出
if (typeof window !== 'undefined') {
    window.DeviceControl = DeviceControl;
}

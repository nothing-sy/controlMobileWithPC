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
     */
    constructor(overlayEl, ws, deviceInfo) {
        this.overlay = overlayEl;
        this.ws = ws;
        this.deviceWidth = deviceInfo.width;
        this.deviceHeight = deviceInfo.height;
        this.isTouching = false;
        this.enabled = true;

        this._onMouseDown = this._onMouseDown.bind(this);
        this._onMouseMove = this._onMouseMove.bind(this);
        this._onMouseUp = this._onMouseUp.bind(this);
        this._onWheel = this._onWheel.bind(this);
        this._onKeyDown = this._onKeyDown.bind(this);
        this._onKeyUp = this._onKeyUp.bind(this);
        this._onContextMenu = this._onContextMenu.bind(this);

        this._bind();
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
        document.addEventListener('keydown', this._onKeyDown);
        document.addEventListener('keyup', this._onKeyUp);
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
        document.removeEventListener('keydown', this._onKeyDown);
        document.removeEventListener('keyup', this._onKeyUp);
        this.enabled = false;
    }

    /**
     * 将浏览器坐标映射到设备坐标
     */
    _mapCoords(clientX, clientY) {
        const rect = this.overlay.getBoundingClientRect();
        const x = (clientX - rect.left) / rect.width;
        const y = (clientY - rect.top) / rect.height;
        return {
            x: Math.round(x * this.deviceWidth),
            y: Math.round(y * this.deviceHeight),
        };
    }

    /**
     * 发送 JSON 消息
     */
    _send(message) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN && this.enabled) {
            this.ws.send(JSON.stringify(message));
        }
    }

    // ========== 鼠标/触控事件 ==========

    _onMouseDown(e) {
        if (e.button !== 0 || !this.enabled) return; // 仅左键
        e.preventDefault();
        this.isTouching = true;
        const { x, y } = this._mapCoords(e.clientX, e.clientY);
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
        if (!this.isTouching || !this.enabled) return;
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

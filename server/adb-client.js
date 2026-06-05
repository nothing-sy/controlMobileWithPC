const adb = require('@devicefarmer/adbkit');
const fs = require('fs');
const path = require('path');
const portfinder = require('portfinder');
const crypto = require('crypto');

const SCRCPY_SERVER_REMOTE_PATH = '/data/local/tmp/scrcpy-server.jar';
const SCRCPY_VERSION = '4.0';
const VENDOR_DIR = path.resolve(__dirname, '..', 'vendor');
const VENDOR_SERVER_PATH = path.join(VENDOR_DIR, 'scrcpy-server');

/**
 * 生成 scrcpy scid（31-bit 随机数）
 */
function generateScid() {
    return (crypto.randomBytes(4).readUInt32BE(0) & 0x7FFFFFFF);
}

// 查找 adb 可执行文件：优先 vendor 目录，其次系统 PATH
function findAdbBin() {
    const candidates = [
        path.join(VENDOR_DIR, 'adb.exe'),   // Windows (vendor 目录)
        path.join(VENDOR_DIR, 'adb'),       // macOS/Linux (vendor 目录)
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            console.log(`[ADB] Using: ${candidate}`);
            return candidate;
        }
    }
    return 'adb'; // 回退到系统 PATH
}

class AdbClient {
    constructor() {
        this.client = new adb.Client({ bin: findAdbBin() });
    }

    /**
     * 获取设备客户端（用于设备级操作）
     */
    _device(serial) {
        return this.client.getDevice(serial);
    }

    /**
     * 列出当前连接的所有 ADB 设备
     */
    async listDevices() {
        const devices = await this.client.listDevices();
        return devices.map(d => ({
            serial: d.id,
            state: d.type, // 'device' | 'offline' | 'unauthorized' 等 (adbkit 字段名为 type)
        }));
    }

    /**
     * 实时监听设备插拔事件
     * @param {Function} onChange - 回调 (devices: Array) => void
     */
    async trackDevices(onChange) {
        const tracker = await this.client.trackDevices();
        tracker.on('change', () => {
            const devices = tracker.list.map(d => ({
                serial: d.id,
                state: d.type, // adbkit 字段名为 type
            }));
            onChange(devices);
        });
        tracker.on('end', () => {
            console.log('[ADB] Device tracker ended');
        });
        return tracker;
    }

    /**
     * 获取设备属性
     */
    async getDeviceProps(serial) {
        const model = await this.shell(serial, 'getprop ro.product.model');
        const androidVersion = await this.shell(serial, 'getprop ro.build.version.release');
        const sdkVersion = await this.shell(serial, 'getprop ro.build.version.sdk');
        return {
            model: model.trim(),
            androidVersion: androidVersion.trim(),
            sdkVersion: parseInt(sdkVersion.trim(), 10)
        };
    }

    /**
     * 推送 scrcpy-server.jar 到设备
     */
    async pushServer(serial) {
        console.log(`[ADB] Pushing scrcpy-server to ${serial}...`);
        try {
            const device = this._device(serial);
            const stream = fs.createReadStream(VENDOR_SERVER_PATH);
            // device.push() 返回 Promise<PushTransfer>，需要先 await 拿到 transfer 对象
            const transfer = await device.push(stream, SCRCPY_SERVER_REMOTE_PATH);
            await new Promise((resolve, reject) => {
                transfer.on('end', resolve);
                transfer.on('error', reject);
            });
            console.log('[ADB] scrcpy-server pushed successfully');
        } catch (err) {
            throw new Error(`Failed to push scrcpy-server: ${err.message}`);
        }
    }

    /**
     * 建立端口转发：本地 TCP 端口 → 设备 localabstract socket
     * @param {string} serial - 设备序列号
     * @param {number} scid - scrcpy 会话 ID
     * @returns {number} 分配的本地端口号
     */
    async forward(serial, scid) {
        const port = await portfinder.getPortPromise({ port: 8900 });
        const device = this._device(serial);
        const socketName = `localabstract:scrcpy_${scid.toString(16).padStart(8, '0')}`;
        await device.forward(`tcp:${port}`, socketName);
        console.log(`[ADB] Forward: tcp:${port} → ${socketName} (${serial})`);
        return port;
    }

    /**
     * 移除指定设备的所有端口转发
     */
    async removeForward(serial) {
        try {
            const device = this._device(serial);
            // 列出该设备的所有端口转发并逐个移除
            const forwards = await device.listForwards();
            for (const f of forwards) {
                if (f.remote.includes('scrcpy')) {
                    await device.forward(`tcp:${f.local.replace('tcp:', '')}`, '');
                }
            }
        } catch (err) {
            // 忽略清理错误，不影响主流程
        }
    }

    /**
     * 在设备上执行 shell 命令并返回输出
     */
    async shell(serial, command) {
        return new Promise((resolve, reject) => {
            const device = this._device(serial);
            device.shell(command)
                .then((stream) => {
                    let output = '';
                    stream.on('data', (data) => { output += data.toString(); });
                    stream.on('end', () => resolve(output));
                    stream.on('error', reject);
                })
                .catch(reject);
        });
    }

    /**
     * 获取设备屏幕分辨率
     * @returns {{ width: number, height: number }}
     */
    async getScreenSize(serial) {
        const output = await this.shell(serial, 'wm size');
        const match = output.match(/Physical size: (\d+)x(\d+)/);
        if (match) {
            return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
        }
        console.warn('[ADB] Cannot parse screen size from:', output.trim());
        return { width: 1080, height: 1920 };
    }

    /**
     * 检查 scrcpy-server 文件是否存在
     */
    checkServerFile() {
        return fs.existsSync(VENDOR_SERVER_PATH);
    }

    /**
     * 启动 scrcpy-server 进程
     * @param {string} serial - 设备序列号
     * @param {number} scid - scrcpy 会话 ID
     * @param {object} options - 可选参数
     * @returns {Promise<Socket>} shell 流
     */
    async startScrcpyServer(serial, scid, options = {}) {
        const {
            maxSize = 1920,
            maxFps = 30,
            bitRate = 8000000,
        } = options;

        const args = [
            SCRCPY_VERSION,       // 第一个参数必须是版本号
            `scid=${scid.toString(16)}`,  // scid 必须传十六进制字符串
            `max_size=${maxSize}`,
            `max_fps=${maxFps}`,
            `video_bit_rate=${bitRate}`,
            'video_codec=h264',
            'audio=false',
            'control=true',
            'tunnel_forward=true',
            'cleanup=true',
            'power_off_on_close=false',
            'clipboard_autosync=false',
            'send_device_meta=true',
            'send_stream_meta=true',
            'send_frame_meta=true',
            'send_dummy_byte=true',
            'log_level=verbose',
        ];

        const cmd = `CLASSPATH=${SCRCPY_SERVER_REMOTE_PATH} app_process / com.genymobile.scrcpy.Server ${args.join(' ')}`;
        console.log(`[ADB] Starting scrcpy-server on ${serial} (v${SCRCPY_VERSION}, scid=${scid})...`);

        return new Promise((resolve, reject) => {
            const device = this._device(serial);
            device.shell(cmd)
                .then((stream) => {
                    stream.on('data', (data) => {
                        const text = data.toString();
                        // 打印所有 scrcpy-server 输出，不限于 INFO/ERROR
                        console.log('[scrcpy-server]', text.trim());
                    });
                    stream.on('close', (code) => {
                        console.warn(`[scrcpy-server] Process exited with code ${code}`);
                    });
                    stream.on('error', reject);
                    // 给 scrcpy-server 启动时间
                    setTimeout(() => resolve(stream), 1000);
                })
                .catch(reject);
        });
    }

    /**
     * 杀掉设备上的 scrcpy-server 进程
     */
    async killScrcpyServer(serial) {
        try {
            await this.shell(serial, 'pkill -f com.genymobile.scrcpy.Server');
            console.log(`[ADB] Killed scrcpy-server on ${serial}`);
        } catch (err) {
            console.warn(`[ADB] Failed to kill scrcpy-server:`, err.message);
        }
    }
}

// 单例
module.exports = new AdbClient();

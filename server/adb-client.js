const adb = require('@devicefarmer/adbkit');
const fs = require('fs');
const path = require('path');
const portfinder = require('portfinder');

const SCRCPY_SERVER_REMOTE_PATH = '/data/local/tmp/scrcpy-server.jar';
const VENDOR_DIR = path.resolve(__dirname, '..', 'vendor');
const VENDOR_SERVER_PATH = path.join(VENDOR_DIR, 'scrcpy-server');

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
            state: d.state, // 'device' | 'offline' | 'unauthorized' 等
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
                state: d.state,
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
            await new Promise((resolve, reject) => {
                device.push(stream, SCRCPY_SERVER_REMOTE_PATH)
                    .on('end', resolve)
                    .on('error', reject);
            });
            console.log('[ADB] scrcpy-server pushed successfully');
        } catch (err) {
            throw new Error(`Failed to push scrcpy-server: ${err.message}`);
        }
    }

    /**
     * 建立端口转发：本地 TCP 端口 → 设备 localabstract socket
     * @returns {number} 分配的本地端口号
     */
    async forward(serial) {
        const port = await portfinder.getPortPromise({ port: 8900 });
        const device = this._device(serial);
        await device.forward(`tcp:${port}`, 'localabstract:scrcpy');
        console.log(`[ADB] Forward: tcp:${port} → localabstract:scrcpy (${serial})`);
        return port;
    }

    /**
     * 移除指定设备的所有端口转发
     */
    async removeForward(serial) {
        try {
            const device = this._device(serial);
            const forwards = await device.listForwards();
            for (const fwd of forwards) {
                if (fwd.remote === 'localabstract:scrcpy') {
                    await device.forward(null, null);
                }
            }
        } catch (err) {
            console.warn(`[ADB] Failed to remove forwards for ${serial}:`, err.message);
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
     * 启动 scrcpy-server 进程
     */
    async startScrcpyServer(serial, options = {}) {
        const {
            maxSize = 1920,
            maxFps = 30,
            bitRate = 8000000,
        } = options;

        const args = [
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
            'send_frame_meta=true',
            'send_dummy_byte=true',
            'send_codec_meta=true',
            'log_level=info',
        ];

        const cmd = `CLASSPATH=${SCRCPY_SERVER_REMOTE_PATH} app_process / com.genymobile.scrcpy.Server ${args.join(' ')}`;
        console.log(`[ADB] Starting scrcpy-server on ${serial}...`);

        return new Promise((resolve, reject) => {
            const device = this._device(serial);
            device.shell(cmd)
                .then((stream) => {
                    stream.on('data', (data) => {
                        const text = data.toString();
                        if (text.includes('[server] INFO:')) {
                            console.log('[scrcpy-server]', text.trim());
                        }
                    });
                    stream.on('close', (code) => {
                        if (code !== 0 && code !== null) {
                            console.warn(`[scrcpy-server] Exited with code ${code}`);
                        }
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

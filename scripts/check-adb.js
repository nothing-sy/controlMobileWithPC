#!/usr/bin/env node
/**
 * 检查 ADB 环境和设备连接状态
 */

const { execSync } = require('child_process');

function run(cmd) {
    try {
        return execSync(cmd, { encoding: 'utf-8' }).trim();
    } catch (_) {
        return null;
    }
}

console.log('\n🔍 Android 远程控制 - 环境检查\n');

// 检查 ADB
const adbVersion = run('adb version');
if (!adbVersion) {
    console.log('❌ ADB 未安装');
    console.log('   请下载 Android SDK Platform Tools:');
    console.log('   https://developer.android.com/studio/releases/platform-tools\n');
    process.exit(1);
}
console.log('✅ ADB 已安装');
console.log(`   ${adbVersion.split('\n')[0]}\n`);

// 检查设备
const devices = run('adb devices');
if (!devices) {
    console.log('❌ 无法获取设备列表\n');
    process.exit(1);
}

const lines = devices.split('\n').filter(l => l.includes('\t'));
if (lines.length === 0) {
    console.log('⚠️  未检测到已连接的设备');
    console.log('   请确保:');
    console.log('   1. 手机通过 USB 连接到电脑');
    console.log('   2. 手机已开启「USB 调试」');
    console.log('   3. 手机上已允许此电脑的 USB 调试授权\n');
    process.exit(0);
}

console.log('✅ 已连接设备:');
for (const line of lines) {
    const [serial, state] = line.split('\t');
    const icon = state === 'device' ? '📱' : '⚠️';
    const stateText = state === 'device' ? '已就绪' : state;
    console.log(`   ${icon} ${serial} - ${stateText}`);

    if (state === 'device') {
        const model = run(`adb -s ${serial} shell getprop ro.product.model`);
        const version = run(`adb -s ${serial} shell getprop ro.build.version.release`);
        if (model) console.log(`      型号: ${model}, Android ${version}`);
    }
}

// 检查 scrcpy-server
const fs = require('fs');
const path = require('path');
const serverPath = path.resolve(__dirname, '..', 'vendor', 'scrcpy-server');

if (fs.existsSync(serverPath)) {
    const stat = fs.statSync(serverPath);
    console.log(`\n✅ scrcpy-server 已就绪 (${(stat.size / 1024 / 1024).toFixed(1)} MB)`);
} else {
    console.log('\n⚠️  scrcpy-server 未找到');
    console.log('   请下载 scrcpy-server 并放到 vendor/ 目录:');
    console.log('   https://github.com/Genymobile/scrcpy/releases');
    console.log(`   下载后重命名为 scrcpy-server 放到: ${serverPath}\n`);
}

console.log('\n✅ 环境检查完成，可以运行 npm start 启动服务\n');

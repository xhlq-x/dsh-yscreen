# dsh-yscreen

![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg) ![Version](https://img.shields.io/badge/version-v1.6.2-blue.svg) ![Android 12+](https://img.shields.io/badge/Android-12%2B-green.svg) ![Shizuku required](https://img.shields.io/badge/Shizuku-required-orange.svg)

![dsh-yscreen banner](https://raw.githubusercontent.com/xhlq-x/dsh-yscreen/main/docs/dsh-yscreen-banner_1_sjxz.png)

[English](README.md) | 简体中文

面向 **DeepSeek Harness (DSH)** 的 Android 12+ 后台虚拟屏插件：让 AI 在后台副屏上操控手机 App，**不占用主屏、不需要 Android 14**。

底层使用 **Shizuku**（uid 2000）守护 `Vs12Daemon` v7（`127.0.0.1:18260`）+ 常驻无障碍服务 `UiDump` v9（默认 `127.0.0.1:18261`）。

> Topic: `dsh-plugin` · License: MIT

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库并展示其插件信息。

## 核心特性

### 1. 省 token（Tree-First 控件树优先）
- `UiDump` 输出紧凑节点（短类名、省略假值、补 `viewId`/`scrollable`/`selected`/`checked`、响应附带包名），每行带副屏原生中心坐标 `@x,y`（配 `coordSpace:"display"` 传给 `vscreen_tap`）。
- `open` / `tap` / `tap_text` / `swipe` / `key` / `batch` **默认返回紧凑文本控件树而非截图**（例如设置主页约 450 字符 ≈ 150 token，比一张截图省 10 倍以上）。
- **自动补图兜底**：仅当控件树为空/节点极少（自绘或部分 WebView 页面）、节点被截断或步骤失败时自动附截图；显式 `screenshot:true` 或 `vscreen_screen` 始终返回截图。
- 节点版本快照**按 `displayId` 独立维护**：多槽位/多智能体并行读写不互相使缓存失效。

### 2. 降步骤（智能联动与不空等）
- 已打开的 App 再次 `vscreen_open` 直接复用副屏现有任务，跳过约 2.6s 的 pendingIntent 冷启动。
- 坐标点击优先走无障碍 `tapAt`（对坐标下最内层可点控件执行 `ACTION_CLICK`，自动拦截输入框避免软键盘弹到主屏）。
- `vscreen_batch` 联动语法：
  - `expect`：动作后自动等待指定文字出现（如 `{"tapText":"WLAN","expect":"可用网络"}`）；
  - `thenText`：成功后紧接着点下一个按钮；
  - `back:true`：安全返回；`waitForText` 支持 `gone:true`；
  - `waitForText` 优先用服务端 `waitText` 内联等待（130ms 进程内轮询，不反复跨进程拉全树）。

## 运行环境要求

- Android 12+ 设备（已在 proot 容器形态的 DSH 手机环境中验证）。
- 已安装并启动 **Shizuku**，并为 DSH 的 Android Shell（`android_shell`）授予 shell 权限。
- Node.js >= 18，DSH（在 `0.3.0-rc.2` 上测试通过）。
- 可选：宿主 DSH 自带的 `sharp`（用于图片缩放，有则用、无则自动跳过）。
- 不需要 root：Shizuku 提供的 shell 权限（`uid=2000`）即可，且 JS 与 Java 双层拒绝主屏（`displayId<=0`）操作，不会抢占前台屏幕。
- 电量与兼容性：虚拟屏空闲 3 分钟后自动释放；部分 App 会屏蔽副屏或使用安全窗口（截图可能全黑，但无障碍控件树通常仍可用）；不同厂商 ROM 的后台限制有差异，请保持 Shizuku 运行。

## 安装

通过 GitHub 安装（无需构建，dex 已预编译并随包附带）：

```sh
dsh plugin --profile web add github:xhlq-x/dsh-yscreen
```

本地目录安装（开发调试）：

```sh
dsh plugin --profile web add /path/to/dsh-yscreen
```

包内已声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，会自动插入插件行 `vscreen12`。

## 工具列表（11 个）

- `vscreen_open`：打开应用（复用已开任务，默认回紧凑控件树）
- `vscreen_screen`：显式读截图（总是带图 + 紧凑树）
- `vscreen_tap`：按坐标点击（控件树坐标用 `coordSpace:"display"`）
- `vscreen_tap_text`：按文字点击 / `setText` 中文输入 / `scrollTo` 滚动查找
- `vscreen_batch`：主力连招工具（多步合并 + `expect`/`thenText` 联动 + 失败自动补图）
- `vscreen_swipe` / `vscreen_key`（`code:4` 安全返回）/ `vscreen_exec`（uid 2000 shell）
- `vscreen_status` / `vscreen_stop` / `vscreen_clean`

## 常用环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `VSCREEN12_UI_SERVICE` | `1` | 设为 `0` 关闭常驻控件服务 |
| `VSCREEN12_UI_PORT` | `18261` | `UiDump` 回环端口 |
| `VSCREEN12_PORT` | `18260` | `Vs12Daemon` 回环端口 |
| `VSCREEN12_DIRECT_CLICK` | `1` | 设为 `0` 关闭无障碍直点 |
| `VSCREEN12_TREE_OPEN_WAIT_MS` | `1500` | 冷启动 `vscreen_open` 等控件树就绪的上限 |
| `VSCREEN12_TOKEN_FILE` | `$DSH_HOME/dsh-go/vscreen12-token` | 私有 token 文件路径（0600） |
| `VSCREEN12_STAGE_DIR` | `/sdcard/Download/DSH-Go/vscreen12-plugin` | 共享存储暂存目录（dex 有 SHA-256 校验） |

## 安全与信任边界

- 守护仅监听 `127.0.0.1` 并校验 `X-Token`；token 只存于私有目录（0600），不以明文落 `/sdcard`。
- JS 与 Java 双层拒绝主屏（`displayId=0`）操作；拦截 `HOME`/电源/音量/`Enter` 等会派发到主屏的全局按键。
- dex 复制进 `/data/local/tmp/vs12/`（0700，shell 私有）前后均做 SHA-256 校验。
- 完整分析见 [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md)。**注意：`vscreen_exec` 是 uid 2000 shell 能力，token 即全部防线。**

## 开发与 DEX 重编译

源码位于 `daemon/Vs12Daemon.java` 与 `daemon/UiDump.java`。

```bash
# 离线单元测试（9/9）
npm test

# 重编译 uiautomator-dump.dex（r8-9.6.3.jar 需自行从 Google Maven 下载）
javac -source 8 -target 8 -bootclasspath /path/to/android-23/android.jar \
  -cp /path/to/android-23/android.jar -d /tmp/uidump-classes daemon/UiDump.java
java -cp r8-9.6.3.jar com.android.tools.r8.D8 --release --min-api 23 \
  --lib /path/to/android-23/android.jar --output /tmp/uidump-dex $(find /tmp/uidump-classes -name '*.class')
cp /tmp/uidump-dex/classes.dex daemon/uiautomator-dump.dex
```

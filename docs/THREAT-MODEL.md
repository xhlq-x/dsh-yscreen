# yscreen / vscreen12 威胁模型与信任边界

适用版本：dsh-yscreen v1.6.2（Cordis 插件 id=`vscreen12`），`Vs12Daemon` v7（`127.0.0.1:18260`），`UiDump` v9（`127.0.0.1:18261`）。

> 本威胁模型最初随 v1.5.0 编写，第 3–7 节的 token、dex 校验、主屏隔离与 epoch 机制在 v1.6.2 中保持不变。

## 1. 组件与权限模型

| 组件 | 运行身份 / UID | 监听地址 | 能做什么 |
|---|---|---|---|
| yscreen 插件（DSH Node 进程，proot 内） | App 真实 Linux UID（本机实测 `uid=10599`，非 Android root，无 `CAP_*`） | 主动发起 HTTP | 读写 App 私有目录（`/root/.dsh/...`）与共享存储 `/sdcard/...`；不能直读 shell 0700 目录 |
| `Vs12Daemon` | `uid=2000(shell)`（经 Shizuku / `android_shell` 的 `app_process` 拉起） | `127.0.0.1:18260` | 创建/释放虚拟屏、向指定 displayId 注入触摸、`/exec` 执行任意 shell(uid 2000) 命令、`am start`/`am force-stop`/`dumpsys` |
| `UiDump`（常驻服务） | `uid=2000(shell)` | `127.0.0.1:18261` | 读取副屏无障碍窗口树、`/op` 执行 `ACTION_CLICK` / `ACTION_SET_TEXT` / `ACTION_SCROLL_FORWARD` |
| `UiDump`（一次性回退 `-d <did>`） | `uid=2000(shell)` | 无网络监听，stdout 输出 JSON | 抓取指定副屏节点树 |

## 2. 信任边界

1. **Loopback 不等于认证**：两个服务均只绑定 `127.0.0.1`，但同一 Android 设备上的任何本地进程（包括其它 App 沙箱内的进程）都能连 `127.0.0.1`。因此**唯一接口级防线是 `X-Token` 头**（`/exec` 等受保护路由校验失败返回 403/`unauthorized`；UiDump 校验所有请求含 `/health` 的 `X-Token`；daemon 的 `/health` 不带 token 可返回版本与 `epoch`）。
2. **`/exec` 是全局 shell(uid 2000) 能力**：
   - `/launch` 拒绝宿主包名（`io.github.ccch1mneyyy.dsh_app`、`com.dshmobile.probe`）**只是局部防线，不是全局安全边界**。任何持有 token 的调用方都能通过 `POST /exec` 执行 `am force-stop io.github.ccch1mneyyy.dsh_app`、`am start -n <宿主Activity>`、`input` 或修改 `/data/local/tmp` 下的文件来绕过 `/launch` 的包名过滤。
   - 因此**真正的信任边界是 token 的保密性**以及 `/data/local/tmp/vs12`（0700，属主 shell）的目录权限，而不是单个 HTTP 路由的黑名单。
3. **主屏（displayId=0）隔离**：
   - 虚拟屏工具（JS 侧）与 `UiDump /op`（服务端 `displayId <= 0` 直接拒绝）双层拒绝主屏操作。
   - 触摸事件使用 `InputEvent.setDisplayId` 或 `input -d <did>` 绑定到指定副屏。
   - `HOME(3)` / 电源 `26` / 音量 `24,25` / `Enter(66)` / `Delete(67)` / `Tab(61)` 会被系统派发到焦点所在的物理主屏，故 JS 侧一律拦截拒绝。
   - 可编辑输入框（`ed:true`）上的坐标点击会唤起软键盘并可能弹到主屏，故 `vscreen_tap` 坐标路径拦截，强制走 `setText`（无障碍 `ACTION_SET_TEXT`，不带 `ACTION_FOCUS` 优先）。

## 3. Token 生命周期（R1-6 变更）

- **v1.4.1 的问题**：`start-vsd.sh` 把 token 复制到 `/sdcard/dsh-vs12-token`（`chmod 644`），`bootstrapDaemon` 也把 token 写到 `STAGE_DIR/.token`（`chmod 644`）。共享存储 `/sdcard` 上任何具有存储权限的第三方 App 都能读取该 token，进而通过 `127.0.0.1:18260/exec` 以 `uid=2000` 执行任意命令——这直接击穿了第 2 条的唯一边界。
- **v1.5.0 的做法**：
  - token 只保存在 **App 私有文件**：`$DSH_HOME/dsh-go/vscreen12-token`（或环境变量 `VSCREEN12_TOKEN_FILE` 指定路径），权限 **0600**，目录 0700。
  - 分发到 Android shell 侧 `/data/local/tmp/vs12/token`（0600，shell 私有 0700 目录内）通过 **base64 编码后随启动脚本经内存 shell 管道写入**，不在 `/sdcard` 落盘明文 token。
  - 启动脚本不再往 `/sdcard/dsh-vs12-token` 写 token，bootstrap/升级结束时主动清理历史遗留的 `/sdcard/dsh-vs12-token`。
  - `readTokenSync` 只读 `VSCREEN12_TOKEN_FILE` / App 私有 token 文件，删除 `/sdcard/dsh-vs12-token` 和 `STAGE_DIR/.token` 候选路径；401/403 时清空内存 token 缓存并重新走受控的 token 同步。

## 4. 代码（dex / 脚本）加载完整性

- `/sdcard/Download/DSH-Go/vscreen12-plugin`（`STAGE_DIR`）位于共享存储，任何具备存储写权限的进程都可能篡改其中的 dex 或启动脚本；而 `app_process` 由 shell(uid 2000) 执行。
- 防线：
  1. 加载前计算插件包内 `BUNDLED_DEX` 的 SHA-256，与 `STAGE_DIR` 中暂存文件逐字节校验一致才使用；不一致则原子重写后再校验，仍不一致直接抛错中止。
  2. 在 shell(uid 2000) 侧把暂存 dex 复制进 `/data/local/tmp/vs12/`（0700，shell 私有）并 `chmod 600`，使用 `.new` + 原子 `mv` 防半写文件。
  3. 启动脚本接收 `DEX_SHA256` 环境变量，在 `app_process` 加载前用 `sha256sum`（回退 `toybox sha256sum`）再次校验目标 dex 哈希，不匹配立即 `DEX_SHA256_MISMATCH` 退出，不启动守护也不破坏原 token。
  4. `UiDump` 常驻服务脚本同样先校验 `uiautomator-dump.dex` 的 sha256 再复制到私有目录 `chmod 600` 启动。
  5. 启动失败退避与次数上限：失败后指数退避（30s 起步、上限 300s），累计达到 `BOOT_MAX_FAILURES=5` 后不再无上限拉起 `android_shell`（避免坏包或 Shizuku 未授权时无限弹确认/无限重试）；UiDump 启动失败同理指数退避（5s 起步、上限 60s）。

## 5. 缓存一致性与 epoch 边界

- 虚拟屏槽位的 `displayId`、`frames`（帧计数器）、`prevSig`（上一帧签名）、`shotW/H`、`nodesCache` 都是**某一次 daemon 进程生命周期内**的状态。若 daemon 被杀重启，新进程的 `frames` 从 0 重新计数、displayId 重分配，旧缓存会造成：
  - `after=<旧frames>` 长轮询永久超时；
  - `displayId` 指到已释放的屏幕；
  - 误判画面“未变化”而省略新截图。
- 防线（R1-1）：
  - daemon `/health` 与 UiDump `/health` 返回 `epoch`（进程启动时 `System.currentTimeMillis()`）。
  - JS 在每次 `/health`（2s 超时、短缓存）发现 daemon `epoch` 变化时立即 `clearSlotStates()`（清空 `displayId`、帧号、签名、`nodesCache` 与节点版本号）；UiDump `epoch` 变化时清空节点版本号缓存。
  - 节点缓存为**写后主动失效**的 1.5s 短 TTL 缓存：所有 tap/swipe/click/setText/scrollTo/key 写路径立即失效缓存；`waitForText` 在循环内复用短 TTL 快照，减少重复全量拉树。
  - UiDump 支持 `?known=<version>` 增量响应：只有节点 JSON 内容不变且未发生非 query 操作时版本号才不变，命中返回 `notModified:true`（空 `nodes`），JS 复用本地数组。

## 6. 节点截断（R1-4）与空结果语义

- `UiDump` 遍历设有节点数上限（`collectJson` 1500 条，`collectItems` 2000 条）与深度上限（40 层）。
- 达到上限并丢弃了后续可见候选节点时，响应显式携带 `"truncated":true`。
- 当 `tapByText`、`waitForText`、坐标兜底查找未找到目标且 `truncated === true` 时，**不能断言“目标绝对不存在”**：返回的错误信息显式附带截断提示（目标可能在未输出的后半部分，建议滚动列表、精确关键词或坐标操作）。

## 7. 非目标（明确不防的威胁）

- 不防已经获得 `uid=2000(shell)`、系统签名权限或 root 权限的本地攻击者（他们本就可直接调用 `input`、读 `/data/local/tmp/vs12/token`）。
- 不防 Android 系统服务被攻破或内核级攻击。
- 不承诺在未开启 Shizuku 的设备上完成守护冷启动（首次拉起依赖 `android_shell` 授权通道）。

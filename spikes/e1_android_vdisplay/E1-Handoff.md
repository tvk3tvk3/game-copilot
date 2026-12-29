# Game Copilot · E1 安卓虚拟副屏交接

2026-12-28 · OPPO Find X8 · **已暂停，等用户明确恢复后再操作手机**

## 接手结论

**同一部手机亮屏时，微信聊天和正式版小游戏可以稳定并存，且 `private-focus`（含 `STEAL_TOP_FOCUS_DISABLED`）已通过单变量对照实证：迁移与 3 次连续定向点击期间顶层焦点全程锁在 0 号屏（12/12），主屏窗口焦点不丢失，用户中文拼音打字与滑动零中断。** 真锁屏休眠与无线 ADB（受当前办公 Wi-Fi 终端隔离阻塞）按用户决策暂挂，优先沿「USB + `private-focus` + 亮屏后台无感并发 / 锁屏暂停解锁续跑」跑通端到端功能闭环。

| 决策项 | 当前证据 | 状态 |
|---|---|---|
| Mac 不弹窗、不合成键鼠 | USB 连接，视频会话无桌面窗口，使用 Android 指定显示器触摸 | 本机通过 |
| 微信聊天与小游戏分离 | 主屏 LauncherUI 和副屏 AppBrandUI1 属于两个独立任务。用户先手动打开游戏，迁移时曾重载 | 本游戏可行，未验证自动冷启动 |
| 亮屏游戏触控 | 首轮 2/2 + 本轮 A 组 3/3 + B 组 3/3 均通过原子序列表截图肉眼验真。ADB 请求耗时 48–75 ms | **已通过** |
| 手机主屏输入并发 | A 组 `private-focus`（`e18ab424d5733f`，屏 19）12/12 次 `mTopFocusedDisplayId=0`、`focus0=wechat`、`mInputShown=true`、用户反馈无中断；B 组 `private`（`e1eb812ffac1ff`，屏 20）迁移及首击即抢焦为 `20`、`focus0=none`（11/12），用户体感无明显异常 | **`private-focus` 已通过单变量对照** |
| 真锁屏 | 私有副屏 ON 但 `KeyguardController` 加 `keyguard` 休眠标记导致 `mSleeping=true`、零新帧 | **暂挂（按用户决策后续补齐）** |
| 解锁后恢复 | 首轮解锁后原会话自行恢复；`private-focus` 锁屏-解锁续跑待后续补测 | 首轮通过，新配置待补测 |
| 无线 ADB | 已完成 `power/stats.py` 去 `-d` 硬编码及 `probe.py` `ADB_SERIAL` 支持；实测当前办公 Wi-Fi 开启 AP 终端隔离（`<LAN_IP>` → `<LAN_IP>` `No route to host`） | **暂挂（待无隔离局域网复测）** |

## 1. 本轮为何仍是 displayGroupId 0

**有实机日志支持的解释**：系统接受了创建时的标志，实际组号由后续分配逻辑决定。Find X8 报告 `separate_timeouts=true`，只有一个显示组和一个电源组。系统日志中七组副屏均由 `LogicalDisplayMapper` 分到组 0，原因码均为 0。

Android 17 的参考源码给出了与实测吻合的链路。

1. [scrcpy 5.2 NewDisplayCapture](https://github.com/Genymobile/scrcpy/blob/v5.2/server/src/main/java/com/genymobile/scrcpy/video/NewDisplayCapture.java#L233-L259) 同时请求独立组、设备组等标志。系统日志明确提示本次没有关联的 VirtualDevice。去掉 DEVICE_DISPLAY_GROUP 后分组仍为 0。
2. [DisplayGroupAllocator](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android17-release/services/core/java/com/android/server/display/DisplayGroupAllocator.java#58) 将原因码 0 定义为非桌面模式，选择主组类型。[LogicalDisplayMapper](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android17-release/services/core/java/com/android/server/display/LogicalDisplayMapper.java#1207) 在开启独立超时策略时查找匹配组，[已有组号可优先返回](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android17-release/services/core/java/com/android/server/display/LogicalDisplayMapper.java#1468)。这可以解释独立组标志存在、最终仍落在 0 的现象。未修改系统开关，也未取得 ColorOS 私有源码，不能将该解释扩大为所有系统上的唯一原因。
3. [VirtualDisplayAdapter.isNeverBlank](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android17-release/services/core/java/com/android/server/display/VirtualDisplayAdapter.java#328) 对私有、非镜像、没有请求独立组或设备组的显示器设置 NEVER_BLANK。本轮确实观测到两块满足条件的屏保持 ON。
4. [KeyguardController](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android17-release/services/core/java/com/android/server/wm/KeyguardController.java#587) 和 [DisplayContent.shouldSleep](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/android17-release/services/core/java/com/android/server/wm/DisplayContent.java#7029) 解释了另一层限制。即使显示电源保持开启，锁屏也可以给窗口添加休眠标记。实机副屏 12 只剩 keyguard，仍报告 mSleeping=true、mCurrentFocus=null。

## 2. 七组真机对照

本轮在独立 ADB 进程中复用 scrcpy 5.2 的显示创建组件，用 ImageReader 计数。各屏请求 720 × 1280、320 dpi。表中 stock 复现首轮创建标志，视频接收方式与首轮不同。**只有 12 号屏运行真实游戏**，另外六个屏用于电源和分组对照。历史 ID 不能复用。

| 屏 | 实验配置 | 关键变化 | 组 | 真锁屏电源 | 系统休眠标记 |
|---|---|---|---|---|---|
| 13 | stock | 公开，独立组、设备组、ALWAYS_UNLOCKED | 0 | OFF | Display-off |
| 14 | own | 13 去掉设备组 | 0 | OFF | Display-off |
| 15 | own-basic | 14 再去掉 ALWAYS_UNLOCKED | 0 | OFF | Display-off + keyguard |
| 16 | public | 15 再去掉独立组 | 0 | OFF | Display-off + keyguard |
| 18 | private-group | 15 切换为私有 | 0 | OFF | Display-off + keyguard |
| 17 | private | 16 切换为私有，获得 NEVER_BLANK | 0 | ON | keyguard |
| 12 | private-focus | 17 增加 STEAL_TOP_FOCUS_DISABLED | 0 | ON | keyguard |

**首轮**：原版 scrcpy-server，USB，显示器 8，游戏任务 22645，主微信任务 22638。亮屏下约 11.95 fps（限速 12 fps），游戏由车夫台词推进至主角回答，再到对话消失、马车离开。真锁屏首末有效采样跨度 180.7 秒，18 次状态采样，未收到新帧。一次状态查询超时，视频进程持续运行。解锁后恢复。

**本轮**：私有副屏 12，小游戏任务 22646。锁屏前已核验《我在古代有座城》车夫对话。主屏微信与副屏游戏各有窗口焦点，顶层焦点为 0。用户按下电源键，系统报 inputRestricted=true、主屏 OFF。每组 21 次有效采样，跨度 104.0 秒，随后用户要求暂停。游戏画面帧数始终为 2177，最后一次探针心跳显示画面已过期约 106.5 秒。帧号来自手机端 ImageReader，不能与首轮 H.264 接收帧率直接比较。锁屏期间没有发点击，也没有补足 180 秒。本轮未测解锁恢复。

## 3. 当前边界与现场状态

- 工作目录为 `./spikes/e1_android_vdisplay/`。Mac 为 M5 Pro 48 GB。手机 OPPO PKB110，Android 17 / API 37、ColorOS 17，微信 8.0.80。ADB 37.0.3、scrcpy 5.2、Python 3.11。工具按项目隔离。
- 已停止七个副屏与监控进程，确认本轮虚拟屏、E1Display 进程和临时 JAR 已清理。没有更改锁屏安全策略、全局显示配置或无线调试。USB 调试授权和 Mac 的 ADB 服务保留。可正常解锁使用手机。
- 用户已要求不再启动其他大型游戏。此前《王者万象棋》自行开始大更新时已停止，实际流量未知。《完美钢琴》横竖屏切换触发保护。不要用此结果声称 APK 点击已通过。
- 不重试 macOS 原生输入、AX、手柄或切焦。当前只做 L5 真机底座，禁止提前开发托盘、技能和业务。不要注入微信、改变安全锁屏、读取主屏聊天或输入内容。无授权不登录、领福利、发消息、消耗资产或下载游戏资源。
- 本轮用户同意的单次「点击继续」仅限当时可核验的锁屏实验，未执行。后续操作按新任务范围执行。副屏不能验证身份、目标应用失焦、画面过期或锁屏时，停止输入，绝不回退到 0 号屏。

## 4. 恢复后的工作顺序

1. **先验证亮屏焦点**。保留 private-focus 作为候选，与 private 做单变量对照。同一游戏安全页面、主屏持续中文输入或拖拽，记录迁移前后、点击前后的顶层焦点、两屏窗口焦点、输入法状态及用户反馈。目标是剧情推进且主屏操作不中断。当前证据只支持迁移时焦点留在 0。
2. **锁屏线设停止条件**。只在有新证据证明系统正式支持独立电源与活动生命周期时再跑完整 180 秒。使用新鲜副屏图像核验真实游戏状态。仅显示 ON、任务 visible 或进程存活均不足以通过。保持系统清醒而关闭物理显示只能作为独立测试。若产品接受锁屏暂停、解锁后重新验真再继续，需由用户确认这一体验取舍。
3. **无线 ADB**。用户在可信局域网主动开启系统无线调试并配对后，先验证唯一设备身份、USB 与 Wi-Fi 的 P50/P95、断线时停止输入、重连后重新识别显示器。现有 `power/stats.py` 固定调用 `adb -d`，仅适用于 USB，不能原样用于无线。无需打开传统明文 TCP 端口。
4. **工程注意**。本轮 `power/compare.py` 是按需截帧的诊断程序，不能当成连续视频生产驱动。已有一次截帧请求因等待新帧超时而失败，后续成功。复测前给截图增加请求序号、出帧时间和原子写入，避免重复使用旧图。仅有帧计数或画面变化不能验真，需保存点击前后的明确 UI 变化。

## 5. 文件索引

| 文件或目录 | 用途 |
|---|---|
| `probe.py`、`e1`、`live.py`、`move_game.py` | 设备检查、首轮视频接收、游戏任务识别及保护 |
| `power/E1Display.java`、`power/build.sh`、`power/compare.py` | 本轮显示创建、编译、七组配置及清理 |
| `power/stats.py`、`power/watch.py`、`observe.py` | 电源、显示组、窗口焦点与输入法采样 |
| `runs/e1b1428de335a6/` | 首轮微信游戏点击与 180 秒锁屏证据 |
| `runs/e1425087fab620/` | 本轮 12 号屏锁屏前原图、帧数、状态与事件日志 |
| `work/power/assignment.txt`、`groups.txt`、`lock-map.txt` | 系统分组原因、分组清单及各显示器的休眠原因 |
| `work/power/` | 已核验的本地 JDK、Android SDK 编译组件及 AOSP 参考源文件。证据包不含这些工具及设备凭据 |
| `runs/e18ab424d5733f/` | 12-28 下午 A 组 `private-focus` 亮屏 3 连击并发证据（12/12 零抢焦、原子序列图 `shot-001`..`shot-008`） |
| `runs/e1eb812ffac1ff/` | 12-28 下午 B 组 `private` 单变量对照证据（迁移与首击抢焦至屏 20、原子序列图 `shot-001`..`shot-009`） |
| `power/focus_burst.py` | 12-28 下午新增的并发点击 + 高频焦点/IME 采样验证脚本 |

## 可直接复制的交接 Prompt

> 接手 ./spikes/e1_android_vdisplay/，先读 E1-Handoff.md。当前项目已暂停，收到用户明确恢复指令再动手机。目标是 Win/Mac 不抢占电脑、尽量不影响手机使用的轻量游戏助手，只做 L5。OPPO Find X8 已实测微信任务可分离，亮屏点击 2/2 成功。首轮真锁屏 180.7 秒断帧。本轮七种配置全部进入显示组 0，private-focus 保持 ON，但窗口被 keyguard 休眠，21 次采样跨度 104 秒内零新帧，用户要求暂停。不要把 ON 或任务可见当成通过。优先在亮屏条件下验证新配置的输入焦点与真实并发，再评估无线 ADB。锁屏仅沿系统支持的机制调查，不更改安全设置。禁止启动其他大型游戏，禁止对未知页面或主屏投递输入。以真实截图、窗口状态、时间戳及用户反馈交付，未测写未知。

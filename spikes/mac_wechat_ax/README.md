# Mac 微信小游戏的只读无障碍检查

在 macOS 27.0、微信 4.2.2 和正式版《我在古代有座城》上检查。使用已有的权限。没有写入无障碍属性，没有执行动作，没有向系统投递键鼠事件，也没有领取物品。

## 如何复核

在 ./spikes/mac_wechat_ax 目录中，游戏已打开且未最小化时运行 `../mac_skylight_probe/.venv/bin/python inspect_overlay.py`。使用的是已有的 PyObjC 环境，依赖 AppKit、Quartz 和 ApplicationServices。坐标样本针对本机两种布局。应用窗口移动或缩放后，优先参考由 Q、领取节点计算的中心。输出中的矩形以游戏窗口左上角为原点，单位为 macOS 逻辑点。

通过微信主进程的 AXUIElementCopyElementAtPosition 在游戏窗口坐标查询。等远程控件树加载后，沿 AXParent 回溯到 WeChatAppEx 的游戏子树，再枚举 AXChildren、AXDOMIdentifier 和 AXUIElementCopyActionNames。主进程 AXWindow 直接列出的子控件数是 0。首次按点查询可能只得到 AXScrollArea，需要等待后复查。只读调用使用 Apple 的[坐标查询接口](https://developer.apple.com/documentation/applicationservices/1462077-axuielementcopyelementatposition)。

## 结果

- overlay.json 是首轮快照。窗口 382 × 722，前台应用的窗口边界完全覆盖它。远程子树共 49 个节点，0 个声明 AXPress。画布在 (0, 44)，大小 382 × 678。Q 为 AXStaticText，外圈 54 × 54，中心 (312, 682)。额外对横坐标 291、312、333 和纵坐标 664、682、700 的九种组合做了复查，均命中 canvas。这九次复查单独在终端完成。快照中的 mapping 是附近的 (310, 682)。
- welfare.json 是展开福利栏后的快照。窗口 796 × 722，前台窗口从游戏左边缘右侧 17 点开始覆盖，完整遮住领取区域和游戏画布。远程树共 96 个节点，有 7 个 AXPress，均为左侧导航或工具按钮。每日登录礼包的领取文字与其祖先未列出 AXPress 或自定义动作。画布起点平移到 (414, 44)，大小不变。Q 中心命中 canvas。第二次快照增加了 customCount 和从文字位置计算的采样点。
- AXPress 声明仅表示有可请求的按下动作。没有调用任何动作，无法确认后台是否生效，也无法由此承诺焦点安全。AXShowMenu 和 AXScrollToVisible 不用于模拟点击。Chromium 在 [browser_accessibility_cocoa.mm](https://github.com/chromium/chromium/blob/main/ui/accessibility/platform/browser_accessibility_cocoa.mm) 中对默认动作有检查，只作机制参考，微信内嵌版本未核实。

## 决策

能读取映射和礼包状态。对当前样本，游戏内没有发现可执行的独立控件。若继续，只在另一个本来就有平台任务的小游戏上复核实际任务按钮和祖先节点。需有可调用动作、明确无消费且可逆的测试目标，才考虑另行验证执行与焦点。仅侧栏导航可操作不算打通游戏任务。

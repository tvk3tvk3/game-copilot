# Mac 微信小游戏虚拟手柄实测

设备为 Apple Silicon Mac，macOS 27.0（26A425）。测试只使用原生游戏手柄输入。发送器不发键鼠事件，不使用真实手柄，也不需要虚拟机。

## 已执行

| 时间 | 实验 | 实际结果 |
| --- | --- | --- |
| 2026-12-25 | 普通用户直接调用 CoreHID 和 IOKit | 两个公开 API 都返回 nil。SDK 的 IOKit 头文件声明必须拥有 `com.apple.developer.hid.virtual.device`。 |
| 2026-12-25 | OpenJoystickDriver 0.9.0 | 从项目官网链接下载。app 签名通过 strict/deep 检查，系统接受 Notarized Developer ID，签名包含虚拟 HID entitlement。 |
| 2026-12-25 | 授权前启动原生虚拟手柄 | OpenJoystickDriver 报 E2006，具体为 Input Monitoring denied for the virtual HID device。 |
| 2026-12-25 | 经用户授权后，使用 GameControllerCompatible 配置 | macOS GameController 枚举为 Xbox Wireless Controller [Xbox One]，实收 A 按下、松开和 B 按下、松开，结束后收到断开通知。 |
| 2026-12-25 | 《我在古代有座城》在微信 4.2.2 前台，打开内置映射编辑并选中点击槽 | 分别热接入 Xbox Wireless Controller 和 DualSense，各发 South、East 一次。独立观察器收到两种手柄的按下与松开。前后截图中槽仍为 Q，游戏对话未推进。 |
| 未执行 | 完全遮挡后触发目标触摸 | 前台绑定未通过，缺少可用于验证的手柄到触摸映射。 |
| 2026-12-25 | 清理 | 停止 OJD，并使用 tccutil 按 app 重置 ListenEvent、Accessibility、PostEvent。重启后中性手柄帧再次在创建阶段被拒，随后停止服务。 |

## 探针

使用 `swiftc -parse-as-library GamepadProbe.swift -o gamepad-probe` 编译直接发设备探针。使用 `swiftc -parse-as-library GamepadObserver.swift -o gamepad-observer` 编译只读观察器。观察器设定自身后台监听，返回结果不代表目标应用也能后台接收。

签名发送器位于此目录的 `.work/OpenJoystickDriver.app`。调试文件 `.work/observer-control.log` 保存系统接收到的手柄按键事件。

前台实测原图和日志分别为 `.work/game-controller-compatible-front-*` 与 `.work/dual-sense-compatible-front-*`。两次均对已打开的游戏热接入手柄。结论限于该客户端、游戏、映射界面和所测手柄。

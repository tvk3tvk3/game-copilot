<div align="center">

# Game Copilot

**中文** | [English](README.en.md)

**跨平台纯网页端 · 后台隐式手游与微信小游戏智能托管助手**

*零桌面弹窗 · 零物理键鼠劫持 · 手机主屏零抢焦 · 无脚本跨品类泛化 · 跨用户共享技能库*

[![Platform](https://img.shields.io/badge/Host-macOS%20%7C%20Windows%20%7C%20Linux-0ea5e9?style=flat-square)](#平台兼容性与路线图)
[![Browser](https://img.shields.io/badge/Client-Chrome%20%2F%20Edge%20WebUSB-22c55e?style=flat-square)](#快速启动)
[![Device](https://img.shields.io/badge/Device-Android%20Private%20VirtualDisplay-8b5cf6?style=flat-square)](#系统架构)
[![Model](https://img.shields.io/badge/AI-BYOK%20Multimodal%20VLM%20%2B%20L0%2FL1%2FL2-f59e0b?style=flat-square)](#四层混合智能引擎)
[![Safety](https://img.shields.io/badge/Security-Zero%20Injection%20%7C%20Zero%20Root-ef4444?style=flat-square)](#安全与隐私红线)

</div>

---

## 为什么做 Game Copilot？

市面上常见的挂机助手要么需要把游戏窗口置顶抢占电脑键鼠、打断办公与中文输入法，要么依赖按游戏写死的脆弱脚本或高风险进程注入。

**Game Copilot** 选择了一条完全不同的工程路线：
- **电脑端零打扰**：纯浏览器打开即用（Win / Mac / Linux 通用），**不弹出任何游戏桌面窗口，不移动物理鼠标，不劫持键盘与中文输入法**；支持可调大小的 Document PiP 悬浮小窗随时预览与手动接管。
- **手机端真并发**：利用 Android `private-focus` 私有虚拟副屏把微信小游戏或原生 APK 迁移到后台隐形屏幕运行，**手机主屏保持 `mTopFocusedDisplayId=0` 零抢焦**——边挂机边正常聊微信、打字、滑动互不干扰。
- **零脚本跨品类泛化**：融合 **L0 本地视觉伺服 + L1 视觉模板自学习 + L2 极速 VLM + System 2 高清宏观反思**，无需为单款游戏手写规则，已实测跑通**俯视角模拟经营走位类**与**塔防合成肉鸽类**两类完全不同玩法的小游戏。
- **越用越聪明的云端技能库**：统一在标准 `1080×1920 @ 420dpi` 虚拟屏渲染，自动识别游戏并实时沉淀动力学指纹、按钮模板与玩法攻略；**用户 A 跑过的游戏，用户 B 打开即可自动复用**。

---

## 效果演示（Demo Showcase）

### 主控台全貌（WebUSB 私有副屏 + L0/L1/L2 实时日志 + 云端自动沉淀）

<div align="center">
  <img src="docs/media/dashboard.png" alt="Game Copilot Dashboard" width="96%" />
</div>

<br/>

### 画中画并发控台 & 跨品类无脚本实测动图

| Document PiP 悬浮小窗 | 模拟经营走位（《我在古代有座城》） | 塔防合成肉鸽（《指尖王国》） |
| :---: | :---: | :---: |
| <img src="docs/media/pip_concurrency.png" alt="PiP Floating Console" width="240" /> | <img src="docs/media/demo_tycoon.gif" alt="Tycoon Gameplay Demo" width="240" /> | <img src="docs/media/demo_td.gif" alt="Tower Defense Gameplay Demo" width="240" /> |
| *可调大小浮窗监控与直接接管，主屏 `topFocus=0` 零抢焦* | *12Hz 全局光流多拐点绕障 + L1 125ms 秒点 + System 2 破局* | *零脚本冷启动识别塔防玩法 + 拖拽合成 + 三选一天赋* |

---

## 系统架构

```mermaid
flowchart LR
    subgraph Phone["Android 手机（免 Root / 拔线即清）"]
        VD["E1Display.java<br/>private-focus 虚拟副屏<br/>1080×1920 @ 420dpi"]
        Game["微信小游戏 / 原生 APK<br/>displayId > 0（主屏零抢焦）"]
        Input["InputManager.injectInputEvent<br/><3ms 点击 / 长按 / 拖拽 / 摇杆"]
        Game --- VD
        Input --> Game
    end

    subgraph Web["Chrome / Edge 网页端（Win / Mac / Linux）"]
        USB["WebUSB ADB 驱动<br/>12–18fps 内存 JPEG 流"]
        L0["L0 本地微技能（<2ms）<br/>帧驱动光流伺服 · 对话快反射 · 智能等待"]
        L1["L1 视觉技能缓存（~130ms）<br/>21×21 NCC 模板自学习 · 震荡熔断"]
        L2["L2 极速编排器（360×640）<br/>BYOK 多模态 VLM · SSE 早停"]
        S2["System 2 宏观反思（540×960 HD）<br/>核心玩法理解 · 阶段子目标拆解"]
        Ledger["统一状态账本 + Web Worker 防节流"]
        USB <--> L0
        L0 <--> L1
        L1 <--> L2
        L2 <--> S2
        L0 -.-> Ledger
        L1 -.-> Ledger
        L2 -.-> Ledger
    end

    subgraph Server["轻量服务端（Node 22 零依赖）"]
        Proxy["/_llm_proxy<br/>无状态 CORS 透传（不存 Key）"]
        Hub["/api/skills<br/>跨用户游戏技能库（自动合并/自愈）"]
    end

    VD -- "USB 帧流" --> USB
    USB -- "触控指令" --> Input
    L2 <--> Proxy
    S2 <--> Proxy
    L1 <--> Hub
    S2 <--> Hub
```

---

## 四层混合智能引擎

为了同时兼顾**操作精度、响应速度、Token 成本与跨游戏泛化**，Agent 采用四层分层控制架构，共享同一份 `EpisodeLedger` 状态账本：

| 层级 | 职责 | 耗时 | 关键机制 |
|---|---|---|---|
| **L0 本地微技能** | 毫秒级高频操作与连续运动控制 | `< 2 ms` / 12Hz | **WebUSB 来帧驱动 + Web Worker 定时器**（彻底免疫 Chrome 后台 1000ms 节流）；6 块中值全局光流多拐点绕障；过零点刹车与末段轻推防横跳；320ms 撞墙检测；底部对话框 0.4ms 连续快反射；读条过场提前唤醒 |
| **L1 视觉技能缓存** | 重复 UI 按钮免模型直击 | `~130 ms`（0 Token） | L2 点击安全按钮且**全局变化 + 按钮自身局部消失**后自动截取 `21×21` 归一化灰度块；后续 `NCC >= 0.93` 直接命中；内置 **A↔B 震荡熔断**与**失效自愈淘汰** |
| **L2 极速战术编排** | 常规决策与坐标定位 | `3–4 s` | `360×640` 叠加 `10×10` 坐标标尺图；SSE 流式解析到首个完整 JSON 立即早停；支持 `tap` / `repeat_tap` / `swipe` / `long_press` / `move_towards(waypoints)` / `wait`；连续无效点击自动拉黑 |
| **System 2 高清反思** | 理解游戏核心玩法与破局 | `6–10 s`（按需触发） | 仅在新游戏冷启动、宏观循环停滞（如满图乱逛不推进）或阶段子目标超时时触发；喂 **`540×960` 高清帧**看清小字数值、手持物品与丢弃格，输出强约束 `subgoal` 并沉淀玩法攻略 |

---

## 跨用户自动云端技能库（Skill Hub）

- **天然跨机型复用**：所有手机上的游戏统一运行在标准 `1080×1920 @ 420dpi` 虚拟副屏中，不同品牌手机渲染出的相对布局与按钮像素尺度一致，用户 A 学到的 `21×21` 按钮模板可直接跨设备命中。
- **零配置游戏识别**：原生 APK 自动提取包名（`apk:<pkg>`）；微信小游戏通过 `TaskDescription` 自动提取中文真名（如 `wx:我在古代有座城`、`wx:指尖王国`），不同游戏记忆完全隔离。
- **全自动沉淀与复用**：完成动力学标定、学到新按钮或更新玩法攻略后，防抖自动同步至服务端 `/api/skills/:gameId/contribute`（支持 `.gcskill.json` 离线导出/导入）；后续用户绑定同款游戏时**开局秒载，跳过 1.2s 标定并直接继承老玩家攻略与视觉按钮**。
- **服务端安全与自愈**：自动拦截含充值/付费/元宝/钻石/抽卡/注销等高危标签及微信右上角胶囊区域，**绝不上传截图、账号或 API Key**；游戏 UI 改版导致旧模板失效时，客户端自愈淘汰并上报 `/evict` 自动清理云端过期技能。

---

## 真机实测表现

测试环境：**Apple M5 Pro (macOS) · Chrome WebUSB · OPPO Find X8 (`PKB110`, Android API 37) · 微信 8.0.80**

| 验证维度 | 实测结果 |
|---|---|
| **主屏并发零抢焦** | 累计数百步操作 **100% `mTopFocusedDisplayId=0`**，手机主屏微信聊天、中文拼音打字与滑动零中断 |
| **触控注入延迟** | 常驻 `E1Display` 进程直调 `InputManager`，单次点击 **`0.3–1.5 ms`** |
| **后台防节流伺服** | 切走浏览器标签页不开 PiP 仍稳定维持 **11–13 Hz** 实时光流追踪，精准到点无跑飞 |
| **模拟经营走位类**（《我在古代有座城》） | 连续 10 分钟自主完成多段接诊/建房/治病/两场战斗/升级回城；System 2 高清识别标价 `20` 铜钱升级格破局；L1 **139ms** 复现「返回县衙」零模型直击 |
| **塔防合成肉鸽类**（《指尖王国》） | 零脚本冷启动自动识别塔防玩法，连续 6 分钟自主招募英雄、拖拽上阵合成、三选一天赋、开启自动合成、击杀首领并开箱领奖 |

---

## 快速启动

### 1. 前置准备
- **浏览器**：Chrome / Edge（支持 WebUSB，推荐 116+ 以使用 Document PiP 小窗）。
- **Android 手机**：进入「开发者选项」开启 **USB 调试**（部分机型如 OPPO / 小米需同步开启「USB 调试（安全设置）/ 允许模拟点击」）。
- **释放 USB 占用**：如果电脑后台跑过命令行 `adb` 或手机助手，请先执行一次：
  ```bash
  adb kill-server
  ```

### 2. 本地开发运行
```bash
cd app
npm install
npm run dev
```
打开浏览器访问 `http://localhost:5178/`，按界面步骤 **1 → 4** 操作：
1. 点击 **「WebUSB 连接手机」** 并在手机弹窗点允许 → 点击 **「拉起防抢焦副屏」**；
2. 在手机主屏打开目标微信小游戏或 APK → 点击 **「扫描主屏可见游戏」** → **「迁移到副屏」**（系统自动识别游戏名并拉取云端技能包）；
3. 在 **「个人模型配置 (BYOK)」** 填入你的 Base URL、模型名与 API Key（支持一键测速各模型，推荐响应稳定的多模态模型如 `gpt-4o` / `qwen-vl-max` / `gemini-2.5-flash`）；
4. 选择或输入托管目标，点击 **「启动自动托管」**（可随时点 **「画中画小窗 (PiP)」** 浮窗监控，或直接在预览画布上点击/拖拽接管）。

### 3. 生产服务器部署（零第三方服务端依赖）
```bash
cd app
npm install
npm run build
PORT=5178 npm start
```
`app/server/index.mjs` 使用 Node 22 内置 `http` 模块同时托管：
- `dist/` 静态前端页面；
- `/_llm_proxy` 无状态流式 CORS 代理（仅透传用户请求，不落盘、不记录任何 API Key）；
- `/api/skills` 跨用户共享技能库 REST API（数据默认持久化于 `app/server/data/skills/`）。

> **上线提示**：Chrome 的 WebUSB API 在非 `localhost` 域名下强制要求 **HTTPS**，部署到公网服务器时请在前端套一层 Nginx / Caddy / Cloudflare HTTPS 反向代理。

---

## 安全与隐私红线

- **严禁越界入侵**：零进程注入、零 Frida / dylib Hook、零微信协议逆向、免 Root、免关闭 macOS SIP；拔掉数据线或点「停止并清理」即自动删除手机端 `/data/local/tmp/` 临时文件。
- **BYOK 密钥不出端**：个人 API Key 仅保存在本机浏览器 `localStorage`，云端技能库绝不采集截图、账号信息或密钥。
- **三重运行熔断**：
  1. **防主屏误触熔断**：所有输入严格校验目标 `displayId > 0`，绝不回退到 `0` 号主屏；
  2. **锁屏自动暂停**：检测到 `inputRestricted=true`（手机锁屏）或 USB 断开立即熔断输入，解锁验真后自动恢复；
  3. **高危消费拦截**：涉及充值、付费、消耗元宝/钻石/点券、抽卡、退出登录等操作强制弹窗暂停，等待人工二次确认，且禁止写入 L1 缓存与云端技能库。

---

## 平台兼容性与路线图

| 终端 / 承载方式 | 状态 | 说明 |
|---|---|---|
| **macOS / Windows / Linux 网页端 + Android USB 真机** | ✅ 已完整跑通 | 核心主路线，零安装、主屏并发零抢焦、跨品类泛化 |
| **云端共享技能库（Skill Hub）** | ✅ 已上线 | 自动识别游戏、自动融合动力学/模板/攻略、支持失效自愈 |
| **真锁屏息屏续跑** | ⏸️ 暂挂起 | 已验证 `NEVER_BLANK` 可保副屏亮，但 Android `KeyguardController` 会休眠游戏 Activity |

---

## 目录结构

```text
.
├── app/                              # 正式跨平台 Web 应用 + 生产服务端
│   ├── android/E1Display.java        # Android 私有虚拟副屏 + 内存 JPEG 流 + <3ms 触控注入
│   ├── public/assets/                # 编译后的 e1.jar 与 scrcpy-server.jar
│   ├── server/
│   │   ├── index.mjs                 # Node 22 零依赖生产服务端（静态资源 + /_llm_proxy + /api/skills）
│   │   └── skill_store.mjs           # 跨用户共享技能库存储、融合、安全过滤与自愈引擎
│   └── src/
│       ├── driver/webusb_driver.ts   # WebUSB ADB 驱动、任务识别、守卫与帧流接口
│       ├── agent/                    # L0 光流伺服 / L1 视觉模板缓存 / L2+S2 调度 / 账本 / Skill Hub 客户端
│       ├── llm/                      # 图像缩放与坐标标尺 / VLM 流式客户端 / 双脑提示词
│       ├── ui/                       # Document PiP 悬浮控台 / 本地 BYOK 存储
│       └── utils/worker_timer.ts     # Web Worker 防 Chrome 后台节流定时器
├── docs/media/                       # README 演示截图与 GIF 留档目录
├── spikes/                           # Phase 0 技术探针与证伪归档（只读参考）
│   ├── mac_skylight_probe/           # macOS SkyLight 后台点击探针（已证伪）
│   ├── mac_t05_cua_audit/            # cua-driver 对照与键鼠映射测试（已证伪）
│   ├── e1_android_vdisplay/          # Android 虚拟副屏 L5 对照实测报告与源码
│   └── e2_webusb_probe/              # Chrome WebUSB 最小验证探针
├── Game-Copilot-Phase-0.md           # Phase 0 路线决策归档
└── Game-Copilot-Handoff.md           # 项目交接记录
```

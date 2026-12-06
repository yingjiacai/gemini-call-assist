# `gemini-call-assist` 建设规划与施工方案

> **一句话定位**：这首先是一套**个人自用**的 Windows 原生 **Gemini 实时语音电话代接工具**（代码公开托管于 GitHub，做好隐私脱敏，但不为泛用性过度设计）。来电时通过 **Antigravity CLI (`agy`) 原生 `/voice`（Gemini Live 全双工语音）** 自然说明情况、引导添加微信并结构化记录留言，挂断后通过单向 SMTP 将摘要与完整对话上下文发至邮箱。
>
> **核心演进路线（严肃拆分为三大期）**：
> - **第一期（当前唯一施工范围）**：**主力机 + PC 蓝牙直连 · 纯本地闭环**（不搞呼叫转移、不搞公网 IP、不做手机 App，先把核心闭环跑通）；
> - **第二期（中期演进，暂缓）**：**引入呼叫转移 + 家里备用机 · 无公网外出闭环**（仍不配公网 IP、不做 App，靠运营商呼转让人能随身带主力机出门）；
> - **第三期（远期构想，暂不考虑）**：**引入公网 IP + 主力机 App 直连服务端**（在手机 App 上随时远程修改 Prompt、远程开关与实时介入通话）。
>
> **当前进度快照（2026-12-06 同步）**：
> - ✅ **第一期 Phase 1**（ConPTY 驱动 `agy /voice` + WASAPI 进程级原声内录 + 零冷场 PoC）：**已完成，Gate 1 通过**
> - ✅ **第一期 Phase 2**（`127.0.0.1` 本机控制台 + 零隐藏 Prompt 编排 + 无损剪切与 WSOLA 倍速 + 双模型上下文透视 + SQLite + SMTP + 代码加固）：**已完成，Gate 2 通过**
> - ✅ **第一期 Phase 3**（主力机 Phone Link 蓝牙联调 + UIA3 自动接听/双向与 AI 自主挂断 + VoiceMeeter Banana 双通道零回声）：**核心真机闭环已打通**（已实测自动接听、零冷场开场白、全双工对话 P50 `631ms` 与 AI `hang_up_tool` 自动点击 `MiniEndButton` 挂断并归档）
> - ⏳ **第一期 Phase 4**（边界异常压力演练与公开仓库脱敏终检）：**下一步执行**

---

## 1. 项目定位与三大期边界划分

### 1.1 项目定位：个人自用优先，公开仓库托管
- **第一性原则是个人好用**：围绕自己的真实设备循序渐进建设，每一期只解决一个维度的复杂度，不为了“做成大众开源产品”堆砌多余包装。
- **公开 GitHub 仓库的纪律**：代码公开托管以便版本管理与展示，但**所有个人敏感信息**（真实姓名、手机号、微信号、场景话术、SMTP 授权码、收发邮箱、SQLite 数据库与通话日志）一律隔离在 `.gitignore` 忽略的 `runtime/` 下，仓库内仅保留脱敏模板 `config.example.json`。

### 1.2 为什么拆成三大期？（两道清晰的分水岭）
把整个愿景拆开，其实横着两道彼此独立的工程门槛，一步跨两道会极其混乱，逐期推进则顺理成章：

1. **第一期 → 第二期的门槛：物理距离解耦（是否引入「呼叫转移 + 备用机」）**
   - **第一期**只用 **主力机 + PC** 在蓝牙范围内直连开发与使用（如在家专注免打扰，或不便带手机时把主力机留在家里电脑旁），省去备用机、副卡和电信信令干扰，最快跑通核心软件。
   - **第二期**在第一期软件完全稳定后，在电脑旁换成一台插副卡的安卓备用机，随身主力机通过运营商呼叫转移码（`**21*#` / `##21#`）把来电导回家中——**依然不需要公网 IP、不需要写手机 App**，就能低成本解锁“人带着主力机出门在外”的场景。
2. **第二期 → 第三期的门槛：控制面网络解耦（是否引入「公网 IP + 手机 App 直连服务端」）**
   - 前两期里，主力机与家里电脑之间**没有任何网络连接**，外出时不能改 Prompt，只能靠呼转码切链路、靠邮箱收结果。
   - **第三期**一旦为家里服务端配上公网 IP（或等效直连通道）并做出主力机 App，主力机就能直接连上家里服务器，随时动态改 Prompt、远程开关、看实时字幕甚至打字介入通话。这很美好，但涉及公网安全、强鉴权和移动端 App 研发，完全是另一套工程量，放到第三期独立考虑。

### 1.3 三大期核心边界对比

| 维度 | 第一期：主力机 + PC 直连（当前施工） | 第二期：呼叫转移 + 备用机（中期演进） | 第三期：公网 IP + 手机 App（远期暂不考虑） |
| :--- | :--- | :--- | :--- |
| **硬件与电信链路** | **仅主力机蓝牙直连 PC**（无呼转、无备用机） | 随身主力机 `**21*#` 呼转 → 家里备用机连 PC | 同二期（或更深度的云/端联动） |
| **主力机能否带出门** | 否（代接期间主力机需在 PC 蓝牙范围内） | **是**（主力机随身带走，关机/无信号也生效） | **是** |
| **网络前提与端口** | **无公网 IP**，仅监听 `127.0.0.1` 零入站端口 | **无公网 IP**，仅监听 `127.0.0.1` 零入站端口 | **具备公网 IP**，对外提供受保护 HTTPS/WSS |
| **主力机 ↔ 电脑网络** | **零网络连接**（仅本地蓝牙音频） | **零网络连接** | **App 与家中服务端双向实时直连** |
| **客户端形态** | 仅 PC 本机浏览器面板（`127.0.0.1`） | 仅 PC 本机浏览器面板（`127.0.0.1`） | **新增主力机端独立 App** + PC 面板 |
| **外出时的远程开关** | 无（在电脑前手动切 `ARMED / OFF`） | 主力机拨打运营商呼转码（`**21*#` / `##21#`） | 手机 App 直接远程切换状态与模式 |
| **修改 Prompt / 话术** | 仅在家里电脑本机修改 | 仅在出门前于家里电脑本机修改 | **手机 App 随时随地动态修改，即时生效** |
| **通话中实时介入** | 仅在电脑前可看字幕、静音或强挂 | 仅在电脑前可操作 | **手机 App 实时看字幕、静音、强挂、打字介入** |
| **查看来电留言** | 本地落盘 + **SMTP 单向发完整上下文邮件** | 本地落盘 + **SMTP 单向发完整上下文邮件** | **手机 App 实时双向同步查阅与管理** |
| **当前排期状态** | **唯一落地目标** | 下一阶段演进（一期跑通后再做） | 远期构想，暂不立项、不写代码 |

---

## 2. 跨期不变的技术选型与工程底线

1. **纯 Windows 11 原生运行，拒绝 WSL 套壳**
   - 直接运行在 Windows 11 原生环境中，避免跨 WSL2 转发音频带来的延迟与声卡兼容问题。
2. **Node.js (v24+) + TypeScript，零 Windows Python**
   - 服务端、窗口自动化与 `agy` 进程调度全部基于本机 Node 24 + TypeScript（必要时调用 Windows 原生 PowerShell / UI Automation），存储复用原生 `node:sqlite`，测试使用原生 `node --test`。
3. **零 `GEMINI_API_KEY`，复用已登录的 Antigravity CLI (`agy.exe`)**
   - 不依赖 Google AI Studio API Key，直接驱动本机已登录的 `agy.exe`。
4. **真·全双工流式语音，拒绝 STT + TTS 拼接**
   - 直接采用 `agy` 内置 `/voice`（Gemini Live 原生流式语音），支持自然停顿与随时打断，通过 Windows 双虚拟声卡将电话双向音频直接喂给 `agy.exe`。
5. **手机端零 Root、零音频劫持**
   - 全程走标准蓝牙 HFP 免提协议与 Windows 11 自带「手机连接 (Phone Link)」交接双向通话音频。
6. **默认关闭、显式手动开启**
   - 程序启动默认处于 `OFF` 状态；只有显式切到 `ARMED` 时，PC 才会自动代接来电。

---

## 3. 第一期底层音频与接听链路（主力机 + PC 两段直连）

手机操作系统严禁第三方 App 在机内读取或注入基带通话音频，但对外部标准蓝牙耳机/车机使用的 **Bluetooth HFP（Hands-Free Profile）** 完全放行。第一期不引入呼叫转移，整条物理链路仅两段：

```text
[来电者]
   │  普通电话拨打主力机
   ▼
[主力机（置于电脑蓝牙覆盖范围内，零改装）]
   ↕  标准蓝牙 HFP 免提协议（在手机眼里，Windows 电脑就是一副蓝牙耳机，合法交出双向音频）
[Windows 11「手机连接 (Phone Link)」]  ◀── 仅在 ARMED 状态下由 PC 自动点击「接听 / 挂断」
   ├── 下行 (对方说话) ──▶ [虚拟声卡 A Input] ══▶ [虚拟声卡 A Output] ──▶ agy.exe 麦克风输入
   └── 上行 (AI 回答)  ◀── [虚拟声卡 B Output] ◀══ [虚拟声卡 B Input]  ◀── agy.exe 扬声器输出
```

关键机制优势：

1. **把「自动接听」放在 PC 端，主力机零侵入且平滑兼容二期**
   - 第一期直接连日常主力机：若在手机系统里常开「蓝牙自动接听」，平时坐电脑前正常办公时来电也会被秒接。
   - 改为由 PC 端通过 **Windows UI Automation (UIA)** 控制 Phone Link 来电窗口：`OFF` 时完全不干预；切到 `ARMED` 时，来电响铃约 2 秒后自动点击 Phone Link 的「接听」按钮，结束或超时后点击「挂断」。**不仅主力机无需装任何 App，而且未来二期把蓝牙那头换成备用机时，PC 端接听逻辑一行代码都不用改。**
2. **第一期天然继承主力机通讯录备注**
   - 主力机自带完整通讯录，Phone Link 来电弹窗直接显示联系人姓名（如“王主任”而非陌生号码），PC 提取后注入 `agy /voice` 开场 Prompt，应对更自然（同时兼容 Android 与 iPhone iOS 16+ 的 Phone Link 蓝牙通话）。
3. **为什么必须使用「双虚拟声卡（通道 A + 通道 B）」？**
   - 若只用单根虚拟音频线同时绑定 Phone Link 的输入与输出，对方声音会直接灌回 Phone Link 麦克风形成**无限回声啸叫**。
   - 采用两套独立虚拟通道（推荐免费软件 **VB-Audio VoiceMeeter** 的 `VAIO` + `AUX VAIO`，或 **VB-Cable + Hi-Fi Cable**），通道 A 只传「对方 → Gemini」，通道 B 只传「Gemini → 对方」，做到**零外放、零底噪、零回声**，且不占用日常物理耳机/音箱。

---

## 4. 当前本机环境基线与【待查】清单

基于 2026-12-05 Windows 本机 `npm run check:env` 实测结果：

| 模块 | 状态 | 现状与待办说明 |
| :--- | :---: | :--- |
| **操作系统** | ✅ 就绪 | Windows 11 家庭中文版 (Build 26200)，原生支持 ConPTY、WASAPI 进程级环回、UI Automation 与应用级音频路由 |
| **主板与蓝牙硬件** | ✅ 就绪 | `ASUS ROG STRIX B860-I GAMING WIFI`；板载 `MediaTek Bluetooth Adapter` 状态 `OK`，蓝牙音频网关服务 `BTAGService` 运行中（需确保外置天线已插好） |
| **Antigravity CLI (`agy.exe`)** | ✅ 就绪 | `v1.5.24`（`%LOCALAPPDATA%\agy\bin\agy.exe`），已登录账号且通过 Gate 1 & Gate 2 实机验证 |
| **开发工具链与本地桥接** | ✅ 就绪 | `Node.js v24.15.0`、`npm`、`Git`、`dotnet 9.0` 均可用；`tools/audio-bridge` 已编译为 `AudioBridge.exe`（支持进程内录、低延迟指定声卡播放、输入输出设备枚举、stdin 绑定防休眠） |
| **手机连接 (Phone Link)** | ✅ 已运行 | `Microsoft.YourPhone v1.26101.119.0`，`PhoneExperienceHost` 进程已运行 |
| **双虚拟声卡驱动** | ✅ 已安装 | 已安装 **VB-Audio VoiceMeeter**（检测到 `Voicemeeter Input`、`Voicemeeter AUX Input`、`Voicemeeter VAIO3 Input` 及 `Out B1/B2/B3` 等多路虚拟输入/输出）；Phase 3 只需启动 VoiceMeeter 并在 Windows 音量合成器锁定路由 |
| **ConPTY 驱动 `agy /voice`** | ✅ 已验证 | Phase 1 & Phase 2 已实测通过：预热池 + 零冷场开场白并发 + `/voice live` / `/voice mute` / `/voice stop` + 自动 JSON 归档均稳定 |
| **主力机配对与 UIA3 控件探查** | ✅ 已完成 | `OnePlus 15` 蓝牙 HFP 通话与 PBAP 已连通；通过原生 COM UIA3 (`CUIAutomation8`) 完整捕获来电横幅（`ShellExperienceHost` → `PriorityToastView` → `Title` / `Accept on PC`）与通话副窗（`PhoneExperienceHost` → `MiniEndButton`），`phoneLinkController.ts` 已实现 |

### 已实机确认的 `agy /voice` 关键特性（Phase 1 & 2 实测沉淀）
- **命令与状态栏**：使用 `/voice live` 开启、`/voice mute` 切换静音（ConPTY 下比发 `F6` 键码更稳）、`/voice stop` 退出实时语音回到文本归档态；状态栏输出 `● Live mm:ss · listening/speaking/muted · You: <流式 ASR>`。
- **会话级参数隔离**：通过 `--settings '{"trustedWorkspaces":[...],"voice":{"voice":"Fola","playbackSpeed":1,"fullDuplex":true}}'` 注入模型、音色与全双工设置，**不污染全局 `agy` 配置**；并固定 `playbackSpeed: 1` 规避 `agy` 在 Windows 下非 1.0 倍速导致静音的已知缺陷，开场白倍速改由本地无损剪切器内的 WSOLA 算法完成。
- **双模型落盘结构**：实测确认 `agy /voice` 内部由前端语音播报模型（`jetski_voice_talker`，落盘 `~/.gemini/antigravity-cli/voice_chats/<convId>.json`）与后台主模型（Cascade Planner，落盘 `brain/<convId>/.system_generated/logs/transcript_full.jsonl`）协作完成；开场白录制时可结合两者时间戳与波形静音谷精准切除开头垫话 `lines[0]`。
- **工作区边界与零隐藏 Prompt**：使用 `runtime/agy-workspace/AGENTS.md` 声明工作区工具边界（可在 Web 面板完全编辑或清空），启动参数 `--mode auto --dangerously-skip-permissions` 确保挂断后静默写入 `call_logs/<id>.json` 不弹窗卡死。

---

## 5. 第一期详尽方案：主力机 + PC 纯本地闭环版（当前唯一施工范围）

### 5.1 第一期范围界定

**第一期要做：**
- 在 Windows 电脑上提供纯本机操作面板（仅 `127.0.0.1`），用于配置场景话术/微信号/SMTP 邮箱、切换 `ARMED / OFF` 总开关、做本机模拟来电测试、查阅留言记录；
- 在 `ARMED` 状态下自动监测主力机在 Phone Link 上的来电弹窗，延时自动点击「接听」，驱动隔离工作区内的 `agy.exe /voice` 完成全双工语音代接、双边字幕记录与挂断后自动归档；
- **挂断后单向出站邮件通知（SMTP）**：每通电话结束后，由 Node 后端通过加密 SMTP（`nodemailer`）将**结构化摘要 + 全部对话上下文**发至指定邮箱（如 Outlook）；发信异步非阻塞，失败不影响后续接听。

**第一期明确不做（严禁偷渡二、三期内容）：**
- **不引入呼叫转移、不准备备用机**（留给第二期）；
- **不配公网 IP、不监听 `0.0.0.0`、不开发手机端 App、不做外出远程改 Prompt 或远程控制**（留给第三期）。

### 5.2 第一期系统架构（纯本机控制面 + 单向出站通知）

```text
┌───────────────────────────┐   仅 127.0.0.1 本地回环    ┌──────────────────────────────┐
│  本机浏览器操作面板        │ ◀────────────────────────▶ │   gemini-call-assist 本机服务 │
│  (开启前配置 / 事后看留言) │     (严禁绑定 0.0.0.0)     │   (Node.js 24 + TypeScript)  │
│  · 手动总开关 (ON / OFF)  │                            │   · node:sqlite 本地持久化    │
│  · 话术/微信号/SMTP 配置  │                            │   · 规则文件生成器            │
│  · 本机模拟来电与实时字幕  │                            │   · ConPTY agy 驱动与预热池   │
│  · 来电留言卡片列表        │                            │   · Phone Link UIA 接听控制器 │
└───────────────────────────┘                            │   · 防系统休眠守护            │
                                                         │   · SMTP 单向邮件通知器      │
                                                         └───────┬──────────────┬───────┘
                                                  Windows ConPTY │              │ 纯单向出站 TLS (465/587)
                                                                 ▼              ▼
                                                ┌────────────────────────┐   ┌───────────────────────────┐
                                                │ 隔离工作区内的 agy.exe  │   │ 外部 SMTP (QQ/163/Gmail)  │
                                                │ · AGENTS.md            │   │   └─▶ 指定收件箱 (Outlook) │
                                                │ · /voice (虚拟声卡 A/B) │   │       (摘要 + 全部上下文)  │
                                                │ · call_logs/*.json     │   └───────────────────────────┘
                                                └────────────────────────┘
```

### 5.3 核心运行机制

#### A. 单通电话的状态机
```text
OFF (启动默认关闭 · Phone Link 来电完全不干预，正常手工使用电脑通话)
 │  [配置保存时：后台自动拉起一次 agy /voice live 念出开场白，经 Windows 进程级内录存为 runtime/greeting.wav]
 │  [本机面板手动打开开关]
 ▼
ARMED (待命中 · 阻止 Windows 休眠 · 后台预热 1 个空闲 agy 实例并预埋“已代播开场白”种子上下文)
 │  [触发：Phone Link 弹出来电窗口 -> 延时约 2 秒由 UIA 自动点击「接听」 / 或本机模拟来电]
 ▼
ANSWERING_MASKED (T = 0.0s 双路并发，零冷场遮盖热身)
 │  ├── 前台音频：0.05s 内立即向通道 B 播放 Gemini 原声 `runtime/greeting.wav`（约 5~7s，音色 100% 一致）
 │  └── 后台热身：同时向已预热的 `agy` 发送 `/voice live`（约 2.1s 内静默完成握手进入 `listening` 就绪态）
 │      （若对方在开场白播放中途提前插话，检测到 `You:` 流式识别后立即终止 wav 垫片让位给实时对话）
 ▼
IN_CALL (Gemini Live 全双工实时语音无缝接棒)
 │  · 清洗 ANSI 控制符，实时提取状态（speaking/listening/muted）与 `You:` 流式 ASR 字幕（去重合并）推送到本机页面
 │  · 支持本机页面随时手动静音 (`/voice mute`) / 注入文字指令 / 立即挂断 (`/voice stop` + 点击 Phone Link 挂断)
 │  · 单通最长时长看门狗（默认 180 秒，超时主动礼貌挂断 Phone Link，防异常占线）
 ▼
SUMMARIZING (检测到 Phone Link 通话窗口结束 或 主动挂断)
 │  1. 向 PTY 发送 `/voice stop` 退出实时语音回到文本输入态
 │  2. 发送归档 Prompt（附带 PTY 捕获的流式 ASR 片段防半截秒挂丢字），要求 `agy` 将整通对话整理写入
 │     `call_logs/<call_id>.json`（来电显示名/号码、关系、紧急度、核心摘要、对方微信号/补充留言、完整对话）
 │  3. 等待落盘（若超时则由服务端使用已捕获的终端字幕兜底入库）
 ▼
POST_CALL
 │  1. 发送 `/exit` 销毁本次 `agy` 进程，保证每通电话上下文 100% 干净隔离
 │  2. 写入本地 SQLite 并刷新本机页面留言列表
 │  3. 异步触发 SMTP 单向邮件通知（发送结构化摘要 + 全部对话上下文，失败记日志并重试，不阻塞流转）
 │  4. 后台静默预热下一个全新 `agy` 实例并预埋待命种子上下文
 ▼
ARMED (继续待命，直到本机手动切回 OFF)
```

#### B. 「Gemini 原声预录垫片 + 后台预热池」零冷场组合策略
- **痛点**：实测接通后若现场执行「`/voice live` 握手 (~2.1s) + 大模型生成开场白 + 首包合成」，总开口延迟达 8~10 秒，真实来电极易因冷场挂断；若改用第三方 TTS 念开场白，又会出现第 7 秒突然换人说话的割裂感。
- **解法**：
  1. **原声预录与无损剪切（同音色零割裂）**：点击录制后后台启动临时 `agy /voice live` 念出开场白，利用 Windows 11 原生 **进程级音频环回（Process Loopback）** 仅抓取 `agy` 进程树的纯净 `1.0x` 原声保存为无损母带 `runtime/greeting.raw.wav`，再经无损波形剪切与 WSOLA 保调倍速输出生效的 `runtime/greeting.wav`。
  2. **待命预热（Warm Standby）**：切至 `ARMED` 时，后台预先启动空闲 `agy.exe` 并完成 1 轮极短文本预埋（告知开场白已由系统代播，进入语音后直接倾听接话，不占麦克风也不耗实时语音连接）。
  3. **并发遮盖**：来电接通瞬间立即播放 `greeting.wav`（`< 50ms` 响起），同时后台发送 `/voice live`（`~2.1s` 就绪）。5~7 秒的开场白完美盖住 2.1 秒握手时间，播完即无缝进入全双工对话。

#### C. 微信号防听错策略
- 双向兜底：① 规则中为微信号配置慢速逐字符拆分读法（如字母大小写/谐音提示），遇到对方要记微信号时主动放慢语速并核对；② 引导对方直接用当前来电手机号加好友或在电话里报微信号，结合来电显示与完整对话邮件留痕，确保事后 100% 能回联。

#### D. 单向出站邮件通知（SMTP）
- **发信通道**：本机仅装有新版 Outlook（无经典版 COM 接口），且个人 Outlook 账号已停用基本密码 SMTP 认证；故采用 **QQ 邮箱 / 163 邮箱（SMTP 授权码）或 Gmail（应用专用密码）** 作为发件箱，由 Node 后端（`nodemailer`）直连加密 SMTP 发出，**收件箱直接填常用的 Outlook 邮箱**。
- **邮件内容**：包含来电显示名称/号码、时间与时长、紧急度标签、AI 结构化摘要、**完整双边对话上下文**（归档超时则附全部原始捕获字幕兜底）。

### 5.4 第一期目录结构（已与当前实现同步）

仓库根目录：`gemini-call-assist/`

```text
gemini-call-assist/
├── README.md                        # ✅ 项目简介、快速开始、虚拟声卡路由与隐私纪律
├── CONSTRUCTION_PLAN.md             # ✅ 本文档（持续同步进度）
├── docs/
│   └── AUDIO_ROUTING.md             # ✅ 本机四层声卡路由全量快照、深坑复盘与日常切换手册
├── .gitattributes                   # ✅ 统一 LF 换行（*.ps1/bat/cmd 保留 CRLF）
├── .gitignore                       # ✅ 严格忽略 runtime/、.env、本地个人配置与日志
├── package.json                     # ✅ Node 24 + TypeScript 工程与脚本配置
├── tsconfig.json                    # ✅ 严格 TS 配置
├── config.example.json              # ✅ 脱敏配置模板（不含任何真实号码/微信号/邮箱凭据）
├── src/
│   ├── index.ts                     # ✅ 服务入口、端口校验与安全关闭
│   ├── config/
│   │   ├── schema.ts                # ✅ 配置校验、原子落盘与损坏配置自动备份
│   │   └── rulesGenerator.ts        # ✅ 同步隔离工作区 AGENTS.md（零隐藏指令）
│   ├── db/
│   │   └── store.ts                 # ✅ Node 24 原生 node:sqlite 封装（配置、来电记录、字幕）
│   ├── agy/
│   │   ├── adapter.ts               # ✅ ConPTY 预热池（代数防竞态）、/voice 会话、崩溃兜底与 JSON 归档
│   │   ├── ansiParser.ts            # ✅ ANSI 剥离、实时状态解析与流式 ASR 去重合并
│   │   ├── greetingBaker.ts         # ✅ 进程级纯净内录调度、设备枚举与无损剪切管理
│   │   ├── wavTools.ts              # ✅ WAV 头解析、静音谷检测、WSOLA 保调变速与无损切片
│   │   └── contextInspector.ts      # ✅ 读取 ~/.gemini/antigravity-cli 真实落盘双模型上下文
│   ├── triggers/
│   │   ├── callManager.ts           # ✅ 通话状态机（OFF/ARMED/IN_CALL/SUMMARIZING）、看门狗与重发邮件
│   │   ├── powerGuard.ts            # ✅ ARMED 期间防休眠（优先使用 AudioBridge keep-awake）
│   │   ├── types.ts                 # ✅ 外部来电触发器钩子与状态类型定义
│   │   └── phoneLinkController.ts   # ✅ Phone Link UIA3 来电监测、延时自动接听与双向挂断联动
│   ├── notify/
│   │   └── emailNotifier.ts         # ✅ 纯单向出站 SMTP 邮件通知（摘要 + 全部对话上下文）
│   └── server/
│       ├── routes.ts                # ✅ 仅 127.0.0.1 REST API、Range 音频流、Host/Origin 与路径越权防护
│       └── wsHub.ts                 # ✅ 仅本机 WebSocket 状态与字幕推送
├── tools/audio-bridge/              # ✅ .NET 9 原生桥接（WASAPI 进程内录 / 低延迟播放 / 设备列表 / keep-awake / UIA3 监听与探查）
├── web/                             # ✅ 零构建依赖的纯本机中文操作面板（127.0.0.1）
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── scripts/
│   ├── bake-greeting.ts             # ✅ 开场白命令行录制脚本
│   ├── poc-agy-voice.ts             # ✅ Phase 1 独立 PoC：验证 ConPTY 驱动 agy /voice
│   ├── inspect-phonelink-uia.ps1    # ✅ Phase 3 探查 Phone Link 来电/通话窗口 UIA 控件树（支持 -Watch）
│   └── check-env.ps1                # ✅ 一键检查 agy、Node、蓝牙、Phone Link、VoiceMeeter 与隐私红线
├── tests/
│   └── core.test.ts                 # ✅ Node 原生单元测试（node --test）
└── runtime/                         # [gitignored] 所有个人运行数据集中于此
    ├── config.json                  # 本地真实个人配置（微信号、称呼、话术、SMTP 授权码与收发邮箱）
    ├── assistant.db                 # 本地 SQLite 数据库
    ├── greeting.raw.wav             # 无损 1.0x 原始开场白录音
    ├── greeting.wav                 # 当前生效开场白（剪切/变速后）
    ├── greeting.meta.json           # 开场白元信息与剪切参数
    ├── bin/audio-bridge/            # 本地编译的 AudioBridge.exe
    └── agy-workspace/               # agy 隔离工作区
        ├── AGENTS.md
        └── call_logs/
```

### 5.5 第一期分阶段施工路线与验收标准（Go / No-Go Gates）

#### Phase 1：核心卡点 PoC —— ConPTY 自动化驱动 `agy /voice` 【✅ 已完成 · Gate 1 通过】
> **软件侧一号卡点：用电脑现有物理麦克风/扬声器即可独立验证，无需虚拟声卡。**

- 已完成验证与沉淀：
  - [x] `node-pty` 在 `runtime/agy-workspace/` 下启动 `agy.exe --mode auto --dangerously-skip-permissions`，通过 `--settings` 免弹窗信任工作区并隔离会话语音配置；
  - [x] 打造 `.NET 9` 原生 `AudioBridge.exe`（WASAPI Process Loopback 进程级内录 + WinMM 低延迟播放），实现 `< 50ms` 瞬发 Gemini 同音色开场白并并发隐藏 `/voice live` 握手；
  - [x] 验证 `/voice stop` 退出实时语音后静默写入 `call_logs/<id>.json` 与 `/exit` 干净销毁进程，无僵尸进程与麦克风残留占用。
- **Gate 1 验收**：✅ 已通过（commit `fb2775c`）。

#### Phase 2：纯本机服务端、`127.0.0.1` 操作面板与 SMTP 发信 【✅ 已完成 · Gate 2 通过】
- 已完成交付与加固：
  - [x] TS 工程骨架、`node:sqlite` 持久化、`AgyWarmPool`（含代数防竞态与每会话独立日志自动清理）、`ActiveCallSession`（含外放防回声自动静音与意外退出自动兜底恢复）、`CallManager`、`PowerGuard`（升级为 stdin 绑定 `AudioBridge keep-awake` 零泄漏唤醒锁）、`emailNotifier.ts`（含失败重发）。
  - [x] 硬编码仅绑定 **`127.0.0.1`** 的 HTTP + WebSocket 服务（增加 `Host`/`Origin` 防 DNS 重绑定/CSRF、Range 规范解析与静态目录越权防护）及零构建依赖中文操作面板。
  - [x] 超额增强体验：**零隐藏 Prompt 全透明剧本编排**、**可视化无损波形剪切与 WSOLA 保调倍速器**（自动识别并切除开头垫话 `lines[0]`）、**本机双模型落盘原始上下文透视窗**、**流式 ASR 去重合并**。
  - [x] 16 项原生单元测试全绿（`npm run typecheck` + `npm test`）。
- **Gate 2 验收**：✅ 已通过（commits `a85e798`、`af5d6de` 及当前加固收官）。

#### Phase 3：主力机 + Phone Link 蓝牙通话、UIA3 自动接听与双虚拟声卡联调 【✅ 核心真机闭环已打通】
- **3.1 环境与硬件自检**：
  - [x] `npm run check:env` 脚本就位并实测确认：蓝牙服务 `BTAGService` 运行中、Phone Link 运行中、VB-Audio VoiceMeeter 虚拟声卡驱动已安装、`greeting.wav` 已就绪。
  - [x] 启动 **Voicemeeter Banana** 完成双通道混音隔离（按需勾选开机自启 / 托盘运行）。
- **3.2 主力机蓝牙配对与人工通话基线**：
  - [x] 主力机（`OnePlus 15`）已与 Windows 11「手机连接 (Phone Link)」完成蓝牙 HFP + PBAP 配对，并把网口切为 `Private`；
  - [x] 已实测确认电脑弹出 `Call on PC` 窗口且保持在电脑侧通话（注意：Phone Link 不支持默认输出为蓝牙耳机/音箱，需使用非蓝牙设备或 VoiceMeeter）。
- **3.3 UIA3 控件抓包与 `phoneLinkController.ts` 实现**：
  - [x] 将探查引擎升级为原生 Windows 11 COM **UIA3 (`CUIAutomation8`)**（解决 PowerShell UIA2 无法穿透 `ShellExperienceHost` 通知横幅的问题），实机抓取到完整控件树：
    - 来电横幅：`ShellExperienceHost` `Windows.UI.Core.CoreWindow` → `PriorityToastView` → `Title`（来电人）、`MessageText`（`Incoming Call`）、`Attribution`（`Phone Link`）、`VerbButton`（`Accept on PC`，`InvokePattern`）
    - 通话副窗：`PhoneExperienceHost` `WinUIDesktopWin32WindowClass` → `TitleTextBlock`（`Call on PC`）、`MiniEndButton`（`End`，`InvokePattern`）
  - [x] 实现 `tools/audio-bridge/PhoneLinkWatcher.cs`（`phone-link-watch` UIA3 守护）与 `src/triggers/phoneLinkController.ts`，接入 `CallManager` 与本机 Web 控制台（支持开关、延时接听秒数设置、实时状态展示、对方挂断自动归档、本机/看门狗挂断联动以及 AI 自主 `hang_up_tool` 联动）。
  - [x] 实机验证 `ARMED` 延时自动点击 `Accept on PC`、蓝牙 HFP SCO 稳定后播放开场白、全双工对话及 AI 自主 `hang_up_tool` 触发 `MiniEndButton` 挂断并归档。
- **3.4 VoiceMeeter 双通道零回声联调**：
  - [x] 启动 **Voicemeeter Banana** (`voicemeeterpro_x64.exe`)，分离通道 A（`VAIO` → 仅亮 `B1`）与通道 B（`AUX` → 仅亮 `B2`）；
  - [x] **实测关键发现**：Phone Link 音频由系统服务 `BTAGService` 托管，不会出现在音量合成器且会忽略「默认通信设备」，需在 `mmsys.cpl` 中将 `Voicemeeter Input`（播放）与 `Voicemeeter Out B2`（录制）设为**默认设备**；同时在 Windows「音量合成器」中将 `agy.exe` 明确锁定为输入 `Voicemeeter Out B1`、输出 `Voicemeeter AUX Input`；
  - [x] 控制台第 3 区将开场白播放设备选为 `Voicemeeter AUX Input` 并开启 `/voice duplex on`；
  - [x] 已实测真机全双工多轮对话打通（首包语音响应 P50 仅 `631ms`），且实机验证 **AI 自主调用内置 `hang_up` 工具（`voice_session_end: hang_up_tool`）→ 自动联动点击 Phone Link `MiniEndButton` 挂断电话并归档**！
  - [x] 完整四层声卡路由快照、踩坑复盘与日常/值守切换方案已归档至 [docs/AUDIO_ROUTING.md](./docs/AUDIO_ROUTING.md)。
- **Gate 3 验收**：✅ 真机核心全链路已打通（自动接听 → 零冷场开场白 → 双通道零回声全双工对话 → AI 自主挂断与自动归档）；剩余 `OFF` 防误接与 SMTP 实测可并入 Phase 4 演练一并复核。

#### Phase 4：边界异常压力演练与公开仓库脱敏自检
- 边界演练：
  - [ ] 接通后沉默不语直接挂断（干净释放回 `ARMED`）
  - [ ] 刚说“喂”即秒挂（归档超时由已捕字幕兜底入库并发出兜底上下文邮件）
  - [ ] 连续两通来电间隔 10 秒打入（预热池切换或安全降级）
  - [ ] 单通超 180 秒（看门狗主动触发礼貌挂断并正常归档）
  - [ ] `agy.exe` 异常崩溃或 SMTP 断网发信失败（看门狗恢复、邮件异步重试落盘告警，绝不阻塞接听）
  - [ ] 长时间待机 4 小时+（电脑未休眠、主力机蓝牙未断连、预热实例未失效）
- 仓库清理：编写简洁清晰的 `README.md`；核查 `git status` 与 `.gitignore`，确保不含任何个人姓名、号码、微信号、SMTP 授权码、邮箱地址、数据库与通话日志。

---

## 6. 第二期规划：引入呼叫转移 + 家里备用机（中期演进，暂缓）

> **定位**：第一期跑通稳定后，用最小改动解除“主力机必须留在电脑旁”的物理限制——**依然不配公网 IP、不做手机 App、电脑零入站端口**。

### 6.1 核心变化（增量极小）
1. **家里侧**：将连在 Windows 11 Phone Link 蓝牙上的手机，从主力机换成一台**插副卡/闲置卡的安卓备用机**（常驻电脑旁供电）；PC 端的 `gemini-call-assist` 核心代码直接复用。
2. **随身主力机侧（零安装、零联网）**：在通讯录存两个运营商 3GPP 标准无条件呼转快捷号码：
   - 开启代接分流：`**21*备用机手机号#`（运营商核心网直接改道，主力机进手术室关机或无信号依然生效，且备用机保留原始来电号码显示）
   - 关闭代接分流：`##21#`
3. **可选增强**：安卓备用机可配置本地规则（如 MacroDroid）在挂断后给原始来电号码自动补发一条含微信号的短信；外出期间主力机通过 Outlook 邮箱接收一期已实现的**摘要 + 完整对话上下文邮件**。

---

## 7. 第三期远期规划：公网 IP 直连 + 主力机 App 远程控制（暂不考虑）

> **定位**：在二期基础上打通「随身主力机 ↔ 家中服务端」的网络直连，做出**手机端独立 App**，把控制面搬到随身手机上。**当前不立项、不排期、不提前编写任何相关代码。**

### 7.1 成立前提
家中服务端具备公网 IP（或 DDNS / 反向隧道 / 常驻安全私网），并开发配套的主力机移动端 App（或移动客户端）。

### 7.2 第三期解锁的能力
1. **在手机 App 上随时动态修改 Prompt 与场景话术**（出门在外临时改口，即时同步至家中电脑对下一通电话生效）；
2. **手机 App 远程切换 `ARMED / OFF` 与监控家中设备状态**（在线、蓝牙、预热池健康度）；
3. **通话实时字幕流与远程介入**（手机 App 实时看双边字幕，远程静音 `F6`、挂断 `F7` 或直接打字向通话中的 `agy /voice` 下达实时指令）；
4. **来电记录双向同步管理**（在 App 内检索、标记状态、查看历史完整对话，替代纯邮件单向查阅）。

### 7.3 新增复杂度与一期克制预留
- **三期必须独立解决的问题**：全链路 HTTPS/WSS、强身份鉴权、防公网扫描与限流、移动端 App 开发与推送、以及公网断联时自动退化回第二期「纯本地呼转 + SMTP 邮件」的降级机制。
- **第一期唯一允许的克制预留**：保持模块分层解耦（`config/`、`agy/`、`triggers/`、`db/`、`notify/` 与外层 `server/` 分离），未来上三期时只需在外层扩展安全网关与 App 客户端；**一期严禁提前写鉴权、反代、多端同步或 App 代码**。

---

## 8. 第一期风险矩阵与应急兜底

| 风险项 | 影响 | 缓解与兜底方案 |
| :--- | :---: | :--- |
| **Windows Phone Link 更新导致弹窗按钮层级变化** | 中 | 将窗口查找与点击逻辑独立封装在 `phoneLinkController.ts` 中，配套 `inspect-phonelink-uia.ps1` 快速校准控件选择器 |
| **`agy` CLI 升级导致 TUI 输出或快捷键微调** | 中 | 将终端交互细节隔离在 `src/agy/adapter.ts` 并支持配置化；启动时记录版本号与 `--log-file` |
| **电话里口述微信号听错字母/数字** | 中 | 双向留痕：① 规则中配置微信号慢读拆分提示；② 引导对方直接用当前来电手机号加好友或口述微信号，邮件保存来电号码与全部对话供事后回联 |
| **电脑或手机休眠导致蓝牙断连 / 代接失效** | 高 | `ARMED` 期间调用 Windows API 禁止电脑休眠；代接期间将主力机置于电脑旁数米内并保持电量充足（外置蓝牙天线务必插好） |
| **`agy` 写归档文件时弹窗要求确认权限** | 中 | 限定在独立隔离目录 `runtime/agy-workspace/` 运行，并使用 `--mode auto` 放行该目录写入 |
| **SMTP 网络抖动或授权码失效** | 低 | 邮件发送异步非阻塞并内置有限次重试，失败仅落盘告警，绝不影响本地 SQLite 归档与下一次接听 |
| **公开 GitHub 仓库误提交个人隐私** | 高 | 所有个人配置（微信号、手机号、SMTP 授权码、邮箱）、SQLite 数据库与 `call_logs/` 集中存放在 `.gitignore` 严格忽略的 `runtime/` 下 |
| **医疗/紧急联络兜底** | 关键 | 本工具仅用于日常普通来电代接与留言；**手术期间医院、医生及核心家属的紧急联络务必提前安排亲友直联**，切勿仅依赖自动化软件 |

---

## 9. 下一步行动清单（进入 Phase 4 边界演练与收尾）

1. **当前阶段**：第一期 **Phase 1、Phase 2 与 Phase 3 真机核心闭环已全部打通**，并通过 16 项原生单元测试（`npm run typecheck` + `npm test`）。
2. **下一步进入 Phase 4 边界异常演练**：
   - 复核 `OFF` 状态来电绝不误接与 SMTP 真实收件送达；
   - 按 Phase 4 清单完成沉默直挂、秒挂兜底、10 秒连环来电、180 秒超时看门狗及长时间待机（4 小时+）稳定性验证；
   - 按需将 Voicemeeter Banana 设为开机托盘自启，固化日常一键值守体验。

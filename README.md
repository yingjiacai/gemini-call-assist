# `gemini-call-assist`

> [!WARNING]
> **项目已过时并停止开发（Deprecated / Archived · 2026-12-20）**  
> 本仓库仅作技术归档留存，不再继续维护。停更原因与后续替代方向（新版 `agy.exe` 或 `codex-skydive`）详见 **[DEPRECATED.md](./DEPRECATED.md)**。

一套**个人自用优先**的 Windows 11 原生 **Gemini 实时语音电话代接工具**。  
复用本机已登录的 **Antigravity CLI (`agy.exe`) 原生 `/voice live`（Gemini Live 全双工语音）**，在来电接通瞬间通过同音色预录开场白实现**零冷场应答**，随后无缝切入全双工对话记录留言，挂断后自动结构化落盘并通过单向 SMTP 将摘要与完整双边对话上下文发至邮箱。

> 详细架构设计、三期演进边界与阶段验收标准见 [CONSTRUCTION_PLAN.md](./CONSTRUCTION_PLAN.md)；本机 Windows 11 + Phone Link + VoiceMeeter Banana 完整声卡路由快照与排障手册见 [docs/AUDIO_ROUTING.md](./docs/AUDIO_ROUTING.md)。

---

## 核心特性

- **零 `GEMINI_API_KEY`**：直接通过 Windows ConPTY 驱动本机已登录的 `agy.exe`，并用会话级 `--settings` 隔离参数，不污染全局配置。
- **零冷场并发接通**：
  - 预先使用 Windows 11 原生 **WASAPI Process Loopback**（`AudioBridge.exe`）仅内录 `agy` 进程树的纯净开场白音频（`runtime/greeting.wav`），与后续实时通话保持 100% 同一人声；
  - 来电接通 `0.1s` 内立即播放预录开场白，同时后台对预热池（Warm Pool）中的 `agy` 实例触发 `/voice live` 握手，播完瞬间无缝接管对话。
- **开场白无损波形剪切与倍速器**：
  - 原始 `1.0x` 录音（`greeting.raw.wav`）永久无损保留；
  - 自动结合 `voice_chats` 时间戳与波形静音谷框选正文区间（切除开头垫话 `lines[0]`），支持可视化拖动选区、内置 WSOLA 保调变速（`0.75x ~ 2.0x`）与实时试听。
- **零隐藏 Prompt 与双模型实况透视窗**：
  - 工作区 `AGENTS.md`、合成朗读 Prompt、第 1 轮热身交底 Prompt、挂断归档 Prompt 全部在 Web 面板透明可见可编辑，后端绝不暗中拼接隐藏指令；
  - 实时透视当前 `agy` 交互时间线，并可直接检视本机 `~/.gemini/antigravity-cli` 真实落盘的双模型上下文（前端语音员 `voice_chats/*.json` + 后台主模型 `transcript_full.jsonl`）。
- **严格纯本地闭环安全边界（第一期）**：
  - HTTP 与 WebSocket 硬编码仅监听 `127.0.0.1`（拒绝 `0.0.0.0`），内置 `Host` / `Origin` 回环校验与静态路径越权防护；
  - 本地 `node:sqlite` 持久化留言卡片，支持挂断后异步单向 SMTP 邮件通知与失败一键重发；
  - `ARMED` 待命期间通过 `AudioBridge.exe keep-awake` 锁定系统不休眠（绑定父进程 stdin EOF，异常退出自动释放，绝不泄漏唤醒锁）。

---

## 开发历程（2026-11-30 ~ 2026-12-20，已归档）

本项目从 2026 年 11 月底立项到 12 月 20 日封版停更，完整走完了一次「从零押注原生全双工语音 → 真机闭环打通 → 被下一代全模态全双工范式降维打击」的技术探索周期：

| 日期 | 关键提交 | 里程碑 |
| :--- | :--- | :--- |
| **2026-11-30** | `c2118ae` `798fe05` | **立项与规划**：确立第一性原则——拒绝传统 `ASR → LLM → TTS` 串行半双工管道，直接押注原生全双工流式语音（`agy /voice live`）与 Windows 11 蓝牙 HFP 纯本地闭环，落地三期规划文档 `CONSTRUCTION_PLAN.md`。 |
| **2026-12-04** | `fb2775c` | **Phase 1 · ConPTY 与零冷场 PoC**：用 Windows ConPTY 自动化驱动 `agy.exe /voice`，编写 `.NET 9` 原生桥接工具 `AudioBridge.exe`，跑通 WASAPI Process Loopback 进程级纯净内录与同音色预录开场白零冷场接通。 |
| **2026-12-05** | `a85e798` `af5d6de` | **Phase 2 · 纯本机控制台与双模型透视**：落地仅监听 `127.0.0.1` 的本机 Web 控制台、零隐藏 Prompt 编排、无损波形剪切与 WSOLA 保调变速、双模型上下文透视、`node:sqlite` 持久化与单向 SMTP 邮件通知；同日修复流式 ASR 局部抖动去重与播报期回声抑制。 |
| **2026-12-06** | `f86600c` `ff1d2e4` `e403885` | **Phase 3 · 真机全双工闭环打通**：实现原生 COM UIA3 Phone Link 控制器（自动接听、提取来电人、监听 AI `hang_up_tool` 自主挂断），结合 VoiceMeeter Banana 双虚拟通道跑通零回声真机电话代接（实测全双工交互 P50 **`631ms`**），并沉淀四层声卡路由手册 `docs/AUDIO_ROUTING.md`。 |
| **2026-12-14 ~ 12-16** | `ab499ce` *(归档快照)* | **内建 WASAPI 路由引擎探索与核心加固**：尝试摆脱复杂的手工 VoiceMeeter 接线，探索自研 WASAPI `AudioEngineDaemon` + `AudioPolicyInterop` 应用级自动音频绑定，并补齐 `TerminalScreen` ConPTY 增量解析修复与语音上下文兜底归档（22 项单测全部通过）。 |
| **2026-12-20** | `f1f2fdd` | **正式停更归档**：在 12 月 14 日 OpenAI 发布 **Skydive** 后完成架构复盘；叠加本机长期挂机 Phone Link / 跨设备服务与虚拟声卡带来的内存、手机电量与通知干扰代价，决定停止开发并归档仓库（见 [DEPRECATED.md](./DEPRECATED.md)）。 |

### 各期规划最终状态

| 阶段 | 范围 | 最终状态 |
| :--- | :--- | :---: |
| **一期 · Phase 1** | ConPTY 自动化驱动 `agy /voice`、进程级纯净内录与零冷场 PoC | ✅ 已完成 |
| **一期 · Phase 2** | `127.0.0.1` 本机控制台、零隐藏 Prompt 剧本编排、无损剪切器、SQLite、SMTP 通知与单测 | ✅ 已完成 |
| **一期 · Phase 3** | 主力机 + Phone Link 蓝牙通话、原生 UIA3 自动接听/双向与 AI 自主挂断、VoiceMeeter 双通道零回声 | ✅ 已打通（真机全双工 P50 `631ms` 与 AI 自主挂断实测通过） |
| **一期 · Phase 4** | 内建 WASAPI 音频路由引擎、边界压力演练与收尾 | 📦 阶段性快照已归档，停止推进 |
| **二 / 三期** | 呼叫转移 + 备用机 / 公网直连与独立 App | ⛔ 已取消（不再基于当前架构演进） |

---

## 全双工复盘：为什么被 OpenAI Skydive 完爆？

本项目从第一天起就死磕「**全双工**」——在实机测试中也确实印证了原生音文全双工的威力：通过预热长连接把大段规则与背景文本 Prompt 提前 Prefill 进会话 KV Cache，通话中边说边流式推进，哪怕把语音助手的 Prompt 拉得极长，真机响应依然能稳在几百毫秒级、支持随时打断。

但就在真机闭环刚打通一周后（2026-12-14），OpenAI 推出的 **Skydive**（深度整合进 ChatGPT / Codex 桌面端）直接展示了**全双工技术真正的完全体形态**，从交互范式上把本项目这类单模态拼装方案彻底拉开了代差：

- **从「听-说单模态全双工」跨代到「看-听-说-做全模态全双工」**：  
  本项目费尽心思折腾 ConPTY、COM UIA3 控件树、双虚拟声卡，本质上只打通了「耳朵 + 嘴」的音频全双工，执行层面依然是靠写死 UIA 按钮的离散工具调用；而 **Skydive** 彻底掀翻了传统 Computer Use「截一张静态图 → 停下来想几秒 → 点一下 → 再截图」的视觉半双工循环，直接将**桌面连续实时视频流 + 麦克风原始语音流**在同一条物理时间轴上全双工并行喂给模型，输出端原生流式发射键鼠操控与屏幕实时视觉标注，不再依赖脆弱的控件树胶水。
- **「思绪级」响应速度与真正的执行中随时打断**：  
  Skydive 的桌面操控速度相比老式截屏 Agent 提升高达 **17x–26x**。更惊艳的是全双工带来的实时人机协同体验——你一句话还没说完，它已经一边看着画面一边开始前置操作；操作走到一半，你随时开口就能打断、纠偏、改方向，甚至让它盯着屏幕同时照看和协同多个 Codex 线程。全双工终于不再只是「聊得更顺的语音助手」，而是变成了像真人坐在你旁边边看屏幕边动手的实时协作者。
- **通往具身智能（Embodied AI）的范式标杆**：  
  把「超长先验文本指令」留在前缀上下文，把「连续视听感知 + 连续动作输出 + 实时打断纠偏」压进同一条全双工时间轴——Skydive 本质上已经是在 2D 桌面世界里跑通了下一代实时交互型 VLA 的原型。

输给这种代际级的全双工产品落地一点不冤。未来若再次需要同类自动语音/桌面代理能力，会直接等待更新后的 `agy.exe` 或直接拥抱 **`codex-skydive`** 路线重构，不再继续修补这套重型胶水栈。

---

## 环境要求

- **操作系统**：Windows 11（原生运行，不走 WSL2 音频转发）
- **Node.js**：`>= 24.0.0`（使用原生 TypeScript 执行、`node:sqlite`、`node --test`）
- **Antigravity CLI**：本机已安装并登录 `%LOCALAPPDATA%\agy\bin\agy.exe`
- **.NET SDK**：`.NET 9.0`（用于编译本地音频与防休眠辅助程序 `tools/audio-bridge`）
- **Phase 3 实机电话联调所需**：主板蓝牙（`BTAGService` 运行中）、Windows 11「手机连接 (Phone Link)」、双虚拟声卡驱动（如 **VB-Audio VoiceMeeter**）

---

## 快速开始

```powershell
# 1. 安装依赖
npm install

# 2. 一键检查本机环境、蓝牙、Phone Link 与双虚拟声卡状态
npm run check:env

# 3. 运行类型检查与单元测试
npm run typecheck
npm test

# 4. 启动纯本机 Web 控制台（仅监听 127.0.0.1:4321）
npm start
```

打开浏览器访问 `http://127.0.0.1:4321`：
1. 在面板第 1、2 区选择模型、Gemini 语音模板，编辑开场白与各阶段 Prompt；
2. 点击「合成并录制开场白」，按需在无损剪切器中切除开头垫话并调整倍速；
3. 按需填写 SMTP 发信配置并发送测试邮件；
4. 点击「发起本机模拟来电」直接对着麦克风体验全双工对话、实时 ASR 字幕、通话中注入文字指令、挂断自动 JSON 归档与邮件推送。

---

## 常用命令速查

| 命令 | 用途 |
| :--- | :--- |
| `npm start` | 启动本机控制台服务（默认 `http://127.0.0.1:4321`，支持 `PORT` 环境变量） |
| `npm run dev` | 监听文件改动自动重启服务（开发调试） |
| `npm run bake:greeting` | 命令行合成并进程级内录开场白 WAV（支持 `--text` / `--prompt`） |
| `npm run poc:voice` | 运行 Phase 1 独立终端版零冷场 PoC（支持 `--smoke` / `--caller` / `--duration`） |
| `npm run check:env` | 一键自检 Node、.NET、`agy`、蓝牙、Phone Link、VoiceMeeter 与隐私红线 |
| `npm run inspect:phonelink` | 持续 60 秒抓取 Phone Link 来电弹窗与通话窗口的 UI Automation 控件树（输出到 `runtime/phonelink-uia-dump.txt`） |
| `npm run typecheck` | TypeScript 严格类型检查 (`tsc --noEmit`) |
| `npm test` | 运行原生单元测试 (`node --test`) |

---

## 仓库目录结构

```text
gemini-call-assist/
├── README.md                        # 项目说明与快速上手
├── CONSTRUCTION_PLAN.md             # 完整建设规划、进度与验收标准
├── docs/
│   └── AUDIO_ROUTING.md             # Windows 11 + Phone Link + VoiceMeeter Banana 全量声卡路由与排障手册
├── config.example.json              # 脱敏配置模板（不含任何个人隐私凭据）
├── src/
│   ├── index.ts                     # 服务入口与安全关闭
│   ├── config/
│   │   ├── schema.ts                # 配置校验、原子落盘与损坏自动备份
│   │   └── rulesGenerator.ts        # 同步隔离工作区 AGENTS.md
│   ├── db/
│   │   └── store.ts                 # Node 24 原生 node:sqlite 持久化
│   ├── agy/
│   │   ├── adapter.ts               # ConPTY 预热池、/voice live 会话与看门狗
│   │   ├── ansiParser.ts            # ANSI 剥离、状态解析与流式 ASR 去重合并
│   │   ├── greetingBaker.ts         # 进程级纯净内录、无损剪切调度与设备枚举
│   │   ├── wavTools.ts              # WAV 解析、静音谷检测、WSOLA 保调变速
│   │   └── contextInspector.ts      # 读取本机 agy 真实落盘双模型上下文
│   ├── triggers/
│   │   ├── callManager.ts           # 通话状态机（OFF / ARMED / IN_CALL / SUMMARIZING）
│   │   ├── phoneLinkController.ts   # Phone Link UIA3 自动接听、来电提取与双向挂断联动
│   │   ├── powerGuard.ts            # 防系统休眠（优先使用 AudioBridge keep-awake）
│   │   └── types.ts                 # 外部来电触发器接口与状态类型
│   ├── notify/
│   │   └── emailNotifier.ts         # 纯单向出站 SMTP 邮件通知（摘要 + 全双边上下文）
│   └── server/
│       ├── routes.ts                # 仅 127.0.0.1 REST API、Range 音频流与安全防护
│       └── wsHub.ts                 # 仅 127.0.0.1 WebSocket 实时状态推送
├── tools/audio-bridge/              # .NET 9 本地原生桥接工具（WASAPI 进程内录 / 低延迟播放 / 设备枚举 / 防休眠 / UIA3 Phone Link 守护）
├── web/                             # 零构建依赖的纯本机中文操作面板
├── scripts/
│   ├── bake-greeting.ts             # 开场白命令行录制脚本
│   ├── poc-agy-voice.ts             # Phase 1 ConPTY 零冷场 PoC
│   ├── check-env.ps1                # Phase 3 环境与虚拟声卡自检脚本
│   └── inspect-phonelink-uia.ps1    # Phase 3 Phone Link UIA 控件树抓包脚本
├── tests/
│   └── core.test.ts                 # 核心单元测试
└── runtime/                         # [gitignored] 全部个人配置、录音、数据库与日志
```

---

## Phase 3 准备：双虚拟声卡零回声路由示意

实机接入 Phone Link 蓝牙通话时，务必将上下行隔离到两条独立虚拟音频通道，防止自激啸叫：

```text
[Phone Link 播放输出] ──▶ Voicemeeter Input (通道 A) ──▶ Voicemeeter Out B1 ──▶ agy.exe 麦克风输入
[agy.exe 扬声器输出]  ──▶ Voicemeeter AUX Input (通道 B) ──▶ Voicemeeter Out B2 ──▶ Phone Link 麦克风输入
[AudioBridge 开场白]  ──▶ Voicemeeter AUX Input (通道 B) ──┘
```

1. 启动 **Voicemeeter Banana** (`voicemeeterpro_x64.exe`)，确保左列 `Voicemeeter VAIO` **只点亮 `B1`**（熄灭 `B2`），右列 `Voicemeeter AUX` **只点亮 `B2`**（熄灭 `B1`）；
2. **给 Phone Link 接线**（Phone Link 走系统 `BTAGService`，不出现在音量合成器里）：按 `Win + R` 运行 `mmsys.cpl`，在「播放」里把 **`Voicemeeter Input`** 设为**默认设备**，在「录制」里把 **`Voicemeeter Out B2`** 设为**默认设备**；
3. **给 `agy.exe` 接线**：发起一次模拟来电让 `agy.exe` 出现在 Windows「设置 → 系统 → 声音 → 音量合成器」中，将其**输出**明确锁定为 **`Voicemeeter AUX Input`**、**输入**锁定为 **`Voicemeeter Out B1`**（Windows 将永久记住）；
4. 在本机控制台「3. 通话时长、Phone Link 与声卡路由」中点击「刷新声卡列表」，将开场白播放目标选为 `Voicemeeter AUX Input` 并保存，再勾选「启用 `/voice duplex on`」全双工打断。

> 完整四层配置快照、5 个深坑复盘、日常/值守模式快速切换与排障速查表见 **[docs/AUDIO_ROUTING.md](./docs/AUDIO_ROUTING.md)**。

---

## 隐私与安全纪律

- 所有个人真实数据（微信号、称呼、个人话术、SMTP 授权码、收发邮箱、SQLite 数据库、录音文件、UIA 抓包与通话日志）全部隔离在 `.gitignore` 严格忽略的 `runtime/` 目录中；
- 仓库仅保留脱敏后的 `config.example.json`，提交前可通过 `npm run check:env` 与 `git status` 双重核验；
- 本工具仅用于日常普通来电代接与留言，**医疗或紧急联络请务必提前安排亲友直联**。

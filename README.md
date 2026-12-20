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

## 项目进度（截至 2026-12-06）

| 阶段 | 范围 | 状态 |
| :--- | :--- | :---: |
| **一期 · Phase 1** | ConPTY 自动化驱动 `agy /voice`、进程级纯净内录与零冷场 PoC | ✅ 已完成 |
| **一期 · Phase 2** | `127.0.0.1` 本机控制台、零隐藏 Prompt 剧本编排、无损剪切器、SQLite、SMTP 通知与单测 | ✅ 已完成 |
| **一期 · Phase 3** | 主力机 + Phone Link 蓝牙通话、原生 UIA3 自动接听/双向与 AI 自主挂断、VoiceMeeter 双通道零回声 | ✅ 已打通（真机全双工与 AI 自主挂断已实测通过） |
| **一期 · Phase 4** | 边界异常压力演练与公开仓库脱敏终检 | ⏳ 待开始 |
| **第二期（中期）** | 引入运营商无条件呼叫转移（`**21*#` / `##21#`）+ 家里备用机（仍无公网 IP） | ⏸️ 暂缓 |
| **第三期（远期）** | 公网直连 + 主力机独立 App 远程改 Prompt 与实时介入 | ⏸️ 远期构想 |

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

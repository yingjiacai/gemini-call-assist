# 本机声卡与虚拟音频路由全量配置手册（Windows 11 + Phone Link + VoiceMeeter Banana）

> **为什么专门写这份文档？**  
> 本项目在 Windows 11 上打通 **Phone Link 蓝牙通话 ↔ `agy.exe`（Gemini Live）↔ `AudioBridge.exe`（零冷场开场白）** 的全双工零回声链路时，涉及 **Windows 默认设备（`mmsys.cpl`）**、**Windows 音量合成器应用级路由**、**Voicemeeter Banana 内部混音矩阵** 与 **Web 控制台配置** 四个层面的反直觉配合。本文档完整固化当前已实测跑通的配置快照、底层原因、避坑记录与日常切换方式，防止日后改动声卡或重装系统后失忆。

---

## 1. 全景路由拓扑（两条完全物理隔离的单行道）

整套配置的核心目标是把「来电对方 → AI」与「AI + 开场白 → 来电对方」严格拆成两条绝不交叉的虚拟总线，做到**零外放、零回声、零自激、支持真全双工打断**：

```text
════════════════════════ 通道 A：来电对方说话 ──▶ AI 耳朵（仅走 B1） ════════════════════════

[手机蓝牙 HFP 下行]
   │
   ▼  (由 Windows 系统服务 BTAGService / svchost.exe 托管，固定走「系统默认播放设备」)
[Windows 默认播放设备]  Voicemeeter Input (VB-Audio Voicemeeter VAIO)
   │
   ▼
[Voicemeeter Banana]    Virtual Input 1: Voicemeeter VAIO (Strip[3])
                        状态：B1 = 亮 ✅ | B2 = 灭 ❌ | A1 = 灭（可选监听）
   │
   ▼
[虚拟录制端点]          Voicemeeter Out B1 (VB-Audio Voicemeeter VAIO)
   │
   ▼  (由 Windows 11 音量合成器「应用级设置」永久锁定给 agy.exe)
[agy.exe 麦克风输入]


══════════════════ 通道 B：AI 说话 + 开场白 ──▶ 对方听筒（仅走 B2） ══════════════════

[agy.exe 扬声器输出]   ──(Windows 11 音量合成器永久锁定)──┐
                                                          ▼
[AudioBridge 开场白]   ──(Web 控制台第 3 区显式指定)───▶ Voicemeeter AUX Input (VB-Audio Voicemeeter VAIO)
                                                          │
                                                          ▼
                               [Voicemeeter Banana]       Virtual Input 2: Voicemeeter AUX (Strip[4])
                                                          状态：B2 = 亮 ✅ | B1 = 灭 ❌ | A1 = 灭（可选监听）
                                                          │
                                                          ▼
                               [Windows 默认录制设备]     Voicemeeter Out B2 (VB-Audio Voicemeeter VAIO)
                                                          │
                                                          ▼  (由 BTAGService / svchost.exe 从「系统默认录制设备」采音)
                                                    [手机蓝牙 HFP 上行]


════════════════════════ 可选物理监听分支（默认静音，不参与回声环） ════════════════════════

[Voicemeeter Banana Hardware Out A1 (Bus[0])] ──▶ 扬声器 (6- THR10II WIRELESS)
  · Strip[3] 与 Strip[4] 的 A1 默认均熄灭（通话全程音箱静默，杜绝外放回声）
  · 调试旁听时可临时点亮 A1，只要 Hardware Input 1~3 未挂载物理麦克风即无回声风险
```

---

## 2. 本机已验证的四层完整配置快照

以下每一项均来自本机实测跑通后的真实系统状态（2026-12-06）。

### 第一层：Windows 经典声音面板（`Win + R` → `mmsys.cpl`）—— 给 Phone Link 接线

| 标签页 | 角色 | 设定设备（完整名称） | 作用 |
| :--- | :--- | :--- | :--- |
| **播放 (Playback)** | **默认设备**（`eConsole` / `eMultimedia`）及**默认通信设备**（`eCommunications`） | `Voicemeeter Input (VB-Audio Voicemeeter VAIO)` | 接住 `Phone Link` (`BTAGService`) 的来电下行声音，送入 VoiceMeeter `Strip[3] (VAIO)` |
| **录制 (Recording)** | **默认设备**（`eConsole` / `eMultimedia`）及**默认通信设备**（`eCommunications`） | `Voicemeeter Out B2 (VB-Audio Voicemeeter VAIO)` | 把 VoiceMeeter `B2` 总线送给 `Phone Link` (`BTAGService`) 作为通话上行麦克风 |

> **关键点**：不能只设「默认通信设备」，必须把**默认设备**本身也设成这两项（原因见第 3 节坑 2）。

---

### 第二层：Windows 11 音量合成器（应用级覆盖）—— 给 `agy.exe` 接线

路径：`设置 → 系统 → 声音 → 音量合成器 → 应用`（底层永久写入注册表 `HKCU\Software\Microsoft\Multimedia\Audio\DefaultEndpoint`）。

本机当前**唯一**需要做应用级独立覆盖的程序是 **`agy.exe`**（`%LOCALAPPDATA%\agy\bin\agy.exe`）：

| 应用 | 输出设备（Render） | 输入设备（Capture） | 说明 |
| :--- | :--- | :--- | :--- |
| **`agy.exe`** | `Voicemeeter AUX Input (VB-Audio Voicemeeter VAIO)` | `Voicemeeter Out B1 (VB-Audio Voicemeeter VAIO)` | 同时覆盖默认角色与通信角色，绕开系统默认设备，与 Phone Link 交叉对接 |

> **如何让 `agy.exe` 出现在音量合成器里？**  
> 平时空闲时，Windows 音量合成器里只看得到正在出声的应用（如系统声音、Steam、Voicemeeter Banana 等），**看不到 `agy.exe`**。  
> 操作方法：先打开 `http://127.0.0.1:4321` 点击一次「发起本机模拟来电」（让 `agy.exe` 进入 `/voice live` 打开音频流），趁通话活跃时打开/刷新「音量合成器」，展开 `agy.exe` 将输出与输入分别设为上表设备即可。**设定一次后 Windows 会永久记住**，后续每次自动拉起的新 `agy.exe` 进程都会自动沿用。

---

### 第三层：Voicemeeter Banana 内部混音矩阵 —— 双总线严格隔离

- **程序版本**：**Voicemeeter Banana**（`C:\Program Files (x86)\VB\Voicemeeter\voicemeeterpro.exe`，实测 `v2.1.2.2`）  
  > ⚠️ 注意：不要启动普通标准版 `voicemeeter.exe`！标准版只有 1 路虚拟输入，缺少 `AUX` 通道，无法做双通道零回声隔离；必须启动 **Banana**（或 Potato）。
- **物理输出（右上角 `HARDWARE OUT`）**：
  - **`A1` (`Bus[0]`)**：`扬声器 (6- THR10II WIRELESS)`（48kHz / 512 buffer，仅作可选物理监听；不能给 `A1` 挂蓝牙耳机后还把它当默认设备）
  - **`A2` / `A3`**：未绑定
- **各输入条（Strips）精确状态**：

| 通道索引 | 界面名称 | 绑定设备 / 信号来源 | `A1` | `A2` | `A3` | `B1` | `B2` | `Mute` | `Gain` | 说明 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `Strip[0]` | `Hardware Input 1` | **未选择（留空）** | *(默认)* | 灭 | 灭 | *(默认)* | 灭 | 关 | `0.0 dB` | 空槽无信号；**切勿平时挂载物理麦 `CyberTrack H7` 并亮 `B1`/`B2`**，否则环境音串入电话 |
| `Strip[1]` | `Hardware Input 2` | **未选择（留空）** | *(默认)* | 灭 | 灭 | *(默认)* | 灭 | 关 | `0.0 dB` | 留空 |
| `Strip[2]` | `Hardware Input 3` | **未选择（留空）** | *(默认)* | 灭 | 灭 | *(默认)* | 灭 | 关 | `0.0 dB` | 留空 |
| **`Strip[3]`** | **`Voicemeeter VAIO`** | Windows `Voicemeeter Input`（**Phone Link 来电下行**） | **灭 (0)** | 灭 | 灭 | **亮 (1)** ✅ | **灭 (0)** ⛔ | 关 | `0.0 dB` | 只送给 `B1`（`agy.exe` 麦克风） |
| **`Strip[4]`** | **`Voicemeeter AUX`** | Windows `Voicemeeter AUX Input`（**`agy.exe` + 开场白**） | **灭 (0)** | 灭 | 灭 | **灭 (0)** ⛔ | **亮 (1)** ✅ | 关 | `0.0 dB` | 只送给 `B2`（Phone Link 麦克风） |

- **主控区（`MASTER SECTION`，`Bus[0..4]` = `A1`, `A2`, `A3`, `B1`, `B2`）**：
  - 全部保持 `Normal mode`、`Mute = 关 (0)`、`Mono = 关 (0)`、`Gain = 0.0 dB`。
- **绝对红线（两条禁令）**：
  1. **`Strip[3]` (`VAIO`) 绝对不能点亮 `B2`** → 否则来电人的声音直接回灌给来电人，形成刺耳回声/啸叫；
  2. **`Strip[4]` (`AUX`) 绝对不能点亮 `B1`** → 否则 AI 自己说的话灌回自己的麦克风，AI 会不断打断自己、自言自语死循环。

---

### 第四层：`gemini-call-assist` 本机 Web 控制台（第 3 区）—— 给开场白接线

打开 `http://127.0.0.1:4321`，在「**3. 通话时长、Phone Link 与声卡路由**」中核对以下项并保存：

| 配置项（`runtime/config.json` 字段） | 推荐值 | 说明 |
| :--- | :--- | :--- |
| **开场白 WAV 播放目标声卡** (`virtualOutputDevice`) | **`Voicemeeter AUX Input (VB-Audio`** | ⚠️ **务必显式选中此项，不要留空（跟随系统默认）！** 否则系统默认是 `Voicemeeter Input`（走 `B1`），开场白会播给 AI 自己听，电话那头听不到！ |
| **启用 `/voice duplex on` 全双工打断** (`fullDuplex`) | **勾选 (`true`)** | 双虚拟通道完全隔离后无回声干扰，可放心开启真全双工随时打断 |
| **启用 Phone Link UIA3 自动接听** (`phoneLinkEnabled`) | **勾选 (`true`)** | 仅在右上角总开关处于 `ARMED` 时生效；`OFF` 时绝不干预 |
| **来电响铃延时接听（秒）** (`autoAnswerDelaySeconds`) | **`2`** | 响铃 2 秒后自动点击 `Accept on PC`，再等待约 350ms 蓝牙 HFP SCO 稳定后播开场白 |

> **本机音频设备参考列表**（可通过 `AudioBridge.exe list-devices` / `list-capture-devices` 核对）：
> - 物理播放：`扬声器 (6- THR10II WIRELESS)`、`34M2C5500Q (NVIDIA High Definition Audio)`、`Realtek Digital Output`
> - 物理录制：`麦克风 (CyberTrack H7)`、`麦克风 (6- THR10II WIRELESS)`
> - 虚拟播放核心：`Voicemeeter Input`、`Voicemeeter AUX Input`（另有 `VAIO3 Input`、`In 1~5` 备用）
> - 虚拟录制核心：`Voicemeeter Out B1`、`Voicemeeter Out B2`（另有 `Out B3`、`Out A1~A5` 备用）

---

## 3. 为什么这套设置如此「奇怪」？（5 个实测深坑复盘）

1. **Phone Link 在 Windows 11「音量合成器」里根本是隐身的**  
   蓝牙免提通话（HFP）的真实音频会话属于系统服务 **`BTAGService`（宿主 `svchost.exe`）**，而不是前台 UI 进程 `PhoneExperienceHost.exe`。因此在「音量合成器」里永远找不到 Phone Link，也就无法像 `agy.exe` 那样给它单独指定虚拟声卡——只能反过来**把整个 Windows 的默认声卡让给 Phone Link，再把 `agy.exe` 单独挪到 AUX 通道**。
2. **`BTAGService` 忽略「默认通信设备」，死认「默认设备 (`eConsole`)」**  
   直觉上电话音频应该走 Windows 的「默认通信设备 (`eCommunications`)」，但本机用 CoreAudio `IAudioSessionManager2` 实测抓包发现：`BTAGService` 依然直接绑定了「**默认设备 (`eConsole`)**」。只改通信设备会导致电话接通后双方「一片沉寂」。
3. **默认播放设备是蓝牙音箱/耳机时，Phone Link 会直接拒绝在电脑接听**  
   当 Windows 默认输出指向蓝牙音频设备时，Phone Link 容易触发策略限制或将音频弹回手机；把默认输出切到非蓝牙虚拟声卡 `Voicemeeter Input` 后，电脑侧 `Call on PC` 接听即稳定保持。
4. **`agy.exe` 不出声时不在音量合成器里**  
   Windows 音量合成器只展示「当前或近期有活跃音频流」的应用，所以必须先跑一次模拟来电把 `agy.exe` 唤出音频会话，才能在界面里锁定它的输入/输出。
5. **开场白 `AudioBridge.exe` 若留空设备，会跟着系统默认跑进错通道**  
   由于系统默认播放设备已经让给了 `Voicemeeter Input`（通道 A，流向 AI 麦克风 `B1`），而开场白必须发给电话那头（通道 B，`AUX -> B2`），因此 Web 控制台里的「开场白 WAV 播放目标声卡（`virtualOutputDevice`）」绝对不能选「跟随默认」，必须显式锁死为 `Voicemeeter AUX Input`。

---

## 4. 日常使用 vs. 代接值守：如何切换与本地调试？

### 4.1 为什么配完这套后，平时看视频 / 打游戏没声音了？
因为「代接模式」把 Windows 默认播放设备设成了 `Voicemeeter Input`（`Strip[3]`），而为了通话零回声，`Strip[3]` 的 `A1`（物理音箱）是熄灭的——此时浏览器、Steam、音乐软件的声音全进黑洞了（甚至通话时如果还开着视频，视频声音会顺着 `B1` 传给 AI 干扰对话！）。

### 4.2 推荐切换方式：日常模式 ↔ 值守模式（只动系统默认设备，其余全部永久不动）

| 模式 | Windows 默认播放 (`mmsys.cpl` / 任务栏喇叭) | Windows 默认录制 (`mmsys.cpl`) | Voicemeeter Banana | `agy.exe` 音量合成器 & Web 控制台 |
| :--- | :--- | :--- | :--- | :--- |
| **日常用电脑（不值守）** | `扬声器 (6- THR10II WIRELESS)` | `麦克风 (CyberTrack H7)` | 可关闭或最小化 | **完全不用动**（永久保存） |
| **开启电话代接（`ARMED`）** | `Voicemeeter Input (VB-Audio Voicemeeter VAIO)` | `Voicemeeter Out B2 (VB-Audio Voicemeeter VAIO)` | **必须启动运行**（`VAIO→B1`、`AUX→B2`） | **完全不用动**（确认开场白选了 `AUX Input`） |

> 💡 **为什么这套两步切换最干净？**  
> 日常娱乐/开会零折腾；进入值守时，系统默认设备独占给 Phone Link，并且彻底避免了后台游戏/网页音串进 AI 麦克风。

### 4.3 三种常用调试场景

1. **想在电脑音箱上实时「旁听」AI 代接对话**：
   - 在 Voicemeeter Banana 中临时点亮 `Strip[3]`（听来电人）和/或 `Strip[4]`（听 AI）的 **`A1`**；
   - 只要 `Hardware Input 1~3` 没挂物理麦且音箱声音没传回手机听筒，旁听不会引入任何回声；不想听时熄灭 `A1` 即可。
2. **已经锁死虚拟声卡，想用桌面麦克风对着电脑做「本机模拟来电」测试**：
   - **千万别去改 `agy.exe` 的音量合成器设置**！直接借用 Voicemeeter Banana 临时搭桥最省事：
     1. 在 `Hardware Input 1 (Strip[0])` 选 `WDM: 麦克风 (CyberTrack H7)`，**只点亮 `B1`**（熄灭 `A1`、`B2`）→ 你对着桌面麦说话就会进 `B1` 给 `agy.exe` 听；
     2. 在 `Strip[4] (AUX)` 临时点亮 **`A1`** → `agy.exe` 和开场白的声音就会从 `THR10II` 音箱放出来给你听；
     3. 测完把 `Hardware Input 1` 选回 `Remove Device Selection` 并熄灭 `Strip[4].A1` 即秒还原真机配置！
3. **重录开场白（`合成并录制开场白` / `npm run bake:greeting`）**：
   - `AudioBridge.exe record-process` 使用 Windows 11 原生 **WASAPI Process Loopback** 直接抓取 `agy.exe` 进程树的数字音频流，**不受物理音箱静音影响**；
   - 唯一前提：**Voicemeeter Banana 必须正在运行**（确保 `agy.exe` 绑定的 `Voicemeeter AUX Input` 音频引擎在正常消费数据）。

---

## 5. 排障速查表

| 故障现象 | 最常见原因 | 立即排查项 |
| :--- | :--- | :--- |
| 电话接通后**一片沉寂**，双方都听不到 | `BTAGService` 没连到 VoiceMeeter，或 VoiceMeeter 没启动 | 1. 确认 `voicemeeterpro.exe` 正在运行；<br>2. 打开 `mmsys.cpl` 确认「默认设备」（非仅默认通信设备）是 `Voicemeeter Input`（播放）与 `Voicemeeter Out B2`（录制）；<br>3. 确认 `Strip[3].B1` 与 `Strip[4].B2` 均点亮且未 Mute |
| 对方**听不到预录开场白**，但过几秒能听到 AI 正常说话 | Web 控制台「开场白播放设备」留空了（默认播进 `Voicemeeter Input -> B1` 给了 AI 自己） | 在 `http://127.0.0.1:4321` 第 3 区把开场白播放设备显式选为 **`Voicemeeter AUX Input`** 并保存 |
| **AI 自己打断自己** / 不断重复自己刚说的话 | `Strip[4] (AUX)` 误点亮了 `B1`，导致 AI 输出灌回 `agy.exe` 麦克风 | 立刻熄灭 `Strip[4]` 的 `B1`（只留 `B2`） |
| **电话那头听到严重回声或啸叫** | `Strip[3] (VAIO)` 误点亮了 `B2`，或 `Hardware Input` 挂了物理麦外放回采 | 1. 熄灭 `Strip[3]` 的 `B2`（只留 `B1`）；<br>2. 清空 `Hardware Input 1~3` 并熄灭 `Strip[3]`/`Strip[4]` 的 `A1` |
| Phone Link 弹来电后**拒绝在 PC 接听**或秒切回手机 | Windows 默认播放设备误切到了蓝牙音频设备，或电脑/手机蓝牙断连 | 在 `mmsys.cpl` 将默认播放切回 `Voicemeeter Input`，再跑 `npm run check:env` 检查 `BTAGService` |
| 平时看网页/打游戏**电脑音箱没声音** | 系统默认播放仍停留在 `Voicemeeter Input` 且 `Strip[3].A1` 熄灭 | 不值守时点击任务栏小喇叭切回 `扬声器 (6- THR10II WIRELESS)` 即可 |

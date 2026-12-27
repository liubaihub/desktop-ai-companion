# AI 桌面伴侣（3D 互动角色 · 语音控制）

一款常驻桌面的**迷你悬浮球语音助手**:语音唤醒、实时语音对话、随时打断,
并且能真正**用嘴控制电脑**——打开软件、调音量亮度、截屏锁屏、切歌、搜索、查天气。

0.13.0 在 0.12.0 的提醒、删除确认、记忆写入、断线恢复和安全限制之上，升级了 Electron，改进了空闲开销和日常体验，并拆分了主进程与设置页。3D VRM 角色支持表情、眨眼、呼吸、鼠标注视、摸头、挥手和语音音量嘴型。
保留 Live2D 和悬浮球；角色加载失败会回落悬浮球，语音、记忆和电脑控制沿用原业务。

角色设置：桌宠右上角 ⚙ →「界面」→ 选择 `3D · vrm-sample` 或导入自己的 VRM → 预览 → 保存。
预览提供全身/面部、六种表情、聆听/思考/说话/睡眠和互动演示，不需要密钥。
已有配置明确选择的角色会保留；选择为空时优先使用内置官方 3D 示例。

```powershell
npm install --ignore-scripts   # 已有 Electron 时增装依赖；首次安装请用 npm install
npm test
npm run build
npm start
```

开发者可用 `npm run test:3d` 运行独立真实渲染验收，结果和截图保存到 `docs/validation-3d`。
来源与授权见 [3D角色来源与许可](docs/3D角色来源与许可.md)，实施和验证见 [3D互动优化验收报告](docs/3D互动优化验收报告-2026-10-11.md)。

```
┌────────────────────────────────────────────────────────┐
│ Electron 主进程(Node)                                  │
│  · 悬浮球透明置顶小窗(84×84)+ 独立字幕气泡窗(420×110)    │
│  · 智谱 REST:视觉理解 + LLM 函数调用指令兜底             │
│  · chat:start 流式文字模型(本地管线的大脑)             │
│  · task-runner:语音指令本地执行器(零壳命令,常驻PS提速)   │
│  · reminders:本地定时提醒(到点系统通知)                  │
│  · JSON 记忆存储(facts + history + reminders)           │
├────────────────────────────────────────────────────────┤
│ 渲染层(Electron Renderer)                              │
│  · 悬浮球 UI:状态光环 / 音量律动 / 控制面板 / 设置       │
│  · 音频 I/O:AudioWorklet 16k采集 / 24k流播放 / 能量VAD │
│  · 会话编排:唤醒门控、打断(barge-in)                    │
│  · 意图解析:本地正则(秒响应)+ AI 函数调用兜底           │
└────────────────────────────────────────────────────────┘
```

## 运行模式

| 模式 | 听 | 大脑 | 说 | 需要的凭据 |
|---|---|---|---|---|
| `cloud` | **云端实时转写** | **阶跃星辰 Realtime(语音到语音,step-audio-2)** | **云端音色(实时流式)** | 一个阶跃 API Key(platform.stepfun.com) |
| `local` | **SenseVoice 本地 ASR(离线)** | DeepSeek/智谱 文字模型 | **VITS + RVC 本地 TTS(离线)** | 本地 Python 后端 + 一个文字模型 Key |
| `demo` | — | 本机脚本 | 字幕显示 | **无(开箱即用)** |

`mode: "auto"` 时按凭据齐备程度自动落位(配了任一文字模型 Key 走 `local`,否则 `demo`)。只填了阶跃 Key 时会停在演示模式,并提示把运行模式改成「云端」。
各模式**共用同一套本地指令执行、长期记忆与唤醒门控**;`local` 模式耳朵和嘴都换成本地模型,
文字大脑仍走云端(见下文「本地语音管线」);`cloud` 模式整条语音链路(听/说/断句/打断)
都在云端 Realtime 会话里完成,本地无需 Python 后端,**设置面板可随时互切**。

### 云端实时语音(阶跃 StepFun)

- 接入:`wss://api.stepfun.com/v1/realtime`(协议与 OpenAI Realtime 同构),API Key 在
  ⚙️「云端实时语音」里填写,加密落盘、只留在主进程;
- 唤醒:睡眠期静音**零流量零计费**,能量 VAD 检出人声才把这一段送云端转写,
  唤醒词判定与本地模式同一套逻辑(含「小树」族近音唤醒);
- 指令:云端 function calling 直接调本地 task-runner(打开应用/音量/媒体/提醒/天气等),
  关机/重启/删除类危险工具不注册,转写路径的安全拦截与电源二次确认仍然生效;
- 音色:⚙️ 按当前模型出**实测验证过的音色下拉**(青春少女/温柔男声/高雅女声/活力女声/
  邻家姐姐),支持音色复刻 ID,切换即时生效;
- 会话维护:服务端单会话上限 30 分钟,客户端提前 2 分钟自动续期重连,网络抖动自动退避重连;
- 联调:`STEP_API_KEY=sk-xxx node scripts/dev/realtime-probe.mjs` 可逐项验证
  鉴权/模型/事件形态/工具调用;`node scripts/dev/cloud-simulate.mjs` 用本地 TTS 模拟
  人声做全链路自动验证(转写/唤醒/应答/工具),详见 `docs/云端实时语音接入方案.md`。

## 快速开始

### 环境要求

- Windows 10/11；Node.js 24（本轮使用 24.19.0）
- 无需 Rust / 无需编译原生模块

### 安装与启动

```powershell
cd "C:\Users\27396\Desktop\APP\3D 版 AI 桌面伴侣\3D 版 AI 桌面伴侣程序"
npm install          # 首次会下载 Electron 二进制(~100MB)
npm run dev          # 开发模式(Vite + 热重载)
npm run build        # 生产构建渲染层 -> dist/
npm start            # 以生产模式启动应用
```

> 提示:受限网络/内网环境下执行 npm 时请加 `--cache .npm-cache`,
> 避免 npm 全局缓存目录写入被拒。

首次启动即为 **demo 模式**:桌面角落出现悬浮球,不需要任何密钥。

<details>
<summary><b>启动排障(点开)</b></summary>

- **双击后闪退 / 无窗口**:在受限网络或企业安全策略下可先试兼容模式
  ```powershell
  $env:COMPANION_SAFE_FLAGS='1'; npm start
  ```
- **npm install 卡在下载 Electron**:国内网络建议走镜像手动拉取
  ```powershell
  $env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
  node scripts/fetch-electron.mjs
  ```
</details>

### 打包成 exe

```powershell
npm run pack         # electron-builder 输出安装包到 release/
npm run test:package # 启动 release/win-unpacked 的真实程序，用隔离演示配置验收
```

打包入口每次使用全新临时输出目录；只有构建成功、PE 文件与 app.asar 版本一致才发布安装包。日期使用上海时区，旧安装包不能替代本次结果。安装包包含 3D 模型、许可通知、主程序和语音协议客户端，不包含 Python 环境及语音大模型。验证记录见 [重新打包验收报告](docs/项目全面分析与重新打包验收报告-2026-10-12.md)。

安装后使用本地语音时，先在独立后端目录运行 `backend\run.bat` 完成环境初始化，再将用户配置的 `localPipeline.backendDir` 指向这个完整目录。本机现成后端为 `C:\Users\27396\Desktop\APP\3D 版 AI 桌面伴侣\3D 版 AI 桌面伴侣程序\backend`。应用会在本地模式自动拉起和回收该后端；`autoStart: false` 可切换为手动管理。云端模式和演示模式无需 Python。

## 三分钟接入真声音(推荐顺序)

### ① 起本地语音后端 + 填一个文字模型 Key

1. 双击 `backend\run.bat` 启动本地语音管线
   (首次运行会自动下载 SenseVoice ASR + VITS TTS 模型,合计约 350MB);
2. 单击悬浮球展开面板 → `⚙️` 填入**智谱** [open.bigmodel.cn](https://open.bigmodel.cn)
   的 API Key(**只需这一把**:对话与指令理解共用,主备模型自动复用它),保存重启;
3. 直接喊「小硕」唤醒 —— 程序启动即自动连接后端并监听,无需点任何按钮、无需授权点击;
   唤醒后说话即聊,说完停顿自动应答,对话中直接开口即可打断。

耳朵(SenseVoice ASR)和嘴(VITS TTS / 可选 RVC 变声)都在本地离线跑,只有文字大脑走云端。
想换御姐音等音色见下文「本地语音管线」。

### ② 配置文件位置

- **唯一位置:`%APPDATA%\ai-desktop-companion\config.json`**;
  开发模式与打包版共用同一份 —— 由 `main.cjs` 顶部 `app.setPath('userData', …)` 锁定,
  不再随启动方式漂移(历史上曾分裂成 `AI 桌面伴侣` / `AI 语音助手` 多份);
- 记忆/提醒数据同目录:`%APPDATA%\ai-desktop-companion\companion-data.json`
  (托盘菜单 →「打开数据目录」可直达);
- ⚠️ **不要在项目根目录建 `config.json`**:它对 APPDATA 那份有更高优先级,存在即屏蔽,
  且项目目录可能被打包、分享或传仓库,密钥会跟着泄露。

## 语音控制(核心功能)

对它说话就能操作电脑。指令由**本地正则**秒级响应(零 API 费用),
没听懂的随意说法自动交给 **LLM 函数调用**兜底理解,再本地执行。

### 指令一览

| 类别 | 说法示例 | 行为 |
|---|---|---|
| 打开 | 「打开微信」「启动 网易云音乐」「打开 bilibili.com」 | 桌面/公共桌面/开始菜单 模糊搜索快捷方式并启动;网址走默认浏览器 |
| 删除 | 「删除桌面上的 旧照片.png」 | **移入回收站**(可恢复),绝不永久删除 |
| 音量 | 「音量大点」「小声点」「静音」「音量调到 50%」 | 系统主音量(Core Audio,可查询可绝对设置) |
| 亮度 | 「亮度调到 70%」「太暗了」「调亮一点」 | WMI 屏幕亮度(台式机部分显示器不支持会提示) |
| 截屏 | 「截个屏」「截屏」 | 全屏截图存到「图片\悬浮球截图」 |
| 看屏幕 | 「看一下我的屏幕」「屏幕上有什么」 | 截图交给视觉模型理解后简报(原面板 📷 按钮已改为语音触发) |
| 锁屏 | 「锁屏」 | LockWorkStation |
| 桌面/窗口 | 「显示桌面」「最小化所有窗口」「切换窗口」「关闭当前窗口」 | Shell COM / Alt+Tab / Alt+F4 |
| 媒体 | 「暂停」「继续播放」「下一首」「上一首」「切歌」 | 系统媒体键(控制网易云/QQ音乐/浏览器视频等) |
| 搜索 | 「搜一下 今天的新闻」「百度 天气预报」 | 打开百度搜索 |
| 时间 | 「几点了」「今天几号」「星期几」 | 本地直接回答,零联网 |
| 天气 | 「今天天气怎么样」「查一下上海的天气」 | wttr.in 免费接口(默认城市在 `config.weather.city`,留空按 IP 定位;失败自动兜底打开天气页面) |
| 速记 | 「记一下,周三下午三点开会」 | 写入长期记忆,之后所有对话都带这条上下文 |
| 提醒 | 「十五分钟后提醒我喝水」「明天下午三点叫我开会」「查看提醒」 | 本地定时提醒:到点弹系统通知+字幕;数据随记忆持久化,重启不丢 |

### 识别架构

```
说话/打字 ──> 本地正则(parseIntent)──命中──> task-runner 执行(秒级,离线)
                  │ 未命中
                  └─ 像指令?(关键词粗判)──是──> GLM 函数调用 ──> 映射为本地意图执行
                                    └─否──> 走对话大脑(闲聊)
```

- 意图解析:`src/renderer/sense/intents.js`(纯正则,零依赖);
- 执行器:`src/main/task-runner.cjs` + `src/main/system-ctl.cjs`
  (全部走 Windows 公开 API:PowerShell keybd_event 虚拟键 / Core Audio COM / WMI,
  **不引入任何第三方依赖,不执行任意 shell 命令**);
- AI 兜底:`src/main/bigmodel-rest.cjs` 的 `resolveIntentLLM`(glm-4-flash,OpenAI 兼容 tools);
  关机/重启等危险操作不在工具清单里,LLM 无法调用。

安全边界:删除只在 用户目录(桌面/下载/文档/图片/视频/音乐)白名单内匹配;
拒绝"删除整个桌面"这类指令;打开操作只允许快捷方式/网址/绝对路径;
"关闭窗口"要求措辞明确(必须带"当前/这个")才执行。

## 唤醒词

助手**默认就是睡眠模式**(`voice.wakeRequired: true`),
悬浮球变暗显示 💤,必须先喊唤醒词才回应——

- **硬门控**:睡眠中你说的话若不含「小硕」,本轮应答被直接掐断;
- **手动唤醒**:睡眠中单击悬浮球;
- `awakeSeconds`(默认 300s)无交流自动回睡;唤醒词默认「小硕」,
  想改就改 `config.json` 的 `voice.wakeWord`(面板 ⚙️ 里也能改)。

## 使用技巧

- **单击悬浮球**:睡眠中=唤醒;平时=展开/收回控制面板;
- **按住拖动**:悬浮球可拖到任意位置,位置自动记住;
- **字幕气泡**:识别中显示 🎤 实时转写,AI 说话时流式显示回复,说完自动收回;
- **隐藏 vs 退出**:面板 ✕ 只是藏进托盘;托盘菜单里才真正退出;
- **push-to-talk**:`config.voice.pushToTalkDefault: true` 后麦克风常闭,
  适合嘈杂环境(面板 🔇 按钮可随时开关)。

## 本地语音管线(耳朵和嘴离线,大脑仍在云端)

设计取舍:**常听的麦克风与本地 TTS 是最贵/最隐私的部分,把它们留在本机;文字模型按 token 计费
且需要强 GPU,交给云端。** 于是音频不出机器,过网的只有转写后的文字。

完整链路:监听 → 用户说话 → 打断/AI 说话 → 归位,协议与实现见 `backend/README.md`(v2)。

| 组件 | 实现 | 位置 |
|---|---|---|
| 采集 | 16k AudioWorklet + Chromium `echoCancellation/noiseSuppression/autoGainControl` | 渲染层 |
| VAD + ASR | Silero VAD 判停 + SenseVoiceSmall int8(带情绪识别),段内 partial 实时上屏 | 本地 Python |
| 大脑 | DeepSeek / 智谱 SSE 流式;记忆、历史、指令链路与其他方式完全同源 | 主进程 |
| TTS | VITS 中文基座 + 可选 RVC 变声换音色(如御姐音;CPU 数秒 / GPU 亚秒级),逐句流式 | 本地 Python |
| 播放 | PcmPlayer 流式播放 + 音量回报驱动光环 | 渲染层 |
| 打断 | 持续人声 ≥220ms 即断;起音前 800ms pre-roll 不丢字(打断那句话直接成为下一轮输入) | 双端 |

```bat
:: 1. 启动后端(首次自动装依赖 + 下模型,约 350MB)
backend\run.bat
:: 2. 应用里:⚙️ → 运行模式「本地语音管线」→ 填文字模型 Key → 重启 → 🎙
```

- 文字模型 Key:⚙️ 面板「本地管线·文字模型」选 `DeepSeek` 并填 Key,或选 `智谱 GLM` 复用上面的 Key;
- **换音色(御姐音)**:装好 `backend\.rvc-venv` 后,`config.json` 开 `localPipeline.tts.rvc.enabled`,
  并把 RVC 模型放进 `backend\models\rvc\<模型名>\`(详见 `backend/README.md`);
- 「说完判定」(`voice.silenceMs`,默认 600ms)是当前最大的固定响应开销:安静房间可调 400 更跟手;
- 不开界面直接验后端:`node scripts/dev/local-protocol-probe.mjs`(TTS→ASR 自回环 + 首包/定稿延迟);
- 本机实测(CPU VITS):TTS 首包 ≈1.1s、ASR 定稿解码 ≈0.5s;语音指令 / 长期记忆 / 屏幕摘要全模式同源。

## 记忆:跨会话记得住(0.10.0 起)

分四层，**越靠上越稳定、越靠下越新鲜**：

| 层 | 内容 | 什么时候写 | 注入策略 |
|---|---|---|---|
| L1 长期事实 facts | 「老大在做 AI 桌面伴侣毕设」这类长期成立的事实 | 用户说「记一下…」，或会话归档时 LLM 顺带抽取 | 关键词命中 ×3 + 使用频次 + 一周半衰，取 top-20 |
| L2 情景记忆 episodes | 「昨天和老大聊了 RVC 部署，卡在 CUDA 版本上」 | **会话结束时**把那段压成 ≤80 字摘要 | 时间 + 关键词召回，默认 5 条 |
| L0 会话窗口 history | 最近 8 条原文 | 每轮对话 | 空闲超 `sessionIdleMinutes` 即断 |

**为什么需要 L2**：`sessionIdleMinutes: 120` 一断，昨天的对话虽留在磁盘，却**不再进 prompt** ——
把 `injectHistoryMax` 从 8 调到 20 只能缓解「聊久了忘前面」，治不了「隔夜失忆」。L2 就是补这一层的。

**防幻觉是红线**：摘要 prompt 写死「只依据对话原文、禁止添加没有的信息、不确定就留空」；
LLM 不可用 / 首包超时 / 解析失败一律降级成规则摘要（只拼用户轮次的关键词），**宁可粗糙，不可编造**。

**错误记忆可删**：悬浮球 → 记忆 → 「过往」分组，每条右侧 ✕ 可单独删除。这是摘要功能的验收红线 ——
一个会编造「你上次说你喜欢吃香菜」的伴侣，比一个什么都不记得的伴侣更让人不适。

相关配置（`config.json` 的 `memory` 段，改完重启生效）：
`injectEpisodes`(true) / `injectEpisodesMax`(5) / `episodeSummaryMaxChars`(80) /
`episodeMinTurns`(2) / `episodeMaxPendingTurns`(30) / `factsMax`(300) / `episodesMax`(500)。

设计与评估依据见 `docs/记忆系统设计与实现方案.md`。

## 已知边界(诚实清单)

1. **语音指令的 AI 兜底**是异步的:正则命中会先掐断正在生成的应答,
   但 LLM 兜底路径下模型可能已经开口,偶尔出现"边回答边执行"。
2. **回声场景**:麦克风由渲染层采集,吃 Chromium 的 AEC3 回声消除;
   扬声器大音量外放 + 远场仍可能残留误触,建议耳机或开 push-to-talk。
3. **本地管线仍需一个文字模型 Key**:离线的是耳朵和嘴,大脑(DeepSeek/智谱)在云端;
   后端初始化完成后由主进程自动拉起，安装版需要设置 `localPipeline.backendDir` 或部署到其约定目录。
4. **RVC 变声需要整句音频**,无法像 VITS 那样边合成边出声;CPU 数秒、GPU 亚秒级,
   故 GPU 是实际可用的前提。
5. **密钥与费用由你的账号承担**:本项目直接对接官方线上 API
   (glm-4-flash / glm-4v-flash 当前均有免费额度)。
6. **会话归档是异步的**:归档 LLM 还在跑时退出应用,那一段摘要会丢失
   (原始对话仍在磁盘,只是不再重新归档)。断网时降级为规则摘要,不会彻底丢。

## 受限环境提示

企业内网/受限终端下:`npm install` 加 `--cache .npm-cache`;
`npm test` 若报 `spawn EPERM`(Node 测试运行器要起子进程),改跑
`node --test --experimental-test-isolation=none "tests/*.test.mjs"`。

## 目录导览

```
src/main/            主进程:窗口/托盘/协议/IPC/WS桥/REST/指令执行器
  main.cjs           chat:start/abort —— 全模式唯一的文字模型入口(记忆+历史在此组装)
  realtime-client.cjs 云端实时语音传输层(StepFun Realtime wss + 鉴权 + 自动重连)
  task-runner.cjs    语音指令本地执行(打开/删除/系统控制/媒体/查询/提醒)
  system-ctl.cjs     Windows 系统控制(常驻 PowerShell + Core Audio 音量,零依赖)
  reminders.cjs      本地定时提醒调度器(随记忆持久化)
  memory-store.cjs   记忆持久层(加密落盘/防抖写盘/facts 去重淘汰/episodes 归档)
  memory-policy.cjs  记忆注入策略(纯函数:历史窗口、facts 打分、关键词抽取)
  memory-episode.cjs 情景记忆策略(纯函数:归档请求/解析降级/时间+关键词召回)
  logger.cjs         轮转文件日志(userData/logs)
src/preload/         contextBridge 安全暴露接口
src/renderer/
  ui/orb.js          悬浮球 UI(状态光环/面板/设置,字幕走独立窗)
  subtitle.js        独立字幕气泡窗(?view=subtitle)
  voice/             audio-io.js(采集/播放/VAD)、local-pipeline.js(本地管线 v2 客户端)、
                     cloud-realtime.js(云端 Realtime 会话,与本地同接口)、sentence-chunker.js(流式分句)
  sense/intents.js   中文口语意图解析(本地正则 + 危险操作拒绝 + 提醒解析)
  sense/screen.js    截屏→视觉模型
tests/               意图解析 + 分句器 + 云端协议纯函数单测(node --test tests/,npm test)
scripts/dev/         协议调试与自检脚本(含 local-protocol-probe.mjs / realtime-probe.mjs)
backend/             可选:本地语音管线(Python)——只做 VAD/ASR + TTS,不含大脑
docs/                重构计划与决策记录
_research/           开发期拉取的官方协议文档(可删)
```

## 二次开发建议 Roadmap

本地语音管线重构(见 `docs/本地语音管线重构计划.md`)已完成:
后端瘦成"耳+嘴"、音频回渲染层、大脑统一在主进程;主进程会自动拉起后端并在退出时回收;
日志里有 `[latency]` 分段耗时;本地上行音频已改二进制帧。

0.13 已做:角色透明区域点击穿透、全屏程序运行时自动隐藏、拔掉外接显示器后窗口回到可见区域、天气主备源失败时直接说明，并拆分主进程和设置页。

剩余:

- [ ] 记忆阶段二:用户画像(L3)+ 显式时间指代解析(「上周三」→ 日期范围)
- [ ] 记忆阶段三(可选):向量语义召回 —— 这次不做
- [ ] 系统声音回采(WASAPI loopback),"刚才那首歌叫什么" —— 这次不做
- [ ] 主动关怀(整点报时/久坐提醒,powerMonitor)
- [ ] 更多指令:便签、剪贴板朗读
- [ ] 给别人安装时再做:不依赖 Python 的语音、首次启动引导、代码签名、自动更新、模型下载校验

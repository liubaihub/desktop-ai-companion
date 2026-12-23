# AI 桌面伴侣（3D 版）

柳白自制的 Windows 桌面 AI 伴侣：常驻桌面的迷你悬浮球 + 3D VRM 角色，支持语音唤醒、实时语音对话、随时打断，并能用语音控制电脑（打开软件、音量亮度、截屏锁屏、切歌、搜索、天气、提醒、长期记忆）。

当前版本 **0.11.1**。3D 角色支持表情、眨眼、呼吸、鼠标注视、摸头、挥手和语音音量嘴型；保留 Live2D 和悬浮球，角色加载失败自动回落悬浮球，语音与控制功能不受影响。

![3D 角色六种表情验收图](app/docs/validation-3d/expressions-overview.png)

> 演示视频待补：录制后放在这里，展示唤醒 → 对话 → 打断 → 语音控制电脑的完整链路。

## 为什么做这个

市面上的语音助手要么绑在手机生态里，要么是纯云端黑盒。这个项目想验证一件事：**桌面端能不能有一条自己可控的语音链路**——耳朵和嘴可以跑在本地离线模型上，大脑可换，指令执行在本地完成，密钥只留在自己机器上；同时角色不是贴图，而是能表情、注视、互动的 3D 形象。

## 架构

```mermaid
flowchart TB
    subgraph Renderer["渲染层（Electron Renderer）"]
        ORB["悬浮球 / 3D VRM 角色<br/>Three.js + @pixiv/three-vrm"]
        AUDIO["音频 I/O<br/>AudioWorklet 16k 采集 / 24k 播放 / 能量 VAD"]
        SESSION["会话编排<br/>唤醒门控 · 打断 barge-in · 意图解析"]
    end
    subgraph Main["主进程（Node.js）"]
        TASK["task-runner 指令执行器<br/>打开应用 / 音量 / 媒体 / 提醒 / 天气"]
        MEM["长期记忆<br/>JSON facts + history + reminders"]
        SECRET["密钥加密落盘<br/>只留在主进程"]
    end
    subgraph Voice["语音链路（三选一）"]
        CLOUD["cloud：阶跃 Realtime<br/>语音到语音"]
        LOCAL["local：Python 后端<br/>SenseVoice ASR + VITS/RVC TTS"]
        DEMO["demo：本机脚本<br/>无密钥开箱即用"]
    end
    ORB --- SESSION
    AUDIO --- SESSION
    SESSION <--> Main
    SESSION <--> Voice
    TASK --- MEM
```

## 关键决策

- **三模式共用一套业务**：cloud / local / demo 只换“听、说”的实现，唤醒门控、指令执行、长期记忆共用。好处是没密钥也能 demo、断网能降级、换模型不用重写业务；代价是会话编排层要抽象三种时序。
- **睡眠期零流量**：能量 VAD 在本地检出人声后才把音频送云端转写，唤醒词判定在本地完成。云端模式下待机不计费、不上传环境音。
- **本地优先的意图解析**：常用指令走本地正则秒响应，解析不了再交给 LLM 函数调用兜底。避免每句“调大音量”都等一次模型往返。
- **角色失败回落**：VRM 加载失败自动切回悬浮球，语音、记忆、电脑控制沿用原业务。3D 是增强层，不是单点故障。
- **密钥不出主进程**：API Key 加密落盘，渲染层拿不到明文；配置文件放在 `%APPDATA%`，不进仓库。

## 运行模式

| 模式 | 听 | 大脑 | 说 | 凭据 |
|---|---|---|---|---|
| `cloud` | 云端实时转写 | 阶跃星辰 Realtime 语音到语音 | 云端音色流式 | 一个阶跃 API Key |
| `local` | SenseVoice 本地 ASR（离线） | DeepSeek / 智谱文字模型 | VITS + 可选 RVC 变声（离线） | 本地 Python 后端 + 一个文字模型 Key |
| `demo` | — | 本机脚本 | 字幕显示 | 无，开箱即用 |

## 快速开始（Windows 10/11，Node.js 24）

```powershell
cd app
npm install
npm run dev     # 开发模式
npm run build   # 生产构建
npm start       # 生产模式启动
npm test        # Node 测试（364 个用例）
```

本地语音后端：`app\backend\run.bat`，首次运行自动建 venv、装依赖并下载模型（SenseVoice + Silero VAD + VITS，约 350MB）。细节见 `app/README.md` 与 `app/backend/README.md`。

配置文件在 `%APPDATA%\ai-desktop-companion\config.json`，不要在项目根目录放 `config.json`，密钥会随仓库泄露。示例见 `app/config.example.json`（密钥字段均为空）。

## 仓库结构

| 目录 | 内容 |
|---|---|
| `app/` | 程序源码：Electron 主进程 + 渲染层（Three.js / @pixiv/three-vrm）、Python 本地语音后端、测试与文档 |
| `skin-pack/` | 皮肤制作工作区：角色规格、制作脚本、模板与验收工具（角色 whale-maid-blue v1–v4 记录） |

## 本仓库未包含的大文件

原项目包约 8.3GB（解压约 16GB），以下内容不进 Git，保留在本地/云盘原包中，按需还原：

- Python 虚拟环境与离线 wheels（按 `app/backend/run.bat` 和 RVC 安装脚本重建）
- 语音模型 `app/backend/models/`（首次运行自动下载或按后端 README 放置）
- `node_modules/`、`dist/`、`release/` 打包产物（`npm install` / `npm run pack` 重建）
- 内置示例角色 `character.vrm`（约 10.8MB，来源与许可见 `app/docs/3D角色来源与许可.md`；缺失时角色回落悬浮球，或在设置里导入自己的 VRM）
- 皮肤包 Blender 源文件与工具链

## 局限与下一步

- 目前只支持 Windows；macOS/Linux 的系统控制指令未适配。
- local 模式的文字大脑仍走云端模型，完全离线对话未做。
- 语音延迟与资源占用还没有系统化基准数据，下一步补实测并写回这里。
- 演示视频与安装包发布页待补。

## 许可

待定（公开前确认）。第三方组件与角色来源见 `app/docs/3D角色来源与许可.md` 与 `app/docs/upstream/`。

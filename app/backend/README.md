# 本地语音管线(v2:耳 + 嘴)

Python 后端在本项目里**只负责音频算力**:VAD 切段、SenseVoice 语音识别、TTS 合成。
大脑(文字模型、长期记忆、意图与指令执行、唤醒门控)全部在 Electron 侧,
麦克风与扬声器也归渲染层管理。

```
渲染层 MicCapture(AEC/NS/AGC,16k)  --binary ws-->  Ears  : Silero VAD + SenseVoiceSmall
渲染层 PcmPlayer(24k/16k,可打断)   <--tts.audio--  Mouth : VITS + 可选 RVC 变声(单 worker 队列)
主进程 chat:start(记忆+历史+SSE)    --tts.say---->  (逐句)
```

## 快速开始

```bat
backend\run.bat
```

首次运行自动:创建 venv → 装依赖(websockets/numpy/sherpa-onnx)→ 下载模型
(SenseVoice int8 ≈230MB + Silero VAD ≈2MB + VITS 中文 ≈110MB,经镜像)
→ 启动 `ws://127.0.0.1:8797`,控制台出现 `LOCAL_PIPELINE_READY protocol=2` 即就绪。

然后在桌面伴侣:⚙️ → 运行模式选「本地语音管线」→ 填「本地管线·文字模型 Key」(DeepSeek,
或选 `智谱 GLM` 复用上面的智谱 Key)→ 重启应用 → 点「🎙」。

自检(不开应用也能验):

```powershell
node scripts/dev/local-protocol-probe.mjs --text "今天天气不错,我们出去走走看夕阳。" --expect 夕阳
# TTS 合成一句中文 -> 重采样回灌 ASR -> 断言识别结果,并打印 tts 首包 / asr 定稿延迟

node scripts/dev/local-protocol-probe.mjs --pre-ready
# 冷启动下在服务端还在加载模型时发 tts.say,断言拿到 tts.end{cancelled:true} 兜底
```

## 消息协议 v2

上行(前端 → 服务端):

| 消息 | 说明 |
|---|---|
| `start` | 懒加载模型(缺失即下载),完成回 `ready` |
| `audio`(JSON base64 或**二进制帧**) | 16k s16le mono PCM,通常 64–128ms 一帧 |
| `playback` `{playing}` | 前端真实播放状态,是打断/回声判定的唯一真相源 |
| `tts.say` `{id,text}` | 一句文本入合成队列(服务端再按句细切) |
| `tts.cancel` | 清空队列并中断当前合成(打断) |
| `reset_vad` | 丢弃当前未完成段 |
| `config` | **仅引擎参数**:`silence_ms/bargein_ms/preroll_ms/partial_ms/vad_threshold/tts.*` |
| `status` / `ping` | 引擎状态 / 心跳 |

下行(服务端 → 前端):

| 消息 | 说明 |
|---|---|
| `hello` `{protocol,engines,config}` | 协议版本不符前端会直接报错,避免新旧混跑静默失效 |
| `ready` `{engines}` | 模型加载完成(含实际 `tts` 引擎与 `tts_sr`) |
| `speech` `{speaking}` | 仅在 VAD 状态翻转时发 |
| `asr.partial` `{text}` | 段内每 ~0.8s 一次廉价解码,只用于字幕实时上屏 |
| `asr.final` `{id,text,emotion,ms}` | 判停定稿(0.6s 静音由 VAD 原生保证) |
| `bargein` | 播放期间持续人声 ≥ `bargein_ms`(默认 220ms) |
| `tts.begin` `{id,sr,channels}` / `tts.audio` `{id,seq,b64}` / `tts.end` `{id,seq,ms,cancelled}` | 逐句流式音频 |
| `info` / `progress` / `error` | 模型下载进度与异常 |

模型未就绪时的两条兜底:`tts.say` 立即回 `tts.end{seq:0,cancelled:true}`(否则前端这一轮
会永远停在"说话中")并顺手踢一次加载;`audio` 帧在 `ears.ready` 之前直接丢弃。

### 可选鉴权

服务默认只听 `127.0.0.1` 且**不校验调用方**(本机单用户场景)。同一台机器有多个
登录会话(远程桌面/多用户)时,给后端设环境变量即可开启口令校验:

```bat
set LOCAL_PIPELINE_TOKEN=<一串随机值>
```

开启后前端必须带 `?token=<同值>` 连接,否则握手直接以 `1008 unauthorized` 关闭。
前端侧填 `config.json → localPipeline.wsToken`(留空 = 后端未开启鉴权)。

## v2 与原 v1 的差异(v1 代码已移除,仅作历史对照)

| 项目 | v1 | v2 |
|---|---|---|
| 麦克风/扬声器 | sounddevice 独占,绕开浏览器 AEC | 全在渲染层,`echoCancellation` 生效 |
| 文字模型 | 后端 `llm.py` 直连,Key 经 WS 下发 | 主进程 `chat:start`,Key 从不过网 |
| 对话历史/记忆 | 后端自持一份 + 前端一份 | 只有主进程一份 |
| 打断时用户那句话 | 整段丢弃,必须重说 | pre-roll + 段内持续累积 → 不丢 |
| 回声规避 | 「AI 说话期间丢弃 ASR 文本」 | 按段落起音时机判定(播放停止后仍需 ≥250ms 实声) |
| LLM/TTS 并发 | 同线程串行,合成慢会堵生成 | 生成/合成/播放三段流水线 |
| 悬浮球音量律动 | `mouth` 事件后端早已不发 → 死协议 | 播放回报 `voice:level` |
| 语音指令(打开微信等) | 从不触发 | 与文字对话同一条 `voice:user-final` 链路 |

实测修掉的坑:
- `max_num_sentences=1` + callback 时,多句文本**只合成第一句就停**(17 字句仅得 1.95s / 完整 4.43s),
  表现为助手永远只念半句 → 改 0,流式粒度由 Mouth 按句切分保证;
- `asr.final` 与 partial 抢同一把非阻塞锁时被静默丢弃 → final 改为必须等到锁;
- 一个连接之外多连接会互吞广播消息(v1 全局队列 + 多 sender 争抢)→ 每连接独立队列。

## 配置

`backend/config.json`(复制 `config.example.json`)。前端连上后会用应用侧的
`config.json → voice.* / localPipeline.tts.*` **仅覆盖引擎参数**;
提示词、API Key、唤醒词一律不再下发给 Python。

- `tts.engine`: `auto` = RVC 环境就绪且 `tts.rvc.enabled` 时走 VITS+RVC 变声,否则 VITS 兜底
- `tts.rvc.*`: RVC 音色转换(御姐音等),见下文「RVC 音色转换」
- `tts.ref_audio`: CosyVoice2 零样本克隆参考音频(5-10s wav,同名 `.txt` 放参考文本)
- `tts.output_sr`: `0` = 按模型原生采样率输出(v2 默认,省一次重采样;`16000` 可强制兼容旧播放器)
- `silence_ms`: 判停防抖。安静房间可试 400,嘈杂环境 700(在应用 ⚙️「说完判定」里改)
- `preroll_ms` / `partial_ms` / `bargein_ms`: 起音缓冲 / 字幕中间解码间隔 / 打断防抖

## RVC 音色转换(御姐音等)

VITS 只是**基座音色**。想要御姐音等目标音色,走 RVC 的**声音→声音**转换:

```
文本 --(VITS 基座)--> 原声 wav --(RVC 变声)--> 目标音色 wav
```

- 环境:`backend\.rvc-venv`(py3.11 + CUDA torch + fairseq),用
  `scripts\dev\setup-rvc.ps1` 一次性搭建(它依次建 venv、拉模型/依赖,最后调用
  `scripts\dev\rvc_install.ps1` 做离线安装;加 `-Cuda` 装 cu121 轮子,CPU torch 与
  cu121 轮子会自动去重);`rvc_install.ps1` 只是其中的安装步骤,单独跑不会建 venv;
- 模型:`backend\models\rvc\<模型名>\<模型名>.pth`,同目录放 `*.index`(可选,提升相似度);
- 开关:悬浮球 ⚙️ 设置里的「御姐音 · RVC 变声」复选框(等价于写
  `config.json` → `localPipeline.tts.rvc.enabled: true`,`model` 填目录名如 `haoshengyin`);
- 自检:先 `backend\.venv\Scripts\python.exe scripts\dev\rvc_gen_input.py` 生成测试音频,
  再 `backend\.rvc-venv\Scripts\python.exe scripts\dev\rvc_convert.py` 得到 `test_output.wav`。

两个已踩的坑(代码已处理):faiss 的 C++ 层用**窄字符 `fopen`**,工作区路径含中文时读
`.index` 会报 "Illegal byte sequence" —— 故先把模型目录镜像到纯 ASCII 缓存目录
(`ascii_models_dir`);`resample_sr` 必须为 `0`,否则 rvc-python 会把音频重采样却仍按
模型原生采样率写文件头,成品慢 1.2 倍。

代价:RVC 需要**整句**音频,无法像 VITS 那样边合成边出声。每句延迟 = 基座合成 +
变声推理(CPU 数秒 / GPU 亚秒级),故 GPU 是实际可用的前提。

## CosyVoice2(可选,零样本克隆)

RTX 4050(6GB)可跑 fp16。一次性手工安装:

```bat
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu121
git clone --recursive https://github.com/FunAudioLLM/CosyVoice.git backend\cosyvoice
pip install -r backend\cosyvoice\requirements.txt
pip install modelscope
modelscope download --model iic/CosyVoice2-0.5B --local_dir backend\models\CosyVoice2-0.5B
```

未安装时自动使用 VITS 中文兜底(CPU 实时,无克隆)。
CosyVoice2 每个短句有 200–400ms 固定开销,所以前端切句对它会放宽到 16–40 字
(`src/renderer/voice/sentence-chunker.js` 的 `chunkOptsFor`)。

## 旧版 v1

`app/server.py`、`app/pipeline.py`、`app/audio_io.py`、`app/llm.py` 已删除;
如需历史排障,请查看 git 提交中 `refactor/local-io` 之前的版本。

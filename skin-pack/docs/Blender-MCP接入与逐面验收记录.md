# Blender MCP 接入与逐面能力验收

日期：2026-10-09。用户指定并授权采用 [ahujasid/mcp-for-blender](https://github.com/ahujasid/mcp-for-blender)。本轮实际执行接入和腕部小区域验证，没有进行鼠标、键盘或 CDP 操作。

## 已安装的真实环境

- 仓库保存在 `tools/mcp-for-blender-upstream`，固定提交 `7a0373ec9199183cb460068c4f96aed9c579fb4f`，项目版本 2.1.9，MIT 许可证随仓库保留；下载源码未修改。
- 独立 Python 3.10 环境：`tools/blender-mcp-venv`。实际安装 MCP SDK 1.30.0、httpx 0.28.1；全部实际依赖记录在 `tools/blender-mcp-requirements.lock.txt`，`pip check` 通过。没有运行仓库的一键安装脚本。
- Codex 全局 MCP 注册项为 `blender-studio`，命令指向上述环境和 `scripts/mcp/server.py`。注册结果已用 `codex mcp get blender-studio --json` 回读。
- 本地入口仅暴露 `get_addon_status`、`disable_telemetry`、`get_scene_info`、`execute_blender_code`、`look`。遥测关闭，代码校验开启，模型生成和素材服务工具未暴露。启动引导在当前 Blender 会话里取消更新检查；不改写上游源码或用户 Blender 偏好。
- Blender 4.5.14 LTS 插件监听 `127.0.0.1:9876`。真实 GUI 进程负责主线程计时器，但操作通过 API 完成。普通 `--background` 不能运行这个实时插件；独立文件回读和 OptiX 对照使用后台短批次。

Codex 的 MCP 配置依据 [OpenAI Docs](https://developers.openai.com/codex/mcp)。本轮新注册工具没有进入正在执行的聊天工具清单，因此通过真实 MCP SDK 的 STDIO 客户端完成调用。重启 Codex / 刷新 MCP 服务后可在后续聊天直接调用已注册项；注册项本身不会常驻启动 Blender。

## 连接与观察证据

- 空场景：`characters/whale-maid-blue/v4/reports/mcp/mcp-empty-r03`。完成 MCP 初始化、工具枚举、场景查询、代码执行、四方向图片和重连；受控进程正常退出。
- 真实高模：`reports/mcp/mcp-model-r04`。回读 914,008 顶点、1,499,718 面，以及 StudioFaceID / StudioSourceFaceID / StudioPart / StudioBarrier 属性。四图依次为正、左、右、背，已实际查看角色、服装、长发和尾巴；重连查询成功。
- 高模图片采用 Workbench 的贴图显示，避免材质预览编译持续升温。它是观察证据，不能替代最终原材质渲染验收。

## 腕部实际逐面验证

处理核心为 `scripts/blender/face-core.py`，由已审查的 `mcp-bootstrap.py` 在会话启动时注册。模型发来的代码只调用结构化操作；核心不接受任意代码字符串或任意文件路径。

通过截图的视图矩阵、投影矩阵、对象矩阵、几何修订和面身份签名，把图片中心射线映射到实际源面。命中 `StudioFaceID = StudioSourceFaceID = 1089167`，世界坐标约 `(0.209, -0.099974, 0.766)`；局部图已查看，位于手部表面。存在修改器、隐藏面、背向表面、过期截图或几何修订不匹配时拒绝修改。

`mcp-patch-r04` 通过：选择一个可见面 → 标注三条屏障边 → 扩选新增零面 → 标记 hand-left → 保存前后新工程。几何、UV 和三张内嵌贴图保持原值；重复检查点请求在同一 Blender 会话内返回已有结果，未重复保存。

`mcp-patch-r06` 补齐：取消屏障后新增三个可见邻面；扩选对候选面逐一做视图范围、遮挡和背向检查；重新选择原面及恢复屏障；保存后重新打开原检查点，确认几何、UV、标签和屏障恢复原值；正常退出。此后又添加了必需的修订参数和过期请求拒绝检查；`mcp-patch-r08` 的两项拒绝及编辑操作通过，但把整套测试放在 3% CPU 的同一批次超过时间限制，任务总体失败。最终把请求检查拆成独立短批次，见 `reports/mcp/mcp-requests-r01/mcp-results.json`。生产中每批只执行少量操作并保存检查点。

## 真实切分、来源和未修改区域检查

`mcp-cut-r03` 在保留的腕部检查点上实际切分一个三角面，并处理共享边上的三个邻面：顶点增加 3，面增加 6，成为 914,011 顶点、1,499,724 三角面。结果保存在 `source/mcp-cut-r03-cut.blend`。

- 子面 ID 唯一；保留原始来源 ID，增加直接父面 ID，保存每个父面的坐标、UV 和子面继承表。
- 顶点在父三角面内，父面面积守恒。最大 UV 插值误差 `3.512e-8`，最大表面残差 `1.418e-8`。
- `reports/mcp/reread-cut-r03.json` 和 `reread-patch-r04.json` 是新 Blender 进程的独立文件回读，不能由内存结果替代。
- 全部 1,499,714 个未切分面的稳定 ID、三角连接、UV、部件标签和来源 ID 相同；所有原始顶点坐标相同，三张贴图字节相同。
- 首次严格法线检查发现三个相邻面解码差异，保留失败记录 `cut-r03-exterior.json`。进一步核对 `cut-r03-exterior-normal-scope.json`：原始 INT16_2D 法线数据完全相同；解码差异只在切分顶点的相邻面，最大 `1.953e-5`，其他面差异为零。当前接受标准是原始编码精确保留，影响范围限定在切分顶点邻域，解码分量差异不超过 `3e-5`。没有删掉法线或切换成另一套材质来掩盖差异。

## 原材质视觉检查

使用实际 RTX 4050 OptiX 进程、192 采样、不降噪、Standard、曝光 -1、960×1200。每项报告包含匹配的 NVIDIA Blender 进程记录。

已实际查看下面三组切分前后图片，没有看到新增裂缝、贴图跳变或轮廓变化：

- 正面：`reports/baseline/hand-minus-y-b0-base-r01.png` / `hand-minus-y-mcp-cut-r03.png`。
- 侧面：`hand-plus-x-mcp-base-r04.png` / `hand-plus-x-mcp-cut-r04.png`。这里 r04 是渲染批次，切分源文件仍为 `mcp-cut-r03-cut.blend`。
- 斜侧面：`hand-oblique-mcp-base-r04.png` / `hand-oblique-mcp-cut-r04.png`。

原手指已有黑斑、杂色和不清楚的指缝；这些缺陷仍在。这个实验只验证局部切分和来源保持，不能说明手部已经适合变形。

## 资源保护、失败与修复

全部 Blender 任务通过 `run_guarded.py`，保留六 GiB 任务内存、单实例、亲和性和最长 120 秒限制。CPU ≥85°C、GPU ≥80°C 或温度过期立即停止。当前实时会话默认 CPU 硬限额进一步降至 3%、一线程；独立回读/对照曾使用 5%。原有默认 20% 上限保留，新增参数只允许 1～20%。

保留的失败包括：Windows tasklist 查询异常、文件加载后上下文失效、材质预览触发温度门槛、保存提示的解析问题、新增 BMesh 属性使旧面引用失效、恢复文件使非持久退出计时器失效，以及温度监视器到期。修复分别使用原生 Toolhelp 进程枚举、延后主线程初始化、Workbench 观察、更完整的结果解析、创建属性后再获取面、持久退出计时器和重新验证传感器。没有绕过资源保护重试。

MCP 的代码校验只覆盖 MCP 执行入口；本机插件套接字没有身份认证，因此只绑定本机回环地址。受控退出后监听随 Blender 结束。重试去重目前覆盖同一 Blender 会话，包括 MCP 进程重连；跨 Blender 会话必须使用新的 operationId 和当前修订，旧修订会拒绝。

原始高模 SHA-256 仍为 `3bd97ad1f45c8f8aec043cfc90fac602486f3066efb65134947ac09134d74391`；v2 GLB 仍为 `5ed21dad23b72c02bcec12850a4bc6b10abfe7df50017b05ecfbe2528e403405`。没有覆写 v2/v3 或原高模，没有标记 rig-ready / export-verified。

## 使用与后续衔接

先保证管理员温度读取器正在提供有效读数，再运行短会话：

```powershell
./scripts/mcp/start-session.ps1 -Name mcp-live-001
```

新会话名称不得与已有证据相同。该命令加载 C003 并启动本机监听，105 秒左右主动退出，外层保护器上限 120 秒。后台脚本或 MCP 客户端要在会话内完成操作，保存到新的检查点。真实 GUI 不需要鼠标键盘操控。

通过 `execute_blender_code` 调用 `bpy.ops.studio.face_command(payload=<JSON>)`，随后读取 `bpy.context.scene['StudioMCPResult']`。先 inspect 取得 geometrySha256；修改请求显式携带 revision 和唯一 operationId。支持 inspect、capture、pick、barrier、grow、assign、cut、checkpoint。切分限 1～10 个选中面，扩选/标签限 100 面；每次切分的父面来源表保存在操作日志。

本轮完成工具接入和腕部基础能力验证。全身部件边界修整、肩肘腕/指部重拓扑、运行网格、绑定与变形验收仍属于后续生产步骤。未知区域仍保持未确认标签。腕部试验检查点不能当作完成的全身模型；真正的生产底稿仍从保留的 C003 / 高模衔接。

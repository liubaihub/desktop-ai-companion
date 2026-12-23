# v3 制作质量失败记录

日期：2026-10-07。结论：**未通过，用户要求停止原路线并先提供新方案**。

- `reports/motion/wave-02.png`、`wave-oblique.png`、`thinking-02.png`：手掌、袖口发生严重条带拉伸，权重错位。
- `reports/optimization/`：尝试从约 150 万面降至约 10 万面；曾出现接缝/碎片。修复重复顶点后，仍不能据面数和文件存在判定外观合格。
- `reports/face-controls/`：眼口为局部试制，补片边缘与脸部整合尚不合格，不能认定完整表情验收通过。
- 用户报告 CPU 100%、CPU 温度持续 90℃以上。原脚本未设置 CPU 硬限制，GPU 配置仅在首进程设置，后续未验证，且曾并行运行 Blender。缺少当时监控，不推断具体峰值来源。
- 所有制作文件保留作失败证据，不创建通过验收的 artifacts 包。v2 原 GLB 保留。
- 已检查本轮 Blender 进程均退出；停止后只执行轻量读取、联网研究与文档保存。

源文件含义：`character.blend` / `character-high.blend` 为基线与高模保留；`character-work.blend`、`character-face.blend`、`character-rig.blend` 为未通过验收的试制。它们不是成品。

后续见 [修订方案](../../../../docs/鲸鱼娘可动皮肤修订方案-待确认.md)。新模型操作等待用户确认。

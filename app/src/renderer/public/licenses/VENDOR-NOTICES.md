# 随包运行库来源与许可通知

核对日期：2026-10-12。本目录通过 Vite public 资源复制进入 `dist/licenses`，随桌面程序一起打包。

项目自己的代码许可声明不能替代第三方运行库或角色模型的许可。Three.js、three-vrm、AIRI 的 MIT 原文分别保存在本目录现有文件；VRM 样例的授权设置保存在 `../pets/vrm-sample/metadata.json`，来源及模型许可链接见该目录 README。

| 随包 Live2D 文件 | 当前文件标识及来源 | 许可原文或原始通知 |
| --- | --- | --- |
| `../vendor/live2d/pixi.min.js` | 文件头：pixi.js 7.4.2；[上游 v7.4.2](https://github.com/pixijs/pixijs/tree/v7.4.2) | [PIXI-LICENSE.txt](PIXI-LICENSE.txt)，MIT，保留原始版权与完整许可原文 |
| `../vendor/live2d/pixi-live2d-cubism4.min.js` | 导出版本：0.4.0；[上游 v0.4.0](https://github.com/guansss/pixi-live2d-display/tree/v0.4.0) | [pixi-live2d-display-LICENSE.txt](pixi-live2d-display-LICENSE.txt)，该项目自有代码为 MIT；内含的 Cubism Framework 另有许可 |
| 上述 cubism4 bundle 中的 Cubism Framework | 上游 pixi-live2d-display v0.4.0 的 `cubism` 子模块提交：`1f9cdfd140e87ba0ae68a356bb5ec339a0e65f99` | [Cubism-Framework-LICENSE.md](Cubism-Framework-LICENSE.md)，该提交的原始许可通知，指向 Live2D Open Software License 与发布条款 |
| `../vendor/live2d/live2dcubismcore.min.js` | 文件原始许可头：(C) 2019 Live2D Inc.；文件未提供 SDK 发布版本或原始下载记录 | [Live2D-Core-NOTICE.txt](Live2D-Core-NOTICE.txt)，从现有文件逐字提取的原始通知；适用 Live2D Proprietary Software License |

## 固定版本许可来源

以下三个文件按上游原始字节保存，未改写条款：

- PIXI：[v7.4.2 LICENSE](https://raw.githubusercontent.com/pixijs/pixijs/v7.4.2/LICENSE)。
- pixi-live2d-display：[v0.4.0 LICENSE](https://raw.githubusercontent.com/guansss/pixi-live2d-display/v0.4.0/LICENSE)。
- Cubism Framework：[子模块固定提交 LICENSE.md](https://raw.githubusercontent.com/guansss/CubismWebFramework/1f9cdfd140e87ba0ae68a356bb5ec339a0e65f99/LICENSE.md)。子模块提交通过 [v0.4.0 上游内容元数据](https://api.github.com/repos/guansss/pixi-live2d-display/contents/cubism?ref=v0.4.0) 核对。

这是当前 vendor 文件的版本标识与对应上游许可记录；没有据此宣称已复现运行库的完整上游构建过程。

## Live2D 条款范围

Cubism Framework 的 [Live2D Open Software License Agreement](https://www.live2d.com/eula/live2d-open-software-license-agreement_en.html) 与 Cubism Core 的 [Live2D Proprietary Software License Agreement](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html) 分别适用。Core 不属于 MIT 许可；Framework 内的代码也不能用 pixi-live2d-display 的 MIT 声明重新授权。

本包保留 Core 原始文件头以及上游协议链接。固定提交的 Framework LICENSE.md 本身是许可通知与条款链接；本目录没有将网站当前协议全文冒充原始 SDK 下载时的协议版本。Core 原始 SDK 版本与取得时的协议修订记录尚不可从现有文件确认。

对外发布、再分发或商用，应按上游协议核对适用的发布条件、豁免及授权手续。这里只记录已保存的条款与来源，没有核实使用者的主体资格、已有合同或发布授权，不对这些事项作法律判定。

## 当前 vendor 文件 SHA-256

```text
25ae938cb4fe282ce189b357bcc97e603d1e1f7ec78bf04150d401c23cdc792f  live2dcubismcore.min.js
9ddba9cd78bc8610a1d445ec939393888be83925c78e40d66d9a17e98450228d  pixi.min.js
af1267e6d52759b245766c578d905bfa025b532d5c3cc727c370957c4409e21b  pixi-live2d-cubism4.min.js
```

本轮补齐通知时没有替换或修改以上运行库。

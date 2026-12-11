# ROCXPSMSK · Photoshop 一键人脸打码

给素材打码用的 Photoshop UXP 插件。起因很简单：部分甲方要求交付的图片里人物面部必须打码，手动一张张画蒙版、做模糊太慢，于是做了这个面板——打开图，点一下，人脸自动检测并处理。

- 宿主：Photoshop（UXP 面板）
- 平台：macOS（x64 / arm64）
- 技术栈：Bolt UXP + Vite + TypeScript + React，人脸检测与像素处理走 hybrid C++（OpenCV + YuNet ONNX）

> 说明：本项目的代码全部由 AI 实现，开发过程的完整对话记录存放在仓库的「对话记录」文件夹中。

## 功能

**一键检测 + 处理**

点击「一键马赛克」后，插件会自动把当前文档的可见图层合成一张临时底图，用人脸检测模型找出画面中的所有人脸，再按选定的效果统一处理。没有临时底图时会自动合成，不用手动准备。

**三种效果**

| 效果 | 说明 | 可调参数 |
| --- | --- | --- |
| 高斯模糊 | 局部高斯模糊，过渡自然，适合人像素材 | 模糊半径 1–100 px |
| 像素马赛克 | 按方块做像素化，风格更明确 | 块大小 4–64 px |
| 实心色块 | 用纯色矩形直接盖住人脸 | 颜色（#RRGGBB / #RGB，含 5 个预设色） |

**椭圆羽化蒙版控制范围**

效果本身作用在整层像素上，最终可见范围由一张带羽化的椭圆蒙版决定：每张脸对应一个椭圆，边缘自然过渡，不会出现生硬的方框。多个目标之间互不干扰，也不会出现跨人脸的模糊残留。

**漏检可以手工补**

结果层就是一张普通图层 + 图层蒙版，蒙版是标准灰度蒙版。检测漏掉的脸（侧脸、遮挡、小尺寸）直接用画笔在白蒙版上涂一下就能补上；想收窄范围也可以用黑笔擦掉。

**其他细节**

- 「区域扩展」可整体外扩或内收蒙版范围（-100 ~ +100 px），留出更多余量
- 面板参数会本地保存，重开面板或重启 Photoshop 后保留上次设置
- 处理在一次历史记录内完成，`Cmd+Z` 一步撤销
- 「诊断」区提供合成底图、检测人脸、推理自检三个工具，以及把检测框描回画布的调试开关

## 安装

需要 Photoshop 24.5.0 及以上版本。

从 [Releases](https://github.com/vark-debug/rocxpsmsk/releases) 下载 `.ccx` 文件，然后：

1. 双击 `.ccx` 文件，按 Adobe Creative Cloud 的提示完成安装（文件关联正常时会自动调起安装器）
2. 或者用 UPIA 命令行安装：

```bash
cd "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS"
./UnifiedPluginInstallerAgent --install /path/to/com.rocxpsmsk.uxp_PS.ccx
```

安装后在 Photoshop 菜单 `增效工具（Plugins）` 里打开「ROCXPSMSK」面板。

**备选安装方式（手动拷贝）**

如果 UPIA 或 Adobe Creative Cloud 都无法使用，还可以手动安装：把 `.ccx` 文件的后缀改为 `.zip`，解压后将得到的内容拷贝到 `/Applications/Adobe Photoshop 2026/Plug-ins` 目录下，重启 Photoshop 即可使用。

> 注意：首次启动插件时，macOS 的 Gatekeeper 会拦截未经公证的二进制文件，需要到「系统设置 → 隐私与安全性」中点击「仍要打开」允许其运行。

> 注意：本包内的 hybrid 二进制使用 ad-hoc 签名，只在本机构建、本机安装时可用。换到其他机器如果加载失败，需要自行重新编译并按自己的开发者证书签名，详见下方「已知限制」。

## 使用

1. 在 Photoshop 打开需要处理的图片
2. 打开「ROCXPSMSK」面板，选择效果并调整参数
3. 点击「一键马赛克」，等待状态行提示处理完成
4. 检查结果，漏检的人脸用画笔在结果层的蒙版上补白
5. 确认无误后另存/导出

如果只想先看看检测效果，展开「诊断」，勾选「调试：红框描回画布」后点「检测人脸」，会生成一个只画红框的调试层，不会改动画面内容。

## 从源码构建

环境要求：Node.js 18+、Xcode 与命令行工具、Adobe UXP Developer Tool。

```bash
npm install
npm run build      # 构建到 dist，用 UDT 加载 dist/manifest.json 调试
npm run ccx        # 打包出 ccx/ 下的 .ccx 安装包
```

开发时用 `npm run dev` 启动热重载，在 UDT 里点 Load 加载插件。

hybrid C++ 部分：

```bash
npm run mac-build  # 编译 arm64 + x64 两个目标
```

编译需要 OpenCV 静态库（`src/hybrid/third_party/opencv/{arm64,x64}/{include,lib}`）与已编译的 `.uxpaddon`。这两类内容体积过大（OpenCV 静态库约 73MB、二进制约 23MB），没有放进仓库，因此仅克隆仓库无法直接完成 CCX 打包——日常使用直接装 Release 里的 ccx 即可。

YuNet 模型 `public/models/face_detection_yunet_2023mar.onnx` 随仓库提供。

## 已知限制

- **仅 macOS**：hybrid 二进制只编译了 macOS 的 x64 与 arm64，Windows 未适配，Windows 下无法使用。
- **ad-hoc 签名只在本机有效**：当前构建产物使用本机 ad-hoc 签名，没有经过 Apple 公证。换机器安装可能加载失败，需要自己重编并用开发者证书签名 + 公证。
- **人脸检测有漏检可能**：模型对侧脸、大面积遮挡、极小尺寸的人脸容易漏检，检测置信度默认下限 0.6、过小的框会被过滤。漏检时请手工补蒙版。
- **处理前会合成底图**：为了不破坏原有图层结构，插件会临时复制可见图层合并成一张底图，成功处理后该临时层自动清理；处理失败时会保留，便于重试。
- **依赖图层结构**：文档需要有可见图层；纯空的文档无法处理。

## 许可

代码基于 Bolt UXP 模板（MIT）搭建。人脸检测模型为 OpenCV Zoo 的 YuNet（MIT）。

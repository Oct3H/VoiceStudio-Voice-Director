# Voice Director · 配音导演

为 VoiceStudio 的语音克隆工作台添加逐句演绎指导。拖选一句台词，右键设置读法，再点主生成按钮。导演会把指导单独发给模型，保留原始台词。界面跟随当前 VoiceStudio 窗口的语言和主题。

**当前版本为 M1，适配 VoiceStudio v0.5.8，已在 macOS Apple Silicon 桌面验收。** 本版以源码扩展包发布，需要构建独立桌面窗口。VoiceStudio 的 Python 引擎插件接口尚不提供克隆页的菜单和面板挂载能力。

![拖选第二句后打开的快速演绎弹窗](docs/quick-direction.png)

## 获取与安装

[下载 M1 源码扩展包](dist/VoiceDirector-M1-VoiceStudio-0.5.8.zip) · [SHA-256 校验文件](dist/VoiceDirector-M1-VoiceStudio-0.5.8.zip.sha256)

需要 Git、Python 3.10+、Node.js 22.12+ 及 Bun 1.4.2。准备好本地 VoiceStudio 后端、可用模型和参考音色。首次安装依赖和 Electron 运行时需要联网。

在同一个目录放好下载的 ZIP 和校验文件，然后执行以下命令。安装器先检查宿主版本及文件哈希，再备份受影响的原文件。

```sh
shasum -a 256 -c VoiceDirector-M1-VoiceStudio-0.5.8.zip.sha256
unzip VoiceDirector-M1-VoiceStudio-0.5.8.zip
cd VoiceDirector-M1-VoiceStudio-0.5.8
git clone --depth 1 --branch v0.5.8 https://github.com/debpalash/VoiceStudio.git VoiceStudio-0.5.8-M1
python3 tools/install_extension.py VoiceStudio-0.5.8-M1 --check
python3 tools/install_extension.py VoiceStudio-0.5.8-M1 --install
(cd VoiceStudio-0.5.8-M1 && bun install --frozen-lockfile && cd electron && node node_modules/electron/install.js && bun run build)
```

打开已安装的 VoiceStudio，等本地后端就绪，再双击扩展包内的 **启动 M1 桌面原型.command**。新窗口默认连接本机 3900 端口，以独立配置保存界面偏好。模型、音色和合成任务使用所连接的后端。

如需卸载，先关闭独立窗口，在扩展包目录运行 `python3 tools/install_extension.py VoiceStudio-0.5.8-M1 --uninstall`。这会恢复宿主源码；重新构建后，桌面输出才会反映恢复后的源码。保留安装器创建的备份直至卸载完成。

## 如何给第二句配音

1. 进入「语音克隆」，选好参考音色，输入两句台词。按住鼠标左键拖选第二句，右键添加演绎指导。
2. 确认弹窗里显示的是选中的原文。设置可用的指导、预设或句后停顿。点「更多设置」打开侧栏，保存后标注才生效。
3. 点击带有导演名称的主生成按钮，或按 ⌘ Enter。普通句使用默认指导，选中的句子使用自己的指导。可逐句试听、重生成并导出完整 WAV。句后静音在合并 WAV 时加入。
4. 顶栏的导演开关可以切回宿主的整段合成。离开窗口前可将项目保存到本设备；指导 JSON 只携带正文和标注，参考音频需另行保留。

## 模型支持

| 模型 | 当前导演控件 |
| --- | --- |
| Fun-CosyVoice3-0.5B | 独立的简短文字指导和句后停顿 |
| IndexTTS-2 / 2.5 | 情绪文本或八维向量，以及句后停顿。文字情绪依赖相应组件 |
| 默认 OmniVoice | 已适配的原生语速和句后停顿 |
| 陌生或外部导入的模型 | 保守开放停顿编辑，合成前仍需通过模型身份、安装和参考音频检查 |

主机的能力声明、当前模型标识和已知适配器共同决定哪些控件可用。外部同名模型仍可能被生成预检拒绝。听感需按模型、语言和参考音色复核。

## 源码与验证

导演模块及其单元测试位于 [src/](src/)，与宿主的完整接入改动位于 [M1 补丁](patches/VoiceDirector-M1-v0.5.8.patch)。开发者可在干净的 v0.5.8 源码中以 `git apply --check` 和 `git apply` 应用该补丁。补丁和扩展包是两种可选安装路径，同一个副本应用一次即可。

[桌面验收用例](tests/voice-director-desktop.test.mjs) 使用本地测试后端捕获实际 HTTP 请求。点击主按钮和按快捷键都生成两份请求，只有第二句带 `instruct=Speak sadly.`。停用导演后恢复为整段的一份请求。M1 通过 155 项定向前端测试、2 项 Electron 桌面测试、类型检查、22 种语言资源检查和桌面构建。本次桌面验收使用固定 WAV，未对真实模型作听感评定。

本 README 是随版本更新的使用手册。发布新版本时同步更新适配的宿主版本、安装包与校验和、模型支持表及实际验证范围。许可和上游署名见 [NOTICE.md](NOTICE.md)。

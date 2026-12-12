# CLAUDE.md

本文件为 Claude Code 在本仓库中工作时提供指引。项目最初由 Codex 编写，现由 Claude Code 接手维护。

## 项目概述

PSTranslate 在 Photoshop 桌面版（Windows）中递归读取当前 PSD 的文字图层，通过 OpenAI-compatible Chat Completions API 翻译，并按 Photoshop `layerId` 精确回写。用户文档见 `README.md`（中文），修改行为时必须同步更新。

## 架构

一键流程由两部分协作，通过临时 JSON 文件交换数据：

1. `photoshop_translate.jsx`（ExtendScript，唯一入口）：导出文字图层到 `%TEMP%\PSTranslate\ps_text_layers_<runToken>.json` -> 生成隐藏运行的 bat/vbs 调用 Python -> 轮询进度文件和退出码文件并更新进度窗口 -> 读回 JSON 按 `layerId` 回写文字并设置微软雅黑。
2. `ps_text_translate.py`（仅标准库，Python 3.8+）：读取 JSON 和 `config.json`，保护占位符，分 batch 调用 LLM，校验结果后写回同一 JSON。

关键数据流：JSX 导出 `layers[]`（`layerId`、`originalText`、`status`）；Python 填写 `translatedText`、`status`（translated / skipped / error / dry-run）、`error`、`skipReason`；JSX 回写后标记 `applied` / `font_applied` / `apply_error`。

Python 退出码：0 全部成功；1 未处理错误；2 JSON 或配置加载失败；3 JSON 已完成但有图层失败（JSX 接受 0 和 3，其他视为失败）。

### 光栅文字模式（raster）

模式选择由 `askTranslationMode()` 弹窗完成，选择 Rasterized text 后进入 `runRasterSession()`。整个流程一次运行完成，不再逐个添加选区：

1. `runRasterSession()`：有选区就 `captureSelectionRegion()` 取当前选区，没有就用整张画布；`splitRegionIntoTiles()` 按 `OCR_TILE_SIDE`（1600px）把区域切成网格。
2. `buildOcrManifest()`：每个切块调用 `captureRegionToPng()` —— 复制文档 → `crop([左,上,右,下])` → 小图放大（`ocr.upscale_below_px`，最多 3 倍）→ 展平 → 四角采样底色 → 存 PNG 到 `%TEMP%\PSTranslate\ocr_region_<runToken>_<id>.png`。整块选区的主流底色汇总为 `maskColor` 写入 manifest 的 `meta`，同时写入 `meta.region`（原始选区）。
3. Python 以 `--ocr` 运行：读取 manifest，逐个切块调视觉 API。模型返回 `blocks` 数组（每块含 `text` / `alignment` / `bbox` / `color`），写回 `blocks`、`extractedText`、`alignment`、`bbox`、`status`。旧的单块 `{text, alignment, bbox}` 仍然兼容。
4. `applyOcrResultLayers()`：建两个组——识别出的原文文字图层进 `PSTranslate OCR Original`；先按 `meta.region` + `meta.maskColor` 在 `PSTranslate OCR Translated` 组内建**一层**底色图层 `PST_OCR_BG`，再按每个 `block` 建段落文字图层（同样进 Translated 组）。字号按块高度估算；多行文字用块高除以行数设置 `leading` 匹配原行距；颜色优先用模型返回的 `color`，否则按底色亮度选黑/白。两个组都通过 `moveLayerSetToTop()` 移到所有图层之上。
5. 之后复用原有的导出 → 翻译 → 回写流程，产物是最终译文；OCR 模式调用 `applyTranslatedText(doc, json, win, OCR_TRANSLATED_GROUP_NAME)`，译文进 `PSTranslate OCR Translated` 组。

Python 侧 OCR 相关入口：`load_ocr_config`、`read_image_dimensions`（只读 PNG IHDR，不依赖 Pillow）、`encode_image_data_url`、`build_ocr_messages`、`parse_ocr_response`、`process_ocr_manifest`、`run_ocr`。

关键坑：`tempDoc.crop()` 需要矩形 `[左, 上, 右, 下]`，传四角点会报 `Rectangle value expected`；不要用 `doc.visible` 判断文档是否打开（Photoshop Document 没有该属性）。

## 常用命令

```bash
# Python 回归测试（不调用真实 API，不需要 Photoshop），在仓库根目录运行
python -m unittest discover -s tests -v

# 单个模块：翻译 / OCR
python -m unittest tests.test_ps_text_translate -v
python -m unittest tests.test_ocr -v

# JSON 兼容解析器测试（需 Node.js，仅开发用；必须在仓库根目录运行，因为读取相对路径 photoshop_translate.jsx）
node tests/test_json_compat.js

# 不调用 LLM，仅校验 JSON 与占位符保护
python ps_text_translate.py --json <path-to-json> --config config.json --dry-run
```

JSX 部分无法在命令行验证，最终行为需在目标 Photoshop 版本中用测试 PSD 手动确认。

## 关键约定（修改前务必了解）

- 回写只依赖 `layerId`，不依赖图层名称或遍历顺序；回写前校验 PSD 身份、`layerId` 和译文类型。
- 不做原文去重，不使用翻译缓存（meta 中 `deduplication` / `cache` 固定为 false）。
- 占位符（printf、`{name}`、换行、标签）替换为 `[[PST_PH_<HASH>_<n>]]` token；模型返回后每个 token 必须恰好出现一次，否则该图层判为失败。
- 重试策略：响应可解析时只重试失败图层；整个响应无法解析或请求失败才重试整批；多图层超时直接二分拆小。最终失败的图层标记 `error`，JSX 跳过且继续处理其他图层。
- JSX 不主动写回字号、颜色、位置、宽高或对齐，避免 Photoshop 重排变换过的文字图层；只设置字体和 `contents`。
- 回写不覆盖原文：`applyTranslatedCopy()` 复制原图层 → 在副本上设置字体和 `contents` → 以译文内容命名（最多 60 字符，`\r` 替换为空格）→ 隐藏原图层。副本可见性与原图层一致。若中途失败，会删除半成品副本并恢复原图层可见性。光栅模式的 OCR 原文图层同样适用。
- 译文统一进图层组：普通模式的译文副本移到 `PSTranslate Translated` 组并整组置顶（`applyTranslatedText` 接受可选的组名参数，OCR 模式传 `PSTranslate OCR Translated`）。组按需创建，全部失败时不会留下空组。原文字图层保持在原位、仅隐藏。
- JSX 运行于 ExtendScript（ES3 风格）：不要使用 `let`/`const`、箭头函数、模板字符串。`JSON.parse` 可能不存在，因此内嵌了 `PST_JSON_COMPAT_START` / `PST_JSON_COMPAT_END` 标记之间的兼容解析器；`tests/test_json_compat.js` 依赖这两个标记，不要删除或改名。
- `config.json` 含真实 API key，已被 `.gitignore` 忽略；只修改 `config.example.json`。环境变量 `PST_LLM_API_KEY` / `OPENAI_API_KEY` 优先于配置文件。绝不提交、打印或在日志中输出 API key。
- DeepSeek V4（官方域名 + `deepseek-v4-*`）会自动附加 `thinking: disabled` 和 `response_format: json_object`。
- 新增配置项时需同时修改：`load_config` 校验、`config.example.json`、README 配置表，并补充测试。
- 光栅模式必须保持非破坏性：不删除、不隐藏、不栅格化原始像素图层；新图层只放在 `PSTranslate OCR Original` / `PSTranslate OCR Translated` 两个组内。原始像素图层由用户自行处理。
- 光栅模式会把**图片像素**发给第三方视觉 API，与"只发送文字"的旧约定不同。任何改动都必须保留提示与 README 中的隐私说明，不得改成静默默认开启。
- OCR 图片尺寸校验在 Python（`ocr.max_image_side`，超限直接报错不发请求），放大在 JSX 存图前完成。不要在 Python 引入 Pillow。
- 颜色采样只在临时副本文档上做：Photoshop 每个文档最多 4 个取样器，不能占用用户原有取样器。
- 视觉模型返回的 `bbox` 可能缺失或非法，`parse_ocr_response` 会丢弃并退回左对齐；不要让它变成硬依赖。
- JSX 的 `runPythonTranslation(jsonFile, progressWindow, runToken, ocrMode)` 第 4 个参数为真时追加 `--ocr`。

## 忽略与本地文件

`.gitignore` 忽略：`__pycache__/`、`*.py[cod]`、`logs/`、`*.log`、`config.json`、`test/`（测试 PSD）、`archive/`。`archive/manual-workflow/` 存放早期分步脚本（`photoshop_export.jsx`、`photoshop_apply.jsx`、`run_translate.bat`），不参与主流程，不要恢复到仓库根目录。

## Git 约定

- 远程：`origin` = `git@github.com:vibe-penguin/PSTranslate.git`（SSH），主分支 `main`。
- 提交身份：`vibe-penguin` / `codyrshaw@outlook.com`（已在本仓库 `.git/config` 中设置；全局 `~/.gitconfig` 是另一个账号，不要改动）。
- SSH 认证：仓库 `.git/config` 的 `core.sshcommand` 已指定 `~/.ssh/id_ed25519_personal` 密钥。不要用 `GIT_SSH_COMMAND` 环境变量覆盖它，否则会回退到默认密钥并以另一个 GitHub 账号（`shourongqiang-cmyk`）认证，push 会因无权限被拒。可用 `git push --dry-run origin main` 无副作用地验证推送通道。
- 当前开发机已安装 Node.js（`C:\Program Files\nodejs\node.exe`，v26.14.0），`tests/test_json_compat.js` 已验证通过。若 Claude Code 会话的 PATH 尚未刷新导致找不到 `node`，可用完整路径运行：`"/c/Program Files/nodejs/node.exe" tests/test_json_compat.js`。本机没有 `gh`（不在 PATH 中），GitHub 操作直接使用 git。
- 仅在用户明确要求时才 commit / push；push 前先运行上述两套测试并查看 `git status`。
- 提交信息沿用现有风格：英文、祈使句、简短（如 `Retry only invalid translation layers`）。
- 仓库在 Windows 上，Git 会提示 LF/CRLF 转换警告，属正常现象，不要为此批量改换行符。

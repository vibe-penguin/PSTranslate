# Photoshop PSD 文字图层批量翻译工具

PSTranslate 在 Photoshop 桌面版中递归读取当前 PSD 的文字图层，通过 OpenAI-compatible Chat Completions API 翻译，并按 Photoshop `layerId` 精确回写。

推荐直接运行 `photoshop_translate.jsx`。它会在一次执行中完成导出、翻译和回写，后台 Python/cmd 窗口保持隐藏，并在 Photoshop 内显示全流程进度和总耗时。

## 功能

- 递归处理当前 `activeDocument` 中所有文字图层。
- 使用 Photoshop `layerId` 建立映射，不依赖图层名称或遍历顺序。
- 支持 OpenAI-compatible `/chat/completions` API。
- 默认目标语言为简体中文，可在配置中修改。
- 保护 `%s`、`%d`、`{0}`、`{name}`、换行和 HTML/XML-like 标签。
- 不对相同原文去重，也不使用翻译缓存。
- 跳过纯数字、纯符号、纯占位符和纯标签文本，不发送给 LLM。
- 一个图层失败时只跳过该图层，其他图层继续处理。
- 回写前验证 PSD 身份、`layerId` 和译文类型。
- 保留原文文字图层，只将其隐藏；译文写入新建的文字图层并显示。
- 尽量将所有可处理文字图层设置为微软雅黑。
- 不主动写回字号、颜色、位置、宽高或对齐属性。
- 隐藏缺失字体的 Replace 对话框；找不到微软雅黑时提示并停止强制换字体。
- 普通模式成功后删除临时 JSON；Debug、Dry-run 或存在错误时保留。
- 支持"光栅文字"模式：框选已合并的图片区域，识别其中的文字、重建文字图层，再翻译成目标语言。

## 文件说明

| 文件 | 用途 |
| --- | --- |
| `photoshop_translate.jsx` | 推荐入口，一次完成导出、翻译和回写 |
| `ps_text_translate.py` | 调用 LLM、校验结果、写回 JSON |
| `config.example.json` | 配置模板，不包含真实 API key |
| `tests/test_ps_text_translate.py` | Python 核心逻辑回归测试 |
| `tests/test_json_compat.js` | JSON 兼容解析器开发测试 |

早期的分步调试脚本已移到本地 `archive/manual-workflow/`，不参与主流程，也不会被 Git 跟踪。

## 环境要求

- Windows 10 或 Windows 11
- Photoshop 桌面版，支持 JSX / ExtendScript
- Python 3.8 或更新版本
- 一个兼容 OpenAI Chat Completions 的 LLM API

Python 只使用标准库，不需要安装第三方包。可在 PowerShell 或 cmd 中确认 Python：

```bat
py -3 --version
```

如果系统没有 `py` 启动器，脚本会尝试使用 `python`。

## 安装与配置

1. 下载或克隆本项目到本地目录。
2. 将 `config.example.json` 复制为 `config.json`。
3. 编辑 `config.json`，填写 API 地址、key 和模型名。
4. 保持 `photoshop_translate.jsx`、`ps_text_translate.py` 和 `config.json` 位于同一目录。

配置示例：

```json
{
  "base_url": "https://api.example.com/v1",
  "api_key": "REPLACE_WITH_YOUR_API_KEY",
  "model": "your-model-name",
  "target_language": "简体中文",
  "temperature": 0.2,
  "stream": true,
  "connect_timeout_seconds": 10,
  "timeout_seconds": 60,
  "batch_size": 20,
  "batch_max_chars": 6000,
  "max_retries": 2,
  "retry_delay_seconds": 2
}
```

配置字段：

| 字段 | 说明 |
| --- | --- |
| `base_url` | API 基础地址，通常填写到 `/v1`；也可以直接填写完整 `/chat/completions` 地址 |
| `api_key` | API key；`config.json` 已被 Git 忽略 |
| `model` | 服务商提供的模型标识 |
| `target_language` | 目标语言，例如 `简体中文` |
| `temperature` | 生成随机度，翻译建议保持较低值 |
| `stream` | 是否使用流式响应；默认 `true`，可避免模型长时间生成时整批超时重做 |
| `connect_timeout_seconds` | 每个 API 网络地址的连接等待上限；默认 10 秒，避免失效地址占用完整响应超时时间 |
| `timeout_seconds` | 连接成功后的网络无数据等待上限，不是整个请求的总时限 |
| `batch_size` | 单次请求最多包含的文字图层数 |
| `batch_max_chars` | 单次请求内所有受保护文本的总字符上限，不是单层上限 |
| `max_retries` | 非超时错误的额外重试次数；多图层超时会直接拆小 batch |
| `retry_delay_seconds` | 重试间隔秒数 |
| `max_tokens` | 可选，限制模型最大输出 token |

默认 `batch_size=20` 是当前实测较稳定的速度/超时平衡点。`batch_max_chars=6000` 是极端长文本的安全阀；普通图层较短时通常不会触发，也不会额外拖慢请求。流式响应仍会在接收完整内容后统一校验 JSON、layerId 和占位符，不会改变写回规则；若 API 明确表示不支持流式响应，脚本会在本次运行中自动退回普通 JSON 响应。

环境变量 `PST_LLM_API_KEY` 或 `OPENAI_API_KEY` 会优先覆盖配置文件中的 `api_key`，适合不希望把 key 明文写入文件的用户。

### DeepSeek V4

DeepSeek V4 的推荐配置为：

```json
{
  "base_url": "https://api.deepseek.com",
  "model": "deepseek-v4-flash"
}
```

当 `base_url` 是 DeepSeek 官方域名且模型名为 `deepseek-v4-*` 时，Python 脚本会自动追加：

```json
{
  "thinking": {"type": "disabled"},
  "response_format": {"type": "json_object"}
}
```

这样可以避免翻译任务进入不必要的 Thinking Mode，并要求 API 返回 JSON 对象。提示词中仍然明确要求 JSON，程序也会继续进行严格的 layerId、占位符和 JSON 校验。不要把 `deepseek-v4-pro` 当作提速选项；批量 PSD 翻译优先从 `deepseek-v4-flash` 开始测试。

## 一键使用

1. 在 Photoshop 中打开要处理的 PSD。
2. 选择 `File > Scripts > Browse...`。
3. 选择并运行 `photoshop_translate.jsx`。
4. 等待 PSTranslate 进度窗口结束。
5. 检查结果，确认无误后手动保存 PSD。

运行期间不要关闭 PSD、切换到其他文档或增删文字图层。工具不会自动保存 PSD，因此在确认结果前可以通过 Photoshop 历史记录撤销，或直接关闭且不保存。

一键流程为每次运行生成独立的临时 JSON、进度文件和退出码文件。即使之前强制结束过 Photoshop、旧 Python 仍在后台完成任务，也不会覆盖下一次运行的数据。

## 光栅文字模式

如果 PSD 中的文字已经被合并或栅格化，无法作为文字图层读取，可以使用光栅文字模式。整个流程一次运行完成。

1. 在 Photoshop 中打开文档。
2. 如果只想处理图片的一部分，先用矩形选框框住该区域；不框选则处理整张画布。
3. 运行 `photoshop_translate.jsx`，在弹出窗口中选择 **Rasterized text**。

工具会依次执行：复制合并像素 → 裁剪选区（区域过大时自动切成多块） → 必要时放大 → 保存 PNG → 调用视觉模型按文字块识别文字、颜色、对齐与位置 → 新建文字图层 → 再走一遍原有的翻译与回写流程。

生成的新图层按用途分到两个图层组：识别出的原文文字图层放在 `PSTranslate OCR Original`，译文文字图层和底色图层 `PST_OCR_BG` 放在 `PSTranslate OCR Translated`，两个组都会自动移到所有图层之上。文字图层命名形如 `PST_OCR_01_01`（区域号_文字块号）。原始像素图层不会被删除、隐藏或栅格化，请自行决定是否隐藏原图层。

注意事项：

- **只识别可见图层**：底层被隐藏的内容不会出现在复制结果中。
- **自动切块**：选框或画布超过单块尺寸上限时，程序会切成网格分别识别，无需手动分段。
- **底色**：工具会采样选区四角的底色，按整个选区铺一层独立的纯色图层，避免原文字透出。背景是渐变或照片时效果较差，可在配置中设置 `"mask_mode": "none"` 关闭。
- **文字颜色**：优先采用视觉模型识别出的文字颜色；模型未返回时，按底色深浅自动选择黑字或白字。
- **字号与行距**：字号按原文字块高度估算；多行文字的行距按原文行高设置，尽量与光栅图一致。
- **对齐方式**：优先采用视觉模型返回的对齐信息，缺失时退回左对齐。
- **隐私**：该模式会把所选区域的**图片像素**发送给视觉 API。请勿在禁止外传的客户素材上使用；如项目不允许，请不要选择该模式。

### 光栅文字模式的配置

```json
"ocr": {
  "base_url": "https://api.example.com/v1",
  "model": "your-vision-model",
  "api_key": "",
  "timeout_seconds": 60,
  "connect_timeout_seconds": 10,
  "max_retries": 2,
  "retry_delay_seconds": 2,
  "max_image_side": 2048,
  "upscale_below_px": 64,
  "alignment": "auto",
  "mask_mode": "solid"
}
```

| 字段 | 说明 |
| --- | --- |
| `base_url` | 视觉模型接口地址，需兼容 OpenAI Chat Completions |
| `model` | 支持图片输入的模型名 |
| `api_key` | 留空则回落到顶层 `api_key` |
| `timeout_seconds` | 单次识别请求的无数据等待上限 |
| `connect_timeout_seconds` | 连接建立超时 |
| `max_retries` | 单区域失败后的重试次数 |
| `retry_delay_seconds` | 重试间隔 |
| `max_image_side` | 单个切块图片的最长边上限，超过会直接报错而不发送 |
| `upscale_below_px` | 切块短边小于该值时自动放大（最多 3 倍） |
| `alignment` | `auto` 表示由模型判断，也可强制 `left` / `center` / `right` |
| `mask_mode` | `solid` 按选区铺一层底色图层，`none` 不加 |

需注意 `max_image_side` 在 Python 侧校验，放大由 Photoshop 在存图前完成；两者配合控制单次请求的图片体积和费用。

## Debug 与 Dry-run

一键脚本的开关位于 `photoshop_translate.jsx` 顶部：

```jsx
var DEBUG = false;
var DRY_RUN = false;
```

临时排查时可改成 `true`。正式使用建议保持 `false`。

## 翻译与回写规则

发送给模型前，Python 会保护：

- `%s`、`%d`、`%.2f` 等 printf 格式符
- `%(name)s` 这类 Python 格式符
- `{0}`、`{name}` 等占位符
- `\n`、`\r\n`、`\t` 及实际换行/制表符
- `<color=#fff>`、`</color>`、`<br/>` 等标签

每个占位符都会替换为带文本摘要的唯一 token。模型返回后，脚本要求每个 token 恰好出现一次；缺失、重复或额外 token 都会视为失败，防止格式符悄悄损坏。

批量请求采用紧凑结构，并要求模型返回：

```json
{
  "translations": {
    "123": "翻译后的文本"
  }
}
```

Python 会验证：

- 输入 JSON 中每个 `layerId` 唯一且非空。
- 模型返回的每个 ID 都属于当前 batch，且没有缺失或重复。
- `translatedText` 必须是非空字符串。
- 所有占位符数量保持一致。
- 目标为简体中文时，含日文假名的原文如果被模型原样返回，会判定为失败并只重试该图层。
- 原文无结尾标点时，保守移除模型额外添加的结尾标点。

如果当前 Photoshop 的 ExtendScript 环境没有原生 `JSON.parse`，`photoshop_translate.jsx` 会使用内嵌的兼容解析器。兼容解析器只解析标准 JSON，不使用 `eval`，也不会执行 JSON 中的表达式。

模型返回可解析的 `translations` 后，Python 会逐个 `layerId` 校验并立即保留合法译文。缺少 ID、空译文、类型错误、占位符损坏，或日文原文在简体中文任务中被原样返回时，只把对应失败图层组成更小的请求重试，不会重复翻译同批中已经成功的图层。只有整个响应无法解析、缺少 `translations` 结构或 API 请求失败时才重试当前完整 batch；多图层请求超时会立即二分拆小。最终失败的图层标记为 `error`，Photoshop 会跳过且继续处理其他图层。

无需翻译的文字图层不会调用 LLM。如果 Photoshop 找到微软雅黑，这些图层仍会执行仅换字体；翻译失败或读取失败的图层会完全跳过。

### 原文与译文的图层关系

- 需要翻译的文字图层**不会被覆盖**。脚本复制该图层，把译文写入复制出来的图层，并隐藏原图层。
- 译文图层以译文内容命名（最多 60 个字符），统一放进 `PSTranslate Translated` 图层组，并把该组移到所有图层之上。原图层留在原位、保持隐藏。
- 光栅文字模式下，OCR 识别出的原文文字图层（`PST_OCR_<区域>_<块>`）放在 `PSTranslate OCR Original` 组，译文图层放在 `PSTranslate OCR Translated` 组，两个组都在所有图层之上。
- 这样随时可以对照或恢复原文：显示原图层、隐藏译文图层即可。

## 临时文件与日志

一键流程的临时文件位于：

```text
%TEMP%\PSTranslate\
```

文件名包含运行标识。普通模式全成功后删除对应临时 JSON；以下情况会保留：

- `DEBUG=true`
- Dry-run
- 任一导出、翻译或回写错误
- Photoshop 被强制结束

日志位于项目目录：

```text
logs\ps_text_translate.log
logs\photoshop_jsx.log
```

Python 日志达到约 2 MB 后自动轮转，最多保留 3 个备份。日志不记录 API key，但会记录模型错误摘要、layerId、batch 耗时和失败原因。

## Python 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 所有需要翻译的图层成功处理 |
| `1` | 翻译流程发生未处理错误，JSON 可能未完成 |
| `2` | JSON 或配置加载失败 |
| `3` | JSON 已完成，但至少一个图层失败；成功图层仍可回写 |

一键脚本会接受退出码 `3`，继续应用成功图层并保留临时 JSON。

## 常见问题

### 进度长时间停在某个 batch

先查看 `logs\ps_text_translate.log`。日志中的 `API request started` 会记录连接/读取超时设置，`API response completed` 会显示实际使用 `stream` 还是 `json`。大 batch 超时后会自动拆分，因此一次超时不代表程序宕机。

如果经常在连接阶段超时，可将 `connect_timeout_seconds` 调到 5–15 秒范围内测试；不建议为此增大 `timeout_seconds`。如果已经连接但长时间没有任何流式数据，再检查 API 服务状态，或适当增加 `timeout_seconds`。若服务商不支持流式 Chat Completions，可显式设置 `"stream": false`。如果日志出现 `finish_reason=length`，说明 API 输出被截断，应减小 batch 或提高 `max_tokens`。

### HTTP 401 / 403

检查 API key、模型权限和 `base_url`。如果设置了环境变量，它会覆盖 `config.json` 中的 key。

### HTTP 429

API 服务触发限流。保持顺序 batch，稍后重试，或增加 `retry_delay_seconds`。本工具默认不使用并发。

### 找不到微软雅黑

Photoshop 会弹窗提示。译文仍会回写，但脚本不会强行指定不存在的字体。请在 Windows/Photoshop 中安装并启用 Microsoft YaHei 后重试。

### 某些图层没有修改

查看最终统计和临时 JSON 中的 `status` / `error`。常见原因包括导出失败、模型返回不合法、占位符损坏、图层被删除、图层锁定或字体设置失败。

### 缺失字体弹出 Replace 对话框

当前脚本在修改内容前先设置微软雅黑，并临时使用 `DialogModes.NO`。如果仍出现对话框，请保留临时 JSON 和 `photoshop_jsx.log` 以便定位对应 Photoshop 版本或特殊文字图层。

## 测试

运行 Python 回归测试：

```bat
python -m unittest discover -s tests -v
```

测试不调用真实 LLM API，也不需要 Photoshop。Photoshop JSX 的最终行为仍应使用测试 PSD 在目标 Photoshop 版本中验证。

开发环境安装了 Node.js 时，还可以验证 JSON 兼容解析器：

```bat
node tests\test_json_compat.js
```

Node.js 仅用于这项开发测试，不是 PSTranslate 的运行依赖。

## 隐私与安全

- PSD 文件本身不会上传；只有文字图层内容、临时保护 token 和 `layerId` 会发送到配置的 API。
- `config.json`、日志、测试 PSD 和 `archive/` 默认被 Git 忽略。
- 不要把包含真实 API key 的配置或日志发送给不受信任的人。
- 使用第三方模型服务时，请按其隐私政策处理未公开文本。

## License

MIT，详见 `LICENSE`。

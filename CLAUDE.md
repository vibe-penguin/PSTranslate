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

## 常用命令

```bash
# Python 回归测试（不调用真实 API，不需要 Photoshop），在仓库根目录运行
python -m unittest discover -s tests -v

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
- JSX 运行于 ExtendScript（ES3 风格）：不要使用 `let`/`const`、箭头函数、模板字符串。`JSON.parse` 可能不存在，因此内嵌了 `PST_JSON_COMPAT_START` / `PST_JSON_COMPAT_END` 标记之间的兼容解析器；`tests/test_json_compat.js` 依赖这两个标记，不要删除或改名。
- `config.json` 含真实 API key，已被 `.gitignore` 忽略；只修改 `config.example.json`。环境变量 `PST_LLM_API_KEY` / `OPENAI_API_KEY` 优先于配置文件。绝不提交、打印或在日志中输出 API key。
- DeepSeek V4（官方域名 + `deepseek-v4-*`）会自动附加 `thinking: disabled` 和 `response_format: json_object`。
- 新增配置项时需同时修改：`load_config` 校验、`config.example.json`、README 配置表，并补充测试。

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

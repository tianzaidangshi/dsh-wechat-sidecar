# V2 安装与适配指南（给负责安装的 AI）

> 适用对象：从 GitHub Release / 仓库取得脱敏源码快照，准备安装到一台**全新的 Windows + DSH** 机器的安装 AI。
> 包内所有 `{{...}}` 都是故意保留的无效占位符；未替换前不要启用插件，不要声称已经安装成功。
> 本文不包含维护者的用户名、盘符、微信账号、群 ID、会话 ID 或任何可用凭据。
> **DSH 版本要求：本项目在 `0.3.0-rc.4` 上开发与验证，要求 DSH `>= 0.3.0-rc.4`。** 更旧版本没有经过验证，可能不提供会话面板或所需插件槽，小窗会因找不到会话面板而不显示。

## 0. 交付目标与硬边界

安装完成后，用户应得到两个 DSH 插件：

1. `dsh-wechat-dock`：DSH 右侧会话面板下方的微信小窗，显示用户白名单会话。
2. `wechat-bridge`：把个人微信接入群的显式路由消息送到指定 DSH 会话，并把 A 类正式回复发回接收群。

**这不是一个只解压就能在“刚安装的 DSH”里运行的纯前端插件。** 新机器没有 Python、Node、`wechatauto` 或微信登录态时，你必须先完成环境盘点与用户确认，再逐个补齐。缺少不可替代的依赖时停止在对应阶段并明确报告，禁止伪造发送成功、禁止把占位符改成维护者环境的值。

安全约束：

- 只在用户授权的 Windows 账号、工作区和微信会话上操作；不读白名单外聊天。
- 安装系统软件、接受管理员 UAC、运行需要交互桌面的 UI 自动化前，先向用户说明并取得同意。
- 不把日志、附件、manifest、数据库、会话记录、真实配置提交到 GitHub/Issue，也不在公开回复中输出。
- 不修改 DSH 的 `app.asar` 或微信程序文件；只安装本包和声明的前置依赖。

## 1. 阶段 A：盘点机器（先只读）

确认并向用户简要报告：

| 项 | 要求 / 探测 |
|---|---|
| 操作系统 | Windows 10/11 x64，有交互式桌面会话，非锁屏/纯 SSH |
| DSH | **版本至少 `0.3.0-rc.4`**（以 `DeepSeek Harness.exe` 的 ProductVersion/FileVersion 或应用“关于”为准）；已安装且桌面界面能打开；确认当前版本、profile 目录、插件安装/重载入口。低于该版本先请用户升级 DSH，不要在旧版本上继续排查面板 |
| 微信 | Windows 微信 4.x 桌面版，已登录**用户本人主号**并完成初始化；仅手机微信不能运行本包 |
| Python | 系统中是否有 **CPython 3.12 x64**。`pilk` 语音解码轮子按 cp312 Windows amd64 提供，不建议混用 32 位/其他小版本 |
| Node.js | 仅部分命令行辅助/语音转写需要。可与 DSH 自带 Node 分离；没有 Node 时文字桥和小窗核心仍可先安装，语音转写标为不可用 |
| `wechatauto` | 必须提供兼容的 `WeChatDB`、`WeChatGUI`、`WeChatUIA`、`MediaDownloader`。**本包不分发也不 autopip 安装这个私有/第三方依赖** |
| 语音（可选） | DSH profile 是否安装 `dsh-voice-transcribe`，找到其 `bin/vstt.mjs` 与可用 SenseVoice 模型；没有则语音转写不可用 |

如果 `wechatauto` 不可获得，应直接告诉用户：“插件源码和配置可安装，但个人微信读写/发送依赖 `wechatauto`，当前机器无法完成真实验收。” 不要用其他数据库直读或自制发送器冒充它。

## 2. 阶段 B：为全新 DSH 补齐 Python 运行环境

仅当用户同意安装后执行。以下 `<WORKSPACE_ROOT>` 由用户选定，避免使用维护者原路径；建议不含空格的独立目录。示例为 PowerShell：

```powershell
# 1) 没有 Python 3.12 时：安装当前用户范围的官方 CPython 3.12 x64（或运行官网安装器并勾选 py launcher）
winget install -e --id Python.Python.3.12 --scope user

# 新开终端让 PATH/py launcher 生效，确认：
py -3.12 -c "import sys,struct; print(sys.version, struct.calcsize('P')*8)"
# 必须为 3.12 且 64 位

# 2) 在用户选定的工作区内创建项目虚拟环境
$root = '<WORKSPACE_ROOT>'
py -3.12 -m venv "$root\runtime\venv"
$py = "$root\runtime\venv\Scripts\python.exe"
& $py -m pip install --upgrade pip
& $py -m pip install psutil pywin32 uiautomation pillow pyvda pilk
```

`wechatauto` 由用户提供私有 wheel/源码包后，用同一 `$py` 安装，例如 `& $py -m pip install <用户提供的wechatauto路径>`；不要从未知镜像拉取同名包。随后自检：

```powershell
& $py -c "import psutil,win32api,uiautomation,PIL,pyvda,pilk,wechatauto; from wechatauto import WeChatDB,WeChatGUI,WeChatUIA,MediaDownloader; print('deps ok')"
```

- 失败先解决依赖，不要继续启用会反复崩溃的 worker。
- 语音依赖：若能找到 Node 可执行文件，设 `{{NODE_EXE}}` 与 `{{VSTT_CLI}}`；若 `dsh-voice-transcribe` 缺失，向用户说明只有语音转写不可用，可不安装其模型。不要为语音强行升级 DSH。
- `pywin32` 装完若 `import win32api` 失败，按 pywin32 官方说明执行其 postinstall；UAC 只在用户同意后处理。

## 3. 阶段 C：解压并放置插件

假设 GitHub 包解压目录为 `{{EXTRACT_DIR}}`，目标为 `{{WORKSPACE_ROOT}}`。把包内容按下列结构放置（不要额外套一层 `wechat-dock-V2/`）：

```text
<WORKSPACE_ROOT>/
  wechat-dock/                 # DSH 客户端 + host 插件，包名 dsh-wechat-dock
  bridge/plugin/               # host-only 桥插件，名称 wechat-bridge
  bridge/worker/               # Python 侧车与发送/附件代码
  config-templates/            # 脱敏登记模板
  AI_INSTALL.md
  README.md
```

运行数据由程序创建在工作区下：

```text
<WORKSPACE_ROOT>/content/wechat-dock/        # 小窗运行目录、对话名单、模式、附件收件箱/资料库
<WORKSPACE_ROOT>/bridge/state/               # 桥/worker 状态、outbox、附件清单
<WORKSPACE_ROOT>/bridge/logs/                # 插件日志
```

本包是源码，不是签名安装包；**不要在 GitHub 源码目录中直接写真实用户配置后提交**。应复制到用户自己的运行时工作区再适配。如果用户确实要把源码目录当工作区，提前说明 `.gitignore` 必须排除真实配置与全部运行状态。

## 4. 阶段 D：占位符与用户配置

在 `{{WORKSPACE_ROOT}}` 搜索 `\{\{`（VS Code/ripgrep/PowerShell 均可），替换代码与模板中的所有占位符。`AI_INSTALL.md`/`README.md` 里的说明性占位符不需要替换。

| 占位符 | 含义 / 获取方式 |
|---|---|
| `{{WORKSPACE_ROOT}}` | 当前机器绝对路径，Windows 反斜杠形式 |
| `{{EXTRACT_DIR}}` | 临时解压目录，仅安装过程使用 |
| `{{PYTHON_EXE}}` | 阶段 B 的 `$py` 绝对路径 |
| `{{NODE_EXE}}`、`{{VSTT_CLI}}` | Node 可执行文件、profile 下 `dsh-voice-transcribe/bin/vstt.mjs`；语音未安装时在报告中标注不可用 |
| `{{USER_HOME}}`、`{{DSH_HOME}}` | 当前用户主目录与 `.dsh` 目录，由机器探测 |
| `{{WECHAT_FILES_DIR}}` | `xwechat_files` 根目录，从当前微信设置/文件管理确认 |
| `{{MAIN_WXID}}`、`{{MAIN_DB_ACCOUNT}}`、`{{MAIN_DISPLAY_NAME}}` | 主号 wxid、数据库目录名（wxid 加后缀）、显示名；由登录态与 `WeChatDB.get_self_info()` 核对，不照抄示例 |
| `{{INBOUND_GROUP_NAME}}`、`{{INBOUND_ROOM_ID}}` | 接收显式 A/B 指令的接入群及 room（`...@chatroom`） |
| `{{REPLY_GROUP_NAME}}`、`{{REPLY_ROOM_ID}}` | 接收 A 类正式回复的群；必须在白名单并可由主号发送 |
| `{{LEGACY_DIALOG_SESSION_ID}}`、`{{MAIN_DIALOG_SESSION_ID}}` | 路由 100/110 的真实 DSH sessionId。刚装好尚无指定会话时先禁用对应路由，不编造 ID |
| `{{SAMPLE_*}}` | 只是会话/联系人样例；删除未用样例，换成用户授权的真实白名单 |

登记文件模板位于 `config-templates/`：

- `dialogue-routes.json`：三位代号 → DSH `sessionId`。建议装好后让每个实际对话自行登记，或由维护 AI 用 `registries.py dialog add`。子代理汇报代号未启用独立会话时不要预建。
- `dock-conversations.json`：小窗会话白名单，每项 `{id,code,name,username,kind}`；`code` 两位，`username` 是 wxid/room，`kind=group|direct`。启动时会用微信 DB 核实群名/昵称，不符会拒绝侧车。
- `send-mode.json`：`mirror` 或 `dedicated`，新装默认 `mirror`。
- `attachment-sources.json`：附件索引来源模板，首次运行可自动建真实配置。

把模板复制到 `<WORKSPACE_ROOT>/content/wechat-dock/` 的真实文件名并填实值；不要将真实值写回 GitHub 包。`{{SAMPLE_CONTACT_*}}` 等不需要的条目删掉而不是保留无效占位符。

## 5. 阶段 E：在 DSH 中安装/启用两个插件

1. 使用当前 DSH 版本的插件管理入口加载本地包目录：
   - `{{WORKSPACE_ROOT}}\wechat-dock`（包名 `dsh-wechat-dock`，同时含 host 与 web client 入口）；
   - `{{WORKSPACE_ROOT}}\bridge\plugin`（包名 `wechat-bridge`，host-only）。
   若该版本通过 `include:` 路径/插件槽注册，使用其实际 UI/接口；不要照抄维护者 profile 的绝对路径。
2. 启用后重载一次宿主/相应插件。确认且只运行一份侧车：小窗 host 启动 `dock_worker.py`，桥 host 启动 `wechat_worker.py`。
3. 检查预期日志：
   - 小窗运行目录 `host.log` 出现 `dock-worker hello`；`worker.log` 出现 `dock-worker started` 与允许会话数量；
   - `bridge/logs/plugin.log` 出现 `worker READY`。
4. 若 `webServer unavailable; dock not registered`：当前 DSH 没有向插件提供 webServer/该版本不兼容，停止并报告版本要求；不要改 DSH 内核。
5. 若 Python 路径/spawn 错误：回到阶段 B 修 `{{PYTHON_EXE}}`，不要反复重启插件。

## 6. 阶段 F：让右侧小窗实际显现（安装 AI 必须做）

### 6.1 它为什么可能“安装启用但看不见”

`wechat-dock/client.js` 挂到 DSH 的 `shell.overlay`，但**不是无条件悬浮**。实际布局函数只在下述条件同时满足时把面板停靠到右侧会话面板下方：

- 页面存在 `aside[data-session-panel]`（DSH 的会话面板）；
- 右侧文件/工具侧栏未处于打开/正在打开状态（否则整块隐藏让位）；
- 会话面板宽度至少约 220px，并且面板底部以下剩余高度至少约 220px；停靠高度上限约 424px。

因此只有会话面板存在且布局有空间时，右侧小窗才显现。小窗的可见性与微信是否登录无关；即使正在启动 worker，只要面板条件满足，也能先看到小窗壳/加载状态。

### 6.2 你必须执行的面板检查与开启流程

安装启用插件并重载后，不要只看日志就宣布完成。按以下顺序做：

0. **先核对版本。** DSH 必须是 `>= 0.3.0-rc.4`。如果用户版本更旧或界面没有会话面板，优先请用户升级 DSH 到受支持版本后重试；不要用修改源码或伪造面板绕过版本差异。
1. **先看当前界面。** 请用户把 DSH 窗口保持可见/最大化；若用户允许桌面操作，使用可用的 computer-use 工具查看。若小窗已出现在右侧会话面板下方，记录为通过。
2. **排除“让位”状态。** 如果右侧文件/工具侧栏（如浏览器、终端、预览、检查器）开着，先关闭该侧栏；它打开时小窗按设计隐藏，不是安装失败。窗口过小/过矮时放大或最大化 DSH，让会话面板宽高满足 220px 阈值。
3. **检查 DSH 设置。** 在 DSH 设置/“后台设置”中查找会话面板、右侧面板、布局相关开关。**若该版本提供官方控制项，自动按界面提示打开它**（必要时重载 DSH）。如果插件安装后需把会话面板设为可见布局才能显示，也一并完成。
4. **若设置里没有会话面板控制项**：不要擅自改 DSH 源码、向页面注入假面板、改 `app.asar` 或写未文档化配置。先向用户申请明确授权：“小窗需要 DSH 的会话面板作为停靠位置；当前设置中没有这个开关，是否允许我操作界面打开/恢复会话面板？”用户同意后，才用 DSH 正常界面操作打开会话面板；若只是被折叠，点击展开即可。用户拒绝或界面无法打开时，保留插件但明确报告“小窗依赖会话面板，当前未显示”，不算验收通过。
5. **再次验收。** 会话面板出现后等待小窗轮询布局（它监听尺寸/布局变化）。期望看到右下/右侧面板下方深色圆角微信小窗，标题“微信小窗”，有连接状态与刷新按钮；如果会话面板宽度/高度不够，调整窗口布局后复查。
6. 若会话面板可见、右侧栏已关、窗口足够大但小窗仍未挂载：收集脱敏日志（`host.log` 是否注册成功、DSH 内置 DevTools/开发者工具是否有 client 入口错误），检查两个插件是否确实启用且 client 资源已重载。不要通过修改 `client.js` 强行 `position: fixed` 绕过。

可选的浏览器/开发者工具诊断（仅用户同意时）：在应用页面控制台只读检查 `document.querySelector('aside[data-session-panel]')` 是否存在及 `getBoundingClientRect()` 尺寸。不要执行来源不明的页面脚本。

## 7. 阶段 G：功能与安全验收（必须实际做）

1. `{{PYTHON_EXE}} {{WORKSPACE_ROOT}}\wechat-dock\registries.py dialog list` 与 `conversation list` 无告警；两个 worker 的数据库账号名与登录主号一致；桥日志 `worker READY`。
2. 从接入群发 `A<代号>\n接入测试`：目标 DSH 收到带来源提示的消息；最终答复**必须**以 `C<代号>\n` 开头，接收群数据库有回声且日志 `OUTBOX SENT`。
3. 发 `B<代号>\n接入测试`：只在 DSH 收到与回复，接收群无新增。
4. 小窗：显示白名单会话；普通文本复制只进 DSH 草稿不发送；非文字附件按钮按显式点击处理，只向登记 inbox/附件库落盘；没有完整图片原件时不可拿缩略图冒充，原图获取需要用户显式点击并具备前台操作条件。
5. 发送模式：`mirror` 主窗在所有桌面固定，小窗保留输入；`dedicated` 独立回复窗停桌面二且小窗只读。模式切换会驱动微信界面，仅在用户明确允许且桌面可操作时做，不把此测试当作无副作用后台动作。
6. 安全：日志、状态、数据库、manifest 不入库不上传；桥的自动文本不调用旧 SetForegroundWindow/SendKeys；发送失败或有草稿保持排队，不重复发。
7. 最终给用户的报告应包含：DSH 版本与兼容性、Python/依赖是否补齐、微信版本/登录主号显示名（不回显敏感 ID）、两个插件/worker 状态、右侧会话面板和小窗可见性结果、已实际通过的验收项、未通过/未测试项。**没有真实完成的项目写“未验证”，不要把源码安装说成端到端可用。**

## 8. 维护速查

- 新 DSH 对话：`registries.py dialog add <代号> <sessionId>` 或编辑 `dialogue-routes.json`，重载 `wechat-bridge`；日志出现 `[dialog 代号] baseline set`。
- 新微信会话：`registries.py conversation add ...`，重载 `wechat-dock`；真实 wxid/room 从自己机器 DB 查，不猜。
- 附件：默认显式点击/用户明确要求才下载；落盘索引/资料库由 `attachment_registry.py`、`library.py` 管理。首次可 `reindex`，不要把私人附件打包上传。
- 配置修改自动留 `.bak`；损坏可能回退模板默认。先看 worker 日志 `[registry]` 与插件日志，不盲目重启或反复执行 UI 自动化。

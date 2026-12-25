# V2.3 安装与适配指南（给负责安装的 AI）

> 适用对象：从 GitHub Release / 仓库取得 V2.3 脱敏源码快照，准备安装到一台**全新的 Windows + DSH** 机器的安装 AI。
> 包内所有 `{{...}}` 都是故意保留的无效占位符；未替换前不要启用插件，不要声称已经安装成功。
> 本文不包含维护者的用户名、盘符、微信账号、群 ID、会话 ID、HWND/PID 或任何可用凭据。
> **DSH 版本要求：`>= 0.3.0-rc.4`。** 更旧版本没有经过验证，可能不提供右侧会话面板、`shell.overlay`、`sessionTitle` 或 `approval/request`，小窗 / 标题编号 / 审批信箱可能不可用。
> 这份文档对应 **V2.3（2026-12-25）**；代码注释、旧内部文档里出现 V2.2 的字样是同一轮基线，不是让你找另一个版本。

## 0. 交付目标与硬边界

安装完成后，用户应得到两个 DSH 插件：

1. `dsh-wechat-dock`：DSH 右侧会话面板下方的微信小窗；动态账号目录、只读消息、手动文字发送、显式附件复制。
2. `wechat-bridge`：把个人微信接入群的显式路由消息送到指定 DSH 对话，并支持 A 类正式回复回微信、E/F 审批信箱、多账号文字输出。

这不是一个只解压就能在“刚安装的 DSH”里运行的纯前端插件。新机器没有 Python、Node、`wechatauto` 或微信登录态时，必须先完成环境盘点与用户确认，再逐个补齐。缺少不可替代依赖时，停在对应阶段并明确报告；**禁止伪造发送成功、禁止把占位符改成维护者环境的值**。

### 安全约束

- 只在用户授权的 Windows 账号、工作区和微信会话上操作；不读白名单外聊天。
- 安装系统软件、接受管理员 UAC、运行需要交互桌面的 UI 自动化前，先向用户说明并取得同意。
- 不把日志、附件、manifest、数据库、会话记录、真实登记表、真实配置提交到 GitHub / Issue，也不在公开回复中输出。
- 不修改 DSH 的 `app.asar` 或微信程序文件；只安装本包和声明的前置依赖。

### 外部联动与边界（先看，不要乱装）

| 能力 | 依赖 | 包里有没有 / 你要做什么 |
|---|---|---|
| 微信数据库、GUI/UIA 发送、媒体 | **`wechatauto`**（第三方私有 Python 库：`WeChatDB`、`WeChatGUI`、`WeChatUIA`、`MediaDownloader`） | **本包不附带、不自动 pip**。必须自备；缺它无法完成真实收发，只能看源码/模板，不得写“已验收” |
| 两个插件运行环境 | **DSH `>= 0.3.0-rc.4`** 的插件宿主：`webServer`、`shell.overlay`、会话面板、`agents`、`sessionTitle`、工具注册、`approval/request` | 需要你装好 DSH。DSH 是宿主，不是第三方“小窗插件”；旧版本可能缺接口，先升级，不要改 `app.asar` |
| 语音转写（可选） | DSH profile 中的 **`dsh-voice-transcribe`**：`bin/vstt.mjs` + Node + SenseVoice 模型 | **不附带**。没有它就标“语音转写不可用”；不装模型也可以继续用文字、图片等其余功能 |
| 小窗玻璃/主题外观 | **`wallpaper-engine`** 插件提供的 CSS 变量（`--we-floaters-blur`、`--we-saturate`、`--we-glass-brightness`、`--we-glass-highlight`） | **可选**，只影响毛玻璃观感；没有时使用默认回退样式，不影响功能 |
| 会话标题 | DSH 自带 `sessionTitle` 服务；`dsh-session-title-llm` 只在 `source-policy.js` 中作为“环境注入类型”被识别 | 不是必需插件；不要为它强行改 DSH。自动登记的编号规则是 `wechat-bridge` 自己做的 |
| `dsh-im`、QQ 接入、V3 扩展 | 不存在于本版本 | **未实现**，不要按已有功能配置或写进验收 |

**本包内没有准备、必须自行配置的部分：**

- `wechatauto` 及其依赖；Python 3.12 x64 虚拟环境；微信客户端登录态。
- 所有 `{{...}}`：工作区根、Python/Node/语音 CLI 路径、主号/第二账号 wxid 与 DB 目录名、显示名、群名/room、DSH sessionId、WeChat 文件目录。
- 统一登记表 `state/registry/dialog-registry.json`（主表 + DSH 用户目录副本）里的账号授权、会话、对话编号。**不要从维护者机器抄真实登记表**，用 CLI 初始化并生成。
- 按账号输出白名单 `content/wechat-dock/account-output-targets.json`（缺文件 = 不允许任何账号后台输出，绝不回退通配）。
- 审批设置 `bridge/state/plugin/approval-settings.json`（`desktopMirrorDelayMs`）；审批功能总开关 / 通知回退时间在桥插件配置。
- 小窗隐藏状态：登记表 `conversations[*].status="hidden"`，由 `code_registry_cli.py hide-conversation` 持久化；不要手工删会话记录。
- 双台账 `bridge/state/worker/dock-outbound.json`、`bridge-outbound.json`：程序自动生成和维护，**不提交、不手改**。
- DSH profile 中两个本地 bundle、两个 `link:` 依赖和右侧会话面板布局。

## 1. 阶段 A：盘点机器（先只读）

确认并向用户简要报告：

| 项 | 要求 / 探测 |
|---|---|
| 操作系统 | Windows 10/11 x64，有交互式桌面会话，非锁屏/纯 SSH |
| DSH | **至少 `0.3.0-rc.4`**（以 `DeepSeek Harness.exe` 的 ProductVersion/FileVersion 或应用“关于”为准）；已安装、桌面能打开；确认版本、profile 目录、插件安装/重载入口。低于该版本先请用户升级 |
| 微信 | Windows 微信 4.x 桌面版，已登录**用户本人主号**并初始化；仅手机微信不能运行本包 |
| Python | **CPython 3.12 x64**。`pilk` 语音解码轮子按 cp312 windows amd64 提供，不要混用 32 位/其他小版本 |
| Node.js | 只有部分命令行辅助 / 语音转写需要。可与 DSH 自带 Node 分离；没有 Node 时文字桥和小窗核心仍可安装，语音转写标不可用 |
| `wechatauto` | 必须提供兼容的 `WeChatDB`、`WeChatGUI`、`WeChatUIA`、`MediaDownloader`。**本包不分发也不 autopip 安装** |
| 语音（可选） | DSH profile 是否安装 `dsh-voice-transcribe`，找 `bin/vstt.mjs` 与可用 SenseVoice 模型；没有就标不可用 |
| 主题（可选） | 是否装 `wallpaper-engine` 等毛玻璃主题插件；没有不影响功能 |

如果 `wechatauto` 不可获得，直接告诉用户：“插件源码和配置可安装，但个人微信读写/发送依赖 `wechatauto`，当前机器无法完成真实验收。” 不要用其他数据库直读或自制发送器冒充它。

## 2. 阶段 B：为全新 DSH 补齐 Python 运行环境

仅当用户同意安装后执行。以下 `<WORKSPACE_ROOT>` 由用户选定，避免使用维护者原路径；建议用不含空格的独立目录。示例为 PowerShell：

```powershell
# 1) 没有 Python 3.12 时：安装当前用户范围的官方 CPython 3.12 x64
winget install -e --id Python.Python.3.12 --scope user

# 新开终端让 PATH/py launcher 生效，确认：
py -3.12 -c "import sys,struct; print(sys.version, struct.calcsize('P')*8)"
# 必须 3.12 且 64 位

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
- 语音依赖：若能找到 Node 可执行文件，设 `{{NODE_EXE}}` 与 `{{VSTT_CLI}}`；若 `dsh-voice-transcribe` 缺失，向用户说明只有语音转写不可用，不必装其模型，也不要为语音强行升级 DSH。
- `pywin32` 装完若 `import win32api` 失败，按 pywin32 官方说明执行其 postinstall；UAC 只在用户同意后处理。

## 3. 阶段 C：解压并放置插件

假设 GitHub 包解压目录为 `{{EXTRACT_DIR}}`，目标为 `{{WORKSPACE_ROOT}}`。把包内容按下列结构放置（不要额外套一层 `wechat-dock-V2/`）：

```text
<WORKSPACE_ROOT>/
  wechat-dock/                 # DSH 客户端 + host 插件，包名 dsh-wechat-dock
    code_registry.py           # 统一登记表（编号/账号/会话/备份）
    code_registry_cli.py       # 登记表命令行
    dock_accounts.py           # 联系人与会话目录生成
  bridge/plugin/               # host-only 桥插件 wechat-bridge
    approval-inbox.js          # E/F 审批信箱
    locale/                    # 中/英文案
  bridge/worker/               # Python 侧车与发送/附件代码
    account_output.py          # 按账号隔离的后台文字输出
    send_account_message.py    # 多账号输出测试 CLI
  config-templates/            # 脱敏配置模板（含登记表示例、输出白名单、审批设置）
  AI_INSTALL.md
  README.md
```

运行数据由程序创建在工作区下：

```text
<WORKSPACE_ROOT>/state/registry/              # 统一登记表主表、备份、操作日志、registry.lock
   dialog-registry.json
   backups/registry-*.json
   registry-events.jsonl
<WORKSPACE_ROOT>/content/wechat-dock/         # 小窗运行目录、send-mode、附件来源/索引
<WORKSPACE_ROOT>/bridge/state/                # 桥/worker 状态、outbox、审批状态、附件回执
   plugin/approval-settings.json              # 可选审批延迟设置
   plugin/approval-inbox.json                 # 程序自动生成的审批编号状态，不要手改
   worker/dock-outbound.json                  # 小窗手动发送台账（自动）
   worker/bridge-outbound.json                # A 类回复台账（自动）
<WORKSPACE_ROOT>/bridge/logs/                 # 插件日志
```

本包是源码，不是签名安装包；**不要在 GitHub 源码目录中直接写真实用户配置后提交**。应复制到用户自己的运行时工作区再适配。如果用户确实要把源码目录当工作区，提前说明 `.gitignore` 必须排除真实配置与全部运行状态。

## 4. 阶段 D：占位符与用户配置

在 `{{WORKSPACE_ROOT}}` 的代码与模板中搜索 `\{\{`（VS Code / ripgrep / PowerShell 均可），替换代码、YAML、JSON 与模板中的全部占位符。`AI_INSTALL.md` / `README.md` 里的说明性占位符不需要替换。

| 占位符 | 含义 / 获取方式 |
|---|---|
| `{{WORKSPACE_ROOT}}` | 当前机器绝对路径，Windows 反斜杠形式 |
| `{{EXTRACT_DIR}}` | 临时解压目录，仅安装过程使用 |
| `{{PYTHON_EXE}}` | 阶段 B 的 `$py` 绝对路径 |
| `{{NODE_EXE}}`、`{{VSTT_CLI}}` | Node 可执行文件、profile 下 `dsh-voice-transcribe/bin/vstt.mjs`；语音未安装时在报告里标不可用，并处理成明确的“未启用” |
| `{{USER_HOME}}`、`{{DSH_HOME}}` | 当前用户主目录与 `.dsh` 目录，由机器探测 |
| `{{WECHAT_FILES_DIR}}` | `xwechat_files` 根目录，从当前微信设置/文件管理确认 |
| `{{MAIN_WXID}}`、`{{MAIN_DB_ACCOUNT}}`、`{{MAIN_DISPLAY_NAME}}` | 主号 wxid、数据库目录名（wxid 加后缀）、登录显示名；由登录态与 `WeChatDB.get_self_info()` 核对，不照抄示例 |
| `{{SECOND_ACCOUNT_ID}}`、`{{SECOND_WXID}}`、`{{SECOND_DB_ACCOUNT}}`、`{{SECOND_DISPLAY_NAME}}` | **只在使用第二账号时**填；`SECOND_ACCOUNT_ID` 是你选的登记标识（如 `second`），其余由第二账号实际登录态/DB 核对。不用第二账号就删除相关样例并保持未登记，不要把占位符当真实 ID |
| `{{INBOUND_GROUP_NAME}}`、`{{INBOUND_ROOM_ID}}` | 接收显式 A/B 指令的接入群及 room（`...@chatroom`） |
| `{{REPLY_GROUP_NAME}}`、`{{REPLY_ROOM_ID}}` | 接收 A 类正式回复的群（输出群）；V2.3 默认与接入群相同，也可以在桥配置另指一个已授权群 |
| `{{LEGACY_DIALOG_SESSION_ID}}`、`{{MAIN_DIALOG_SESSION_ID}}`、`{{SESSION_ID_FOR_DIALOG_1}}` | 示例/兼容路由里的真实 DSH sessionId；新装没有指定会话时不要编造，先禁用/删除对应路由，安装后按登记表登记真实会话 |
| `{{SAMPLE_GROUP_*_NAME/ROOM}}`、`{{SAMPLE_CONTACT_*_NAME/WXID}}` | 只是示例会话/联系人；删除未用样例，换成用户授权列表或让小窗动态发现 |
| `{{DIALOG_1_TITLE}}` | 示例登记表里的对话标题 |

### 4.1 统一登记表（新版本主配置）

**权威文件**：`<WORKSPACE_ROOT>/state/registry/dialog-registry.json`；DSH 用户目录副本默认在 `~/.dsh/wechat-secretary/dialog-registry.json`（由 `WECHAT_REGISTRY_DSH_HOME` 或 `DSH_HOME` 决定）。桥与小窗共用这张表。

不要把模板直接猜着改；用 CLI：

```powershell
$py = '<PYTHON_EXE>'
$cli = '<WORKSPACE_ROOT>\wechat-dock\code_registry_cli.py'

# 首次：主表、副本、备份、日志全不存在时初始化（已存在时会拒绝覆盖，这是故意的）
& $py $cli init
& $py $cli status

# 登记主号账号（先填真实 wxid / DB account 目录名 / 登录显示名）
& $py $cli upsert-account --id main --wxid '<MAIN_WXID>' --db-account '<MAIN_DB_ACCOUNT>' --label '<MAIN_DISPLAY_NAME>'
# 要第二账号才登记；没有完成的账号不要标 authorized+|enabled+|logged+
& $py $cli upsert-account --id '<SECOND_ACCOUNT_ID>' --wxid '<SECOND_WXID>' --db-account '<SECOND_DB_ACCOUNT>' --label '<SECOND_DISPLAY_NAME>' --unauthorized --disabled --unlogged

# 已存在的顶层对话可以导入（1–9999）；新对话在 DSH 标题生成时自动登记
& $py $cli import-dialog --session '<SESSION_ID>' --code '<N>' --title '<标题>'
& $py $cli status
```

登记涉及两个**互不混用**的编号表：`dialogs`（1–9999 顶层人类对话代号，用户可见/可改，DSH sessionId 是真值）和 `conversations`（小窗内部会话键，绑定 `(accountId, username)`，不在界面显示）。只有主表和新副本都正常才继续；主表缺失时可 `recover`，**重号 / 归档占用 / 已删除墓碑未冷却 / 非顶层会话**一律拒绝分配，不要绕过。备份在 `state/registry/backups/registry-*.json`，操作日志 `state/registry/registry-events.jsonl`；这些是运行时私料，不要提交。

- 小窗会话目录由 `dock_accounts.py` 从当前授权账号的 `contact` + `get_sessions` 动态发现，隐藏状态随 `conversations.status` 保留。手动隐藏：`& $py $cli hide-conversation --id <内部会话键>`，恢复用 `unhide-conversation`。
- 归档/恢复/改号/删除冷却：`archive-dialog --code N`、`unarchive-dialog --code N`、`rename-dialog --from A --to B`、`delete-dialog --code N`（24 小时墓碑；`purge-tombstones` 需要桥状态无待处理/活动任务；不要手动清墓碑）。
- 旧 `dialogue-routes.json` / `dock-conversations.json` 仅为兼容路径/旧模块存在；**新版本不要再把它们当权威配置逐条抄**。不要在旧文档指导下只改 `dialogue-routes.json` 而不登记新表。

### 4.2 按账号输出白名单

把 `config-templates/account-output-targets.json` 复制到 `<WORKSPACE_ROOT>/content/wechat-dock/account-output-targets.json`，保留/填实 `main` 与（若启用）第二账号的白名单群名+room。**缺文件、损坏或空列表 = 不允许该账号后台输出**（不会回退成任意群）。每个账号必须先在登记表里 authorized+enabled+logged；首次安装没有第二账号时只留 `main` 项或删除其条目。

### 4.3 审批设置

- 将 `config-templates/approval-settings.json` 复制到 `<WORKSPACE_ROOT>/bridge/state/plugin/approval-settings.json`（目录不存在可建）。`desktopMirrorDelayMs` 默认 `3600000`：B/桌面原生待批超过 1 小时才镜像到微信；小程序测试时才临时调小，测后恢复正式值。
- 桥插件配置（`bridge/plugin/cordis.patch.yml` 或 DSH 插件设置）：`approvalEnabled`（默认 `true`）、`approvalDesktopMirrorDelayMs`（同 3600000）、`approvalNoticeFailoverMs`（默认 30000；**通知未确认发出时回退原生桌面的等待，不是用户回复超时**）。这些字段在 DSH 侧配置里改后重载桥。
- 审批编号 `F#` 永久递增、不循环；状态在 `bridge/state/plugin/approval-inbox.json`（程序自动维护），不要手改。

### 4.4 其余配置模板

| 模板 | 目标位置 | 说明 |
|---|---|---|
| `send-mode.json` | `<WORKSPACE_ROOT>/content/wechat-dock/send-mode.json` | `{"mode":"mirror"}` 默认；`dedicated` 为桌面二独立窗（小窗只读）。**全局开关**，不是逐账号 |
| `attachment-sources.json` | `<WORKSPACE_ROOT>/content/wechat-dock/attachment-sources.json` | 附件来源路径，先替换 `{{WORKSPACE_ROOT}}`、`{{DSH_HOME}}` |
| `dialog-registry.example.json` | 只作字段参考 | 不手改 revision；用 `code_registry_cli.py init/upsert-account/import-dialog` 生成正式表 |
| `dialogue-routes.json`、`dock-conversations.json` | 兼容/旧模块示例 | 新功能以登记表为准，不要把它们当主配置 |

以上模板复制/填写后不要把真实值写回 GitHub 包。用不到的 `{{SAMPLE_*}}` 条目删除而不是留着占位符。

## 5. 阶段 E：在 DSH 中安装/启用两个插件

1. 使用当前 DSH 版本的插件管理入口加载本地包目录（或按 profile 的 `link:` 本地依赖与 `dsh.profile.bundles` 顺序）：
   - `{{WORKSPACE_ROOT}}\wechat-dock`（包名 `dsh-wechat-dock`，含 DSH 浏览器 client 与 Python 侧车 host）；
   - `{{WORKSPACE_ROOT}}\bridge\plugin`（包名 `wechat-bridge`，host-only；它的 `files` 含 `approval-inbox.js` 与 `locale/*.json`）。
   若该版本通过 `include:` 路径/插件槽注册，用实际 UI/接口；不要照抄维护者 profile 的绝对路径。两个本地 bundle 的相对顺序：**桥在前、小窗在后**，都在 DSH 核心 web/desktop 包之后。不要把插件装进 DSH 自己的源码目录，也不要重复加载两份导致两个 worker。
2. 启用后重载一次宿主/相应插件。确认且只运行一份侧车：小窗 host 启动 `dock_worker.py`，桥 host 启动 `wechat_worker.py`。
3. 检查预期日志：
   - 小窗运行目录 `host.log` 出现 `dock-worker hello`；`worker.log` 出现 `dock-worker started` 与允许会话数量；`worker.stderr.log` 无重复崩溃。
   - 桥 `/bridge/logs/plugin.log` 出现 `worker READY` 与路由加载；`bridge/state/plugin/approval-inbox.json` 如启用审批会出现。
   - 桥从登记表读路由；如果主表不存在/无效，先按 4.1 初始化；不要先启动 worker 让它空转。
4. 在 DSH 里确认两个插件都已启用；若改了 `cordis.patch.yml` 的配置，需要重载或重新启用 bundle。**只改源码不重载不生效。**

## 6. 阶段 F：右侧会话面板与小窗可见性

小窗挂在 DSH 右侧会话面板里的 `shell.overlay` 区域；**如果当前版本的会话面板没显示，小窗不会凭空出现**。按下面顺序排查：

1. 确认 DSH 版本 ≥ `0.3.0-rc.4`、右侧会话面板已打开且宽度/高度足够；先调整窗口布局再看。
2. 确认 `dsh-wechat-dock` 已启用、client bundle 已生成并重载；`wechat-dock/host.log` 成功注册 `/wechat-dock/*` HTTP 路径，无 `webServer unavailable`。
3. 重载后如果仍不显示，检查浏览器控制台/日志中 `client.js` 是否报错；不要修改 `app.asar`、向页面注入假面板，也不要强行 `position: fixed` 绕过布局。
4. 若设置里没有会话面板控制项，**先向用户申请明确授权**后再用 DSH 正常界面操作打开/恢复面板；用户拒绝或界面打不开时，保留插件并明确报告“小窗依赖会话面板，当前未显示”，不算验收通过。
5. 期望看到右侧/右下深色圆角微信小窗，标题“微信小窗”，有连接状态/刷新按钮、账号菜单（玻璃样式）。能看账号菜单时检查当前账号状态；未授权账号显示不可用。

## 7. 阶段 G：功能与安全验收（必须实际做，分已通过/未通过/未验证）

1. **登记表**：`& $py $cli status` 无告警；主表与副本 revision 一致；`conversations`、`accounts` 符合预期。小窗 worker `worker READY`/状态正常；桥日志 `worker READY`。两个 worker 的数据库账号名要与自己的登录主号一致。
2. **编号与标题**：新建一个顶层 DSH 对话，等标题生成/轮末，看到自动分配四位代号并出现在标题后缀（窄侧栏可放到前面/末尾，但不能把编号截断）；**已存在会话**可用 `import-dialog` 或 `register-dialog` 导入，不能给子代理/内部会话发对外代号。
3. **入站/出站**：从接入群发 `A<代号>\n接入测试`：目标 DSH 收到带来源提示的消息；最终答复必须以 `C<代号>\n` 开头，接收群数据库有回声且日志 `OUTBOX SENT`；发 `B<代号>\n接入测试`：只在 DSH 收到与回复，接收群无新增。格式不对的消息不进模型。
4. **小窗**：显示已授权账号的目录（群/好友，屏蔽公众号等）；只读选择会话后加载最近消息；普通文字复制只进 DSH 草稿不发送；手动模式 `mirror` 可发文字，`dedicated` 下只读。
5. **附件**（仅主号）：点“下载/复制到 DSH 输入框”才落盘到 inbox；HTTP 响应的 MIME 要正确（图片不是 octet-stream），带 ETag；重复点击不重复解密读盘；只有 `.dat` 压缩档时按钮明确写“复制压缩图”/`mid-preview`，不得冒充原件；后来 `_h.dat` 原件落盘再点可升级为 original；无原件不自动去服务器拉。
6. **审批信箱**（需要 DSH 的 `approval/request` 应答器）：
   - A 轮次：微信收到 `E<代号>` 开头的审批通知 → 按同一通知逐行回复 `F<编号>:同意`（或 `拒绝`/`取消` 等整词）；仅该次请求生效，桌面等待自动消失，结果通知可回微信；不要用模糊句子测试授权。
   - B/桌面：先确认桌面原生审批卡片还在，**在延迟到期前桌面可批准**；默认 1h 后镜像到微信；镜像后桌面与微信均可回答、先答为准（微信先答撤销桌面等待，桌面先答使微信编号失效）。
   - 防重放：同一 `F` 重复发、早于通知/过期/已处理，只得到失效提示；格式错误一条整条不执行。测试需用户同意后针对真实工具审批做，不能伪造越权。
7. **多账号**：第二账号只验收文字读取、目录切换、独立窗文字输出；不能验收第二账号附件（未做多账号隔离）。独立输出窗状态按账号保存，回声来自该账号自己的 DB；主号仍用主号回执。第二账号未授权/未登录时界面不可选。
8. **不可见目标安全停手**：如果主窗镜像的当前可访问性树里找不到目标会话，应返回 `target_session_not_visible` 并保留待发，不滚动、不调用旧 `open_chat` 搜索、不猜坐标；恢复可见后再发。另实测 `main_switch_failed` 有界停止且恢复前台/鼠标。
9. **安全**：日志/状态/数据库/manifest/真实登记表/凭据不入库不上传；自动文本不调用旧 SetForegroundWindow/SendKeys；发送失败或有草稿保持排队，不重复发。
10. **最终报告**：包含 DSH 版本、Python/依赖是否补齐、微信版本与登录主号显示名（不回显敏感 ID）、两个插件/worker 状态、会话面板与小窗可见性、登记表/标题编号结果、已实际通过的验收项、未通过/未测试项。**没有真实完成的项目写“未验证”，不要把源码安装说成端到端可用。**

> 交接时的已知验证（2026-12-25）：回归逻辑覆盖了审批分组 E/F、专用窗回车重试/草稿恢复、不可见目标安全停手、附件原件升级、账号目录/桥出站等；实机验证过审批微信先答、独立输出窗长文本通知不重发、第二账号独立窗真实发送后主号回归。**这是维护者机器的结果，不是你在新机器上已通过的证明；全新安装必须按上面重验。**

## 8. 维护速查

- **新 DSH 对话**：运行时桥在 `session/title`（或轮末无标题兜底）自动 `register-dialog` 并编号；也可以用 `& $py $cli import-dialog --session '<id>' --code N --title '<title>'`。不要把子对话/子代理编号。标题回执写 `titleStatus`，失败保留 pending 由退避重试；编号始终保持。
- **改号/归档/删除**：`rename-dialog`、`archive-dialog`、`unarchive-dialog`、`delete-dialog`。归档保留号、撤路由并取消待注入/待发；删除先有 24 小时墓碑，释放前要桥无待处理/活动回合。不要手工调整 revision 或强行编辑已删除墓碑。
- **小窗会话隐藏**：`& $py $cli hide-conversation --id N` / `unhide-conversation --id N`；刷新目录不会重新出现已隐藏会话。
- **微信会话**：新会话由 `dock_worker` 同步（`(accountId, username)`），不要再用旧 `dock-conversations.json` 逐个填。手动登记 `register-conversation --account main --username <wxid/room> --name <显示名> --kind group|direct`。
- **附件**：默认显式点击/用户明确要求才下载；索引/资料库由 `attachment_registry.py`、`library.py` 管理。首次可 `reindex`；**第二账号附件未开放**，不要尝试给它造第二套 inbox。
- **路径/状态**：桥日志 `bridge/logs/plugin.log`；小窗 Python `content/wechat-dock/worker.log` 和 `worker.stderr.log`；宿主 `content/wechat-dock/host.log`。先看登记 `revision/status/titleStatus`，再看路由和 worker 状态。改配置自动留 `.bak`；配置文件损坏可能回退占位默认，读日志再重载，不盲目反复重启或 UI 自动化。
- **登记表恢复**：主表损坏/缺失可 `recover`（从副本/备份/日志里选最新合法）；恢复失败就停下报告，不能静默重排号或覆盖。备份目录、日志、数据库、inbox 与附件库原本就是私料，禁止提交。
- **外部插件**：`wechatauto`、`dsh-voice-transcribe`、`wallpaper-engine` 不在仓库里；`dsh-voice-transcribe` 缺失时语音转写不可用，`wallpaper-engine` 缺失只失去毛玻璃外观。`dsh-im`/QQ/V3 尚未实现。不要把维护者环境里的其它插件（主题、记忆、壁纸等）写成本包依赖。

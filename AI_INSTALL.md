# V2 安装与适配指南（给负责安装的 AI）

## 0. 你的任务

用户会告诉你：本人的主微信号（昵称/wxid）、用哪个微信群给 AI 发指令、用哪个群接收 AI 正式回复、以及希望接入小窗的群聊/联系人。你负责把本脱敏包适配到这台新电脑的 DSH + Windows 微信 4.x 环境并验证。代码里的 `{{...}}` 是故意留下的无效占位符；用户提供的值只写入本机，不要回传或打包。

本包不包含第三方 `wechatauto`、微信客户端、DSH 本体、语音模型或用户的任何真实数据。若新环境没有兼容的 `wechatauto`（提供 `WeChatDB`、`WeChatGUI`、`WeChatUIA`、`MediaDownloader`），先向用户说明依赖，不要伪造发送成功。

## 1. 先盘点环境

1. Windows 10/11，微信 4.x 桌面版已登录主号。
2. Python 虚拟环境：建议复用用户已有的 wechatauto 环境；本包按原形使用 `{{PYTHON_EXE}}`。至少 `psutil pywin32 uiautomation pillow pyvda pilk` 可安装；`wechatauto` 由用户提供。
3. Node.js：工具有内置模块，本包脚本用 `{{NODE_EXE}}`；语音转写用已安装的 DSH `dsh-voice-transcribe` CLI，位置 `{{VSTT_CLI}}`。没有它时文字/图片/视频/文件仍可用，语音复制会报缺失。
4. DSH 工作区：建议使用一个固定目录 `{{WORKSPACE_ROOT}}`；原实现是 `.../微信秘书`，代码多处会读取它下面的 `content/wechat-dock`、`bridge/state`、`bridge/logs`。
5. DSH profile 的 `AGENTS.md` 和插件管理方式，由你按新环境实际路径查清；不要照抄原机用户名。

## 2. 复制文件与装插件

假设工作区根为 `{{WORKSPACE_ROOT}}`：

- `wechat-dock/*` → `{{WORKSPACE_ROOT}}/wechat-dock/`
- `bridge/plugin/*` → `{{WORKSPACE_ROOT}}/bridge/plugin/`
- `bridge/worker/*` → `{{WORKSPACE_ROOT}}/bridge/worker/`
- `config-templates/dialogue-routes.json` → `{{WORKSPACE_ROOT}}/content/wechat-dock/dialogue-routes.json`
- `config-templates/dock-conversations.json` → `.../content/wechat-dock/dock-conversations.json`
- `config-templates/send-mode.json` → `.../content/wechat-dock/send-mode.json`（默认 `mirror`）
- `config-templates/attachment-sources.json` 仅作参考；首次运行 `attachment_registry.py list` 会创建真实配置与目录。

把 `wechat-dock` 注册为 DSH 的客户端/host 插件（原环境插件 id 类似 `include:wechat-dock`，包名 `dsh-wechat-dock`）；把 `bridge/plugin` 注册为 host-only 插件（名称 `wechat-bridge`）。按 DSH 插件管理方式启用并确认 host 日志出现 `dock-worker started`、bridge 日志出现 `worker READY`。不要同时启动两份 worker。

## 3. 必填占位符（全部要替换）

用 `rg -n "\{\{"` 搜索代码目录（`README/AI_INSTALL` 中的占位符说明本身不用改）。

| 占位符 | 含义 | 从哪里得到 |
|---|---|---|
| `{{WORKSPACE_ROOT}}` | 本包安装的工作区绝对路径，Windows 反斜杠形式 | 用户选择目录 |
| `{{PYTHON_EXE}}` | 运行 wechatauto 的 python.exe | 用户已有虚拟环境 |
| `{{NODE_EXE}}` | node.exe 路径 | 安装的 Node |
| `{{USER_HOME}}` / `{{DSH_HOME}}` | 用户主目录 / `.dsh` 目录 | 实际环境 |
| `{{WECHAT_FILES_DIR}}` | 微信文件目录，通常 `.../Documents/xwechat_files` | 微信设置 |
| `{{MAIN_WXID}}` | 主号 wxid | 用户/WeChatDB.get_self_info |
| `{{MAIN_DB_ACCOUNT}}` | 微信 DB 账号目录（wxid + 后缀） | `xwechat_files` 下实际目录 |
| `{{MAIN_DISPLAY_NAME}}` | 主号显示名 | 用户确认 |
| `{{INBOUND_GROUP_NAME}}` / `{{INBOUND_ROOM_ID}}` | 给 AI 发指令的群名 / `...@chatroom` | 用户指定；用 WeChatDB 核对 |
| `{{REPLY_GROUP_NAME}}` / `{{REPLY_ROOM_ID}}` | 接收 AI 正式回复的群 | 用户指定；也必须在白名单中 |
| `{{LEGACY_DIALOG_SESSION_ID}}` | 路由 100 绑定的真实 DSH 会话 ID | 用户指定或暂时禁用该路由 |
| `{{MAIN_DIALOG_SESSION_ID}}` | 路由 110 绑定的真实 DSH 会话 ID | 用户指定或先禁用，后续登记 |
| `{{VSTT_CLI}}` | dsh-voice-transcribe 的 vstt.mjs | 新环境 profile |
| `{{SAMPLE_GROUP_A_NAME/ROOM}}` 等 SAMPLE 项 | 只是白名单示例，删掉不需要的，填用户实际要接入的群/联系人 | 用户给名单后查 DB 确认 |

关键点：**桥的输入只认一个群**（`config.roomId`，即 `INBOUND_ROOM_ID`）；其他接入小窗的会话只是只读/复制或镜像模式下人工发送目标，不会自动变成 AI 的路由。正式 `C` 回复固定发 `REPLY_ROOM_ID`。

## 4. 登记表怎么填

### `dialogue-routes.json`

```json
{"version":1,"routes":{"100":{"sessionId":"真实的DSH会话ID"},"110":{"sessionId":"真实的DSH会话ID"}}}
```

或使用 `python wechat-dock/registries.py dialog add 120 session-真实ID`。三位数前两位是主对话号，末位 0 为主对话，1–8 为子代理汇报代号；子代号未建独立会话不要预建。新增后重载桥，日志应有 `[dialog 代号] baseline set`，并生成 `bridge/state/plugin/dialog-代号.json`。

### `dock-conversations.json`

每项 `{id, code, name, username, kind}`：`code` 两位小窗位号，`username` 是真实 wxid 或 room，`kind` 是 `group/direct`。可 `registries.py conversation add --id ... --code ... --name ... --username ... --kind ...`。启动会拿微信 DB 实际群名/昵称核对，不匹配会拒绝整个侧车，先修正再启动。

### 附件与资料库

首次点击或运行 `python wechat-dock/attachment_registry.py reindex` 会建立 SHA-256 索引；默认只读来源含 inbox、DSH attachments、`微信附件库`。用户随后可 `attachment_registry.py add "实际常用文件夹" --id 名称` 增加只读来源。`library.py organize` 把 inbox 已下载素材移入 `微信附件库/<类型>/<日期>/` 并更新 manifest。

## 5. 发送模式与窗口准备

- `mirror`：镜像主窗模式。主窗可被固定在所有桌面（`bridge/worker/main_mirror.py ensure` 用 pyvda `.pin()`），允许在草稿为空时自动切到回复群并后台提交；切群时主窗可能短暂到前台。小窗保留输入框。
- `dedicated`：独立输出窗模式。需要一个主号独立「回复群」聊天窗（微信主窗会话列表右键 →「独立窗口显示」），停在第二虚拟桌面，样式 `WS_EX_NOACTIVATE|WS_EX_APPWINDOW`。`send_mode.py apply dedicated` 会尝试用 `output_window.ensure_output_window(recover=True)` 打开/修复，并取消主窗跨桌面固定；界面上小窗标题旁按钮可直接切换。自动发送只走独立窗固定会话，不切群；小窗只读。
- 切模式/重开独立窗会驱动界面，先确保环境有交互桌面、微信未锁屏，并把前台与鼠标还原。不要全局 Hook、不要强制 TOPMOST 长留。
- `send-mode.json` 默认 `mirror`；两侧 worker 每次发送读取该文件，无需重启。

## 6. 验收清单（必须实际做）

1. `python wechat-dock/registries.py dialog list`、`conversation list` 无告警；两侧 worker 启动、DB 账号名一致。
2. 在入站群发送 `A<代号>\n测试`：对应 DSH 会话收到带通道提示的消息；最终答复必须以 `C<代号>\n` 开头，用户会在回复群收到且主号 DB 有回显。
3. 发送 `B<代号>\n测试`：只在 DSH 出现，回复群无新增。
4. 小窗：只读列表、文本复制到 DSH 输入框；在小窗点击有完整缓存的图片/视频/文件，检查 `inbox`/附件库落盘与 DSH 输入框文件；无完整档应得到明确失败提示而非长时间卡住。
5. 模式按钮切到独立：小窗输入框消失；独立窗只停在桌面二；自动回复仍到回复群。切回镜像：独立窗关闭、主窗恢复镜像，小窗输入恢复。
6. 隔离边界：桌面一自动文字仅当主窗在目标群可见后台发送，否则 outbox 保持 pending；绝不调旧 `SetForegroundWindow/SendKeys` 前台路径。
7. 日志检查：`content/wechat-dock/worker.log`、`bridge/logs/plugin.log`；`bridge/state/plugin/state.json` 的 outbox pending/sending 应为 0。输入日志不要发到公开处。

## 7. 日常使用与维护

- 用户手动微信回复直接在微信端发；小窗主要只读与复制。镜像模式下的小窗输入可用于给接入会话发纯原文；独立模式下输入关闭。
- 新对话接入：维护 AI 用 `registries.py dialog add` 加代号→sessionId，重载桥；告诉用户用 `A代号`/`B代号`。
- 新微信会话接入：`registries.py conversation add`，重载小窗；先用 DB 核对显示名。
- 素材：微信缓存完整档的小窗按钮可直接复制；只有缩略图/未下载时让用户手点微信下载后拖进 DSH，或保存到登记文件夹再 `attachment_registry.py add` / `reindex`。
- 改配置前自动有 `.bak`；配置损坏会回退内置默认但可能缺真实值，先看 worker 日志的 `[registry]` 或插件日志。

## 8. 安全边界

只操作用户授权的账号与会话；不读白名单外聊天内容；不上传用户数据；不把日志、manifest、账号目录放进安装包或反馈。自动媒体/原图前台操作默认停用，手动保存是推荐路径。不要把占位符替换成示例中的任意旧值——本包已经不包含原值。

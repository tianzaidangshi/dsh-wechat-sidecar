# 微信小窗与双向桥 V2.3（GitHub 脱敏源码快照）

这是 2026-12-25 的 V2.3 脱敏源码快照：**Windows 微信 4.x × DeepSeek Harness（DSH）** 的本地双向桥 + DSH 侧边微信小窗。

它不是微信官方 API，不是托管机器人，也不是解压即可运行的成品安装器。需要 Windows 10/11 x64、**DSH `>= 0.3.0-rc.4`**、Windows 微信 4.x、Python 3.12，以及你自己准备的 `wechatauto`（不在本仓库内，见下文「外部联动」）。安装由「安装 AI」按 [AI_INSTALL.md](AI_INSTALL.md) 完成；不要直接启用未替换的 `{{...}}` 占位符。

**本快照已去除个人账号、wxid、群名/room、DSH sessionId、真实登记表、日志、附件、截图和本机路径；配置里保留的 `{{...}}` 都是故意保留的无效占位符，原样不能工作。**

## 讨论 / Discussions

发布说明与技术文章见 [GitHub Discussions](https://github.com/tianzaidangshi/dsh-wechat-sidecar/discussions)。问题、安装记录和功能建议欢迎在那里回复；首篇为 [dsh-wechat-sidecar v2.3: a local WeChat 4.x <-> DeepSeek Harness bridge and sidebar dock](https://github.com/tianzaidangshi/dsh-wechat-sidecar/discussions/1)。

---

## 它能做什么

- **DSH 右侧微信小窗**：按当前账号动态列出联系人、群和摘要；只读显示选中的会话；普通文字可复制到 DSH 输入框；手动模式下可发纯原文；非文字附件支持显式下载 / 复制。
- **双向桥**：在接入群里发 `A<四位代号>` 或 `B<四位代号>`，消息进入对应 DSH 对话。A 类最终答复必须以 `C<同代号>` 换行开头，代码校验后发回配置的接收群；B 类只在 DSH 回复。
- **统一登记表与自动编号**：DSH 顶层对话自动登记 `1–9999` 四位代号，标题带编号；桥从登记表动态加载路由，不再需要每登记一个对话就改源码重启。
- **审批信箱（E/F）**：DSH 的正式工具/权限审批可直接在微信回复。A 轮次由宿主等待微信批准；B / 桌面直接发起的审批先保留原生桌面卡片，默认一小时后才镜像到微信，之后两条通道都有效、先答为准。
- **多账号目录与独立文字输出**：小窗可切换已登记账号；第二账号有自己的后台输出入口和白名单；目前第二账号仅开放账号目录读取与文字输出，**附件落盘/附件库未做多账号隔离**。
- **附件读取可靠性**：流式 MIME/ETag、页面内 LRU Blob 缓存（最多 48 MiB，单项 >32 MiB 不缓存）、粘贴到 DSH 输入框后的回执确认、独立输出窗回车丢失有限重试、压缩缓存明确标记为预览。

## 相对旧 V2 快照的变化（V2.3）

1. **四位编号、自动登记、标题同步**：`wechat-dock/code_registry.py`、`code_registry_cli.py` 管理对话编号、小窗会话内部编号、账号登记、备份/恢复、改号、归档、删除冷却；新顶层对话在标题生成时自动登记，标题后缀按窄侧栏估算宽度放在前面或末尾，避免编号被省略号截断。
2. **小窗动态目录与账号切换**：从当前账号联系人和会话摘要动态生成目录，只对选中的会话加载最近消息；隐藏状态持久化，不会因重新发现而重新出现；顶部玻璃账号菜单可切换已授权账号，切走会释放旧账号消息快照。
3. **审批信箱**：新增 `bridge/plugin/approval-inbox.js`。微信主路线 / 桌面路线规则见下文「审批信箱」。
4. **附件缓存与预览**：旧 `.dat` 只有压缩档时标为 `mid-preview`（按钮写“复制压缩图”），不冒充原件；微信后来落盘 `_h.dat` 后再次点击可升级为 `original`；本机没有完整档时不会自动去服务器拉，也不抢前台。
5. **第二账号独立窗与防串窗**：按登录显示名→PID→窗口身份解析，独立窗状态按账号保存；主号与第二账号各自 DB 回声；不可见目标会话直接 `target_session_not_visible` 保留待发，不滚动/不模拟搜索。
6. **输入 / 输出默认同群**：A 类正式回复和提示默认发回接入群（`outputGroupName` / `outputRoomId`，可在桥配置覆盖），不再是旧版固定投到另一个验收群。

## 一条消息怎么走

DSH 中每个顶层对话有四位代号（如 `110`）。在指定**接入群**发：

```
A110
帮我看看这个函数为什么报错
```

→ 送入登记为 110 的 DSH 对话。**A 类**最终答复由模型自己以 `C110` 换行开头，宿主校验通过后才发到输出群；缺少或写错前缀不入 outbox。

```
B110
读取一下
```

→ **B 类**只在 DSH 内回复，最终普通文字不外发。

- 新对话代号自动分配，也可以 `import-dialog` / `rename-dialog`；归档、删除有冷却期且不会自动重排别人的号。
- 旧的三位代号（如 `100`/`110`）仍可在迁移/旧配置兼容路径中出现；新登记统一按 1–9999 处理（界面显示不带前导零）。
- 接入群与输出群、白名单、账号等都在配置 / 登记表里，不写死在源码里；占位符由安装 AI 替换。

## 审批信箱（E/F）怎么回

`bridge/plugin/approval-inbox.js` 只处理 **DSH 正式工具/权限审批**，不靠点桌面控件、也不读截图。

- **A 轮次（最终要回微信）**：由宿主直接等微信批准；没有按分钟的设置超时、不持续烧模型 token。
- **B / 桌面直接发起**：先保留原生桌面卡片；默认超过 **1 小时** 仍无人处理，才把同一请求镜像到微信。到点前桌面可批准；到点后桌面与微信两条通道都有效，**先给出的有效结果为准**。
- 微信通知格式：

```
E110
F1:同意
F2:拒绝
F3:我的意见写在这里
```

首行必须是 `E<四位代号>`；每个请求一行 `F<编号>:<正文>`。**每个 F 独立决定；整条消息里任意一行格式错误，整条都不执行。** 同意/拒绝只接受整词白名单（如同意、可以、允许、拒绝、不行、取消等，完整词表见 `approval-inbox.js`），模糊句子只记录为判断不会自动授权。

- F 编号在本轮内永久递增、不循环；已处理/过期/早于通知的回复只返回失效提示，不重放。
- 微信先答会撤销原生桌面等待；桌面先答时微信编号立即失效，结果通知走同一后台发送器。
- 运行时延迟在 `bridge/state/plugin/approval-settings.json` 的 `desktopMirrorDelayMs`（默认正式值 `3600000`）；插件配置还可设 `approvalNoticeFailoverMs`（通知未确认发出时回退原生桌面，默认 30000ms，不是用户回复超时）与 `approvalEnabled`。
- **没装 DSH `>= 0.3.0-rc.4` 或宿主没有 `approval/request` 应答器时，审批信箱不可用**，仍走原生桌面审批。

## 小窗：目录、隐藏、发送与附件

- **动态目录**：从当前已授权账号的 `contact` 与 `get_sessions` 摘要生成，只读列出群与好友；公众号/服务号/系统号/非好友/已删除不进目录。点哪个会话才加载它的最近快照，隐藏的会话不展示。
- **账号**：必须在登记表 `accounts` 中有 `wxid`、`dbAccount`、`label`，且 `authorized=true`、`enabled=true`、`logged!=false` 才可选；切走会释放旧账号的数据库连接和消息正文缓存。第二账号需要自己登记并单独授权。
- **发送模式**：`mirror`（主窗在桌面二镜像发送文字；小窗可发文字）与 `dedicated`（桌面二独立回复窗，小窗只读）。全局开关在 `content/wechat-dock/send-mode.json`，**不是逐账号模式**。
- **附件**：只有显式点击“下载/复制到 DSH 输入框”或用户明确要求才落盘；落盘到登记 inbox。`.jpg/.png/.mp4/.pdf` 等按真实 MIME 流式提供，带 ETag。图片旧缓存只有压缩档时标 `mid-preview` / “复制压缩图”；后来原件落盘再点会升级为 `original`。
- **手动小窗发送**：仅 `mirror` 模式且该账号已适配时可用；第二账号在独立全局模式下小窗只读。

## 外部联动：跟哪些插件有关，哪些要自己准备？

| 功能 | 跟谁联动 | 本包有没有？ / 你要做什么 |
|---|---|---|
| 读微信数据库、UIA 发送、媒体 | **`wechatauto`**（第三方私有 Python 库，提供 `WeChatDB`、`WeChatGUI`、`WeChatUIA`、`MediaDownloader`） | **不包含、不自动 pip 安装**。必须自备可用版本；没有它无法完成真实收发，只能看代码与模板 |
| 两个插件本体 | **DSH 插件宿主 `>= 0.3.0-rc.4`**（`webServer`、`shell.overlay`、会话面板、`sessionTitle`、`agents`、工具注册、`approval/request`） | 需要你装好 DSH；旧版可能没有右侧会话面板/审批应答器导致小窗或审批信箱不可用。本仓库**不是** DSH 本体，也不改 `app.asar` |
| 小窗毛玻璃/主题 | **`wallpaper-engine` 主题插件**的 CSS 变量（`--we-floaters-blur`、`--we-saturate`、`--we-glass-brightness`、`--we-glass-highlight`） | **可选**，仅影响毛玻璃外观；没装就用默认回退值，不影响功能。不是运行依赖 |
| 语音转写（可选） | DSH profile 里的 **`dsh-voice-transcribe`** 插件：需要其 `bin/vstt.mjs` 与 SenseVoice 模型，由 Node 调用 | **本包不附带**。要语音转写须装该插件和模型，把 `{{VSTT_CLI}}`、`{{NODE_EXE}}` 换成实际路径；没装则语音转写标为不可用（消息仍显示 `[语音]`） |
| 会话标题相关 | DSH 内置 `sessionTitle` 服务；**`dsh-session-title-llm`** 只是 `source-policy.js` 中列为“环境注入、不算人类输入”的来源种类之一 | 不是必需插件；没装也能用 DSH 自带标题/兜底登记。若装了，其注入不会误当用户消息 |
| 其他被叫过的名字 | `dsh-im` 融合、QQ 接入、V3 扩展 | **本版本未实现，不在这个包里**；以后应作为独立适配层，不要按已有功能配置 |

**包内没准备、必须自行填/配的：**

- `wechatauto` 及其依赖（Python 3.12 x64 虚拟环境）；`wechatauto` 缺失时安装 AI 必须停在对应阶段并报告未验证。
- 所有 `{{...}}` 占位符：工作区根、Python/Node/语音 CLI 路径、主号/第二账号 wxid 与 DB 账号目录、群名/room、显示名、DSH sessionId 等。
- 登记表账号授权：`state/registry/dialog-registry.json`（主表）+ DSH 侧副本；用 `wechat-dock/code_registry_cli.py` 初始化和登记，不能把维护者真实登记表带进来。
- 按账号的正式输出白名单：`content/wechat-dock/account-output-targets.json`（模板在 `config-templates/`；缺文件=不允许任何账号后台输出）。
- 审批延迟：`bridge/state/plugin/approval-settings.json`（模板 `config-templates/approval-settings.json`）；`approvalEnabled`/`approvalNoticeFailoverMs` 在桥配置里。
- 小窗隐藏状态：在登记表 `conversations[*].status="hidden"`（由 `code_registry_cli.py hide-conversation` 写入），不要手工删记录。
- 双台账 `bridge/state/worker/dock-outbound.json` 与 `bridge-outbound.json` 由程序按 `<workspace>/bridge/state/worker/` 自动维护，**不要提交或手动改**。
- DSH profile 中两个本地 bundle、两个插件依赖（`link:` 到工作区），以及右侧会话面板的可见布局。

## 已知限制（当前版本，不是安装坏了）

- 仅 **Windows 10/11 + 微信 4.x + `wechatauto` + DSH `>= 0.3.0-rc.4`**；不附带第三方源码、模型、密钥，不保证跨微信/DSH 版本兼容。
- 主窗镜像发送遇到目标会话不在当前可见可访问树里，直接返回 `target_session_not_visible` 并保留待发；不会自动滚动或调用旧 `open_chat` 搜索。重新可见后再发。`mirror` 模式不保证完全无前台副作用。
- 独立输出窗是桌面二的 NOACTIVATE 窗；发文字后台，但发附件仍需显式前台交互；文档/图片原件没有本机缓存时不会自动下载，压缩缓存只是预览。
- **第二账号只验证了文字读取、目录切换与独立输出；附件落盘 / inbox / 附件库 / 附件发送没有多账号隔离，未开放**。双账号手动小窗发送只适用于非独立全局模式。
- 审批编号永久递增、不循环；隐藏随机令牌不能防旧回复串到新请求——旧编号未消费/过期即失效，不要试图把旧 F 回复到新请求。
- 最近前端“真实 MIME / 入框确认 / 内存缓存”已通过语法与逻辑检查，但缺少一次在最终界面上的大图真实点击验收；公开发布没有在全新机器上实测安装。
- 红包、合并转发、小程序等特殊消息未逐一适配。
- `dsh-im`、QQ 接入和 V3 能力均未实现。
- 个人项目，无 SLA、无安全审计；只在你授权的 Windows 账号和微信会话里使用，别用于骚扰、越权读聊天或规避风控。

## 快速开始

1. 下载本仓库 / Release，解压到你的工作区路径；这是源码与模板，不是成品。
2. 把 [AI_INSTALL.md](AI_INSTALL.md) 交给负责安装的 AI，让它先做环境盘点，逐项替换所有 `{{...}}`，再按步骤初始化登记表、配置白名单和审批设置、加载两个插件。
3. 未替换占位符前不要启用插件；不要沿用旧说明里的 `dialogue-routes.json` / `dock-conversations.json` 作为主配置（新版本以 `state/registry/dialog-registry.json` 为权威，旧文件只作兼容）。
4. 验收记录分“已通过 / 未验证”；没在全新机器跑过就说没跑过。

## 许可

GPL-3.0，见 [LICENSE](LICENSE)。第三方依赖（`wechatauto`、`dsh-voice-transcribe`、`wallpaper-engine` 等）不在仓库内，其使用/再分发条款请自行核对。

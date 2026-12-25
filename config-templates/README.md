# 配置模板说明（V2.3）

这里的文件都是**脱敏占位模板**，不是真实运行配置。所有 `{{...}}` 都要由安装 AI 按 `AI_INSTALL.md` 替换成用户自己机器上核对过的值；真实文件不要提交回 GitHub。

| 文件 | 复制到 | 作用 |
|---|---|---|
| `dialog-registry.example.json` | 只作字段参考；正式表由 `wechat-dock/code_registry_cli.py init / upsert-account / import-dialog` 生成 | 统一登记表结构：对话编号（1–9999）、小窗内部会话键、账号授权、墓碑 |
| `account-output-targets.json` | `<WORKSPACE_ROOT>/content/wechat-dock/account-output-targets.json` | 按账号的正式文字输出白名单（群名 + room）。缺文件/空列表 = 不允许后台输出 |
| `approval-settings.json` | `<WORKSPACE_ROOT>/bridge/state/plugin/approval-settings.json` | 审批延迟 `desktopMirrorDelayMs`（默认 3600000 ms = 1h；B/桌面原生待批超过此时间才镜像微信） |
| `send-mode.json` | `<WORKSPACE_ROOT>/content/wechat-dock/send-mode.json` | `mirror`（默认，小窗可发文字）或 `dedicated`（桌面二独立窗，小窗只读）。全局开关，不是逐账号 |
| `attachment-sources.json` | `<WORKSPACE_ROOT>/content/wechat-dock/attachment-sources.json` | 附件来源目录（inbox / DSH attachments / 用户资料库） |
| `dialogue-routes.json` | 旧兼容路径，不推荐手工维护 | 三位旧代号 → sessionId 的兼容样例。新版本以登记表为准 |
| `dock-conversations.json` | 旧兼容路径，不推荐手工维护 | 旧版小窗会话名单样例；V2.3 小窗目录从登记表 + 微信数据库动态发现 |

注意：

- `dialog-registry.example.json` 里的 `revision`、备份与事件日志由 CLI 维护，**不要手工伪造已登记状态**；请先 `code_registry_cli.py init`，再用 `upsert-account`、`import-dialog` 等写正式表。
- 不要为了省事把 `{{SAMPLE_*}}` 之类的样例群、联系人留在可运行的配置里。
- `bridge/state/plugin/approval-inbox.json`、`state/registry/registry-events.jsonl`、`bridge/state/worker/*-outbound.json` 等运行产物均由程序创建，不要从模板复制、不要入库。
- `storage` 下真实登记表、数据库、inbox、附件库、日志和截图属于私人数据。

# paseo-email

[English](README.md) | **中文**

适用于 [Paseo](https://paseo.sh) 的跨平台邮件客户端插件，支持 IMAP、POP3 与 SMTP 协议、AI 自动化、按需邮件翻译、自定义发件前缀、追踪器拦截以及离线防钓鱼外链检测。

<p align="center">
  <img src="assets/inbox-workspace-zh-CN.png" alt="邮件收件箱工作区，包含归档/垃圾邮件与远端订阅 IMAP 文件夹、邮件列表、带导出 EML 与打印的阅读操作栏及隐私拦截状态" width="100%" />
</p>
<p align="center">
  <img src="assets/privacy-inspector-zh-CN.png" alt="邮件隐私报告弹窗，展示已阻止的追踪器、外部图片域名与已清理的追踪链接" width="32.5%" />
  <img src="assets/compose-custom-sender-zh-CN.png" alt="编写邮件弹窗，支持仅 SMTP 域名账号与自定义发件前缀" width="32.5%" />
  <img src="assets/email-settings-zh-CN.png" alt="邮件设置弹窗，包含阅读与隐私开关以及 AI 技能权限级别与账号白名单配置" width="32.5%" />
</p>

## 安装

需要 Paseo `>= 0.21.3` 并开启守护进程插件：

```bash
paseo plugin add git:versun/paseo-email
```

## 核心特性

| 模块 | 能力说明 |
| --- | --- |
| **协议与多账号** | 支持 IMAP（含 RFC 2971 ID）、POP3（TLS/STLS）、SMTP 及仅 SMTP 发信模式（不收信），内置主流邮箱预设与收发独立登录用户名。 |
| **自定义发件前缀** | 支持在 catch-all 或自定义发信域名账号下以任意 `<前缀>@域名` 发信与回复，记住常用前缀并自动以纯地址发送。 |
| **工作区与布局** | Thunderbird 风格经典视图（上下分栏）与纵向视图（三栏）、表格与卡片列表、归档/垃圾邮件/自定义订阅 IMAP 文件夹与远端草稿同步、可选统一文件夹、快速筛选与批量管理。 |
| **阅读、打印与导出** | Paseo 沙箱 `HtmlFrame` 安全渲染，支持 `HTML` / 纯文本（`TXT`） / 原始 `EML` 源码切换、`Reply-To` 识别，桌面/网页端支持单封与多选合并分页系统打印（可另存为 PDF），并支持单封或批量导出 `EML`。 |
| **隐私与防钓鱼** | 始终开启追踪器拦截（像素、CSS 信标、`ping` 属性）与追踪链接清理，远程图片默认隐藏且可按需加载，并提供邮件隐私报告与离线可疑外链确认弹窗。 |
| **AI 邮件工具** | 内置 `email_*` Agent 工具与对话邮件附件源，默认向前台 Agent 开启，支持细粒度写操作权限、账号白名单、不可信内容边界与一键关闭。 |
| **自动化与翻译** | When-If-Then 邮件自动化规则、零 Token 关键词前置过滤、Safe Triage 或完整 Workspace Agent、运行历史，以及通过 Paseo AI 的单封手动翻译（不修改原始邮件）。 |
| **同步与快捷入口** | 后台轮询与 Paseo 原生新邮件通知、侧边栏未读角标、命令中心快捷项及 `/email [to@example.com]` 斜杠命令。 |
| **本地加密存储** | 账号凭据使用 AES-256-GCM 加密，与邮件缓存及附件一同保存在 `~/.paseo/plugin-data/paseo-email/`（`0o600` / `0o700` 权限）。 |

完整配置、数据流与限制说明请参阅 [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)。

## 本地开发

```bash
npm install
npm run check   # 类型检查 + 插件规范校验 + 跨平台 UI 审计 + 单元测试
```

目录结构：
- `index.server.ts` / `server/` — 守护进程邮件服务、IMAP/POP3/SMTP 客户端、MIME 解析、AES-256-GCM 存储与 EML 导出
- `index.client.tsx` / `client/` — 跨平台 React Native 界面、Web 专用适配（`client/web.ts`）与双语国际化（`en` / `zh-CN`）
- `shared/` — Zod RPC/设置契约、服务商预设、隐私与追踪器引擎及 HTML 安全清洗
- `assets/` — 插件图标（`icon.png`）及中英文界面示例图

## 许可证

[MIT](LICENSE)

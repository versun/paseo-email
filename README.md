# paseo-email

**English** | [中文](README.zh-CN.md)

Cross-platform email client plugin for [Paseo](https://paseo.sh) with IMAP, POP3, and SMTP support, AI automations, on-demand translation, custom sender prefixes, tracker blocking, and offline anti-phishing link checks.

<p align="center">
  <img src="assets/inbox-workspace.png" alt="Email inbox workspace with Archive, Spam, and subscribed IMAP folders, message cards, reordered reading toolbar with Print and Export EML, and privacy status pill" width="100%" />
</p>
<p align="center">
  <img src="assets/privacy-inspector.png" alt="Email Privacy Report modal detailing blocked trackers, external image hosts, and cleaned tracking links" width="32.5%" />
  <img src="assets/compose-custom-sender.png" alt="Compose modal with SMTP-only domain account and custom sender prefix selector" width="32.5%" />
  <img src="assets/email-settings.png" alt="Email Settings modal with Reading & Privacy toggles and AI Assistant permission and account whitelist controls" width="32.5%" />
</p>

## Install

Requires Paseo `>= 0.21.3` with daemon plugins enabled:

```bash
paseo plugin add git:versun/paseo-email
```

## What's included

| Area | Capabilities |
| --- | --- |
| **Protocols & accounts** | IMAP (with RFC 2971 ID support), POP3 (TLS/STLS), SMTP, and send-only SMTP accounts (`receiveProtocol: "none"`), with provider presets and separate incoming/outgoing login usernames. |
| **Custom sender prefixes** | Send and reply from any `<prefix>@domain` on catch-all or custom-domain SMTP accounts, with recent prefix history and bare-address sending. |
| **Workspace & layouts** | Thunderbird-inspired Classic (top/bottom) and Vertical (3-column) layouts, Table and Cards message lists, Archive/Spam/subscribed IMAP folders with move & remote Drafts sync, optional Unified Folders, quick filters, and batch actions. |
| **Reading, print & export** | Sandboxed `HtmlFrame` rendering, plain-text (`TXT`) and raw `EML` source views, `Reply-To` awareness, system print (including Save as PDF and merged batch printing on desktop/web), and single or batch `EML` export. |
| **Privacy & security** | Always-on tracker blocking (pixels, CSS beacons, `ping` attributes) and tracking-link cleaning, remote images hidden unless explicitly loaded, plus an Email Privacy Report and offline anti-phishing link confirmation. |
| **AI email tools** | Built-in `email_*` agent tools and a Composer email attachment source, enabled by default for foreground agents with granular write-action chips, per-account allowlists, untrusted-content boundaries, and an opt-out switch. |
| **Automations & translation** | When-If-Then email automation rules with zero-token keyword pre-filters, Safe Triage or full workspace agents, run history, and manual per-message translation through Paseo AI without modifying the original email. |
| **Shortcuts & sync** | Background polling with native Paseo new-mail notifications, sidebar unread badge, Command Center actions, and `/email [to@example.com]` slash command. |
| **Local storage** | Credentials encrypted at rest (AES-256-GCM) alongside cached messages and attachments under `~/.paseo/plugin-data/paseo-email/` (`0o600` / `0o700`). |

See [OVERVIEW.md](OVERVIEW.md) for full details on setup, settings, data handling, and limits.

## Development

```bash
npm install
npm run check   # typecheck + invariant/manifest lint + mobile UI audit + unit tests
```

Layout:
- `index.server.ts` / `server/` — daemon mail service, IMAP/POP3/SMTP clients, MIME parser, AES-256-GCM storage, and EML export
- `index.client.tsx` / `client/` — cross-platform React Native UI, web-only helpers (`client/web.ts`), and i18n (`en` / `zh-CN`)
- `shared/` — Zod RPC/settings contracts, provider presets, privacy/tracker engine, and HTML sanitization
- `assets/` — plugin icon (`icon.png`) and localized screenshots (`en` and `zh-CN`)

## License

[MIT](LICENSE)

# stickynote 功能缺口分析 + 路线图（2026-06-21）

> **✅ 已落地（2026-06-21 formatting batch）**：Link `⌘K`（+autolink/粘贴自动链接）、Highlight `⌘⇧H`、文字颜色（7 色+默认）、行内代码 `⌘E`、代码块 `⌥⌘C`、引用、分隔线 `⌥⌘-`、标题 1/2/3 `⌥⌘1/2/3`、复制为纯文本 `⌘⇧C`。字号 `⌘=`/`⌘-` 与折叠持久化此前已做。
> **✅ 已落地（0.4.4 / 0.5.0）**：Tags/labels（右键 标签…，多对多、跨设备同步；0.5.0 彩色 pill + 过滤条 + 列表行内 chip）、富列表行（类型图标 / 预览 / 相对时间 / 便签色条）、菜单栏 popover 卡片面板（取代原生托盘菜单，左右键皆开）、Search all notes（列表搜索匹配标题 / 正文 / tag）。
> **待办**：Find-in-note `⌘F`、List indent 键 `⌘]`/`⌘[`、Move list item、Duplicate `⌘D`、以及 P2 reminders/pin。
> **Link 已知限制**：`openOnClick:false`，链接只存样式不在编辑器内打开（避免点击劫持 webview）；"点击外部打开"需 opener 插件，列为小跟进。


> 来源：`sticky-feature-survey` workflow（11 agents，524 raw features across 5 angles）。
> 调研对象：Apple Notes / Apple Stickies / Microsoft Sticky Notes / Google Keep / Bear / Simplenote / Standard Notes / Notesnook / Notezilla / Zhorn Stickies + reddit/forum wishlist。
> 现状基线：`apps/desktop/src/sticky.ts` = StarterKit(history off) + TaskList + Underline + Placeholder + Collaboration + SnImage。
> **关键事实**：StarterKit schema 里 `Blockquote / Code / CodeBlock / HorizontalRule` 节点已存在，只是没有 UI / 快捷键 / menu wire-up — 这些是 ◐（schema 有、入口无），不是 ❌。

## 1. 缺口表

S=Tiptap mark/ext，M=新 node/schema，L=window/native/OS 或 sync/backend。

| Feature | 有此功能的 app | Category | 现状 | 建议快捷键 | 成本 |
|---|---|---|---|---|---|
| Find in note | Apple Notes, Bear, MS, Notezilla | search | ❌ | `Cmd+F` | S* |
| Insert link / hyperlink | Apple Notes, Stickies, Notion, Bear | other | ❌ | `Cmd+K` | S |
| Highlight text | Apple Notes, Bear, Standard Notes, Notesnook | formatting | ❌ | `Cmd+Shift+E` | S |
| Text color | Apple Notes, Stickies, Standard Notes, Notesnook | formatting | ❌ | (menu) | S |
| Inline code | Bear, Standard Notes, Notesnook | formatting | ◐ schema有无入口 | `Cmd+E` | S |
| Code block | Bear, Standard Notes, Notesnook | formatting | ◐ schema有无入口 | `Cmd+Opt+C` | S |
| Blockquote | Apple Notes, Bear, Notesnook | formatting | ◐ schema有无入口 | `Cmd+'` | S |
| Horizontal rule | Bear, Standard Notes, Notesnook | formatting | ◐ schema有无入口 | `Cmd+Opt+-` | S |
| Paste as plain text | Apple Notes, Notezilla | formatting | ❌ | `Cmd+Shift+Opt+V` | S |
| Copy whole note as plain text | MS Sticky Notes | export | ❌ | (menu) | S |
| List indent / outdent | Apple Notes, Keep, MS, Bear | lists | ◐ Tab有，无Cmd键 | `Cmd+]` / `Cmd+[` | S |
| Move list item up/down | Apple Notes, Bear | lists | ❌ | `Ctrl+Cmd+↑/↓` | S |
| Font size +/− | Apple Notes, Stickies, Bear | formatting | ✅ 已实现(per-note scale) | `Cmd+=` / `Cmd+-` | S |
| Heading levels (H1/H3) | Apple Notes, Bear, Notesnook | formatting | ◐ 仅H2 | `Cmd+Opt+1/2/3` | S |
| Find & Replace | Apple Notes, Stickies, Bear | search | ❌ | `Cmd+Shift+F` | S* |
| Window translucency | Apple Stickies, Zhorn | window-ux | ❌ | (menu) | L |
| Duplicate note | Apple Notes, Stickies | other | ❌ | `Cmd+D` | S |
| Auto-link typed URL | MS, Stickies, Notezilla | media | ❌ | (自动) | S |
| Text alignment L/C/R | Apple Notes, Stickies, Standard Notes | formatting | ❌ | `Cmd+{ \| }` | S |
| Table | Apple Notes, Bear, Notesnook | formatting | ❌ | `Opt+Cmd+T` | M |
| Tags / labels | Apple Notes, Bear, Keep, Notezilla | organization | ✅ 0.4.4/0.5.0 | 右键 标签…（彩色 pill + 过滤条 + 跨设备同步） | M |
| Date/time reminder | Notezilla, Keep, Standard Notes, Zhorn | reminders | ❌ | (UI) | L |
| Search all notes | 几乎全部 | search | ❌ | `Opt+Cmd+F` | M+ |
| Cross-device sync | 几乎全部 | sync | ❌ (core有未接) | — | L |
| Insert date/time stamp | Bear, Notezilla, Stickies | formatting | ❌ | `Shift+Cmd+0` | S |
| Clear formatting | Standard Notes, Notesnook | formatting | ◐ unsetAllMarks可调 | `Cmd+\` | S |
| Pin note to top | Apple Notes, Keep, Bear, MS | organization | ❌ | `Cmd+Opt+P` | L |
| Markdown 输入转换 | Bear, Notesnook, Notion | formatting | ✅ StarterKit自带 | (自动) | — |

\* Find-in-note 有 ext 但需自建高亮+导航 UI，实际偏 S→M。

## 2. 分级路线图

### P0 — 表桌必备
- **Insert link `Cmd+K`** (S) — 便签高频贴 URL，缺它是硬伤
- **Auto-link typed URL** (S) — `@tiptap/extension-link` autolink:true 顺带解决
- **Find in note `Cmd+F`** (S→M) — 长便签无法定位文字是基本可用性缺陷
- **Blockquote / Code / CodeBlock / HR 接入口** (S) — schema 已在，只差 menu+键
- **List indent/outdent `Cmd+]`/`Cmd+[`** (S)
- **Paste & match style** (S)

### P1 — 高价值常见
- Highlight `Cmd+Shift+E` (S) · Text color (S) · Inline code `Cmd+E` (S)
- Heading H1/H3 (S) · Duplicate note `Cmd+D` (S) · Move list item up/down (S)
- Copy whole note as plain text (S) · Insert date/time stamp (S) · Find & Replace (S→M)
- **Window translucency** (L) — Apple Stickies 招牌，便签气质强相关

### P2 — 加分 / 差异化
- Table (M) · ~~Tags/labels (M)~~ ✅ 0.5.0 · Centralized notes list/dashboard (L)
- Search all notes (M+) · Reminder/alarm (L) · Pin to top (L)
- Cross-device sync (L, core 已有未接) · Text alignment (S) · Markdown/txt 导出 (S→M)

## 3. Quick Wins（一个 formatting PR 可收口）
Link + Highlight + Text color + Blockquote/Code/CodeBlock/HR 接入口 + Heading levels + Copy plain
→ 全是 mark/ext + menu wire-up，一次拉满 Apple/Bear formatting parity 的 ~90%。
注：Yjs 协作下 font size / color 用 `TextStyle` mark 存属性，避免整段 zoom（当前 font size 是整便签 scale，可后续升级为按选区）。

## 4. 一句话结论
最高 ROI = 把 StarterKit 里没接入口的 Blockquote/Code/CodeBlock/HR + Link/Highlight/Text color/Heading levels/Find-in-note 一个 PR 补齐；**Translucency** 是唯一值得单独排期、强化"便签"身份的 L 级项；sync / 全局列表 / search-all / reminders 是 BUILD_PLAN M5 之后的 L 工程。

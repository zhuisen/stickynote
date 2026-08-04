# stickynote 功能缺口分析 + 路线图（2026-06-21）

> **✅ 已落地（2026-06-21 formatting batch）**：Link `⌘K`（+autolink/粘贴自动链接）、Highlight `⌘⇧H`、文字颜色（7 色+默认）、行内代码 `⌘E`、代码块 `⌥⌘C`、引用、分隔线 `⌥⌘-`、标题 1/2/3 `⌥⌘1/2/3`、复制为纯文本 `⌘⇧C`。字号 `⌘=`/`⌘-` 与折叠持久化此前已做。
> **✅ 已落地（0.4.4 / 0.5.0）**：Tags/labels（右键 标签…，多对多、跨设备同步；0.5.0 彩色 pill + 过滤条 + 列表行内 chip）、富列表行（类型图标 / 预览 / 相对时间 / 便签色条）、菜单栏 popover 卡片面板（取代原生托盘菜单，左右键皆开）、Search all notes（列表搜索匹配标题 / 正文 / tag）。
> **待办**：Find-in-note `⌘F`、List indent 键 `⌘]`/`⌘[`、Move list item、Duplicate `⌘D`、以及 P2 reminders/pin。
> **Link 已知限制**：`openOnClick:false`，链接只存样式不在编辑器内打开（避免点击劫持 webview）；"点击外部打开"需 opener 插件，列为小跟进。


> 来源：`sticky-feature-survey` workflow（11 agents，524 raw features across 5 angles）。
> 调研对象：Apple Notes / Apple Stickies / Microsoft Sticky Notes / Google Keep / Bear / Simplenote / Standard Notes / Notesnook / Notezilla / Zhorn Stickies + reddit/forum wishlist。
> 调研当时（2026-06-21）的基线：`apps/desktop/src/sticky.ts` = StarterKit(history off) + TaskList + Underline + Placeholder + Collaboration + SnImage。
> **当时的关键事实**：StarterKit schema 里 `Blockquote / Code / CodeBlock / HorizontalRule` 节点已存在，只是没有 UI / 快捷键 / menu wire-up — 故当时记为 ◐（schema 有、入口无）而非 ❌。**这四项此后均已接入口，表中已改为 ✅。**

## 1. 缺口表

S=Tiptap mark/ext，M=新 node/schema，L=window/native/OS 或 sync/backend。

| Feature | 有此功能的 app | Category | 现状 | 建议快捷键 | 成本 |
|---|---|---|---|---|---|
| Find in note | Apple Notes, Bear, MS, Notezilla | search | ❌ | `Cmd+F` | S* |
| Insert link / hyperlink | Apple Notes, Stickies, Notion, Bear | other | ✅ formatting batch | `⌘K` | S |
| Highlight text | Apple Notes, Bear, Standard Notes, Notesnook | formatting | ✅ formatting batch | `⌘⇧H`（实现用 H 非调研建议的 E） | S |
| Text color | Apple Notes, Stickies, Standard Notes, Notesnook | formatting | ✅ formatting batch | (菜单/右键，7 色+默认) | S |
| Inline code | Bear, Standard Notes, Notesnook | formatting | ✅ formatting batch | `⌘E` | S |
| Code block | Bear, Standard Notes, Notesnook | formatting | ✅ formatting batch | `⌥⌘C` | S |
| Blockquote | Apple Notes, Bear, Notesnook | formatting | ✅ formatting batch | (菜单/右键，无快捷键) | S |
| Horizontal rule | Bear, Standard Notes, Notesnook | formatting | ✅ formatting batch | `⌥⌘-` | S |
| Paste as plain text | Apple Notes, Notezilla | formatting | ❌ | `Cmd+Shift+Opt+V` | S |
| Copy whole note as plain text | MS Sticky Notes | export | ✅ formatting batch | `⌘⇧C` | S |
| List indent / outdent | Apple Notes, Keep, MS, Bear | lists | ◐ Tab有，无Cmd键 | `Cmd+]` / `Cmd+[` | S |
| Move list item up/down | Apple Notes, Bear | lists | ❌ | `Ctrl+Cmd+↑/↓` | S |
| Font size +/− | Apple Notes, Stickies, Bear | formatting | ✅ 已实现(per-note scale) | `Cmd+=` / `Cmd+-` | S |
| Heading levels (H1/H3) | Apple Notes, Bear, Notesnook | formatting | ✅ formatting batch | `⌥⌘1/2/3` | S |
| Find & Replace | Apple Notes, Stickies, Bear | search | ❌ | `Cmd+Shift+F` | S* |
| Window translucency | Apple Stickies, Zhorn | window-ux | ✅ 0.3.0 | `⌥⌘T` + 透明度 5 档 | L |
| Duplicate note | Apple Notes, Stickies | other | ❌ | `Cmd+D` | S |
| Auto-link typed URL | MS, Stickies, Notezilla | media | ✅ formatting batch | (自动，含粘贴) | S |
| Text alignment L/C/R | Apple Notes, Stickies, Standard Notes | formatting | ❌ | `Cmd+{ \| }` | S |
| Table | Apple Notes, Bear, Notesnook | formatting | ❌ | `Opt+Cmd+T` | M |
| Tags / labels | Apple Notes, Bear, Keep, Notezilla | organization | ✅ 0.4.4/0.5.0 | 右键 标签…（彩色 pill + 过滤条 + 跨设备同步） | M |
| Date/time reminder | Notezilla, Keep, Standard Notes, Zhorn | reminders | ❌ | (UI) | L |
| Search all notes | 几乎全部 | search | ✅ 0.4.4 | 管理器搜索框（标题/正文/tag） | M+ |
| Cross-device sync | 几乎全部 | sync | ✅ 0.2.0，0.4.0 加固 | 自建零知识 relay（见 `docs/DEPLOY.md`） | L |
| Insert date/time stamp | Bear, Notezilla, Stickies | formatting | ❌ | `Shift+Cmd+0` | S |
| Clear formatting | Standard Notes, Notesnook | formatting | ◐ unsetAllMarks可调 | `Cmd+\` | S |
| Pin note to top | Apple Notes, Keep, Bear, MS | organization | ❌ | `Cmd+Opt+P` | L |
| Markdown 输入转换 | Bear, Notesnook, Notion | formatting | ✅ StarterKit自带 | (自动) | — |

\* Find-in-note 有 ext 但需自建高亮+导航 UI，实际偏 S→M。

## 2. 分级路线图

### P0 — 表桌必备
- ~~**Insert link `Cmd+K`** (S)~~ ✅ 已交付
- ~~**Auto-link typed URL** (S)~~ ✅ 已交付
- **Find in note `Cmd+F`** (S→M) — 长便签无法定位文字是基本可用性缺陷
- ~~**Blockquote / Code / CodeBlock / HR 接入口** (S)~~ ✅ 已交付
- **List indent/outdent `Cmd+]`/`Cmd+[`** (S)
- **Paste & match style** (S)

### P1 — 高价值常见
- ~~Highlight (S) · Text color (S) · Inline code (S)~~ ✅ 已交付
- ~~Heading H1/H3 (S)~~ ✅ 已交付 · Duplicate note `Cmd+D` (S) · Move list item up/down (S)
- ~~Copy whole note as plain text (S)~~ ✅ 已交付 · Insert date/time stamp (S) · Find & Replace (S→M)
- ~~**Window translucency** (L)~~ ✅ 0.3.0 已交付

### P2 — 加分 / 差异化
- Table (M) · ~~Tags/labels (M)~~ ✅ 0.5.0 · Centralized notes list/dashboard (L)
- ~~Search all notes (M+)~~ ✅ 0.4.4 · Reminder/alarm (L) · Pin to top (L)
- ~~Cross-device sync (L)~~ ✅ 0.2.0/0.4.0 · Text alignment (S) · Markdown/txt 导出 (S→M)

## 3. Quick Wins（一个 formatting PR 可收口）
Link + Highlight + Text color + Blockquote/Code/CodeBlock/HR 接入口 + Heading levels + Copy plain
→ 全是 mark/ext + menu wire-up，一次拉满 Apple/Bear formatting parity 的 ~90%。
注：Yjs 协作下 font size / color 用 `TextStyle` mark 存属性，避免整段 zoom（当前 font size 是整便签 scale，可后续升级为按选区）。

## 4. 一句话结论
（2026-08-05 更新）本节原推荐的 formatting quick-wins、Translucency、sync、search-all **均已交付**（见上表 ✅）。当前最高 ROI 的剩余缺口 = **Find-in-note**（唯一还开着的 P0 项）+ P1 的 Duplicate note / Move list item / Find & Replace；reminders / pin-to-top / table 仍是 BUILD_PLAN M5 之后的 L 级工程。

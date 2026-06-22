# 第 12 章 — UI/UX 设计规格（对标 Apple Notes）

> stickynote — macOS + Windows 富文本便签 app。本章定义全部界面、交互、视觉 token 与可访问性规格，是"长什么样、怎么操作"的真值源。
>
> 本章严格服从上游：架构宪法 `docs/00-decisions.md`、产品规格 `docs/sections/01-product-spec.md`。凡涉及数据模型/同步/加密/存储/形态实现的取舍，本章只声明"UI 表现要什么"，不重新论证已锁定决策。任何与上游冲突的 UI 设计都视为 bug。
>
> 既定约束（本章必须吻合，不复述论证）：
> - **三类窗口**（产品规格 §3）：A 主面板（菜单栏/托盘下拉，只渲染 index doc，**不加载任何正文**）；B 便利贴窗口（无边框 always-on-top 小窗，每窗一个 Tiptap + note doc）；C 设置/配对窗口（普通窗口）。
> - **组织模型**：tag 优先（多对多）+ folder **单层**特殊 tag，**不做嵌套树**（S2）。
> - **富文本 must 集**：H1–H3 / 加粗 / 斜体 / 三种清单（无序 / 有序 / 勾选框 taskList）/ 贴图（blob 引用，非 base64）。
> - **MVP 砍掉**：表格 / KaTeX / 便签颜色同步（颜色降 should）/ 嵌套 folder（§5、§7）。便签颜色本身在 should，本章给出视觉规格但默认不出现在 MVP 截图。
> - **同步即 E2EE**，relay 只见密文；本地优先，离线全功能可用（产品原则 3/5）。

---

## §12.1 对标 Apple Notes 的 UI 要点清单（逐条带来源 + 借鉴/不照搬裁决）

下表逐条列出从 Apple Notes 及主流便签 app 提炼的 UI/UX 要点，每条标注来源 URL，并明确本 app **借鉴 / 改造 / 不照搬**的裁决与理由。裁决依据是产品规格的五条产品原则与上游决策。

| # | 参照来源 | 具体 UI/UX 要点 | 本 app 裁决 | 理由（绑定上游） |
|---|---|---|---|---|
| A1 | Apple Notes（[appleinsider](https://appleinsider.com/inside/ios-18/tips/inside-apple-notes---everything-you-need-to-stay-focused-flexible)、[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)） | **Pinned 区独立置顶**：pinned 便签固定在清单最上方一个独立 "Pinned" 分区，跨设备同步，不受"最近编辑"排序影响 | **借鉴** | 与 §4.5 `pinned` 标志 + 最近编辑排序（D2）完全一致；面板有独立 Pin 区 + 下方按 `updated_at` 倒序 |
| A2 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)、[apple discussions](https://discussions.apple.com/thread/255549891)） | **侧栏 = folders + Tags 浏览器**：folder 列表 + 底部 Tags 浏览器；点 tag 跨 folder 聚合显示 | **改造** | 借鉴"tag 跨容器聚合"，但**不照搬 folder 为主**——本 app tag 优先（S2），folder 只是单层特殊 tag。面板顶部用 tag 过滤条而非左侧 folder 树 |
| A3 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)） | **Smart Folders / 嵌套 subfolders**：拖 folder 进 folder 成子文件夹；Smart Folder 按 tag 自动聚合 | **不照搬** | 嵌套 folder = move-tree CRDT 噩梦（S2 明确排除）；Smart Folder 的"按 tag 聚合"用普通 tag 过滤即可替代 |
| A4 | Apple Notes（[appleinsider](https://appleinsider.com/inside/ios-18/tips/inside-apple-notes---everything-you-need-to-stay-focused-flexible)） | **格式工具栏在输入区上方**：标题/清单/表格/扫描内嵌在编辑上方工具条 | **改造** | 借鉴"工具栏贴近编辑区"；但便利贴 chrome 极简，工具栏默认隐藏、聚焦/选区时浮现（见 §12.2b/§12.5）。**砍表格**（§6） |
| A5 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)） | **# 内联打 tag**：正文里输入 `#work` 即成 tag，便签自动归入该 tag | **借鉴** | 与多对多 tag 模型契合；同时保留显式"加 tag"入口（便利贴底栏），双通道 |
| A6 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)、[appleinsider](https://appleinsider.com/inside/ios-18/tips/inside-apple-notes---everything-you-need-to-stay-focused-flexible)） | **per-folder 可选排序**：按创建/编辑日期或字母排序，逐容器配置 | **改造（简化）** | 默认全局"最近编辑倒序"+ Pin 区（D2/U5）；MVP 不做 per-tag 排序配置，降为 later |
| A7 | Apple Notes（[appleinsider](https://discussions.apple.com/thread/255549891)） | **侧栏可一键收起**（⌥⌘S / 标题栏方块按钮） | **借鉴** | 面板形态本就极简；提供 tag 过滤条折叠，键盘可达 |
| B1 | Bear（[bear.app/faq](https://bear.app/faq/)、[tapsmart](https://www.tapsmart.com/features/classics-bear/)） | **极致排版 + vertical rhythm**：自定义字体、标题/清单/正文的垂直间距精心调校，提升可扫读性 | **借鉴** | 富文本对标 Apple Notes 需要高质量排版；§12.3 token 体系定义字号阶 + 行高 + block 间距实现 vertical rhythm |
| B2 | Bear（[xda](https://www.xda-developers.com/bear-is-the-best-note-taking-app-and-its-not-even-close/)、[medium/gaborpinter](https://medium.com/@gaborpinter/bear-is-the-best-personal-note-taking-application-heres-why-ca542febcd60)） | **无干扰极简 chrome**：没有菜单栏/状态栏/巨大 CTA 按钮，图标克制 | **借鉴** | 完全契合产品原则 2"常驻而非占据"；便利贴只保留必要 chrome（§12.2c） |
| B3 | Bear（[xda](https://www.xda-developers.com/bear-is-the-best-note-taking-app-and-its-not-even-close/)） | **嵌套 tag + tag 自定义图标**（250+ icon，自动配图） | **不照搬** | 嵌套 tag 同样引入层级 CRDT 复杂度（与 S2 单层精神冲突）；tag 图标是 later 锦上添花，不进 MVP |
| C1 | Microsoft Sticky Notes（[learn.microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/5549158/how-to-pin-sticky-notes-on-top-of-other-applicatio)） | **便利贴 always-on-top + 标题栏 Pin 图标**（Win+Ctrl+T 切换置顶） | **借鉴** | 直接对应"钉到桌面"（§4.5、形态 B）；便利贴 chrome 含 Pin 图标 + 快捷键 |
| C2 | Microsoft Sticky Notes（[learn.microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/5854263/is-there-a-way-to-change-color-mode-in-sticky-note)） | **便签卡片配色 + 跟随系统 Light/Dark/Match Windows** | **改造** | 便签颜色降为 should（MVP 砍同步，§5）；但"主题跟随系统 light/dark/match"借鉴进 §12.6 |
| D1 | Google Keep（[support.google](https://support.google.com/keep/answer/6191044/label-color-or-pin-notes-android?hl=en)、[obsidian forum](https://forum.obsidian.md/t/plugin-keep-bases-view-google-keep-style-masonry-grid-layout-for-obsidian-bases/114852)） | **masonry 卡片网格**：便签以等距卡片网格瀑布流呈现 | **不照搬（主面板）** | 主面板是窄下拉面板（菜单栏形态），用**纵向列表**而非网格更合形态；网格留作 later 的"画廊视图"钩子 |
| D2 | Google Keep（[support.google](https://support.google.com/keep/answer/6191044?hl=en&co=GENIE.Platform%3DDesktop)） | **Pin / Color / Label 三件套**为核心组织 | **借鉴（部分）** | Pin（must）+ Label≈tag（must）借鉴；Color 降 should |
| D3 | Google Keep（[makeuseof](https://www.makeuseof.com/tag/google-keep-lists/)） | **勾选项交互**：勾选后划线 + **自动沉底**到已完成区，未完成留顶部；可缩进子项 | **改造** | 勾选划线借鉴；**自动沉底设为可选**（默认保持原位，避免便签里待办位置跳动惊扰用户）；缩进子项靠 taskList 嵌套 |
| E1 | Notion（[notion help](https://www.notion.com/help/writing-and-editing-basics)、[thomasjfrank](https://thomasjfrank.com/a-guide-to-editing-and-formatting-text-in-notion-notion-fundamentals/)） | **bubble menu（选区浮现工具栏）+ slash 命令 + markdown 输入法三通道** | **借鉴（精简）** | 借鉴选区 bubble menu + markdown 起始符（`#`、`-`、`[]`）；slash 菜单作 should（便签精简集块少，markdown + bubble 已够），不进 MVP |
| E2 | Notion（[notion help](https://www.notion.com/help/keyboard-shortcuts)、[vida.io](https://vida.io/blog/notion-shortcuts)） | **`[]`+空格 起头建勾选框；`#`/`##`/`###`+空格 建 H1–H3；`-`/`1.`+空格 建清单** | **借鉴** | 直接定义为 §12.5 的 Tiptap inputRules；与 must 富文本集一一对应 |
| E3 | Notion（[notion help](https://www.notion.com/help/guides/transforming-content-blocks-in-notion)） | **"Turn into" 块类型互转**（段落↔标题↔清单↔勾选框） | **借鉴（轻量）** | bubble menu 提供块类型切换；不做 Notion 那么全的 turn-into 菜单，限 must 集内互转 |
| F1 | Simplenote（[selecthub](https://www.selecthub.com/note-taking-software/simplenote-vs-bear-app/)） | **极简纯净、跨平台一致** | **借鉴（精神）** | 与产品原则"跨平台同一体验"一致；macOS/Windows 共用一套 token 与布局，仅系统字体栈与原生 chrome 差异 |

**总裁决**：本 app 的视觉与信息架构以 **Apple Notes 的轻富文本基线 + Bear 的排版/极简 chrome + Sticky Notes 的桌面便利贴形态**为三大锚点；**明确不照搬**嵌套 folder（A3）、嵌套 tag（B3）、masonry 网格作主视图（D1）、Notion 全量 slash/turn-into（E1/E3 取精简）。所有"不照搬"项都可溯源到上游约束（S2 单层、菜单栏窄面板形态、便签精简集）。

---

## §12.2 信息架构与三大界面 ASCII mockup

### 信息架构总览

```
菜单栏 / 托盘图标（常驻 · 无 Dock · 不抢 Alt-Tab · 图标反映全局同步态）
        │ 单击 / 全局热键
        ▼
┌─────────────────────────────────────────────┐
│  A. 主面板 Panel  ← 只读 index doc，零正文加载 │
│     搜索 · tag 过滤 · Pin 区 · 最近编辑列表     │
└───────┬─────────────────────────────────────┘
        │ 点列表项 / "钉到桌面"
        ▼
┌─────────────────────────────────────────────┐
│  B. 便利贴窗口 Sticky  ← note doc + Tiptap     │   多开 · always-on-top
│     标题 · 富文本正文 · 浮动工具栏 · 同步态      │
└─────────────────────────────────────────────┘

        ⚙ 设置/配对入口（面板底部齿轮）
        ▼
┌─────────────────────────────────────────────┐
│  C. 设置/配对窗口（普通窗口，按需开）           │
│     设备配对 SAS/QR · relay · 热键 · 主题 · 锁   │
└─────────────────────────────────────────────┘
```

### (a) 主面板 Panel（菜单栏/托盘下拉，宽 ~360px）

```
┌──────────────────────────────── 360 × 560 ─────────────────────┐
│  🔍 搜索便签…                                         ⌘F        │ ← 搜索框（标题搜索 must）
├────────────────────────────────────────────────────────────────┤
│  [全部]  [#work]  [#idea]  [#购物]  [📁 项目]   …  ⌄            │ ← tag 过滤条（横向滚动，含单层 folder）
├────────────────────────────────────────────────────────────────┤
│  📌 PINNED                                                      │ ← Pin 区（A1 借鉴，置顶独立分区）
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 周会待办                                    昨天  📌      │ │ ← 列表项：标题摘要
│  │ ☑ 发周报  ☐ 对账  ☐ 订会议室   #work               🟢 │ │   预览行 + tag chip + 同步点
│  └──────────────────────────────────────────────────────────┘ │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 灵感速记                                    周一  📌      │ │
│  │ Tauri 便签的桌面常驻形态…           #idea            🟢 │ │
│  └──────────────────────────────────────────────────────────┘ │
│                                                                │
│  RECENT  （最近编辑倒序 · updated_at DESC）                     │ ← 最近编辑排序（A6 改造为默认）
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 购物清单                                    14:32         │ │
│  │ ☐ 牛奶  ☐ 鸡蛋  ☐ 咖啡豆            #购物          ⟳  │ │ ← ⟳ = 同步中
│  └──────────────────────────────────────────────────────────┘ │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 读书笔记 · CRDT                            09:10          │ │
│  │ Yjs 的 XmlFragment 把 block 当一等公民…  #读书      ⚠  │ │ ← ⚠ = 离线/未上传 blob
│  └──────────────────────────────────────────────────────────┘ │
│                          ⋮（滚动加载更多）                      │
├────────────────────────────────────────────────────────────────┤
│  [＋ 新建]                    ⚡快速记 ⌃⌥N         ⚙ 设置      │ ← 底栏：新建 / 热键提示 / 设置入口
└────────────────────────────────────────────────────────────────┘
```

布局分区（自上而下）：① 搜索框（固定）→ ② tag 过滤条（横向滚动，"全部"为默认态）→ ③ 滚动区：Pin 区（有 pinned 才出现）+ RECENT 区 → ④ 底栏（新建 / 快速记热键提示 / 设置齿轮）。**面板不渲染任何便签正文字节**，列表项的"勾选框预览/正文摘要"全部来自 index doc 的标题摘要字段（D2 懒加载前提）。

### (b) 便利贴编辑视图 Sticky（无边框小窗，默认 ~300×360，可缩放）

```
┌──────────────────────────── 拖拽区(整条标题行可拖动窗口) ──────────┐
│ ●            周会待办                          📌  🎨  ⤢  ✕      │ ← 极简 chrome：标题(占位)/置顶/颜色/折叠/关闭
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  本周必须完成的事                              ← H2 标题样式       │
│                                                                  │
│  ☑ 发周报                                      ← taskItem checked  │
│  ☐ 对账单核对                                  ← taskItem 未勾     │
│  ☐ 订会议室                                                       │
│                                                                  │
│  备注：**对账** 找财务要 Q2 数据                ← 加粗 mark        │
│                                                                  │
│  ┌────────────────────┐                                          │
│  │   [ 内嵌图片缩略 ]   │  ← stickynote-blob://… (D3 引用,非base64) │
│  └────────────────────┘                                          │
│                                                                  │
│         ┌───────────────────────────────────────┐               │
│         │ H1 H2 H3 │ B I S `<>` │ • 1. ☑ │ 🔗 🖼 │ ← 浮动工具栏    │ 选区/聚焦时浮现(§12.5)
│         └───────────────────────────────────────┘               │
├──────────────────────────────────────────────────────────────────┤
│  #work  ＋tag                                  🟢 已同步 · 14:32  │ ← 底栏：tag chips / 加 tag / 同步态 + 时间
└──────────────────────────────────────────────────────────────────┘
```

布局分区：① 顶部 chrome 行（=窗口拖拽区，含占位标题 + Pin/Color/折叠/关闭，hover 才高亮，平时半透明）→ ② 正文区（Tiptap，标题用 heading 样式、勾选框、加粗、内嵌图片）→ ③ 浮动富文本工具栏（默认隐藏，选区或聚焦时浮现在选区附近，详见 §12.5）→ ④ 底栏（tag chips + "＋tag" + 同步状态指示 + 最后编辑时间）。**无显式保存按钮**，关窗即存（S5）。

### (c) 桌面便利贴"极简态"（无操作时的常驻形态）

```
┌─────────────────────────┐  ← 无边框 / always-on-top / chrome 几乎全隐
│ 购物清单                 │     hover 才浮出 chrome；平时只有内容
│ ☐ 牛奶                   │
│ ☐ 鸡蛋                   │
│ ☐ 咖啡豆                 │     右下角细微 resize 把手
│                       ⌟ │
└─────────────────────────┘
```

桌面常驻态遵循 Bear "无干扰 chrome"（B2）+ Sticky Notes "桌面卡片"（C1）：默认不显示工具栏/底栏/按钮，只呈现内容；指针 hover 进入窗口时顶部 chrome 与底栏淡入。always-on-top、记住位置/尺寸（位置存 index doc，should 同步）。

---

## §12.3 设计 token 体系（`--sn-*` CSS 自定义属性）

借鉴 erp-v2 的 `data-theme` 切换范式但**完全独立**（前缀 `--sn-`，避免与任何既有项目 token 冲突）。token 挂在 `:root`，深色主题由 `[data-theme="dark"]` 覆盖；`[data-theme="auto"]` 走 `prefers-color-scheme` 媒体查询（§12.6）。便利贴颜色（should）通过 per-window 的 `data-sn-color` 局部覆盖一组卡片 token，不污染全局。

### 配色 token（浅色 / 深色双主题）

| token | 浅色 (`:root`) | 深色 (`[data-theme="dark"]`) | 用途 |
|---|---|---|---|
| `--sn-bg-app` | `#f5f5f7` | `#1c1c1e` | 面板/窗口底色 |
| `--sn-bg-surface` | `#ffffff` | `#2c2c2e` | 卡片/列表项/编辑区表面 |
| `--sn-bg-surface-hover` | `#f0f0f3` | `#3a3a3c` | 列表项 hover |
| `--sn-bg-elevated` | `#ffffff` | `#3a3a3c` | 浮动工具栏/弹层 |
| `--sn-text-primary` | `#1d1d1f` | `#f5f5f7` | 正文/标题 |
| `--sn-text-secondary` | `#6e6e73` | `#a1a1a6` | 预览摘要/时间戳 |
| `--sn-text-tertiary` | `#a1a1a6` | `#6e6e73` | 占位符/禁用 |
| `--sn-accent` | `#0a84ff` | `#0a84ff` | 主强调（链接/聚焦环/选区） |
| `--sn-accent-weak` | `#d6ebff` | `#0a3a66` | 选区背景/tag chip 底 |
| `--sn-border` | `#e3e3e6` | `#3a3a3c` | 分隔线/输入框边 |
| `--sn-checkbox-done` | `#34c759` | `#30d158` | 勾选完成态 |
| `--sn-warn` | `#ff9f0a` | `#ff9f0a` | 离线/未上传告警 |
| `--sn-danger` | `#ff3b30` | `#ff453a` | 删除/冲突 |
| `--sn-sync-online` | `#34c759` | `#30d158` | 同步态：已同步 |
| `--sn-sync-syncing` | `#0a84ff` | `#0a84ff` | 同步态：同步中 |
| `--sn-sync-offline` | `#8e8e93` | `#8e8e93` | 同步态：离线 |
| `--sn-pin` | `#ff9500` | `#ff9f0a` | Pin 图标/旗标 |

便签颜色（should，per-window 覆盖 `--sn-bg-surface` + 配套 `--sn-text-primary`）：黄 `#fff8c5` / 粉 `#ffd9e0` / 蓝 `#cfe8ff` / 绿 `#d4f4dd` / 紫 `#e9ddff` / 灰 `#ececef`（深色下取各色低饱和暗化变体）。

### 字体 token（系统字体栈，不内嵌字体）

```css
--sn-font-ui:   -apple-system, BlinkMacSystemFont, "SF Pro Text",
                "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;   /* 界面 chrome */
--sn-font-body: -apple-system, BlinkMacSystemFont, "SF Pro Text",
                "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;   /* 便签正文 */
--sn-font-mono: ui-monospace, "SF Mono", "Cascadia Code",
                "Consolas", "Menlo", monospace;                          /* 行内代码/代码块 */
```

> macOS 落到 SF Pro，Windows 落到 Segoe UI Variable / Segoe UI，无网络依赖、无版权问题，符合"跨平台一致但尊重原生"（F1）。

### 字号阶 / 行高（实现 Bear 式 vertical rhythm，B1）

| token | 字号 | 行高 | 字重 | 用途 |
|---|---|---|---|---|
| `--sn-fs-h1` | 22px | 1.3 | 700 | heading level 1 |
| `--sn-fs-h2` | 18px | 1.35 | 600 | heading level 2 |
| `--sn-fs-h3` | 16px | 1.4 | 600 | heading level 3 |
| `--sn-fs-body` | 15px | 1.55 | 400 | 正文段落 |
| `--sn-fs-list` | 15px | 1.5 | 400 | 清单项 |
| `--sn-fs-meta` | 13px | 1.4 | 400 | 列表预览/时间戳 |
| `--sn-fs-chip` | 12px | 1.2 | 500 | tag chip |
| `--sn-fs-code` | 13.5px | 1.5 | 400 | mono 代码 |

### 圆角 / 间距 / 阴影

```css
/* 圆角 */
--sn-radius-sm: 6px;    /* chip / 输入框 / 勾选框 */
--sn-radius-md: 10px;   /* 列表项卡片 / 工具栏 */
--sn-radius-lg: 14px;   /* 便利贴窗口圆角 */

/* 间距阶（4px 基准） */
--sn-space-1: 4px;   --sn-space-2: 8px;   --sn-space-3: 12px;
--sn-space-4: 16px;  --sn-space-5: 24px;  --sn-space-6: 32px;
--sn-block-gap: 10px;   /* 正文 block 之间垂直节奏 */

/* 阴影 */
--sn-shadow-panel:   0 8px 28px rgba(0,0,0,.18);   /* 主面板下拉 */
--sn-shadow-sticky:  0 4px 16px rgba(0,0,0,.16);   /* 便利贴窗口 */
--sn-shadow-toolbar: 0 2px 10px rgba(0,0,0,.20);   /* 浮动工具栏 */
/* 深色下阴影更弱 + 加 1px 边框补层次 */
```

### 主题切换范式（独立于 erp，仅借鉴模式）

```html
<html data-theme="auto">   <!-- auto | light | dark，存设置，默认 auto 跟随系统 -->
```
```css
:root { /* 浅色 token */ }
[data-theme="dark"] { /* 深色覆盖 */ }
@media (prefers-color-scheme: dark) {
  [data-theme="auto"] { /* = 深色 token，跟随系统 */ }
}
/* 便签颜色：窗口级局部覆盖，不动全局主题 */
[data-sn-color="yellow"] { --sn-bg-surface: #fff8c5; --sn-text-primary:#3a3300; }
```

---

## §12.4 关键交互流（含视觉反馈）

### 新建便签

1. 面板底栏 `＋新建` 或 `⌘N`（面板聚焦时）→ 客户端离线生成 UUIDv7（S1），在 index doc 登记空条目（CRDT），立即打开一个便利贴窗 B 并聚焦正文。
2. 视觉：新条目以 120ms 淡入滑入 RECENT 区顶部；便利贴窗以 `--sn-shadow-sticky` 从点击点轻微缩放弹出。
3. 无"选笔记本/模板"中间步骤（产品原则 1，记录摩擦最小）。

### 全局热键快速记（⌃⌥N，跳过面板）

1. 任意 app 中按全局热键 → **不展开面板**，直接新建空便签 + 弹出便利贴窗 + 光标已就绪（目标 <300ms，U1）。
2. 视觉：便利贴直接出现在屏幕中央偏上，已聚焦；输入即记，关窗（`Esc` 或 ✕）即存。
3. 热键提示常驻面板底栏（`⚡快速记 ⌃⌥N`），可在设置窗 C 改键（should）。

### 勾选框点击

1. 点击 taskItem 前的方框 → `checked` 属性翻转，写入 note doc（Yjs update → Rust at-rest 持久化 → secsync 同步）。
2. 视觉：方框 200ms 内填充 `--sn-checkbox-done` 绿 + 显勾，文字渐变为 `--sn-text-secondary` 并加删除线（D3 借鉴的"划线"）。
3. **自动沉底为可选**（D3 改造）：默认勾选项**留在原位**（避免桌面便利贴上待办位置跳动惊扰）；设置里可开"已完成沉底"。
4. 跨设备：另一台设备同开该便签时，勾选状态由 CRDT 收敛一致（U3，无 LWW 丢失）。

### Pin / 取消 Pin（置顶清单，区别于"钉到桌面"）

1. 列表项 hover → 右侧出 📌 图标；或便利贴 chrome 的 📌；点击切换 index doc `pinned`。
2. 视觉：被 Pin 的条目以 150ms 移动动画上浮进 `📌 PINNED` 分区，图标染 `--sn-pin` 橙；取消则滑回 RECENT 按 `updated_at` 归位。
3. "钉到桌面"（always-on-top）是另一动作：便利贴 chrome 的 📌 切换窗口 always-on-top（C1，对应 Win+Ctrl+T 心智），图标点亮表示置顶；二者术语在 UI 文案上区分为"置顶列表"vs"钉在桌面"。

### 搜索

1. 面板 `🔍 搜索框` 或 `⌘F` → 实时过滤 index doc 标题摘要（标题搜索 must；正文全文搜索 should，仅本地解密索引、绝不上传）。
2. 视觉：输入即过滤，命中词高亮 `--sn-accent-weak` 底；与 tag 过滤条联用（tag + 搜索组合 should）。无结果显示空态插画 + "没有匹配的便签"。

### 撕下便利贴（从面板钉到桌面）

1. 面板列表项右键菜单 / hover 操作"钉到桌面"，或直接点列表项打开便利贴窗。
2. 视觉：便利贴从面板列表项位置"撕下"——一个轻微的卡片放大 + 阴影加深动画，落到上次记忆的桌面位置（位置/尺寸存 index doc，should 跨设备）。窗口即 always-on-top（可在 chrome 取消置顶）。
3. 多张可同时常驻（每张独立窗口 + 独立 note doc 会话，S4 `openDoc` 多路）。

### 同步状态视觉反馈（offline / syncing / synced / 冲突已合并）

| 状态 | 托盘图标 | 便利贴底栏指示 | 颜色 token |
|---|---|---|---|
| 离线 offline | 图标加灰色斜杠 | `⚠ 离线 · 本地已存` | `--sn-sync-offline` / `--sn-warn` |
| 连接中 connecting | 图标缓慢脉冲 | `⟳ 连接中…` | `--sn-sync-syncing` |
| 同步中 syncing | 图标旋转点 | `⟳ 同步中…` | `--sn-sync-syncing` |
| 已同步 synced | 图标实心常亮 | `🟢 已同步 · {time}` | `--sn-sync-online` |
| 冲突已合并 merged | 图标短暂闪一次绿 | `✓ 已自动合并`（3s 后淡出回"已同步"） | `--sn-sync-online` |
| 未上传 blob | 图标橙点 | `⚠ 图片待上传` + 图片处占位 | `--sn-warn` |

> CRDT 保证无"冲突需用户解决"（产品宪法第 8 条，无 LWW 丢数据），因此**不存在冲突解决弹窗**；"冲突已合并"只是一个非阻塞的正向反馈，告诉用户离线各改的两端已被 Yjs 自动收敛。这是与 LWW 系统在 UX 上的关键区别——本 app 永不向用户抛"保留哪个版本"。

---

## §12.5 富文本工具栏 ↔ Tiptap 扩展能力映射表

浮动工具栏（bubble menu，借鉴 Notion E1，选区/聚焦时浮现）按钮、对应 Tiptap extension/command、markdown inputRule、快捷键一一映射。**仅覆盖 must 集 + should**；表格/KaTeX 不在表内（§6 排除）。

| 工具栏按钮 | Tiptap extension | 触发 command | markdown inputRule（行首） | 快捷键 | 阶段 |
|---|---|---|---|---|---|
| H1 | `Heading` (`level:1`) | `toggleHeading({level:1})` | `# ` | `⌘⌥1` | must |
| H2 | `Heading` (`level:2`) | `toggleHeading({level:2})` | `## ` | `⌘⌥2` | must |
| H3 | `Heading` (`level:3`) | `toggleHeading({level:3})` | `### ` | `⌘⌥3` | must |
| 加粗 B | `Bold` | `toggleBold()` | `**text**` | `⌘B` | must |
| 斜体 I | `Italic` | `toggleItalic()` | `*text*` | `⌘I` | must |
| 删除线 S | `Strike` | `toggleStrike()` | `~~text~~` | `⌘⇧X` | should |
| 行内代码 `<>` | `Code` | `toggleCode()` | `` `text` `` | `⌘E` | should |
| 无序清单 • | `BulletList` + `ListItem` | `toggleBulletList()` | `- ` / `* ` | `⌘⇧8` | must |
| 有序清单 1. | `OrderedList` + `ListItem` | `toggleOrderedList()` | `1. ` | `⌘⇧7` | must |
| 勾选清单 ☑ | `TaskList` + `TaskItem` (`{nested:true}`) | `toggleTaskList()` | `[] ` / `[ ] ` | `⌘⇧9` | must |
| 链接 🔗 | `Link` (`openOnClick`) | `setLink({href})` | 粘贴 URL 到选区自动成链 | `⌘K` | should |
| 代码块 | `CodeBlock`（或 lowlight 高亮） | `toggleCodeBlock()` | ` ``` ` | `⌘⌥C` | should |
| 贴图 🖼 | `Image`（`src=stickynote-blob://…`，D3） | `setImage({src})` 经 blob 上传管线 | 粘贴/拖入图片触发 paste/drop handler | — | must |
| 块类型互转 | 上述节点 | `setParagraph()` / `toggle*`（E3 轻量 turn-into） | — | — | should |

工具栏交互：选区非空时 bubble menu 在选区上方浮现（`--sn-bg-elevated` + `--sn-shadow-toolbar`）；当前激活的 mark/node 按钮高亮 `--sn-accent`。底层依赖 D1 锁定的 `y-prosemirror`：所有上述节点/mark 落在 ProseMirror schema，由 `y-prosemirror` 映射进 `Y.XmlFragment`，block 并发正确性由 Yjs XML 树原生覆盖（编辑器章承接实现）。贴图按钮不直接塞 base64——走 D3 blob 管线：图片 → 加密 blob → `stickynote-blob://<blobId>` 引用进 doc，自定义协议 handler 解密喂 `<img>`。

---

## §12.6 可访问性与响应式

### 窗口缩放 / 响应式

- **主面板**：固定窄宽（~360px），纵向滚动；不做多列网格（菜单栏形态约束，D1 借鉴否决项）。最小高度 320px，超出滚动。
- **便利贴窗口**：自由缩放，最小 200×160；正文区用 `--sn-fs-body` 固定字号 + 容器自适应换行；窄到极限时浮动工具栏改为底部停靠条而非选区上方浮现。
- **设置窗**：标准响应式表单，单列，最大内容宽 640px 居中。
- 所有尺寸用相对单位 + token，DPI 缩放（Retina / Windows 125–200%）由 webview 原生处理；图片缩略按容器宽约束、不撑破便利贴。

### 键盘导航

- **面板**：`⌘F` 聚焦搜索；`↑/↓` 在列表项移动，`Enter` 打开，`Space` 预览（later）；`⌘N` 新建；`Tab` 在搜索→tag 条→列表→底栏间循环，焦点环用 `--sn-accent` 2px outline。
- **便利贴正文**：标准 ProseMirror 键盘行为；勾选框 `Space`/`Enter` 切换 checked（焦点在 taskItem 时）；`Tab`/`⇧Tab` 在清单内缩进/反缩进（taskList nested）。
- **全局热键**：唤起面板 + 快速记两个系统级热键（must），可在设置改键（should）。
- 所有交互元素可 focus、有可见焦点环；工具栏按钮带 `aria-label` 与 `aria-pressed`。

### 深浅色跟随系统 + 对比度

- `data-theme="auto"`（默认）经 `prefers-color-scheme` 跟随系统切换（C2 借鉴 "Match Windows"），也可在设置强制 light/dark。
- 文本对比度满足 WCAG AA：`--sn-text-primary` on `--sn-bg-surface` ≥ 4.5:1（浅/深双向已按 token 取值校准）；`--sn-text-secondary` 用于非关键信息 ≥ 3:1。
- 同步状态**不只靠颜色区分**：每个状态同时带图标/文案（`⚠`/`⟳`/`🟢`/`✓`），色盲可达。
- 勾选完成态除颜色外加删除线 + 勾形，不依赖单一绿色判别。
- 尊重 `prefers-reduced-motion`：开启时所有滑入/沉底/弹出动画退化为即时切换。

---

## crossRefs（本章与其它章的接口）

| 指向 | 关系 |
|---|---|
| **第 1 章 产品定义/规格**（`sections/01-product-spec.md`） | 本章是 §3 三类窗口、§4 功能清单、§7 MVP/should/later 切分的 UI 落地；列表项预览/Pin/排序/搜索/同步态全部映射 §4.1–4.9；不引入 §5 Non-goals 的任何 UI（无嵌套 folder/表格/KaTeX/Web 视图） |
| **第 3 章 外壳章**（待写） | nspanel/tray 形态、窗口生命周期、always-on-top 跨平台差异、失焦收起、桌面位置持久化的**实现**在外壳章；本章只定义这些行为的**视觉与交互表现** |
| **第 5 章 编辑器章**（待写） | §12.5 工具栏映射的 Tiptap schema、`y-prosemirror` 绑定、taskItem `checked` 落地、`stickynote-blob://` 协议 handler 的**实现**在编辑器章；本章定义按钮/快捷键/inputRule 的**契约** |
| **第 7/同步章**（待写） | §12.4 同步状态指示对应的 `SyncProvider`（S4）`status()`/`events` 事件流；本章定义状态→视觉的映射，事件来源在同步章 |
| **`00-decisions.md` 架构宪法** | 全章服从：D1（Yjs+Tiptap）、D2（index/note 懒加载 → 面板零正文）、D3（blob 引用非 base64）、S1（UUIDv7）、S2（tag 优先单层 folder）、S5（关窗即存）、第 8 条（无 LWW → 无冲突弹窗） |

## openIssues

1. **便签颜色与 MVP 的张力**：颜色降为 should（§5 砍同步），但 token 已备好（§12.3）。待定：MVP 是否允许**本地**改色（不同步）作为过渡，还是颜色整体 v1 再上？倾向后者以免 index doc schema 反复。
2. **勾选项"自动沉底"默认值**：§12.4 定为"默认留原位 + 设置可开沉底"（与 Keep D3 相反）。需小样本可用性验证桌面便利贴场景下哪个更不惊扰，再锁默认。
3. **主面板失焦自动收起**：产品规格 §3.2 标"可选"。若默认收起，需解决"点 tag 过滤/右键菜单导致短暂失焦误收"——待外壳章给出 nspanel 焦点事件粒度后定交互细则。
4. **浮动 bubble menu vs 固定工具栏**：§12.5 默认 bubble menu（Notion 式）；窄便利贴退化为底部停靠条。极窄窗（<220px）下两者都挤，是否改为"⌘/ 唤起命令面板"作兜底，留作编辑器章联调时定。
5. **正文全文搜索的 UI 边界**（should）：标题搜索 must 已定；全文搜索命中需在列表项展示正文片段高亮，但面板原则上"不加载正文"——需定一个"仅搜索期临时从本地明文索引取片段、不进 index doc"的折中，避免破坏 D2 懒加载不变量。
6. **同步态指示的节流**：频繁 update 时 `⟳ 同步中` 可能高频闪烁，需定 debounce（如 ≥300ms 才显示 syncing），避免视觉噪声——属同步章事件节流与本章共同约定。

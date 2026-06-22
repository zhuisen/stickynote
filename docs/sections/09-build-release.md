## 构建 / 打包 / 签名 / 发布

> stickynote — macOS + Windows 富文本便签 app（菜单栏/托盘常驻 + 桌面便利贴）。
> 本章承接 `00-decisions.md` 的"宪法条款"，落实已锁定栈（Tauri 2 / WKWebView+WebView2 / Tiptap / secsync / SQLCipher）在**本地开发 → 打包 → 签名 → 发布 → 自动更新**全链路上的具体可执行方案。面向单人开发者，务实、避免过度设计。
>
> 本章只负责"把代码变成用户机上能跑、能升级、信任锚正确的产物"。它**不设计**同步 relay/E2EE（那是同步章）、不设计编辑器（编辑器章），但它**承接两条上游硬约束的构建落地**：
> - S5 提出的"SQLCipher 必须在 Windows MSVC / cargo-xwin 目标上验证交叉编译链接通过"——本章把它列为**发布前 gating 验证项**（见 §6）。
> - 平台事实"Windows 不可假设 WebView2 预装、必须在安装器 bootstrap"——本章在 §3 落实。

---

### 0. 本章速览（一页纸）

| 环节 | 方案 | 关键命令 / 约束 |
|---|---|---|
| 本地开发 | `npm run tauri dev`，单平台原生跑 | macOS 上 dev 只跑 macOS；Windows 端用真机或 VM dev |
| macOS 打包 | `.app` + `.dmg`，**Developer ID 签名 + notarization** | 不用 ad-hoc（会致 TCC 反复弹窗，见 §2） |
| Windows 打包 | 从 macOS 交叉编译，**cargo-xwin + MSVC + crt-static** 出 `.exe` + NSIS `.msi/.exe` 安装器 | `RUSTFLAGS=-C target-feature=+crt-static`（**必须走 env var**，§3）；gnu 死路 |
| WebView2 | 安装器 **bootstrap WebView2 Runtime**，不假设预装 | NSIS `webviewInstallMode = downloadBootstrapper` |
| 版本规范 | Release = `X.Y.Z`（唯一被 tag/CI/发布）；本地 build = `X.Y.Z+B`（B 只进产物名/About，**绝不进 manifest**） | npm 拒绝 4 段串，§4 |
| CI | GitHub Actions，macOS runner 同时出 mac + win（cargo-xwin），双产物一次发布 | §5，单 runner 省钱 |
| 自动更新 | `tauri-plugin-updater` + `latest.json` 托管在 **GitHub Releases**（不占自托管 VPS） | 签名 keypair 与 E2EE 密钥**完全无关**，§7 |
| 密钥管理 | 三套互不相关的 key（见 §8 密钥矩阵），全进 keychain / CI secrets，绝不进仓库 | §8 |

---

### 1. 本地开发（`npm run tauri dev`）

#### 1.1 工具链前置（一次性安装，macOS 主开发机）

```bash
# Rust + Tauri CLI（Tauri 2 用 npm 脚本调，无需全局装 tauri-cli）
rustup default stable
rustup target add x86_64-pc-windows-msvc        # Windows 交叉编译目标（§3 用）
rustup target add aarch64-pc-windows-msvc        # 可选：Windows on ARM

# 交叉编译 Windows 所需（§3 详述，dev 阶段先装好）
brew install llvm nsis                            # LLVM=cargo-xwin 的 clang-cl；NSIS=Windows 安装器
cargo install --locked cargo-xwin

# SQLCipher（S5 的 native 依赖）—— macOS 本地通过 libsqlite3-sys 的 bundled-sqlcipher 走，
# 无需 brew 装（见 §6 SQLCipher 集成），但 OpenSSL 头在某些 feature 组合下需要：
brew install openssl@3
```

`package.json` 脚本（产物名注入 `+B` 见 §4）：

```jsonc
{
  "scripts": {
    "tauri": "tauri",
    "dev": "vite",                                 // 前端单独跑（调 webview UI 时用）
    "tauri:dev": "tauri dev",                      // 全栈 dev：起 vite + 编译 Rust + 开窗
    "tauri:build": "tauri build",                  // macOS 本地打包
    "tauri:build:win": "node scripts/build-win.mjs" // Windows 交叉打包（§3 封装）
  }
}
```

#### 1.2 dev 的平台边界（务实约束）

- **`npm run tauri dev` 只能跑当前 OS 的原生 webview**：macOS dev = WKWebView，Windows dev = WebView2。**dev 不做交叉**——交叉编译只在打包阶段（cargo-xwin 出的 `.exe` 在 macOS 上无法运行/调试，WebView2 是 Windows-only）。
- 调试 Windows 行为：用一台 Windows 真机或 Parallels/UTM VM，在其上 clone 仓库跑 `npm run tauri dev`。单人开发者不必为此搭 CI，本地 VM 足够。
- macOS dev 时若涉及 keychain / tauri-nspanel（菜单栏）行为，**必须先把 app 用稳定身份签名一次**（见 §2.4），否则 dev 期间 TCC 也会反复弹——这是 ad-hoc 身份不稳定的直接后果。

#### 1.3 dev 期的同步/relay

dev 时 `SyncProvider`（S4）连本地或 staging relay；**构建配置不硬编码 relay 地址**——relay endpoint 走运行时配置（环境变量 / 用户设置），与构建产物解耦。这样同一份发布产物可指向不同 VPS，符合 S4"relay 可替换"的精神。

---

### 2. macOS 打包：签名 + notarization + `.dmg`/`.app`

#### 2.1 核心决策：用 Developer ID，不用 ad-hoc

| 方案 | TCC 行为 | 分发能力 | 成本 | 结论 |
|---|---|---|---|---|
| **ad-hoc**（`codesign -s -`，无证书） | **身份每次构建变 → TCC 权限反复弹窗**（keychain 访问、自动化权限每次重授） | 仅本机自用，Gatekeeper 拦其他机 | 免费 | ❌ 禁用（除 CI 占位，§5） |
| **Self-Signed**（自签证书） | 身份稳定 → TCC 只弹一次，**但** Gatekeeper 仍拦（其他机要右键打开/降级） | 自己几台机可用，外发体验差 | 免费 | ⚠️ 仅过渡 / 内测 |
| **Developer ID Application**（Apple Developer Program $99/yr） | 身份稳定 + **notarization 后 Gatekeeper 放行**，TCC 一次授权后稳定 | 任意 Mac 双击直接开 | $99/yr | ✅ 正式发布走这条 |

**结论**：正式发布走 **Developer ID Application 证书 + notarization**。这是唯一能同时解决"TCC 不反复弹"（身份稳定）+"别人机器能直接开"（Gatekeeper 放行）的方案。Self-Signed 仅作为还没买 Developer Program 时的过渡（自己几台设备内测），一旦要给任何外部用户就必须升 Developer ID。

> **为什么 ad-hoc 致 TCC 反复弹（上游 memory 已记，此处坐实根因）**：ad-hoc 签名的 code signing identity 不稳定（每次链接产物的 cdhash 变，且无 Team ID 锚定），macOS 的 TCC 数据库按"签名身份"记授权，身份一变 = 视为新 app = 权限作废重弹。stickynote 用 keychain 存 DEK（D4）、用 tauri-nspanel（菜单栏 Accessory），都触 TCC，所以这点对本 app 尤其致命。

#### 2.2 `tauri.conf.json` 的 macOS bundle 配置

```jsonc
{
  "bundle": {
    "active": true,
    "targets": ["app", "dmg"],
    "macOS": {
      "minimumSystemVersion": "11.0",
      "signingIdentity": "Developer ID Application: <Your Name> (<TEAMID>)",
      "hardenedRuntime": true,                       // notarization 必需
      "entitlements": "entitlements.plist",          // keychain / network 见下
      "providerShortName": "<TEAMID>"
    }
  },
  "app": {
    "macOSPrivateApi": true                            // tauri-nspanel/Accessory 菜单栏需要
  }
}
```

`entitlements.plist`（只声明本 app 真实需要的，最小权限）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>              <!-- WKWebView JS JIT -->
  <key>com.apple.security.network.client</key><true/>           <!-- 连 relay/blob/update server -->
  <key>keychain-access-groups</key>                              <!-- D4 的 DEK 存取 -->
  <array><string>$(AppIdentifierPrefix)com.stickynote.app</string></array>
</dict></plist>
```

> Hardened Runtime + `allow-jit` 是 WKWebView 跑 JS 的硬要求；少了 notarization 过但 app 启动崩。

#### 2.3 打包 + 签名 + notarization 流水（脚本骨架）

Tauri 2 的 `tauri build` 在配好 `signingIdentity` + 下列 env 后**自动**做签名与 notarization，无需手搓 `codesign`/`notarytool`：

```bash
# 签名身份从 keychain 取（证书已 import 到 login keychain）
export APPLE_SIGNING_IDENTITY="Developer ID Application: <Your Name> (<TEAMID>)"

# notarization 凭证（三选一，推荐 App Store Connect API key，最稳）
export APPLE_API_ISSUER="<issuer-uuid>"
export APPLE_API_KEY="<key-id>"
export APPLE_API_KEY_PATH="$HOME/.appstoreconnect/AuthKey_<key-id>.p8"
# 备选（Apple ID + app-specific password）：
# export APPLE_ID="you@example.com"
# export APPLE_PASSWORD="<app-specific-password>"
# export APPLE_TEAM_ID="<TEAMID>"

npm run tauri:build -- --target universal-apple-darwin   # 同时出 Intel+ARM 通用二进制
```

产出：`src-tauri/target/universal-apple-darwin/release/bundle/dmg/stickynote_X.Y.Z+B_universal.dmg`（已签名、已 notarize、已 staple）。

> **`universal-apple-darwin`** 需先 `rustup target add aarch64-apple-darwin x86_64-apple-darwin`。单二进制覆盖 Intel + Apple Silicon，省一条发布通道。

#### 2.4 Self-Signed 过渡方案（买 Developer Program 前）

```bash
# 一次性建自签证书（钥匙串访问 → 证书助理 → 创建证书，类型选"代码签名"）
# 然后用稳定身份签（关键：身份名固定 → TCC 不再每次弹）
export APPLE_SIGNING_IDENTITY="stickynote Self-Signed"
npm run tauri:build
# 注意：无 notarization，别人机器要右键→打开 一次，或 `xattr -dr com.apple.quarantine <app>`
```

此方案只解决"自己几台机 TCC 不反复弹"，**不解决外发**。一旦外发立即升 Developer ID。

---

### 3. Windows 打包：cargo-xwin + MSVC + crt-static（从 macOS 交叉，gnu 死路）

#### 3.1 为什么 gnu 是死路（上游 memory 坐实）

- Tauri 官方**只支持 MSVC target**（`*-pc-windows-msvc`）。`*-pc-windows-gnu` 工具链能编译过，但产物在目标机**无法运行**（WebView2 的 `windows` crate 绑定与 MSVC ABI 耦合，gnu ABI 下崩溃/找不到符号）——这正是上游 memory 记的"应用无法运行的根因"。
- 唯一正解：**cargo-xwin**（用 LLVM 的 `clang-cl` + 自动下载的 MSVC CRT/Windows SDK 在 macOS 上模拟 MSVC 工具链）+ **`crt-static`**（静态链 MSVC C 运行时 → 目标机**无需装 VC++ Redistributable**，自包含无 DLL 依赖）。

#### 3.2 关键陷阱：`crt-static` 必须走 RUSTFLAGS env var，不能写 `.cargo/config.toml`

> ⚠️ **已核实（2026-06）的硬坑**：在 `.cargo/config.toml` 的 `[target.x86_64-pc-windows-msvc]` 下写 `rustflags = ["-C", "target-feature=+crt-static"]` 会被 **cargo-xwin 忽略**（cargo-xwin 自己管 rustflags 注入，覆盖了 config 文件的 target-specific rustflags）。**必须用环境变量** `RUSTFLAGS="-C target-feature=+crt-static"`，否则静默退化成动态链 CRT → 目标机缺 DLL 跑不起来。这是个不报错的静默退化，发布前必须在干净 Windows 机验证（§6 gating）。

#### 3.3 Windows 交叉构建脚本（`scripts/build-win.mjs` 封装，固化所有 env）

```js
// scripts/build-win.mjs —— 一条命令出 Windows 安装器，把所有易漏 env 钉死
import { execSync } from "node:child_process";
import { computeBuildName } from "./version.mjs"; // §4

const TARGET = "x86_64-pc-windows-msvc";
const env = {
  ...process.env,
  // ★ crt-static 必须走 env var（cargo-xwin 忽略 config.toml 的 target rustflags）
  RUSTFLAGS: "-C target-feature=+crt-static",
  // LLVM 的 clang-cl 必须在 PATH 最前（brew install llvm 后）
  PATH: `/opt/homebrew/opt/llvm/bin:${process.env.PATH}`,
  // 多项目共享 SDK 缓存，免每次重下 ~1GB
  XWIN_CACHE_DIR: `${process.env.HOME}/.cache/xwin`,
};

execSync(
  `npm run tauri build -- --runner cargo-xwin --target ${TARGET} --verbose`,
  { stdio: "inherit", env }
);
console.log(`built: stickynote_${computeBuildName()}_x64-setup.exe`);
```

运行：`npm run tauri:build:win`。产出在 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/stickynote_X.Y.Z+B_x64-setup.exe`。

> **选 NSIS 不选 WiX/MSI**：NSIS（`.exe` 安装器）在 cargo-xwin 交叉路径上支持最好、自带 WebView2 bootstrap 模式（§3.4）、单人维护成本最低。WiX 出的 `.msi` 在交叉编译下更折腾且 WebView2 bootstrap 配置更繁。**默认只出 NSIS `.exe` 安装器**；若企业客户硬要 `.msi` 再单独加 WiX target。

#### 3.4 WebView2 Runtime bootstrap（不可假设预装 —— 调研 0-3 已证伪"Win11 预装/自动更新"）

`tauri.conf.json` 的 Windows bundle：

```jsonc
{
  "bundle": {
    "targets": ["nsis"],
    "windows": {
      "webviewInstallMode": {
        "type": "downloadBootstrapper",          // ★ 安装时从微软下载 WebView2 Runtime（若缺）
        "silent": true
      },
      "nsis": {
        "installMode": "perMachine",             // 或 "currentUser"（免管理员，单人用户友好）
        "languages": ["English", "SimpChinese"]
      }
      // 不设 "digestAlgorithm"/"certificateThumbprint" → 见 §3.5 不签 Windows 也能发
    }
  }
}
```

WebView2 安装模式四选一，本 app 的取舍：

| 模式 | 行为 | 安装器体积 | 取舍 |
|---|---|---|---|
| `downloadBootstrapper` | 安装时联网下载 Runtime（缺才下） | 最小（+~150KB） | ✅ **默认**：体积最小，绝大多数机能联网 |
| `embedBootstrapper` | 内嵌微软 bootstrapper，仍联网下载 | +~1.5MB | 备选：略大但不依赖 CDN 可达 |
| `offlineInstaller` | 内嵌完整 Runtime，离线可装 | +~150MB | 仅离线/内网客户要时用 |
| `skip` | 假设已装 | 0 | ❌ **禁用**：调研已证伪"必预装" |

> **gating**：发布前必须在一台**全新、没装过 WebView2** 的 Windows VM（如纯净 Win10 LTSC）上跑安装器，确认 bootstrap 真的拉下 Runtime 且 app 能起。这是 WebView2 bootstrap 的唯一可信验证（§6）。

#### 3.5 Windows 代码签名：先不签也能发，但用户会见 SmartScreen 警告

- **不签**（默认起步）：`.exe` 能跑，但 Windows SmartScreen 会弹"未知发布者"警告，用户点"更多信息→仍要运行"。**单人开发者起步阶段可接受**——不阻断安装，只是体验有摩擦。
- **签**（值得时再上）：需 Windows 代码签名证书。普通 OV 证书（~$200-400/yr）签后仍要积累 SmartScreen 声誉才消警告；**EV 证书**（~$300-600/yr，需硬件 token）即时获信誉、立刻无警告，但 EV token 在 macOS 交叉链路上**无法用**（要 Windows + 物理 token），得在 Windows 机或云签名服务（如 Azure Trusted Signing / SignPath）上签。
- **本 app 决策**：**起步不签 Windows**（省钱、交叉链路简单），把"买 Windows 签名证书 + 在 GitHub Actions Windows runner 或 Azure Trusted Signing 上签"列为 §10 待决项，等有真实用户量再上。**macOS 签名优先级远高于 Windows**（因 TCC 反复弹是功能性 bug，而 SmartScreen 只是警告）。

---

### 4. 版本规范（严格 SemVer：Release `X.Y.Z` vs 本地 build `X.Y.Z+B`）

#### 4.1 铁律

| 概念 | 形态 | 出现在哪 | 谁能改 |
|---|---|---|---|
| **Release** | `X.Y.Z`（3 段 SemVer） | git tag / CI / GitHub Release / `latest.json.version` / `tauri.conf.json.version` | **唯一被 tag/发布的串**；按批次发，bump 取批次内最大影响（X 架构 / Y 功能 / Z 修复） |
| **本地 build** | `X.Y.Z+B`（SemVer build-metadata） | **只**进产物文件名 + About 面板 | `B` 每次本地构建 +1，发版时重置为 0/不带；**绝不进任何 manifest** |

> **为什么 `+B` 绝不进 manifest**：npm（`package.json.version`）和 Tauri（`tauri.conf.json.version` → 进 `Info.plist` / Windows 版本资源 / `latest.json`）都**拒绝 4 段串或 build-metadata 进 manifest**——`1.2.3+5` 会让 `npm install` 报错、让 updater 的版本比较逻辑混乱（`+B` 在 SemVer 里被定义为**不参与版本优先级比较**，updater 可能判同版本不更新）。所以 `+B` 是**纯展示标签**，活在产物名和 About 里，永不进版本权威源。

#### 4.2 单一版本真值源 + `+B` 注入（`scripts/version.mjs`）

```js
// scripts/version.mjs —— X.Y.Z 单一真值在 tauri.conf.json；B 由本地计数器提供
import { readFileSync } from "node:fs";

// X.Y.Z 真值源：tauri.conf.json（package.json.version 用脚本同步成同值，见 release-cut）
export function releaseVersion() {
  const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
  return conf.version; // "X.Y.Z"，绝不含 +B
}

// B：本地构建计数器，存 .build-counter（gitignore），每次本地 build +1，发版重置
export function nextLocalBuild() {
  const f = ".build-counter";
  let b = 0;
  try { b = parseInt(readFileSync(f, "utf8").trim(), 10) || 0; } catch {}
  b += 1;
  writeFileSync(f, String(b));
  return b;
}

// 产物名 / About 用串：X.Y.Z+B（仅展示，不回写 manifest）
export function computeBuildName() {
  return `${releaseVersion()}+${nextLocalBuild()}`;
}
```

- CI 发布时**不带 `+B`**（CI 产物名 = `X.Y.Z`，因为 CI 构建即 release，B 重置）。
- 本地 dev/test 构建带 `+B`，About 面板显示 `1.2.3+7 (local)` 以区分"我手上这个本地构建"和"已发布的 1.2.3"。
- 用 `release-cut` 类脚本在发版时统一对齐 `tauri.conf.json.version`、`package.json.version`、git tag，检测版本漂移（三处必须一致才放行发布）。

---

### 5. CI（GitHub Actions）：macOS runner 一机出双平台

#### 5.1 拓扑决策：单 macOS runner 交叉出 Windows，省一个 runner

| 方案 | runner | 优点 | 缺点 |
|---|---|---|---|
| **A. 双平台 matrix**（macOS runner 出 mac + windows runner 出 win） | 2 | 各平台原生、最稳；Windows 可原生签名 | 2 个 runner、Windows 分钟数贵、要同步两套缓存 |
| **B. 单 macOS runner 交叉出双平台**（cargo-xwin 出 win） | 1 | 省 runner、一处缓存、复用本地已验证的交叉链路 | Windows 不能在此原生签名（§3.5 反正起步不签）；SQLCipher 交叉需验证（§6） |

**本 app 决策**：起步用 **B（单 macOS runner + cargo-xwin）**——因为 Windows 起步不签名（§3.5），交叉链路已在本地跑通，单 runner 最省。**待真上 Windows 签名（需 Windows runner + 证书）时再切到 A 的 matrix**。把这条切换列为 §10 待决项。

#### 5.2 发布 workflow 骨架（tag 触发 → 构建双平台 → 签 mac → 发 GitHub Release + `latest.json`）

```yaml
# .github/workflows/release.yml
name: release
on:
  push:
    tags: ["v*.*.*"]          # 仅 X.Y.Z tag 触发（与 §4 铁律一致：只有 Release 被 tag）

jobs:
  build-and-release:
    runs-on: macos-14         # Apple Silicon runner，出 universal mac + 交叉 win
    permissions:
      contents: write          # 建 Release 需要
    steps:
      - uses: actions/checkout@v4

      - uses: dtolnay/rust-toolchain@stable
        with:
          targets: aarch64-apple-darwin,x86_64-apple-darwin,x86_64-pc-windows-msvc

      - run: brew install llvm nsis
      - run: cargo install --locked cargo-xwin
      - uses: actions/setup-node@v4
        with: { node-version: 20, cache: npm }
      - run: npm ci

      # ── macOS：签名 + notarize（凭证从 secrets）──
      - name: Build & sign macOS
        env:
          APPLE_SIGNING_IDENTITY: ${{ secrets.APPLE_SIGNING_IDENTITY }}
          APPLE_API_ISSUER: ${{ secrets.APPLE_API_ISSUER }}
          APPLE_API_KEY: ${{ secrets.APPLE_API_KEY }}
          APPLE_API_KEY_PATH: ${{ secrets.APPLE_API_KEY_PATH }}
          # updater artifact 签名（§7，与 Apple 证书无关的第三套 key）
          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}
        run: npm run tauri build -- --target universal-apple-darwin

      # ── Windows：cargo-xwin 交叉（crt-static 走 env var）──
      - name: Build Windows (cross)
        env:
          RUSTFLAGS: "-C target-feature=+crt-static"   # ★ 必须 env var（§3.2）
          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}
        run: |
          export PATH="/opt/homebrew/opt/llvm/bin:$PATH"
          npm run tauri build -- --runner cargo-xwin --target x86_64-pc-windows-msvc

      # ── 用官方 tauri-action 建 Release 并自动生成/上传 latest.json ──
      - uses: tauri-apps/tauri-action@v0
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}
        with:
          tagName: ${{ github.ref_name }}
          releaseName: "stickynote ${{ github.ref_name }}"
          releaseDraft: true            # 先建草稿，人工 review 后手动发布
          includeUpdaterJson: true      # ★ 自动产出 latest.json（§7）
          args: ""                       # 产物已在上面构建，这里聚合上传
```

> 实务上常把"构建"与"建 Release/传 latest.json"合并到 `tauri-action` 一步（它内部能跑 build）。上面拆开是为了显式展示 Windows 交叉的 env 注入；单人项目可简化成一个 `tauri-action` step + 在 `with.args` 里传两个 target，但 **Windows 的 `RUSTFLAGS=crt-static` env 必须仍在 job env 注入**。

#### 5.3 SemVer gating（防呆）

在 release job 开头加一步：校验 `github.ref_name`（去掉 `v` 前缀）== `tauri.conf.json.version` == `package.json.version`，三者不一致直接 fail。防止"tag 了 v1.3.0 但 manifest 还是 1.2.0"的版本漂移（这会让 updater 行为错乱）。

---

### 6. 发布前 gating 验证清单（承接 S5 + WebView2 + crt-static 三个硬约束）

> 这是本章对上游约束的"还债"清单——以下三项**任何一项没过都不许发布**，因为它们是已知会静默退化、CI 绿但用户机崩的雷区。

| # | 验证项 | 为什么必须验 | 怎么验（具体动作） |
|---|---|---|---|
| G1 | **SQLCipher 在 Windows MSVC 目标链接通过 + crt-static 自包含**（S5 明列的构建章 gating） | SQLCipher 是 native（C）依赖，交叉编译 + 静态 CRT 是最易断的组合；断了 = 本地存储起不来 = app 砖 | `libsqlite3-sys` 用 `bundled-sqlcipher-vendored-openssl` feature（把 SQLCipher + OpenSSL 源码一起 vendored 编译，避免依赖目标机系统库）；交叉 build 通过后，**在干净 Win VM 跑 app 确认能开库读写** |
| G2 | **WebView2 bootstrap 在全新机真的拉下 Runtime**（平台事实，调研已证伪"必预装") | `downloadBootstrapper` 若 CDN 不可达 / 配置错，全新机上 app 白屏起不来 | 纯净 Win10 LTSC（从没装过 Edge/WebView2 的 VM）跑 `_setup.exe`，断点确认 Runtime 被装、app 正常起 |
| G3 | **crt-static 真的静态链了 CRT（没静默退化成动态）**（§3.2 的静默坑） | `.cargo/config.toml` 的 rustflags 被 cargo-xwin 忽略 → 静默退化动态链 → 目标机缺 VC++ DLL | 干净 Win VM（没装 VC++ Redistributable）跑 `.exe`；或 `dumpbin /dependents app.exe` 确认不依赖 `vcruntime140.dll`/`msvcp140.dll` |
| G4 | **macOS notarization staple 成功 + 别人机 Gatekeeper 放行** | notarize 失败但产物照出 = 用户双击被拦 | 把 `.dmg` 拷到另一台没开发环境的 Mac，双击直接开、无"无法打开"警告（`spctl -a -vvv stickynote.app` 应显 `accepted source=Notarized Developer ID`） |
| G5 | **自动更新端到端**（§7） | updater 签名 key 错 / `latest.json` 版本比较错 → 用户收不到更新或更新失败 | 装旧版 → 发新 tag → 确认 app 真弹更新并装成功（mac + win 各验一次） |

---

### 7. 自动更新（`tauri-plugin-updater` + GitHub Releases，与 VPS 解耦）

#### 7.1 拓扑决策：`latest.json` 托管 GitHub Releases，不占自托管 VPS

| 选项 | 托管 | 优点 | 缺点 |
|---|---|---|---|
| **A. GitHub Releases**（`latest.json` + 产物都在 Release assets） | GitHub | 免运维、免占 VPS 带宽/存储、`tauri-action` 自动产出 `latest.json`、CDN 加速 | 依赖 GitHub 可达 |
| **B. 自托管 update server（同 VPS 或另开）** | 自己 VPS | 完全自主、可做灰度/A-B | 要自己运维、占 VPS 资源、与 relay 职责混淆 |

**本 app 决策**：**A（GitHub Releases）**。关键理由——**自动更新与同步 relay 是两套完全独立的东西，绝不能混在同一 VPS**：
- 同步 VPS relay 只做 E2EE 密文中转（同步章），它**只见密文、不该知道版本/产物分发**；把 update server 塞进 relay 会让 relay 多一个明文产物分发职责，污染其"零知识"安全模型。
- update server 是公开明文分发（人人可下安装包），与 relay 的零知识定位天然冲突。**职责分离**：更新走 GitHub（公开 CDN），同步走自托管 VPS（零知识 relay）。
- 单人开发者用 GitHub Releases 免运维，`tauri-action` 一步产出并上传 `latest.json`。

> **若将来必须自托管 update**（如 GitHub 在某些地区不可达），把它做成一个**独立的静态文件服务**（nginx 托一个目录放 `latest.json` + 产物），**与 relay 进程/端口/信任域完全隔离**，不复用 relay 的任何密钥或连接。列为 §10 待决项。

#### 7.2 `tauri.conf.json` updater 配置

```jsonc
{
  "bundle": { "createUpdaterArtifacts": true },        // ★ 新 app 设 true（v1 迁移才用 "v1Compatible"）
  "plugins": {
    "updater": {
      "endpoints": [
        "https://github.com/<owner>/stickynote/releases/latest/download/latest.json"
      ],
      "pubkey": "<updater 公钥，npm run tauri signer generate 产出>"
    }
  }
}
```

`src-tauri/capabilities/main.json` 加权限（否则前端调更新报权限错）：

```jsonc
{ "permissions": ["updater:default", "updater:allow-check", "updater:allow-download-and-install"] }
```

#### 7.3 `latest.json` 结构（`tauri-action` 自动产出，理解即可）

```jsonc
{
  "version": "1.3.0",                          // 必填，等于 tauri.conf.json.version（X.Y.Z，无 +B）
  "notes": "New / Improved / Fixed 分组变更日志",
  "pub_date": "2026-06-19T00:00:00Z",
  "platforms": {
    "darwin-universal": {                       // mac universal
      "signature": "<.sig 文件内容>",
      "url": "https://github.com/.../stickynote_1.3.0_universal.app.tar.gz"
    },
    "windows-x86_64": {
      "signature": "<.sig 文件内容>",
      "url": "https://github.com/.../stickynote_1.3.0_x64-setup.nsis.zip"
    }
  }
}
```

> `signature` 来自构建时 `TAURI_SIGNING_PRIVATE_KEY` 对每个产物签出的 `.sig`；updater 用 `pubkey` 验签后才安装。**这把 updater 签名 key 与 Apple Developer ID 证书、与 E2EE group key 三者完全无关**（见 §8）。

#### 7.4 前端触发更新（极简，启动检查 + 手动检查）

```ts
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export async function checkUpdate(silent = true): Promise<void> {
  const update = await check();
  if (!update) return;                          // 已是最新
  if (silent) {
    // 静默下载装好，下次启动生效（便签 app 后台常驻，不打断）
    await update.downloadAndInstall();
  } else {
    // 用户主动"检查更新"时给确认 UI（略）
    await update.downloadAndInstall();
    await relaunch();
  }
}
```

> 便签是常驻 app，更新策略 = **后台静默下载、下次启动应用**，不弹窗打断用户写便签。

---

### 8. 代码签名 / 密钥管理（三套互不相关的 key —— 单人最易混的点）

#### 8.1 ★ 密钥矩阵：本 app 涉及三套完全独立的 key，职责绝不可混

| key | 干什么 | 谁签/验 | 存哪 | 丢了的后果 | 与谁无关 |
|---|---|---|---|---|---|
| **Apple Developer ID 证书 + notarization 凭证** | macOS 产物签名 + 公证（解决 TCC/Gatekeeper） | Apple 信任链 | 本机 login keychain；CI 用 `.p8` API key 进 secrets | 重新申请即可，旧产物不受影响 | 与更新签名、E2EE 全无关 |
| **Tauri updater 签名 keypair**（`TAURI_SIGNING_PRIVATE_KEY`） | 签每个更新产物，updater 端用 `pubkey` 验 → 防投毒更新 | 自建 minisign-like keypair | 私钥进 `~/.tauri/` + CI secrets；公钥进 `tauri.conf.json` | **灾难：丢了无法再给已装用户推更新**（pubkey 已嵌在用户端，换 key = 老用户全失联，只能让其手动重装） | 与 Apple 证书、E2EE 全无关 |
| **E2EE 同步密钥**（D4 的 DEK/KEK + S3 的 ED25519/X25519 group key） | 同步 E2EE + at-rest 加密 | secsync / 自建握手 | OS keychain（DEK）/ SQLCipher / 设备本地 | 走 D4 恢复矩阵重配对重建 | **与构建/签名/更新 100% 无关**——它是运行时安全，不进任何构建产物 |

> **单人开发者最易犯的错**：以为"签名"是一回事。其实 stickynote 有三套独立信任链。**尤其 updater 私钥丢失是不可逆灾难**——必须像对待最高机密一样备份（见 §8.3）。

#### 8.2 各 key 的存放规则（铁律：绝不进仓库）

```
仓库里：只有 .gitignore（含 *.key *.p8 .build-counter .env），零密钥、零证书。
本机：
  - Apple 证书 → login keychain（钥匙串访问导入 .p12）
  - updater 私钥 → ~/.tauri/stickynote-updater.key（chmod 600，gitignore 之外的目录）
  - E2EE → OS keychain（运行时生成，开发者本人也不该手动碰）
CI（GitHub Actions secrets）：
  - APPLE_SIGNING_IDENTITY / APPLE_API_ISSUER / APPLE_API_KEY / APPLE_API_KEY_PATH(base64)
  - TAURI_SIGNING_PRIVATE_KEY / TAURI_SIGNING_PRIVATE_KEY_PASSWORD
  - （E2EE key 永不进 CI——它不参与构建）
```

#### 8.3 updater 私钥的灾备（唯一不可逆的 key，单独强调）

- 生成：`npm run tauri signer generate -- -w ~/.tauri/stickynote-updater.key`（设强密码）。
- **离线备份私钥到至少两处独立位置**（如加密 U 盘 + 密码管理器附件），因为丢了 = 永远无法给已装用户推更新。
- 公钥（`pubkey`）进 `tauri.conf.json` 提交仓库（公钥公开无害）。
- **绝不**在生成私钥的同一台机做唯一存档；**绝不**进 git。

---

### 9. 端到端发布流程（单人 checklist）

```
1. 本地迭代：npm run tauri:dev（mac）/ VM 上 dev（win 行为）            ← B 计数器递增，仅本地
2. 批次攒够（§4 不per-tweak发版）→ 决定 Release 号 X.Y.Z（bump 取批次最大影响）
3. release-cut：对齐 tauri.conf.json.version + package.json.version = X.Y.Z；写分组 changelog
4. 本地预 gating（§6）：
   - G1 SQLCipher 交叉链接 + 干净 Win VM 开库
   - G2 全新无 WebView2 的 Win VM 跑安装器
   - G3 dumpbin 确认 crt-static（无 vcruntime 依赖）
   - G4 另一台 Mac 双击 .dmg 无 Gatekeeper 拦
   - G5 装旧版→更新到新版（mac+win）
5. git tag vX.Y.Z && git push --tags                                   ← 唯一触发 CI 发布的动作
6. CI（release.yml）：构建 universal mac + 交叉 win → 签 mac+notarize → 签 updater 产物
   → tauri-action 建 draft Release + 自动产 latest.json
7. 人工 review draft Release → 手动 Publish                            ← 草稿门，防误发
8. 验证 §6 的 G5 自动更新真生效；更新 dashboard/About 显示新版本
9. B 计数器重置（下个本地构建从 1 起）
```

---

### 10. 本章遗留待决问题（openIssues）

1. **Windows 代码签名上不上、何时上**（§3.5/§5）：起步不签（接受 SmartScreen 警告）。待真实用户量起来后决定走 OV/EV 证书 + 在 GitHub Actions Windows runner 或 Azure Trusted Signing/SignPath 上签——这会迫使 CI 从单 macOS runner（方案 B）切到双平台 matrix（方案 A）。
2. **SQLCipher 交叉编译的具体 feature 组合需实测落定**（§6 G1）：`bundled-sqlcipher-vendored-openssl` 是首选假设，但在 cargo-xwin + crt-static + Windows MSVC 三重组合下是否一次过未实测；这是发布前 gating 的最高风险项，须在真实 Win VM 上拍板（与 S5 的约束直接对应）。
3. **`+B` 本地计数器的多机一致性**：当前 `.build-counter` 是单机文件（gitignore）。多台开发机各自计数会冲突，但因 `+B` 只是本地展示标签、不进 manifest、不参与发布，影响可忽略；若将来想要全局递增的 build 号再议。
4. **是否需要自托管 update server 作 GitHub 不可达地区的 fallback**（§7.1）：默认只用 GitHub Releases。若用户主要在 GitHub 受限地区，需加一个**与 relay 完全隔离**的静态文件 update 服务——但绝不复用同步 relay 的进程/端口/密钥/信任域。
5. **universal macOS vs 分架构**：当前出 `universal-apple-darwin`（单产物覆盖 Intel+ARM，简单）。体积比单架构大；若体积敏感再拆 `aarch64` / `x86_64` 双产物 + `latest.json` 分平台条目。
6. **NSIS perMachine vs currentUser**（§3.4）：currentUser 免管理员、对个人用户友好；perMachine 多用户共享。默认建议 currentUser，待用户画像明确再定。

---

### crossRefs（本章依赖/影响的其它章节）

- **`00-decisions.md`（ADR）— S5**：本章把"SQLCipher 须在 Windows MSVC/cargo-xwin 验证交叉编译链接通过 + crt-static 自包含"落为 §6 G1 发布前 gating；这是 S5 显式甩给构建章的债。
- **存储章（S5）**：本章 §6 G1 依赖存储章选定的 `libsqlite3-sys` feature（`bundled-sqlcipher-vendored-openssl`）；存储章若改 SQLCipher 集成方式，本章交叉编译 gating 需同步更新。
- **同步章 / relay 章（S4 / D3）**：本章 §7 决策"自动更新走 GitHub Releases、与自托管 relay 完全解耦"，直接约束同步章——relay 绝不承担更新分发，保住其零知识定位。
- **加密章（D4 / S3）**：本章 §8 密钥矩阵明确"E2EE 密钥与构建/签名/更新三套 key 100% 无关、永不进构建产物或 CI"；加密章的 DEK/KEK/group key 生命周期与本章签名 key 生命周期是两套独立体系。
- **外壳章（tauri-nspanel / Accessory / tray）**：本章 §2.2 的 `macOSPrivateApi: true` + entitlements、§3.4 的 NSIS/WebView2 配置，是外壳章菜单栏/托盘形态能在签名产物上正确运行的前提（尤其 TCC 稳定身份对 keychain + Accessory 的影响）。
- **编辑器章（Tiptap）**：本章 entitlements 的 `allow-jit`（§2.2）是 WKWebView 跑 Tiptap/ProseMirror JS 的硬要求。

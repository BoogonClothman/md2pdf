# Agent Note: Electron 45 运行时升级与二进制预下载

Status: implemented

## 问题

升级前仓库锁定 Electron `37.10.3`（Chromium 138、Node 22），该主版本按[官方发布计划](https://releases.electronjs.org/schedule)
已于 **2026-01-14** 结束支持，长期停在 EOL 内核上意味着 Chromium 与 Node 安全补丁断供。用官方
npm registry 执行 `npm audit` 时，全树共有 20 条公告（1 critical、8 high），其中三条直接影响随应用
分发的运行时依赖：

- `electron`：命中 `<=42.11.15` 的高危公告区间；
- `dompurify`：锁文件为 `3.4.16`，命中 `<=3.4.18` 的清洗器绕过类 high 公告；
- `markdown-it`：锁文件为 `14.3.2`，命中 `<=14.3.2` 的二次复杂度 DoS high 公告，且项目开启了
  `html: true`（`src/shared/markdown.ts`），不可信 Markdown 可直接触达解析器。

同时升级不能只在 `package.json` 改一行版本号，因为 Electron 在 37→45 之间改变了二进制分发契约，
并且本项目恰好有一个依赖旧契约的 CI 步骤：

- Electron 42 起移除了 npm 包的 `postinstall` 二进制下载（见 [Electron breaking changes](https://github.com/electron/electron/blob/v45.0.0/docs/breaking-changes.md)），
  `npm ci` 完成后 `node_modules/electron/dist` 不存在；本仓库 CI 原本在 `npm ci` 后立刻对
  `node_modules/electron/dist/chrome-sandbox` 执行 `chown`/`chmod`，直接升级会让 Linux CI 在文件不存在时报错。
- 本机开发环境（Windows，Node v26.13.0）实测 Electron 37 的旧 `postinstall` 在下载完整、SHA-256
  正确的 zip 后会卡死在 JS 版 `extract-zip` 解压阶段，必须人工干预才能拿到可用 Electron。
- Electron 45 的 `PrintToPDFMargins` 类型只含 `top/bottom/left/right` 四个英寸数值字段，移除了旧代码
  `src/main/export.ts` 中 `margins` 对象里的 `marginType: 'custom'`，不处理则 `tsc` 直接失败；单纯删
  字段还需确认自定义边距在运行时不退回默认 1cm。

跨 8 个大版本升级会把 Chromium 从 138 换到 156，PDF 生成与渲染环境随之改变，因此必须把运行时升级
与排版 CSS/分页修复拆开，避免后续回归无法归因。

## 决策

### 版本选型

将 `electron` 升到当前 npm `latest` 稳定版 **`^45.8.2`**（lock 锁定 `45.8.2`；该二进制实测运行时栈为
Chromium `156.0.8078.159`、Node `24.24.0`），理由是该版本处于官方支持窗口内（计划支持至 2027 年 4 月），
比选即将到期的 43（计划 2027-01-04 EOL）或 44 覆盖期更长，且不是未发布稳定版的 46 beta。

配套依赖在同一变更内更新：

- `@types/node`：`^24.19.5`，与 Electron 45 内置的 Node 24 对齐（Electron 45 包自身的依赖也声明了
  `@types/node ^24.9.0`）；CI 继续使用 Node 24。
- `dompurify`：`^3.5.2`（lock `3.5.2`），修复上述 `<=3.4.18` 的 high 公告。
- `markdown-it`：`^14.4.0`（lock `14.4.0`），保持在 14.x 线升级，修复 `<=14.3.2` 的 DoS high 公告，
  同时保持与现有 `@types/markdown-it` 14.x 类型声明及 `@vscode/markdown-it-katex` 插件的既有兼容关系。
- `package.json` 的 `allowScripts` 删除已无意义的 `"electron@37.10.3": true`，只保留 `"esbuild@0.25.12": true`。

### 二进制预下载与 CI 顺序

CI（`.github/workflows/ci.yml`）在 `npm ci` 之后、Linux `Fix Chromium SUID sandbox` 之前插入独立步骤：

```bash
npx --no-install install-electron
```

这样 `node_modules/electron/dist/chrome-sandbox` 在 Linux 执行 `chown root:root` / `chmod 4755` 前必然
已经落盘；二进制下载失败也以独立步骤名直接暴露，而不是混在 `npm run verify` 的启动日志里。CI 继续用
矩阵 env 传入境外官方镜像 `ELECTRON_MIRROR` 与 `ELECTRON_BUILDER_BINARIES_MIRROR`。

Electron 45 的 `install-electron`（`install.js`）使用 `@electron-internal/extract-zip` 的**原生解压器**，
替代了 37 的 JS 版 `extract-zip`。实测该包把各平台预编译 `.node` 直接收在同一个包内（含 darwin-universal、
linux-x64/arm64 的 gnu 与 musl、win32-x64/arm64），其自身在 lock 中 `os`/`cpu` 不限定平台，因此单平台生成
的 `package-lock.json` 在 macOS 与 Linux `npm ci` 时无需额外的平台 optional 包条目即可解压。

日常开发不强制手动预下载：`node_modules/electron/index.js` 在 `path.txt` 或目标可执行文件缺失时会自动
调用 `install.js` 下载，因此 `npm run dev` 与 `npm run verify`（经 `electron` bin）开箱可用。

### `printToPDF` margins 适配与平台基线

`src/main/export.ts` 的 `margins` 改为只传 `top / bottom / left / right` 四个英寸数值（仍为
`marginMm / 25.4`），删除 `marginType: 'custom'`，并把源码与 README 中「官方文档写 pixels」的旧说明更新
为当前事实（Electron 45 类型已明确标注 inches）。不在本批顺手改 `@page` 尺寸或横向 CSS——分页几何问题
留到 Chromium 156 基线确立后的分页 PR 处理。

README 记录随 Electron 45 变化的运行系统基线：Windows 10+（x64）、**macOS 13 Ventura 及以上**
（Electron 38 移除 macOS 11、Electron 44 移除 macOS 12）、Linux x86_64。Windows ia32 与 Linux armv7l
上游构建移除对本项目无影响（本来就只发 x64 / arm64）。

### 安全基线的剩余边界（如实记录，不宣称清零）

官方源 `npm audit` 从 20 条（1 critical、8 high、8 moderate、3 low）降到 **16 条（1 critical、4 high、
8 moderate、3 low）**：

- 已清除的是随应用分发的直接运行时 high：`electron`、`dompurify`、`markdown-it`。
- 剩余 1 critical（`cross-spawn`）和多数 moderate/high（`http-cache-semantics`、`tar`、`undici`、
  `minimatch`、`semver` 等）来自 `electron-builder` 打包链及其下载/构建子依赖（开发期使用，不进入安装包）。
- 剩余 high 中 `es-toolkit` 由运行时 `mermaid` 传递引入，漏洞函数是其 `compat template` 模板编译；项目
  未在 Markdown 中把用户输入传给 template 编译配置，但按 `SECURITY.md` 的可达性原则仍需后续单独核查
  可达路径或升级 Mermaid，不在本批扩大范围。
- `katex` 的 low 公告（prototype pollution 绕过 trust 限制）官方标注 `fixAvailable: false`，本批无法靠
  常规升级消除。默认 `.npmrc` 指向的 npmmirror 仍不支持 `npm audit` 端点（本批查询均显式传
  `--registry=https://registry.npmjs.org`），镜像治理另列后续任务。

## 曾考虑的替代方案

**只升到当前最低受支持的 43 / 44（否决）。** 43 的官方计划 EOL 是 2027-01-04（距今很近），44 也只到
2027-03-01；既然跨大版本升级和 CI 适配成本都要付一次，选支持窗口更长的 `latest` 稳定版 45.8.2 更划算。

**直接上 46 beta（否决）。** 46 当时只有 alpha/beta tag（稳定版计划 2027-01-04），生产桌面应用的运行时
不追 beta；45.8.2 已有正式补丁序列与官方 `latest` 标签。

**保留旧顺序，不加显式 `install-electron` 步骤，等 `npm run verify` 首次运行 `electron` bin 时再自动下载
（否决）。** 自动按需下载机制本身存在（已在 `node_modules/electron/index.js` 源码确认），但本仓库 Linux CI
在 `npm ci` 后、`verify` 前就要对 `node_modules/electron/dist/chrome-sandbox` 做 `chown/chmod`——不先落盘
二进制这一步必然失败。显式预下载步骤同时让下载故障与测试故障分步归因。

**顺手把 `markdown-it` 升到最新 15.2.1（否决）。** 14.4.0 已经消除官方审计标记的两条 high DoS；15 是
主版本升级（自带类型声明、包导出结构变化），需要单独审查渲染语法差异与插件兼容，混进 Electron 运行时
升级 PR 违背「纯升级、便于回归归因」的边界。

**把横向 `landscape` 修复和打印裁切 CSS 一起塞进本 PR（否决）。** Chromium 138→156 本身已改变导出 PDF
的字节大小（同一样本从约 131.7KB 变为 82.8KB）；若同时改打印 CSS，任何主题/分页截图或几何变化都无法
判断来自内核还是样式改动。先在未改打印 CSS 的情况下把 Chromium 156 基线验证通过。

## 测试

本批已在本机 Windows 桌面环境（Node v26.13.0）实际执行并通过：

- **预下载与原生解压器**：首次手动带 `ELECTRON_MIRROR` 执行 `npx --no-install install-electron` 约 27 秒完成；
  随后做了一次完整干净闭环：`npm ci` 全新安装 438 个包（9 秒），断言 `node_modules/electron/dist/electron.exe`
  **确实不存在**（证实 CI 预下载步骤不可省），再在不额外设置 `ELECTRON_MIRROR` 的情况下执行
  `npx --no-install install-electron` 成功装好，`node node_modules/electron/cli.js --version` 输出 `v45.8.2`——
  同一台机器在 Electron 37 下卡死的 JS `extract-zip` 解压环节在 45 原生解压器下不再复现；检查
  `@electron-internal/extract-zip` 包内 `.node` 文件确认各平台预编译件齐全。
- **静态与单元测试**：`npm run typecheck` 通过（修正 `margins` 后）；`npm test` 16/16 通过。
- **运行时验证**：`npm run verify`（在 Electron 45.8.2 上重新构建并运行）**28/28 PASS**，含浅色/深色 PDF
  导出、主题切换与持久化、KaTeX 上标几何（delta = 7.2px，与 37 一致）、导航/弹窗安全守卫、真实关窗
  clean/discard、会话记忆跨进程恢复、CRLF Save、Cancel、Discard 重启不复活、Load Sample 另存与配额抛错
  清理旧键。preload 使用沙箱模式实测正常（未使用 45 移除的 `Buffer` 等沙箱 preload 全局）。
- **页边距单位实测**：用 Electron 45.8.2 单独探针打印 `margins: { top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 }`
  （无 `marginType`），poppler `pdftotext -bbox` 测得正文首词左边缘 `xMin = 35.999999 pt`（0.5 英寸 = 36pt），
  确认自定义英寸边距生效。
- **打包验证**：`npm run dist:win` 用现有 electron-builder `26.15.3` 打包 Electron 45.8.2 一次成功，产出
  NSIS 安装器 `md2pdf-0.1.1-win-x64.exe` 与 blockmap；未修改 builder 版本。测试产物（`release/` 与仓库外
  `verify-md2pdf/`）在核对后清理，不提交进仓库。
- 正式 PR 通过三平台 CI 执行 `verify:notes`、`npm ci`、新增 `install-electron` 预下载步骤、Linux
  `chrome-sandbox` SUID 设置、`typecheck`、`npm test`、`verify` 与三平台安装包构建。

## 后果

**收益。**

- 渲染内核从 EOL 一年多的 Chromium 138 升到支持期内的 Chromium 156，Node 内置版本从 22 升到 24；
  Electron 自身的已知 high 安全公告区间不再覆盖本项目版本。
- 运行时直接依赖的 high 漏洞（`electron`、`dompurify`、`markdown-it`）全部清除，官方源审计总数 20 → 16。
- 供应链与开发体验改善：`npm ci` 默认不执行 Electron 下载脚本，可用 `--ignore-scripts` 安装；原生解压器
  在本机 Node 26 下 27 秒完成，消除了旧 JS `extract-zip` 卡死需要手工解压的痛点。`PrintToPDFMargins`
  的类型与真实单位对齐后，`export.ts` 少了一个误导字段。

**代价与已知边界。**

- **安装包体积明显变大（以下均为二进制 MiB，口径一致）**：本机 Electron 45 打包出的 Windows NSIS 安装器为
  **110.90 MiB**，而 v0.1.1 在 GitHub Release 的旧安装器为 **91.34 MiB**（同为 MiB 口径），增加 **19.56 MiB
  （+21.4%）**。核心来源是主可执行文件膨胀：`electron.exe` 未压缩字节数从 37 的 204,521,984 B（**195.05 MiB**）
  增至 45.8.2 的 250,922,496 B（**239.30 MiB**），净增 **44.25 MiB（+22.7%）**；二进制 zip 下载包也从
  133,848,303 B（127.65 MiB）增至约 151.25 MiB（+23.6 MiB）。这是 Chromium 156 内核本身体积增长带来的直接
  成本。后续若要抵消部分增量，应走已识别的应用层瘦身（压缩 `app.js`/`exportpage.js`、裁剪全量 highlight.js
  语言、按需加载 Mermaid），而不是退回 EOL 内核。
- **平台覆盖收窄**：macOS 最低要求从旧内核支持的 11/12 提高到 **13 Ventura**，仍在 macOS 11/12 上的用户
  升级后将无法启动新版（需保留旧安装包）；已在 README 声明，正式发版时发行说明必须显著写出。
- **默认行为小变化**：Electron 43 起 `dialog` 未指定 `defaultPath` 时默认目录改为系统 Downloads，本项目
  Open 对话框未传 `defaultPath`，打开文件初始目录会落在下载目录（可接受，后续可做“记住上次目录”改进）；
  同一 verify 样本的 PDF 字节数从约 131.7KB 变为 82.8KB（上游 PDF 生成/字体内嵌变化），跨 Chromium 大版本
  不能再沿用主题 PR 时期「PDF 仅差 10 字节时间戳」的等价判据，后续应以页面几何与文本/渲染结果比对等价。
- **验证覆盖缺口（留给分页专项）**：`npm run verify` 对 PDF 目前仍只断言无错误、体积与 `%PDF-` 魔数，没有
  自动核对 `PrintToPDF` 数值边距对应的页面几何（本批边距数值靠一次性 poppler 探针实测确认）；宽代码/
  表格横向裁切、横向 `landscape` 被 `@page { size: A4 }` 覆盖成纵向的问题在本批有意未修，计划在 Chromium
  156 基线确立后的分页 PR 引入 PDF 页面尺寸/文字坐标断言一并解决。
- **工具链与传递依赖漏洞未清零**：`electron-builder` 链（含 `cross-spawn` critical 与若干 high/moderate）、
  Mermaid 传递的 `es-toolkit` template high 以及 `katex` low（无上游修复）仍由官方 audit 报出；后续需分别
  评估 builder 大版本升级、`es-toolkit` 调用可达性与固定版本 override。默认 npmmirror 不支持 `npm audit`
  的问题也仍需单独处理，否则维护者裸跑 `npm audit` 仍会因 404 看不到上述 16 条残余风险。

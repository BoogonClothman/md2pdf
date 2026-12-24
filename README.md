# md2pdf

[![CI](https://github.com/BoogonClothman/md2pdf/actions/workflows/ci.yml/badge.svg)](https://github.com/BoogonClothman/md2pdf/actions/workflows/ci.yml)

Markdown → PDF 桌面应用（Windows / macOS / Linux）。

Electron 桌面 GUI：分栏编辑器 + 实时预览，PDF 导出走 Chromium
`printToPDF()` 渲染（KaTeX 公式、Mermaid 图表、代码高亮、表格、页码、书签大纲）。
颜色、字体与整体风格预览和 PDF 一致；当前连续流式预览不显示精确分页位置、页边距与页脚
（精确分页以导出的 PDF 为准）。浅色 UI；会话记忆——草稿与已保存基准、当前文件路径与导出设置
自动存入 localStorage：正常关窗选 Discard 会丢弃未保存改动；异常退出或未确认关闭后
重启会恢复未保存草稿并标记为未保存（首次启动显示内置示例，可在 Help → Load Sample
Document 重新加载，示例作为未命名新文档、不会覆盖当前文件）。

运行系统基线（随 Electron 45）：Windows 10 及以上（x64）、macOS **13 Ventura 及以上**
（Electron 44 起不再支持 macOS 11 / 12）、Linux x86_64（满足 Electron 45 的系统库要求）。

![screenshot](docs/screenshot.png)

## 开发

```bash
npm install
npm run dev        # 构建并在桌面启动（WSLg 下窗口直接出现在 Windows 桌面）
npm run typecheck  # tsc --noEmit
npm test           # 单元测试（node:test + esbuild，无需 Electron）
npm run verify:notes  # Agent Notes 机制门禁（结构/格式/链接）
npm run verify     # 运行时验证（PDF 几何/页码/书签/分页断言 + 截图/退出/会话守卫/安全守卫）
npm run note -- <class> <slug>  # 新建符合门禁骨架的 Agent Note
```

自 Electron 42 起官方包移除了 `postinstall` 自动下载，`npm ci` 只装 npm 包；首次执行
`npm run dev` / `npm run verify` 时 `electron` 入口会按需下载二进制，也可提前运行
`npx --no-install install-electron` 显式预下载（CI 在 `npm ci` 后显式预下载，再设置
Linux `chrome-sandbox` 权限）。

开发约定与 [Agent Notes](.agents/notes/README.md)（决策留痕机制）见
[AGENTS.md](AGENTS.md)。

## 贡献

**本仓库不接受外部 PR**，但欢迎报告问题与提建议——见
[.github/CONTRIBUTING.md](.github/CONTRIBUTING.md)；安全漏洞请走
[私密报告](.github/SECURITY.md)。

## 打包

```bash
npm run dist:linux   # AppImage + deb   （任意平台可构建）
npm run dist:win     # NSIS 安装器       （Linux 上需 wine64，见下）
npm run dist:mac     # dmg               （只能在 macOS 上构建）
```

产物输出到 `release/`。

| 平台 | 产物 | 备注 |
|---|---|---|
| Linux | `md2pdf-*-linux-x86_64.AppImage`、`*-linux-amd64.deb` | ✅ CI/Linux 直接构建 |
| Windows | `md2pdf-*-win-x64.exe` (NSIS) | Linux 上构建需 `sudo apt install wine64`；或在 Windows 机器直接 `npm run dist:win` |
| Windows 便携版 | `md2pdf-*-win-x64-portable.zip` | 无需 wine 即可产出（`win-unpacked` 打包） |
| macOS | `md2pdf-*-mac-*-.dmg` | **必须在 macOS 上构建**（签名/公证限制） |

运行库依赖（markdown-it / katex / mermaid 等）全部由 esbuild 打进 bundle，
安装包 asar 内只有 `dist/`，不含 `node_modules`。

### 镜像说明

`.npmrc` 使用 npmmirror（npmmirror 镜像 electron 与 electron-builder
二进制）。在 npm 13 之前 `electron_mirror` 这类非官方键会产生警告，属已知
技术债。手动构建时也可显式传环境变量：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
npm run dist:linux
```

## 发行

发行说明**手写**、按版本归档在 [`docs/releases/`](docs/releases/)，文件名必须
等于 tag（如 `docs/releases/v0.2.0.md`）。GitHub Release 的正文直接取自该文件
——想翻任意历史版本的发行文档，仓库里就有，不用去 GitHub 上爬。

发新版四步：

```bash
$EDITOR docs/releases/v0.2.0.md              # 1. 写发行文档
npm version 0.2.0 --no-git-tag-version       # 2. 同步 package.json 版本号
git commit -am "release: v0.2.0"             # 3. 提交
git tag v0.2.0 && git push origin main v0.2.0  # 4. 打 tag 并推送
```

推送 tag 后 `release.yml` 自动执行：

1. **preflight** —— 校验 `docs/releases/<tag>.md` 存在、tag == `v` +
   package.json 版本号；不满足立刻失败，不白跑三平台构建
2. **build** —— 复用 CI 流水线（typecheck / verify / 三平台打包）
3. **publish** —— 生成 `SHA256SUMS.txt`，以文档为正文创建 Release 并上传
   全部安装包；含 `-` 的 tag（如 `v0.2.0-rc.1`）自动标为 pre-release；
   重跑会按最新文档刷新正文并覆盖资产

## 架构

```
src/
├── main/          Electron 主进程
│   ├── main.ts       窗口/菜单/文件对话框/未保存确认对话框与 IPC
│   ├── export.ts     隐藏窗口 + printToPDF 导出管线
│   ├── security.ts   导航/弹窗守卫（防不可信 markdown 逃逸到远程源）
│   ├── switches.ts   平台相关 Chromium 开关（WSL 检测等）
│   └── verify.ts     自动化验证入口
├── preload/       contextBridge 白名单 API
├── renderer/      编辑器 + 实时预览 + 导出页
└── shared/        markdown 管线、文档会话模型、打印页几何规则、主题与类型（Node/浏览器双端可用）
```

### PDF 分页与页码约定

- **纸张与方向**：A4 / Letter / Legal 与横向、纵向由导出 `printToPDF` 的 `pageSize` 决定，
  注入的 `@page` 只写方向关键字（`size: portrait | landscape`），避免静态纸名把横向覆盖成纵向。
- **页边距与页码**：页边距按 mm 写入注入的 `@page`；勾选 `#s`（页码）时边距最小为 **10mm**
  （勾选时工具栏会同步调整输入框数值与 `min`，导出层同样兜底），不勾选页码时支持 `0–50mm`。
  页码文本（`当前页 / 总页数`）由 CSS `@page` 的 `@bottom-center` margin box 输出，颜色取主题注册表。
- **书签大纲**：勾选 `Bookmarks` 时同时开启 `generateDocumentOutline` 与 `generateTaggedPDF`
  （Chromium 156 的大纲生成依赖 PDF 标签结构树，单独传 `generateDocumentOutline` 不会产生书签）。
- **打印折行与断页**：打印时超长代码行自动折行、表格列宽自适应（字号 10pt）并允许跨页断行、
  每页重复表头；默认不在链接后追加原始 URL（PDF 保留可点击链接）。极宽公式或超高图表的自动缩放
  目前未做，极端宽表建议配合横向纸张导出。

### 安全模型

- 无 HTTP 服务、不监听任何端口（`file://` 直载），CSP `connect-src 'none'`
- `contextIsolation` + `sandbox` + `nodeIntegration: false`
- `will-navigate` 仅允许 `dist/renderer` 下的 `file://`；弹窗一律拒绝
- 外链经 IPC 白名单（仅 `https?`/`mailto`）交给系统浏览器

### 历史决策记录

- `markdown-it-katex`（waylonflinn，2016 年后停更，硬依赖 katex@0.6）
  导致 HTML/CSS 版本错配 → 上标错位；已换用微软维护的
  `@vscode/markdown-it-katex`。自研渲染器保留在 commit `2f6081b`。
- Electron `printToPDF` 的 `margins` 单位是 **inches**（早期版本文档曾误写 pixels；
  Electron 45 的 `PrintToPDFMargins` 只收四个数值字段）。当前导出把 `printToPDF` 的
  `margins` 置为 0，实际页边距统一由主进程注入的 `@page` mm 规则承担，避免双份叠加
  （见 `src/main/export.ts`）。

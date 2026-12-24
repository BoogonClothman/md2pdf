# Agent Note: PDF 打印分页基线（纸张方向、页脚、裁切与书签）

Status: implemented

## 问题

在 Electron 45.8.2（Chromium 156）基线上对导出链路做压力样本实测（poppler `pdfinfo` / `pdftotext -bbox`
与逐页 PNG 渲染，随后用 pdfjs 复核），发现导出设置里有多个用户可感知的功能已经失效或失真，而旧版
`npm run verify` 全部只查 PDF 体积与 `%PDF-` 魔数所以完全看不到：

- **横向导出实际输出纵向纸面。** 工具栏选 Letter + Landscape 导出的 PDF 页面尺寸实测为 `612 × 792 pt`
  （纵向 Letter），而非 `792 × 612 pt`。根因是 `doc.css` 写死了 `@page { size: A4 }`：只要页面存在
  带具体纸名的 `@page size`，就会覆盖 `printToPDF` 的 `landscape`（官方文档也注明页面使用 `@page` 时
  `landscape` 会被忽略）。换到 Chromium 156 后这个覆盖行为依旧存在。
- **宽代码行和宽表格在 PDF 里被横向静默裁字。** `.doc pre { overflow: auto }` 配 `pre code { white-space: pre }`、
  `.doc table { display: block; overflow: auto }` 在屏幕上靠横向滚动条查看超宽内容，纸面没有滚动条：
  实测超长代码行右端在页面里直接截断；10 列表格的第 10 列右侧伸出纸外，表头 `C10` 显示成 `C1`，末列
  长内容在可见文本里提取不完整。打印时给链接追加 `attr(href)` 完整 URL 的 CSS 还会把长链接撑成大量碎词，
  造成预览（不显示 URL）与 PDF 文字量不一致。
- **一刀切 `break-inside: avoid` 制造大面积留白。** 对 `pre, blockquote, table` 整体设 avoid 后，超高块
  本来就必须跨页，Chromium 却先把整块推到下一页：压力样本第 3 页在约 40% 页高处结束、下半页约 55% 空白，
  接着的大表在第 4 页起排后照样跨页。
- **0mm 页边距 + 页码叠印正文。** `footerTemplate` 放在打印边距区域里；当用户把边距设为 0mm 且开启页码时，
  实测正文排到 `y = 802.05–829.35 pt`（PDF 左下原点坐标），页脚 `1 / 3` 位于 `y = 821.07–827.77 pt`，
  直接叠在同一行正文上。页边距 2–5mm 同样缺乏页脚安全空间。
- **页码开关（Bookmarks）在 Chromium 156 下静默失效。** 单独传 `generateDocumentOutline: true` 时生成的
  PDF **没有 `/Outlines`**（pdfjs `getOutline()` 返回 `null`）；只有同时传 `generateTaggedPDF: true` 时
  才生成标签结构树与书签大纲（实测三参数组合：`outline-only` 无书签、`tagged-only` 有 `/StructTreeRoot`
  无书签、`outline-and-tagged` 同时有两项且书签层级正确）。官方选项文档没有写明这个依赖关系。
- **深色页边距底色与白边对比度风险。** 如果把页码改到 CSS `@page` margin box 并让 CSS `@page` 接管边距，
  直接让 `html, body` 画背景会出现深色正文块缩在白边里、而浅灰页脚色（如 `#8b949e`）落在白纸上对比度不足的
  问题（本批开发过程中实测 PNG 出现该现象并已修正，见决策中的纸张背景处理）。
- **验证框架存在“假通过”覆盖 Bug。** 旧 `verify.ts` 的窗口截图检查写成了 `ok = await check(...)`（漏了
  `&& ok`），会把前面已经记录的 `FAIL` 覆盖回 `true`：本批第一次跑出 1 个 FAIL 时，脚本末尾仍然打印了
  `ALL CHECKS PASSED`。

本决策只处理**导出 PDF 的正确性与自动化验证**，不改变连续流式编辑预览的 UI 结构；预览里直接显示真实
分页位置属于后续独立工作（见[主题试点 Note](../feature/2026-10-06-document-render-themes.md)所述边界，
README 现已如实说明预览与 PDF 的所见即所得范围）。

## 决策

### 纸张、方向与页边距的单一几何来源

- 静态 `src/renderer/doc.css` **不再包含任何 `@page` 块**；页几何 CSS 只由主进程在导出时通过
  `win.webContents.insertCSS()` 注入（在 `export-ready` 之后、发送 `export-payload` 之前完成注入）。
- 纯函数 `buildPrintPageCss(options)`（新模块 `src/shared/pdf-print.ts`，无 Electron/DOM 依赖）生成：
  - `size: portrait` 或 `size: landscape`——**只写方向关键字，不写 `A4`/`Letter` 等具体纸名**。实测在
    `preferCSSPageSize: false` 下，`size: landscape` + `pageSize: 'Letter'` 输出 `792 × 612 pt`，
    `size: portrait` + `pageSize: 'Legal'` 输出 `612 × 1008 pt`，纸张尺寸完全由 `pageSize` 决定；
  - `margin: <M>mm`（四边同一数值，`M` 为规范化后的边距）；
  - `background: var(--doc-bg)`：`--doc-bg` 定义在 `:root` 并被各主题的 `html[data-theme='x']` 块覆盖，
    位于根元素上，`@page` 页框能正确继承主题纸色，使**深色 PDF 整张纸含四周边距都为深色**，页脚色落在
    深色底上对比度正常（已通过 PNG 目检确认）；
  - 当 `pageNumbers` 为 true 时附加
    `@bottom-center { content: counter(page) " / " counter(pages); font-family: sans-serif; font-size: 8pt; color: <footerColor>; }`，
    为 false 时不生成 `@bottom-center`。页脚色值继续取主题注册表 `themeById(theme).footerColor`，`ThemeDef`
    字段不增减；主题 Note 中 `footerTemplate` 独立 HTML 的旧机制说明已同步更正并互链。
- `printToPDF` 调用参数统一为：`preferCSSPageSize: false`、`margins: { top: 0, bottom: 0, left: 0, right: 0 }`
  （全 0 英寸数值既符合 Electron 45 `PrintToPDFMargins` 类型，又保证不与 `@page` 的 mm 边距叠加）、
  `displayHeaderFooter: false`，彻底移除 `footerTemplate` / `headerTemplate` 拼接代码。
- 隐藏导出窗口 `webPreferences` 增加 `backgroundThrottling: false`，避免隐藏状态下字体加载与渲染帧被节流。

### 边距数值规则：UI 可见调整与导出层兜底共用纯函数

`normalizePageMarginMm(value, pageNumbers)` 是唯一的边距数值规范化函数，UI 与导出层共用：

- 范围上限恒为 `50mm`；关闭页码时下限 `0mm`，开启页码时下限 **`MIN_PAGE_MARGIN_WITH_NUMBERS_MM = 10mm`**
  （10mm = 28.35pt 边距足够容纳约 8pt 字号、行高约 10pt 的居底 margin box，仍有约 9pt 以上净空）。
- 非有限数值（`NaN`、`Infinity`、空字符串）回退到下限值。
- 工具栏 `app.ts` 的 `syncMarginConstraint()` 在 `#opt-pagenums` 或 `#opt-margin` 触发 `change` 以及初始化
  `restoreSettings()` 之后运行：同步设置输入框 `min` 属性并把当前值规范写回输入框——用户在工具栏上能直接
  看到数值变化，不做看不见的静默修改；`#opt-pagenums` 的 label 增加 `title` 提示页码需要至少 10mm 边距。
- 主进程 `buildPrintPageCss()` 内部再次调用 `normalizePageMarginMm()`，即使渲染进程被绕过或 IPC 直传
  `marginMm: 0` 配页码，导出的 PDF 也仍按至少 10mm 页边距生成。

### 书签大纲与标签 PDF 联动

`export.ts` 按 `req.options.bookmarks` 同时传 `generateDocumentOutline` 和 `generateTaggedPDF`：勾选
Bookmarks 时两者都为 true（生成标签结构树与嵌套书签大纲）；不勾选时两者都为 false（不生成书签，也不额外
引入标签树体积）。开启标签树只为书签服务，视觉绘制内容不变。

### 打印态折行与断页规则（`doc.css` 的 `@media print`）

屏幕预览的 `.doc table { display: block; overflow: auto }` 保留不动（窄预览栏仍可横向滚动）；只在打印媒体
下切换为纸面安全规则：

- **基础字号对齐**：打印 `.doc` 字号设为 `15px`，与屏幕 `.doc` 的 `15px` / 行高 `1.7` 字形成分一致。
- **代码不横向裁字**：`pre` 设 `overflow: visible; white-space: pre-wrap; break-inside: auto`，`pre code` 设
  `white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word`（保留原有缩进空格和手动换行，
  超长 token 折到下一行）。
- **表格列宽自适应、跨页断行、重复表头**：打印 `table` 设 `display: table; width: 100%; table-layout: auto;
  overflow: visible; font-size: 10pt; break-inside: auto`；显式保留 `thead { display: table-header-group }`、
  `tfoot { display: table-footer-group }`、`tr { break-inside: avoid }`，`th/td` 设 `overflow-wrap: anywhere;
  word-break: break-word; padding: 4px 5px`。表头跨页重复，单行不被拦腰拆开，整张长表允许跨页。
- **keep-together 只给常规能放进一页的单位**：标题 `break-after: avoid-page` 且自身 `break-inside: avoid`；
  `figure`、`img`、`.mermaid-block` 和单个 `.katex-display` 保持 `break-inside: avoid`（KaTeX display 同时
  `overflow: visible`）；长 `blockquote` 允许随正文断行。段落与列表项设 `orphans: 3; widows: 3`。
- **链接显示与屏幕一致**：删除 `a[href^='http']::after` 拼接原始 URL 的打印规则；打印链接颜色由强制的
  `var(--doc-text)` 改为 `var(--doc-accent)`，与屏幕链接颜色一致且仍带 PDF 原生可点链接注释。

### 验证策略与假通过修复

- 新增开发依赖 `pdfjs-dist`（`6.5.438`，devDependency），只用于 `src/main/verify.ts` 读取 PDF：页数、
  每页 `getViewport` MediaBox 尺寸、`getTextContent()` 文字项及其 `transform` 坐标、`getOutline()` 大纲树。
  `scripts/build.mjs` 的 verify 构建目标增加 `external: ['pdfjs-dist/*']`，保留原生 ESM `import()` 而不把
  pdfjs 打进 CJS bundle；`package.json` 打包文件规则本就有 `!dist/main/verify.js`，pdfjs 不进入安装包。
  验证不调用系统 `pdftotext`/`pdfinfo`（本机因装有 TeX Live 恰好有 poppler，GitHub runner 不能假定存在），
  也不引入 canvas 原生渲染依赖。pdfjs v6 用 `loadingTask.destroy()` 释放资源（`doc.destroy()` 已不存在），
  且不传 v6 已移除的 `isEvalSupported` 参数。
- `verify.ts` 新增 18 项运行时断言（总数由 28 增至 **46**），全部断言**跨平台不变量**而不写死受系统字体
  影响的页数：
  - A4 纵向 MediaBox 尺寸（容差 ±3pt）与 792×612pt 的 Letter 横向 MediaBox 尺寸（防 `@page` 覆盖横向回归）；
  - `bookmarks: true` 生成包含 H1 与子 H2 的嵌套书签树，`bookmarks: false` 大纲条目为 0；
  - 浅色与深色 PDF 的 `@bottom-center` 页码文字（如 `1 / 2`）存在且页脚文字顶边低于正文底边（不叠印）；
  - `marginMm: 0` + 页码开启（绕过 UI 直传导出层）时底边距被抬到 10mm，满页正文底边 ≥ 10mm 换算点值容差且
    与页脚完全不相交；`marginMm: 0` + 页码关闭时不出现页码页脚；
  - 60 行 10 列压力表最后一列 60 个唯一短 token（`K000`–`K059`）全部出现在 PDF 文本中；超长代码行尾 token、
    代码末行与全文末尾哨兵均在文本中；后续页重复表头 `HD10`（包含表头的页数 ≥ 2）；PDF 文本不包含打印
    拼接的长 URL 重复串；压力 PDF 大纲含指定 H1 和 H2；
  - 在主窗口通过 CDP `Emulation.setDeviceMetricsOverride` 与 `Emulation.setEmulatedMedia({ media: 'print' })`
    在打印媒体下测量预览 DOM：`pre` 和 `table` 的 `scrollWidth` 不超出 `clientWidth`（容差 2px）、元素边界
    不超出内容盒，且打印计算字号为 `15px`；`finally` 中清除设备模拟与媒体模拟并恢复原编辑器内容。
- 修复 `verify.ts` 截图断言漏掉的 `&& ok`，并核查全部 `ok =` 赋值均为累积逻辑，确保任意一项 FAIL 都会
  让最终退出码为 1 并打印 `SOME CHECKS FAILED`。

## 曾考虑的替代方案

**继续保留 `printToPDF` 的 `footerTemplate` 页码方案，只修边距和横向（未采用）。** 这个方案确实改动更小，
但页脚仍在独立 HTML 上下文里渲染（字体、颜色和样式要与正文单独同步），且仍需处理 CSS `@page` 与 `landscape`
的覆盖关系。实测 Electron 45（Chromium 156）已稳定支持 CSS `@page` margin box 的 `counter(page)` /
`counter(pages)` 和按方向关键字设 `size`，改用 margin box 后页脚和页边距同处一份 CSS 规则，由单一纯函数生成。

**注入的 `@page` 写具体纸名加方向（如 `size: Letter landscape`），或继续保留 `@page { size: auto }`（否决）。**
写具体纸名虽然通过 `size: Letter landscape` 也能得到横向，但把纸张名带进了 CSS，形成 `pageSize` 参数和 CSS
两处尺寸事实源（换 A4 时 CSS 又需拼纸名）。而只写 `size: auto` 在包含 portrait `size` 静态规则或错误配置时
仍可能丢方向；只写方向关键字 `landscape` / `portrait` 经实测对 Letter 横向和 Legal 纵向都给出正确纸张尺寸
与方向，CSS 完全不参与具体纸宽决定。

**宽代码/宽表打印保留横向滚动、或默认用 `table-layout: fixed` 等宽列（否决）。** PDF 纸面没有滚动条，
保留 `overflow: auto` 必然裁掉超宽部分，违背输出完整性。`fixed` 等宽列在 10 列探针中虽然装得下，但每列太窄
会把英文单词拆成单字母多行，使页数无谓膨胀且列宽比例失真。`auto` 布局把余量分配给内容更长的列（如本测试
最后一列），短列窄、长列宽，在本批 60 行夹具上全部 10 列单行可读（压力 PDF 共 6 页）。

**默认打印给链接追加原始 URL，或把链接印成正文色避免“花哨”（否决）。** PDF 自身携带可点击链接注释，
把长 URL 全文拼在正文后面既改变预览未包含的文本量、又把长串拆成难读的碎片行。保留主题的 `--doc-accent`
链接色既符合颜色预览=PDF 的既有主题承诺，也能让读者看出哪里可点。

**开启页码时对 `marginMm < 10` 只改导出值、不改工具栏输入框（否决）。** 用户在界面看到 2mm、导出的却是
10mm，属于隐蔽参数改写。UI 在勾选页码或修改边距提交（`change`）时同步把输入框显示值改为真实生效值，导出层
再用同一纯函数兜底，界面值和实际行为始终一致。

**PDF 验证用 `pdf-lib` 或调用系统 poppler 命令行（否决）。** `pdf-lib` 适合修改 PDF 元数据/页数，但没有方便的
高层文字内容提取 API 来验证裁切和页码文本；系统 `pdftotext` 在装有 TeX Live 的本机好用，在 GitHub runner 上
却不保证预装。`pdfjs-dist` 作为 devDependency 纯 JS 即可读文字项坐标与书签，外部化后也不影响正式包体。

## 测试

- **单元测试**：`npm test` 现有 **22/22** 通过（原会话 16 项 + 新增 `tests/pdf-print.test.ts` 6 项，覆盖边距
  上下限、页码开启时 10mm 下限、非数值/Infinity 回退、横向/纵向 `size` 关键字、不含 `size: A4`、`var(--doc-bg)`
  背景、页脚开关与注册表色值、IPC 绕过 UI 时的再钳制）。
- **类型、门禁与打包外置确认**：`npm run typecheck`（含 verify.ts 动态导入 pdfjs 的类型推导）与
  `npm run verify:notes` 均通过；本机额外跑了 `npm run dist:win`，打出的 NSIS 安装器为 **110.90 MiB**，
  与加入 pdfjs 之前的 Electron 45 安装器字节体积完全相同，确认 pdfjs 未进入安装包。
- **运行时验证**：`npm run verify` 在 Windows 本地（Electron 45.8.2）执行，日志统计 **`  PASS  ` 恰好 46 行**、
  0 行 FAIL、退出码 0、末尾 `ALL CHECKS PASSED`；关键实测值包括 A4 纵向 `595.9 × 842.9 pt`、Letter 横向
  `792.0 × 612.0 pt`、压力 PDF 6 页且 60 个末列 token 零缺失、表头在 3 个页面中出现、深底页码 `1 / 2` 正常。
- **失败传播核验**：本批开发中途曾出现 1 项书签断言 FAIL，因旧截图断言漏 `&& ok` 而错误打印 `ALL CHECKS PASSED`；
  修复截图行并修正断言后全绿，Grep 全文件 `ok =` 确认所有 check 结果均做 `&& ok` 累积。
- **渲染 PNG 目检**：用 `pdftoppm` 将本地导出的深色 PDF 第 1 页与压力 PDF 表格页渲染为 PNG 查看——深色页
  四周边距与内容区均为深色、浅灰页脚清晰可读；10 列宽表各列（含 `HD10` 和 `K000`–`K015` 末列值）单行完整
  显示，标题未孤立、页码居中。跨平台三平台 CI 由本批 PR 的必需检查执行（结果在 PR 合并前确认）。

## 后果

**收益。**

- 横向导出真正输出横向纸面；页码在指定边距内独立居中显示，0mm 叠印被根除；宽代码和长宽表不再静默横向裁字，
  长表跨页重复表头，打印链接颜色与屏幕一致。
- 原本在 Chromium 156 下静默失效的 PDF 书签大纲恢复工作，且 `bookmarks: false` 时不付出标签树成本。
- 打印页几何从“`printToPDF` 参数 + 静态 `@page` + 独立 footer HTML”三处拼凑收敛为：`printToPDF` 决定纸幅与
  纸张缩放设置、一个纯函数生成注入的 `@page`（方向关键字 + mm 边距 + 页背景 + 页脚色）、`doc.css` 只管文档
  内容排版。后续要加首页不同页眉页脚或页面级样式也有明确的单一注入点。
- 自动化验证从只看 PDF 魔数和体积升级为真实读页框、书签、文字坐标和断页内容，且堵住了截图行覆盖 `ok`
  的假通过漏洞；所用 pdfjs 不进入安装包。

**代价与残余边界。**

- **开启书签会增大 PDF 体积**：因需同时生成标签结构树，基础浅色样本 PDF 从约 76.5KB 增至约 87.6KB（约 +11KB），
  换来真正存在的大纲书签与基础标签结构；关闭书签则无这部分增量。
- **打印字号与排版取舍**：打印表格字号设为 `10pt`（正文 15px），表格单元格 padding 略收窄，属于为纸面可读性
  保留全部列的有意权衡；超长代码行从“横向不折行”改为“纸宽内折行”，代码折行外观与屏幕窄栏不完全相同。
- **预览仍不显示精确分页位置**：当前连续流式预览只保证颜色/字体/整体风格一致，页码、页边距和断页位置仍须
  导出查看（README 已明确写出）。按固定页高画等距假分页线或引入 Paged.js 未采用；真实 PDF 分页预览留待
  后续 PDF 预览/导出合一专项。
- **极端超宽公式、超宽列数与超高图表仍有限**：`.katex-display` 改为 `overflow: visible` 后不再被滚动容器
  裁切，但超出可打印宽度的超宽公式尚未做自动等比缩小（当前 DOM 溢出自动断言只覆盖压力样本中的 `pre` 和
  `table`）；几十列的极端宽表即使 `anywhere` 折行也可能很密，超高超过一页的 Mermaid SVG 是整块图形仍可能
  被裁。本批 README 已提示极宽内容建议配合横向纸张，自动缩放/导出前超宽告警留作后续增强。
- **Chromium 大纲标题抽取的个别怪癖**：实测 Chromium 156 对紧邻特定块内容的短标题（如文本恰为 `Table` 的
  H2）生成的 PDF 书签标题出现 `TableTable` 字样，属上游标签大纲标题计算行为；本批测试断言避开该特定词、
  校验其余 H1/H2 标题与嵌套结构。若用户反馈书签文字异常，再考虑后处理 PDF 大纲或改由标题纯文本写入。
- **导出并发隔离不在本批范围**：`export-ready` / `export-done` 全局 `once` 监听和 `Ctrl+E` 重入问题依旧
  存在，后续做 PDF 预览/导出合一和 `renderPdfBuffer` 拆分时一并按 `sender` / `requestId` 隔离。

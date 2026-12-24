# Agent Note: 未保存文档会话与内容替换保护

Status: implemented

## 问题

md2pdf 同时是带本地文件读写的 Markdown 编辑器和把编辑缓冲区导出为 PDF 的前端，缓冲区与
本地文件之间隔着一层自动持久化的 localStorage 会话。修复前这条链路没有统一的状态模型，
正常操作即可走到丢稿或互相矛盾的结果：

- **替换正文绕过未保存保护**：关窗有主进程原生确认框，但菜单 `File → Open`、工具栏 Open、
  拖放、命令行或系统事件发来的 `open:<path>` 都直接调用 `openFile()` 覆盖正文，随后
  `flushSession()` 连 localStorage 里的旧草稿也一起覆盖，旧稿不可恢复。`Help → Load Sample`
  直接改 `editor.value` 而不检查 dirty，也不重置 `currentPath`——用户打开 `notes.md` 后加载
  示例再按 Ctrl+S 或关窗选 Save，会把内置示例直接写进磁盘上的 `notes.md`。
- **Discard 语义自相矛盾**：关窗选 Discard 只置 `forceClose` 关窗，渲染层 `unload` 回调又把
  脏正文写回 localStorage；下次启动以旧 `saved` 为基准恢复出一份 dirty 草稿（启动注释却写着
  恢复后视为 clean）。结果是关窗明确放弃的内容下次复活，Open 反而无声吞掉内容。
- **CRLF 引发脏状态误判和换行静默改写**：`readFile(..., 'utf8')` 原样返回 `\r\n`，
  `<textarea>` 按 HTML 规范把 `value` 归一为 `\n`，而 `savedContent` 保留 `\r\n`，两者基准
  不一致；写盘直接写 `editor.value`，把 CRLF 文件静默改成 LF。
- **异步响应乱序覆盖较新状态**：旧 `saveFile()` 在 `await` 后把当时的最新 `editor.value` 记成
  `savedContent`，保存期间的新输入被误标为已保存；快速连续 Open/Save 时旧响应可覆盖新状态。
- **dirty 双轨漂移、持久化失败无感知**：渲染层既维护可变 `dirty` 又比较字符串，部分路径绕过
  `setDirty()` 直接调 `api.setDirty()`，主进程镜像依赖异步 IPC 及时到达；`flushSession()` 只检查
  单份正文长度，未算 `content` + `saved` 两份文本的 JSON 开销，超限或配额失败后旧 dirty 快照
  留在 localStorage 中且只写 `console.warn`。

## 决策

文档会话以渲染进程的纯模型 `DocumentSessionModel`（`src/shared/document-session.ts`，不依赖
DOM/Electron）为单一事实源。`dirty` 只由规范化后的当前正文与模型内已保存基准比较派生，
`app.ts` 的 `syncDirty()` 负责把结果镜像给主进程（按 `dirty|fileName` 签名去重），不再存在
第二份可变 `dirty` 真值。主进程的 `dirty` 仅用于窗口标题与原生关窗判断。

### 内容替换：先候选、后确认、原子提交

所有替换正文或文档身份的入口——菜单 Open、工具栏 Open、拖放、`open:<path>`（冷启动参数与
运行期菜单转发）和 Load Sample——都进入 `app.ts` 的 `runReplacement()`，底层调用纯函数
`replaceDocumentGuarded()`：

1. **先准备候选内容**：文件候选先经现有 `file:open` 或 `file:open-path` 拿到内容并生成
   `fileCandidate`（`content` 归一为 LF、记录主导 `eol`）。取消系统打开对话框或读取失败时
   返回 `null` / 抛错进入 `onError`，不调用 `isDirty` / `confirmUnsaved` / `saveCurrent` / `apply`，
   当前文档、dirty 与会话存储零变化。
2. **候选就绪后统一确认**：当前文档 dirty 时调用 preload 新增的
   `window.api.confirmUnsaved(targetDescription)`（`dialog:confirm-unsaved` IPC），主进程校验
   `BrowserWindow.fromWebContents(event.sender) === mainWindow` 后弹出系统原生对话框。关窗与
   内部替换共用 `buildUnsavedDialogOptions()` 与 `closeChoiceFromIndex()`，按钮固定为
   `Save / Cancel / Discard`，IPC 返回语义值 `'save' | 'discard' | 'cancel'` 而非下标：
   - Cancel：返回 false，不进入提交；
   - Save：调用 `saveFile(false)` 保存旧文档；用户取消另存、写盘失败、返回后当前文档仍有
     未保存改动（保存期间又输入了内容）或操作代次已过期，均中止替换；
   - Discard：允许进入提交步骤，确认前不提前清空旧缓冲区。
3. **同步原子提交**：`commitCandidate()` 调用 `session.commitCandidate()` 一次更新模型的
   `path`、`savedContent`（LF 基准）和 `eol`，同步写入 `editor.value`，随后统一刷新统计、源码
   高亮、预览调度、会话持久化和 dirty 镜像，不依赖手动派发 `input` 事件。Save As 或 Save 成功
   后 `fileName()` 与窗口标题同步取新的模型路径。

Load Sample 通过 `sampleCandidate()` 生成 `path = null`、主导换行 LF、`savedContent` 等于示例
正文的干净未命名基线（状态为 clean，后续编辑才变 dirty），`currentPath` 被明确清空，因此之后
Ctrl+S 必走另存对话框，绝不会写回旧文件路径。若目标路径就是当前已打开路径且文档 dirty，
同样经过这套守卫。

异步代次与保存队列分离职责但共享代次基准：每次发起替换调用 `session.beginOperation()` 递增
`epoch`；`enqueueSave()` 记录发起时的 `epoch` 和单调递增 `saveSeq`，并通过 `saveTail` 链保证写盘
严格按发起顺序执行。保存成功时只有在发起时 `epoch` 仍是当前代次且序号未过期（`applied`）才
更新模型 `path` 与 `savedContent`（记录实际写入磁盘的快照 `snapshot`，不是 await 后最新的
编辑器值）；若文档已被新候选替换，旧保存仍写它自己的目标路径，但不污染新文档的内存基准。

### 换行与 localStorage 会话规则

- 换行工具函数为 `normalizeLf()`、`detectEol()`（统计 CRLF 与裸 LF 多数派，平局或无换行取 LF）
  和 `serializeEol()`。模型中的 `savedContent` 与 `editor.value` 恒为 LF；`saveFile()` 经
  `serializeEol(snapshot, eol)` 把要写的快照还原成目标换行后再调用 `file:save`，主进程文件
  写盘 IPC 签名不变。混合换行文件在保存时统一为该文档的主导 `eol`。
- 会话记录结构为 `{ content, saved, path, eol }`（`StoredSession`）。`parseStoredSession()`
  做字段类型校验：旧版无 `eol` 的记录从原文推断行尾，读入的 `content` / `saved` 均归一为 LF。
  正常启动恢复时把 `editor.value` 设为 `stored.content`、`savedContent` 设为 `stored.saved`，
  dirty 自然由二者比较得出；有未保存草稿时状态栏显示
  `Unsaved draft recovered from last session (not yet saved to disk)`，标题带 `●`，用户可直接
  Save 或经关窗 Discard 清理。无会话记录（首次运行或清理后写干净基线失败）回到内置示例干净状态。
- `flushSession()` 检查**最终 JSON 字符串长度**是否超过 `SESSION_JSON_BUDGET_CHARS`
  （4 × 1024 × 1024 UTF-16 code units，经 `isWithinSessionBudget()` 判断），超出或 `setItem`
  抛错时在状态栏显示用户可见的错误提示（`Draft recovery unavailable: ...`），不只写 console。
  正常每次写入前清理挂起的 300ms 防抖定时器，避免重复回写旧定时任务。
- 关窗 Discard 不再由主进程直接强关：主进程 `handleCloseChoice('discard')` 向渲染层发送
  `menu-action: 'discard-and-close'`，同时启动 **3 秒兜底定时器**（窗口关闭、`closed` 事件或
  收到 `force-close` 时清除）。渲染层收到后执行 `discardSession()`：
  1. 置 `suppressSessionFlushOnUnload = true` 并清掉挂起的 `persistTimer`，使 `unload` 回调
     跳过回写（`unload` 本身也检查该标志）；
  2. **先 `localStorage.removeItem('md2pdf.session')` 删除可能残留的旧 dirty 键**（与后续 set
     各自独立 try/catch）；
  3. 尽力写入 `session.discardedSessionRecord()`（`content = saved = savedContent` 的干净基线）。
  完成后调用 `api.forceClose()`。若第 3 步因配额失败，旧键已在第 2 步删除，localStorage 保持
  无会话，下次启动也不会复活旧 dirty 草稿。若渲染层卡死，3 秒兜底强关遵循「宁可多留草稿，
  不可误删草稿」，最坏结果只是旧恢复草稿下次再出现一次。
- 关窗 Save（`save-and-close`）只有在 `saveFile(false)` 返回 true（写盘成功、基准应用到当前
  文档且编辑器已回到干净状态）时才调用 `api.forceClose()`；保存期间又产生了新输入时窗口
  保持打开并保留 dirty 标记。

### 范围边界

本决策只管**单窗口内的文档会话状态与 localStorage 写入协议**。以下问题明确不在其中：

- 多实例并发运行共用同一 userData localStorage 的跨进程覆盖（未加 `requestSingleInstanceLock()`
  或 `second-instance` 转发）；
- 外部程序或云同步盘在文档打开后修改磁盘文件的 mtime/内容冲突检测；
- localStorage 之外的磁盘级自动保存 journal / backup 文件，以及文件关联注册和 macOS 热启动
  `open-file` 事件修复。

## 曾考虑的替代方案

**「草稿永不丢」优先：Discard 也在下次启动恢复未保存草稿（否决）。** 旧启动区注释体现了这种
意图（尽量不让用户丢字、恢复后视为干净），代码实际却以旧 `saved` 为基准恢复成脏稿。这个方向
对崩溃恢复有价值，但与弹窗上明写的 `Discard` 冲突：用户已明确放弃，重开应用却让改动回来，
会破坏对确认框的信任。现在将异常恢复与明确放弃拆开；主进程 dirty 镜像漏判导致的无提示关闭
仍由未清理的恢复副本兜底。

**用渲染层 `beforeunload` 或 `window.confirm` 统一拦截（否决）。** `beforeunload` 只在页面卸载/
导航时触发，Open 或 Load Sample 只改 textarea 的值根本不会触发；它若与主进程 Discard 强关并存，
会重现仓库已有注释与自动测试所防的「Discard 后窗口关不掉、`app.quit()` 挂起」回归。
`window.confirm` 与主进程原生对话框样式和模态时序不一致，形成两套确认系统。现方案保留主进程
原生对话框并复用同一选项构造与按钮映射。

**先弹未保存确认并立即清空旧缓冲区，再打开系统文件对话框（否决）。** 把放弃旧稿放在确认新稿
之前：用户随后取消系统打开对话框，或目标文件读取失败时旧缓冲区已经丢失。先取得候选、确认后
原子提交保证取消对话框和读盘错误零副作用。

**只归一化为 LF，保存一律写 LF、不保留 `eol`（否决）。** 最省代码，但 CRLF 文件每次保存都会
变成整文件换行改写，在 Windows 和 Git 中制造大面积无意义 diff（同
[门禁 CRLF 修复记录](./2026-10-04-windows-crlf-breaks-note-gate.md)所消除的噪音同类）。
多记一个 `eol` 字段并在序列化时还原的成本很小。

**把文档缓冲区与持久化整体上移主进程，重写统一异步关窗协议（暂缓，非否定方向）。** 能消除
`set-dirty` 镜像滞后并统一接管 Open/Save，但会重写菜单、快捷键与已验证的 close/forceClose
握手。本批保留主进程薄窗口层与关窗骨架，用恢复草稿兜底残余镜像滞后。若未来做多窗口/多标签，
或真机观测到脏镜像漏弹窗频繁发生，再单独立项上移所有权并取代本 Note 的相关部分。

**第一批顺带加 `requestSingleInstanceLock()` 与 `second-instance` 转发（暂缓）。** 第二实例
带文件参数转交已运行窗口并走替换守卫，与尚未完成的 `fileAssociations` 配置和 macOS `open-file`
热启动缺陷纠缠；拆到文件打开/关联专项一起做，避免「防丢稿」变更同时改进程生命周期。

## 测试

测试体系包含两层，均已接入 CI：

- **Node 单元测试**：`npm test` 运行 `scripts/run-unit-tests.mjs`，用仓库已有 esbuild 把
  `tests/*.test.ts` 打包为 CJS 到系统临时目录，再调用 `node --test` 执行并清理临时目录（零新增
  测试依赖）；`tsconfig.json` 的 `include` 已包含 `tests/**/*.ts`；`ci.yml` 在 Typecheck 后新增
  `Unit tests`（`npm test`）步骤，三平台执行。当前 `tests/document-session.test.ts` 有 16 个测试，
  覆盖 EOL 检测与序列化、旧会话迁移、序列化预算、Discard 快照、替换守卫的 clean / Save /
  Discard / Cancel / Save 失败 / 保存期间继续编辑 / 候选取消与读错 / 各阶段过期 token / 慢旧
  Open 不覆盖快新 Open，以及保存快照、写盘串行顺序、前次写失败不阻塞队列、文档切换后旧保存
  不回写新基准。
- **Electron 运行时验证**：`npm run verify` 当前共 **28 项** PASS 断言（原 18 项加 10 项会话与
  替换生命周期断言）。`src/main/verify.ts` 为每个场景用 `mkdtemp` 创建独立临时 `userData` 目录，
  通过子进程参数 `--user-data-dir=<临时目录>` 传给真实 `dist/main/main.js`（主进程在 ready 前显式
  `app.setPath('userData', ...)`），测试结束后 `rm` 清理，不读写开发者真实 localStorage；子进程
  统一带 `NODE_OPTIONS=--unhandled-rejections=strict` 和超时 kill。`main.ts` 内原有的
  `MD2PDF_AUTOTEST_MEMORY` 自测阶段已真正接入 `verify`，并扩充了 `abrupt-draft`、
  `check-abrupt-draft`、`save-close`、`cancel-close`、`discard-close`、`check-discard-clean`、
  `content-replace-guard`、`sample-save-as`、`discard-purge-quota`、`check-no-stale-session`
  阶段，覆盖真实关窗 Save 写盘保留 CRLF、Cancel 保持窗口与 dirty、Discard 不写盘且重启不复活、
  异常 `app.exit` 后重启恢复 dirty 草稿与状态栏提示、真实 `open:` 与 Load Sample 的守卫分支、
  Load Sample 后 Save 弹另存（`untitled.md`）且原文件字节不变、以及 `setItem` 抛
  `QuotaExceededError` 时旧 dirty 键仍被删除。

本批本地验证（2026-12-24，Windows 桌面环境，Node v26.13.0，Electron 37.10.3）已实际执行并通过：
`npm run typecheck`、`npm test`（16/16 通过）、`npm run build`、`npm run verify`（28/28 PASS）、
`npm run verify:notes`。

**自动化方式与未验证范围**：原生对话框本身不做无人值守鼠标点击。关窗测试通过共享的
`handleCloseChoice()` 进入与原生按钮下标映射相同的处理函数；内部替换守卫在测试阶段临时替换
主进程 `dialog.showMessageBox` / `dialog.showSaveDialog` 的返回值并在阶段结束前恢复。因此对话框
按钮的人工点击手感、键盘快捷键焦点以及 macOS/Linux 上的真机表现以三平台 CI 和后续人工抽查
为准；Linux 与 macOS 本机未在本机直接运行（本地为 Windows 实跑，CI 配置三平台运行同一验证）。

## 后果

**收益。**

- 堵住了所有正文替换入口的无提示丢稿；候选取消或读盘失败不会误伤当前草稿。Load Sample 覆盖
  已打开文件磁盘内容的隐患被彻底移除（`path = null` 强制另存）。
- 正常 Discard 与异常恢复草稿语义一致且可预期：Discard 先删旧键再写干净基线，`unload` 不会
  把脏稿写回；未确认关闭/异常退出仍保留草稿恢复安全网，dirty 镜像偶发滞后也不会变成丢稿。
- CRLF 文件比较与写盘口径一致，无假 dirty、不偷换行尾；保存用快照作基准，写盘串行且过期响应
  不回写新文档。旧版 localStorage 会话无迁移摩擦升级。

**代价与残余风险。**

- **混合换行被规整**：混合 CRLF/LF 文件的多数派行尾在下次保存时成为全文行尾，孤立 `\r` 也被
  归一化；未保存的查看/关窗不会写盘，影响只在用户主动 Save 时发生。
- **localStorage 不是零丢失保证**：300ms 防抖使硬断电/强杀可能丢失最后几百毫秒尚未写入
  localStorage 的击键；4M 序列化预算下超大文档不保留自动恢复副本（状态栏可见提示）。若后续出现
  真实大文档或断电丢稿反馈，应单独立项把恢复日志移到主进程管理的磁盘追加式 journal，届时本
  Note 关于 localStorage 持久化介质的部分需由新决策部分取代。
- **主进程 `dirty` 镜像滞后未根除**：最后一次击键后立即关闭原生窗口，主进程仍可能因尚未收到
  `set-dirty` 而漏弹关窗对话框；未执行 `discardSession()` 时草稿仍留在恢复副本中，代价是「关窗
  没弹窗但下次找回草稿」而非保证弹窗。频繁实测复现时再升级为关闭前请求渲染层状态快照。
- **外部改盘与多实例会话覆盖仍开放**：另一个编辑器/同步盘改动同一文件后，md2pdf 的 Save 仍会
  覆盖；两个实例并发运行仍会互写同一 localStorage 会话。使用与发行说明不得宣称这两类场景已防丢。
- **正式主进程包体保留自测入口**：本批沿用并扩充了 `main.ts` 中由 `MD2PDF_AUTOTEST_*` 环境变量
  驱动的自测代码，生产 bundle 仍包含这些分支；把测试驱动从正式主进程入口剥离属于后续测试架构
  专项，不在本批混入。

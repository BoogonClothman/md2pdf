# Agent Note: main 分支 PR-only 工作流与服务器保护

Status: implemented

## 问题

仓库长期保留一个 `next` 分支作为集成分支，历史上出现过 `next → main` 的批量合并 PR（如 PR #1、PR #5），
日常补丁也先从 `next` 合一轮再并到 `main`。这种分支模型对当前单人、agent 辅助的开发节奏有几个具体问题：

- **长期集成分支只积累延迟。** 与 `main` 分叉期间，`next` 上积攒未发布的改动，批次合并 PR 同时携带多个
  主题，review 颗粒变粗，回滚时要么整批退掉要么手工拆提交；2026-10-06 后 `next` 停在 `c882b79` 与
  `main` 完全一致，但分支仍然挂在那里，作为习惯上的默认推送目标继续存在。
- **服务器侧没有硬约束。** 决策前通过 GitHub API 查询 `repos/.../branches/main/protection` 返回 404
  `Branch not protected`：`main` 可以直接被管理员 push，合入 PR 也不要求必需检查通过；仓库设置里
  `delete_branch_on_merge` 为 `false`，已合入的临时分支也不会自动清理。
- **只有文档约定的规则会被绕过。** `AGENTS.md` 写了 PR 标题和正文格式，但如果没有服务器分支保护，
  在急修、自动化执行或上下文切换时仍可能直接 push `main`，或者在检查未完成时合并。尤其是最近观察到
  GitHub `macos-latest` 托管 runner 出现 5～15 分钟排队、个别 job 因排满 15 分钟未分到机器而被系统自动
  取消（run `51579219691`），把三平台检查放到合并前强制通过，比等 `main` push 后才发现问题更可控。

这与[PR 模板与贡献准入策略](./2026-10-04-pr-template-and-contribution-policy.md)是边界不同的两条决策：
那份记录决定「谁有资格向本仓库提交 PR」（外部封闭、Issue 开放），本记录决定「获准进入仓库的变更怎样合入
`main`」。外部 PR 仍不接受，本决策不修改那份准入姿态。

## 决策

### 删除 `next`，只保留 `main` 一个长期分支

在删除前先核对 `origin/next` 的 HEAD（`c882b79a2c9b9676569f36a3837c9c664306341c`）经
`git merge-base --is-ancestor` 验证是 `origin/main` 的祖先（0 个未合入提交），随后删除远端 `next` 并清理
本地过期的 remote-tracking 引用。删除后 GitHub 远端分支列表只有 `main`。

仓库不再使用 `next` 或其他长期集成分支。每次变更从最新 `origin/main` 切一个短生命周期分支，分支名按
主题取 `feat/<slug>`、`fix/<slug>`、`docs/<slug>`、`ci/<slug>`（命名前缀是给人看的约定，不设机器门禁）。
一个 PR 聚焦一个可独立评审、可独立回滚的主题，合入目标固定为 `main`；PR 模板注释中删去 `next → main`
批量合并的示例，改为提示不相关变更拆成不同 PR。

### 服务器端 `main` 分支保护

通过 GitHub 分支保护 API 在 `main` 上启用以下规则，并已用 API 回读核对生效：

- **必须经 PR 合入**：`required_pull_request_reviews` 开启，但 `required_approving_review_count = 0`。
  设为 0 是为了适配单人维护者——GitHub 不允许 PR 作者批准自己的 PR，强制 ≥1 个批准会锁死自合流程；
  即便批准数为 0，开启该规则本身就会禁止直接向 `main` push，所有改动必须走 PR。
- **管理员同样受约束**：`enforce_admins = true`。维护者本人和 agent 都不能绕过 PR 或绕过检查直推 `main`；
  紧急修复也走同一个短分支 PR 流程。
- **三平台检查成为必需检查**：`required_status_checks.contexts` 为 `ubuntu-latest`、`windows-latest`、
  `macos-latest`（与 `ci.yml` 矩阵 job 的显示名一致，API 回读确认绑定 GitHub Actions app_id `15368`）。
  `strict = true`：合入前 PR 分支必须基于最新 `main`，若另一个 PR 先合入导致 `main` 前进，当前 PR 需先
  同步 `main`（merge 或 rebase）让 CI 在最新合并结果上重跑通过后再合入。
- **分支安全**：`allow_force_pushes = false`、`allow_deletions = false`，禁止强推和删除受保护的 `main`。

### 仓库合并与 CI 触发配套

- 仓库设置 `delete_branch_on_merge = true`：PR 合入后 GitHub 自动删除远端源分支，避免短分支越积越多；
  本地分支与过期的 remote-tracking 引用由开发者在合并后顺手 `git fetch --prune` / 删除清理。
- 现有 `.github/workflows/ci.yml` 已同时配置 `pull_request:` 与 `push: branches: [main]`，因此短分支开 PR
  会自动跑三平台检查，无需修改触发器。对应的工作流细节是：**只 push 短分支但未开 PR 时不会触发 CI**
  （手动 `workflow_dispatch` 除外），所以必须先开 PR 再等必需检查。发行 `release.yml` 的 tag push 触发
  不受影响。
- `AGENTS.md`「PR 约定」与 `.github/CONTRIBUTING.md`「面向维护者」已同步写入上述流程；服务器分支保护的
  具体参数记录在本 Note 中，作为仓库重建或规则漂移时的恢复依据。

## 曾考虑的替代方案

**保留 `next` 作为预发集成分支，只对 `main` 禁直推（否决）。** 单人维护下 `next` 不能提供额外 review
人力，只会把本可独立交付的修复攒成大批次 `next → main`，拉长反馈周期、降低回滚粒度。每个主题各自开短
分支 PR 跑三平台 CI 已经足够。

**只更新 `AGENTS.md` / 模板约定，不开服务器分支保护（否决）。** 此前 `main` 保护为空已经说明纯文本约定
没有强制力；agent 自动化和紧急操作在压力下最容易直推。服务器规则把「PR-only」变成 API 强制的客观约束，
规则漂移时也可通过 API 复核发现。

**要求至少 1 个批准 reviewer 才能合入（否决）。** 单人仓库里作者无法给自己 approve，强制 ≥1 个批准只会
逼着维护者每次用管理员 bypass——那反而架空了保护规则。`required_approving_review_count: 0` 配合强制 PR
与必需 CI，是单人维护且禁止直推的正确组合。

**同时强制 linear history / squash merge，取消 merge commit（否决）。** 仓库现行合入风格是 merge commit，
PR 标题作为 merge commit subject 的约定也建立在合并风格之上；本次目标只改分支数量与合入路径约束，不顺带
改写历史提交图风格。

## 测试

- 删除 `next` 前用 `git merge-base --is-ancestor origin/next origin/main` 验证无未合入提交；删除后用
  `git ls-remote --heads origin` 复核远端只有 `refs/heads/main`。
- 分支保护 PUT 后用 `GET /repos/BoogonClothman/md2pdf/branches/main/protection` 回读确认：
  `required_pull_request_reviews` 存在且 `required_approving_review_count = 0`、`enforce_admins.enabled =
  true`、`required_status_checks.contexts` 恰为三个平台 job 名、`strict = true`、`allow_force_pushes` 与
  `allow_deletions` 均为 false；仓库 GET 确认 `delete_branch_on_merge = true`。
- 未执行测试性直推 `main`（那会污染主分支历史）；规则真实性以 GitHub 返回的保护配置和分支保护机制保证。
- 本批文档与 Note 变更本身在新的短分支 `ci/pr-only-main-workflow` 上向受保护的 `main` 提交 PR，作为新规则
  启用后的首次流程检验；合入必须满足服务器强制要求的三平台检查。
- `npm run verify:notes` 检查 Note 骨架与双向交叉链接通过。

## 后果

**收益。**

- 所有变更（维护者、agent、急修）进入 `main` 的路径统一为「最新 `main` 切短分支 → PR → 三平台 CI 通过 →
  合入并自动删源分支」，不再存在 `next` 批次滞留或管理员直推旁路。
- 分支保护参数完整记录在 Note 中，仓库重建或设置误改时可机械恢复；与外部封闭 PR 的准入政策边界清晰。

**代价与注意事项。**

- **合入速度受必需检查与排队约束**：`strict: true` 下，若有并行 PR 先合入，后续 PR 必须同步最新 `main`
  并重跑三平台 CI；加上近期 `macos-latest` 偶发排队 5～15 分钟，合入延迟会比管理员直推明显变长。单人维护
  建议一次只推进少量串行 PR（或在接受重跑的前提下并行开 PR），不把「绕过检查」当解堵手段。
- **规则不随仓库文件自动备份**：GitHub 分支保护属于平台侧设置，`git clone` 不会带走它；本 Note 与
  `AGENTS.md` 是规则的事实文档，重建仓库时需用管理员 token 重新应用 API 设置。
- **回退方式**：若未来引入第二位维护者并决定改回直接推送流程，需显式 PATCH 分支保护（调整
  `enforce_admins` / `required_pull_request_reviews`）并同步 `AGENTS.md` 与 `CONTRIBUTING.md`；不需要也不应
  为回退而恢复一个长期 `next` 集成分支。

# dsh 会话转移 Phase 1 MVP 设计（Q3 rebind、Q4 fence、三命令）

- 日期：2026-12-22
- 基线：`v0.2.1-rc.2`（tag `dsh-v0.2.1-rc.2`，分支 `c2j/dsh-phase0` 起点；spike 报告已提交于本分支）
- 前置报告：[Phase 0 Spike 报告](../session-transfer-phase0/2026-12-22-spike-report.md)
- 范围：Phase 1 MVP 设计先行文档。本文覆盖 Q3 rebind 设计、Q4 fence 机制、`dsh session export` / `import` / `transfer` 三命令语义、包格式、安全红线与测试映射；实现按本文逐条落地。
- 边界：不修改上游会话存储格式核心（不新增会话日志事件、不改 `SESSION_FORMAT_VERSION`、不改 JSONL 日志帧格式）；fence 使用会话目录内独立持久 sidecar；不动未跟踪 `EvoBuddy/`；清理只用显式固定路径；不 push。

## 1. 结论与范围

Phase 0 结论：Q1 连续性可行，Q2 中断工具调用恢复可行，Q3 路径重绑定需设计修正，Q4 fence 机制可行但未实现。

Phase 1 MVP 交付三个 CLI 子命令：

1. `dsh session export <id>`：在源安装上确认会话空闲、导出当前格式的规范化日志、格式版本、该会话相关的 workspace manifest、可选 git bundle 与白名单 config subset，凭据绝不入包。
2. `dsh session import <file|->`：校验包与内容摘要，使用官方格式目录执行 v0→v4 迁移链与当前格式强校验，落盘到 JSONL 持久化布局，按显式规则处理 rebind，恢复 workspace 绑定与允许的配置子集，并写入 accepted fence。
3. `dsh session transfer <id> --to <user@host>`：在本机生成包并对源会话加 fence（handoff/epoch 标记），通过 ssh（BatchMode，不关闭主机密钥校验）把包流式交给远端 `dsh session import -`，成功后源会话保持 handed-off 只读语义，失败时在仍持有源锁的前提下回滚标记；网络结果未知时保持 fail-closed。

不在 MVP 范围内：反向转移/合并、自动解决目标端同 id 冲突、自动 commit 脏工作树、自动 clone/覆盖目标 git 仓库、Windows 跨主机路径语义、旧版 harness 对 sidecar 的强制识别、通过网络调用远程 API。

## 2. 数据与安全模型

### 2.1 会话身份与放置规则

JSONL 会话目录由 `sessionDir(root, cwd, id) = join(projectDir(root, cwd), encodeSegment(id))` 确定；`assertStoredIdentity` 要求 header 的 `id`、`cwd`、格式版本与压缩后缀同物理路径一致。`root = $DSH_HOME/sessions`。任一导入或重绑定都必须让 header.cwd、目标项目目录与 workspace 记录的 path 三者一致。

### 2.2 包格式（ZIP，`.dsh-session.zip`）

包是 ZIP 归档（使用现有依赖 `fflate`），入口固定白名单，不接受任意路径解压：

```text
manifest.json      包元数据、格式版本、条目路径与 SHA-256 摘要、fence 信息
session.jsonl      物理头部行（type:"session", version:v）+ 事件行，保留源物理格式版本 v
workspace.json     （可选）该会话关联的 workspace 记录与归档/置顶状态子集
config.json        白名单配置子集（仅 profile bundle 列表等非敏感字段）
repo.bundle        （可选）源 cwd 的 git bundle（`git bundle create --all`）
```

`manifest.json` 字段（严格校验，拒绝未知/缺失关键字段）：

```json
{
  "format": "dsh.session-transfer",
  "version": 1,
  "createdAt": "2026-12-22T00:00:00.000Z",
  "harnessVersion": "0.2.1-rc.2",
  "sessionId": "...",
  "sessionFormatVersion": 4,
  "sourceCwd": "/abs/original",
  "compression": "zstd",
  "entries": {
    "log": { "path": "session.jsonl", "sha256": "...", "bytes": 123 },
    "workspace": { "path": "workspace.json", "sha256": "..." },
    "config": { "path": "config.json", "sha256": "..." },
    "gitBundle": { "path": "repo.bundle", "sha256": "...", "repositoryRoot": "/abs/repo", "dirty": false }
  },
  "git": { "kind": "bundle" | "none", "reason": "..." },
  "fence": { "required": false, "epoch": 0 }
}
```

`fence.required=true` 且 `fence.epoch=N` 仅由 `transfer` 设置，导入端必须原子写入 `session.fence.json {state:"accepted", epoch:N}` 后才允许写日志。

### 2.3 凭据与敏感数据排除

导出包只读取会话日志、workspace 域中该会话相关记录、以及 profile 的 bundle 名单；**绝不**读取或打包 `$DSH_HOME/.credentials.yaml`、`.env`、任何 `*credentials*`/`*secret*`/`*token*` 文件、cwd 下未跟踪文件或任意 settings 原文。config subset 只包含 `profiles/<name>/package.json` 的 `dsh.profile.bundles` 数组（以及 profile 名），不包含环境变量、插件本地配置、patch 文件或依赖目录。测试用带唯一 sentinel 文本的 `.credentials.yaml`、`.env`、cwd 敏感文件验证包内任何条目均不出现 sentinel。

传输仅经 ssh 加密通道：使用系统 `ssh`，强制 `BatchMode=yes`（无人值守不等待口令/交互），保留默认主机密钥校验（不得默认 `StrictHostKeyChecking=no`），不传明文密码；远端命令参数逐个 shell 引用，主机名拒绝以 `-` 开头以防选项注入。最低权限：客户端不要求 root，只写 `$DSH_HOME` 下会话/存储/transfers 子目录；远端沿用登录用户权限。容器/无人值守部署要求 `DSH_HOME` 可写、`ssh` 已配置免密密钥与已知主机、远端非交互 shell 能执行 `dsh`；不新增守护进程或网络监听，不绕过文件权限与沙箱。

## 3. Q3 Rebind 设计（先于命令实现成文）

### 3.1 语义

Rebind 是把导入会话从源 `sourceCwd` 显式映射到目标端 `targetCwd` 的事务性操作；它**只**在用户显式给出目标 cwd 且规范化后与源 cwd 不同，或源 header 无 cwd 且用户显式指定时发生。默认（未给 `--cwd`）不猜测、不根据进程当前目录或目录名相似性自动映射。

路径规则：

1. 目标路径必须是已存在目录的绝对路径（拒绝相对路径、空串、不存在路径、非目录、不可解析路径，fail-loud）。`--cwd` 允许相对路径时先按 `process.cwd()` 解析为绝对再 `realpath`？设计取更严格：接受绝对路径或解析后必须存在，统一 `fs.realpath` 规范化（与 workspace `realpathNormalize` 一致）；若给出相对路径直接拒绝并提示需绝对路径，避免隐式依赖。
2. 规范化后的 `targetCwd === sourceCwd` 视为同路径导入，不 rebind：header.cwd 保持原值，不写 rebind 通知，不产生映射记录。
3. `--cwd` 规范化后不同于源 cwd（含源 header 无 cwd）时执行 rebind：
   - 仅重写 header 的 `cwd` 字段为规范化 `targetCwd`，其余身份字段（id、createdAt、parentSession、isSeeded、origin、delegationDepth、agentPreset）保持不变；事件内容不改写。
   - 日志放置在 `sessionDir(root, targetCwd, id)`，保证 `assertStoredIdentity` 通过。
   - 历史事件中已记录的原绝对路径（如 `working-directory/change`、工具参数/结果文本）**保持原样**，不静默改写；因此可能仍指向旧路径，通知中明确提示。
   - 写入持久 rebind 通知 `session.rebind.json`（位于新会话目录）：`{version:1, sessionId, fromCwd, toCwd, reboundAt, originalPathsRetained:true, workspaceReconciled:true}`；同时在 stdout 打印用户可见通知（源/目标路径、历史路径未改写、workspace 已对齐目标路径）。导入输出 JSON 报告也包含 `rebind` 字段。
   - workspace 对账：找到目标 `$DSH_HOME/storages/workspace.json`（无则创建合法单单元文档）。把旧路径 `sourceCwd` 下包含该 sessionId 的 workspace 记录迁移/合并到 `targetCwd` 对应记录：从旧记录移除该 sessionId（若记录变空且仅此会话可保留/清理，MVP 保留旧 workspace 记录但移除成员，避免破坏其他会话）；目标路径若已有 workspace 记录则加入 sessionId，否则创建新记录（path=targetCwd，title 继承旧记录标题或 basename，timestamps 更新），保留 archived/pinned 成员状态与全局 workspaceIds。写入使用原子写并加文件锁；损坏 JSON fail-loud，不覆盖未知结构。
4. 未显式 `--cwd` 时：
   - 源 header 有 cwd：若目标机器上该源 cwd 不存在（或不是目录），导入 fail-loud 并提示使用 `--cwd <已存在绝对目录>`（不自动建目录、不自动映射）；若存在则同路径放置。
   - 源 header 无 cwd：放置到 `_no-cwd` 项目目录；若用户显式 `--cwd`，则按 rebind 规则补写 cwd。
5. 失败与原子性：目标 id 已存在（任意 cwd 下已有同名会话）、目标会话目录在本次导入前已存在、目标目录冲突、workspace 结构损坏、日志校验/迁移失败、写入失败均 fail-loud；不留下半成品日志。写入顺序：校验与内存迁移 → 预检查冲突 → 创建会话（写入 accepted fence 与完整日志并 flush/close）→ 原子更新 workspace → 写 config 缺失 profile → 提取 git bundle → 输出报告；任一步失败回滚本次新建会话目录（仅已知精确路径）、rebind 通知与 workspace 前像（若已修改），回滚失败与原始错误一起报告。已有会话文件绝不覆盖。
6. 三种 Q3 形态的预期结果（rebind 矩阵测试）：
   - 形态 A「不同 cwd」：目标要求与源 cwd 不同的工作目录而未显式 rebind（或直接以不匹配 cwd 打开/放置）→ 明确拒绝，不静默映射。
   - 形态 B「仅搬目录不改 header」：把已导入会话目录移动到另一项目目录而 header.cwd 仍为旧路径 → 打开/恢复被持久化身份校验明确拒绝（`assertStoredIdentity` 路径/身份不一致），无静默加载。
   - 形态 C「改 header 并搬迁」：通过 `dsh session import --cwd <新路径>` 显式 rebind → 新路径下成功打开并续写，stdout/报告与 `session.rebind.json` 均可见通知，历史事件原路径保持不变，workspace 绑定对齐新路径。

### 3.2 与持久化/API 的关系

CLI rebind 在导入时完成 header 改写与落盘，因此后续官方 `SessionPersistence.open(id, access)` 按 header.cwd 正常找到日志并通过 `assertStoredIdentity`；工作目录服务仍从 header.cwd 初始化，之后的事件仍可继续记录 `working-directory/change`。不改变 `assertAdoptable` / `ApiSessionCwdConflict` 的既有拒绝语义。

## 4. Q4 Fence 机制（持久 handoff/epoch + 写前 freshness）

### 4.1 持久 sidecar（不碰日志格式核心）

在会话目录内新增 `session.fence.json`（独立于会话日志，不进入事件流，不改 `SESSION_FORMAT_VERSION`、不改物理帧、不需要旧版本 ignorable 事件）：

```json
{
  "version": 1,
  "state": "handed-off" | "accepted",
  "epoch": 2,
  "owner": "transfer:user@host" | "import:host",
  "updatedAt": "2026-12-22T00:00:00.000Z"
}
```

- 校验：版本必须为 1；state 枚举；epoch 为正安全整数；owner 非空字符串；updatedAt 合法 ISO。文件缺失视为 epoch 0 / 无 fence；存在但 JSON/字段非法抛 `SessionPersistenceCorruptionError`（fail-loud，不当作无标记）。
- 写入：临时文件（同目录，独占创建）→ 写入完整 JSON → `fsync` → `rename` 原子发布；目录 `mkdir` 0700；失败清理临时文件并报错。
- 清除/回滚仅允许在持有源写租约时执行（transfer 失败回滚）；不允许任意删除他人标记。
- 公开辅助 API 供 CLI 使用（由 `dsh-session-persistence-jsonl` 导出并带 JSDoc）：fence 路径、读取、原子写、清除、写前校验；与 JSONL 后端共享同一实现。

### 4.2 写所有权状态机

- 新会话 / 无 fence（epoch 0）：write handle 绑定 expectedEpoch=0；允许首次 materialize/写入。若首次写入前出现 accepted/handed-off 标记（epoch>0）而 handle expectedEpoch=0，则视为所有权丢失。
- 导入 / accepted（epoch=N，state=accepted）：write handle 打开/创建时记录 expectedEpoch=N；只有 marker 仍为 accepted 且 epoch=N 才允许写。
- handoff（epoch=N，state=handed-off）：`transfer` 在持有源写租约（进程内 claim + kernel `flock session.lock`）期间原子写入 handed-off，epoch 递增为 N+1（从未有标记则为 1）。之后源端任何写入路径均被拒绝。
- 接受方：`import` 在新安装/新会话目录写入 accepted，epoch 取包 `fence.epoch`（transfer 包必填；普通 export 包使用 1 或源当前 epoch，MVP 普通导出为 1）。源端 handed-off 标记永不变为 accepted；两侧目录独立，epoch 用于拒绝旧 handle/重启后的源端写入。

### 4.3 校验点（freshness：每次写前重读持久标记）

在 JSONL 后端写路径上增加统一 `assertWriteOwnership`（读 marker 并比对 state/epoch）：

1. `open(id, "write")`：取得 kernel `flock` 并解析 stored log 后、发布迁移或返回 handle 前校验；handed-off 或 epoch 不匹配（含期望 >0 但标记缺失）抛 `SessionOwnershipLostError`。迁移发布前拒绝，避免复活实例迁移旧日志。释放租约与 claim 保持原清理路径。
2. `create(header)`：若现存 fence 可读，立即解析并拒绝 handed-off（accepted 则绑定其 epoch）；项目路径不可达等存储故障不在 create 暴露，保持会话懒物化。首次 materialize（`ensureLease` 之后、写 header 之前）仍按同一 freshness 规则校验：handed-off 或 accepted epoch 与 handle 期望不一致时拒绝，期望 0 且无 marker 正常。
3. `append` / 批量 `persistContiguous`：在 `ensureLease()` 之后、任何 torn tail 修复截断、recovered tail 重写、`persistBatch` 之前重读 marker；拒绝时不得产生任何字节写入或修复。
4. `flush()`：即使 `state.materialized` 为 true 的早返回路径也必须先校验（flush 是持久性屏障，不能在 handed-off 后静默成功）；materialize 分支在 `persistHeader` 前校验。
5. 读取路径不因 handed-off 被阻断（旧会话仍可导出/审阅读取）；只有写/修复被拒。源 handle 在 handoff 后语义上只读：后续 append/flush/repair 均以 `SessionOwnershipLostError` 失败，checkpoint-policy 的 fail-closed flush 会把受保护错误传播给调用方，不继续模型/工具步骤。
6. `close()` 无新写入时按既有语义释放租约与 claim，不因手工清理 marker 而阻断关闭；若 buffer 中尚有事件需落盘，则走上述 persistContiguous/flush 校验并失败，错误聚合后上报，不静默丢事件。源端 handoff 后不会再有成功写入；transfer 的源 handle 直接不缓冲、完成 handoff 后关闭，等价只读封存。

### 4.4 Transfer 顺序、崩溃与未知结果

1. 源端打开 write handle（已有活跃写者则 `SessionAlreadyOwnedError` fail-loud；不自驱逐），确认日志平衡（无 open turn；否则拒绝，要求先正常完成或恢复修复），读取/生成包。
2. 源端在仍持有 lease 时写入 handed-off marker（epoch+1）；自此源端所有写路径 fail-closed。源日志文件保持原样不截断。
3. 通过 ssh stdin 把包交给远端 `dsh session import - --cwd ...`；远端导入校验、落盘、写 accepted marker、输出报告。
4. 远端成功退出：源端保留 handed-off 标记并关闭源 handle；stdout 输出 transfer 结果与源端已封存通知。不删除源数据。
5. ssh/远端明确失败且源 lease 仍持有、未出现结果未知：清除 handed-off marker 回滚到 handoff 前状态（若回滚失败，保留标记并聚合报错，fail-closed）。
6. 崩溃/断连导致无法确认远端是否已完成导入：不自动回滚，源端保持 handed-off，错误明确报告「远端结果未知，源端保持只读封存」，由操作者人工核对目标后处理（MVP 不提供自动解锁命令）。这优先避免双写者。
7. 本地容器/重启形态验证：handoff 后销毁重建持久化 Context/重新打开 write handle 被拒；旧进程存活持有旧 handle 尝试 append/flush 被拒；真实进程重启用子进程/CLI e2e 验证；容器版三重启形态探针（旧 handle 存活、容器重启、容器销毁重建）按 Owner 授权补充证据。容器重启仅覆盖进程级语义+卷持久化；宿主内核级重启语义 Mars-only。Mars 验收门标注为「容器证据已完成（Owner 授权替代），原生 ext4 回填待 Mars 上电」，Mars 回归后 native ext4 复跑不取消（两套证据并存）。

### 4.5 旧版本兼容与已知限制

- 旧 harness 不认识 `session.fence.json`，仍可在 handed-off 后写日志；MVP 的强制 fence 仅覆盖本版本及之后实现该机制的实例。真正安全迁移需要升级双方 harness，文档明确不承诺旧版保护。
- 离线拷贝/绕过 CLI 手动复制目录仍会复制 sidecar；若只复制日志到新目录，fence 语义不保证跨未协调副本的单写者（同一 epoch 的源/目标副本不共享 lease）。MVP 通过 transfer handoff 保证受控路径；普通 export/import 是显式复制，两个副本各自独立，文档提示不要同时续写同一 id 的两个副本。
- fence 依赖会话目录所在文件系统提供原子 rename/fsync 和 POSIX flock（Linux/macOS）；Windows 使用既有租约实现但 MVP 只在 macOS/Linux 语义验证。

## 5. 三命令语义

### 5.1 CLI 路由

`apps/cli/src/args.ts` 保留首个位置参数 `session`（与 `plugin` 同级）：`dsh session export|import|transfer ...` 不经过 profile 简写展开，必须直接使用系统/安装的 `dsh`（源码运行 `pnpm dsh session ...` 同样路由）。`dsh --profile session` 仍可作为 profile 名。子命令严格校验参数，未知 flag/缺少参数/错误退出码 1，错误写 stderr；`-h/--help` 退出 0。`bin.ts` 增加 `session` 分支动态导入命令模块并传递退出码。

### 5.2 `dsh session export <id> [--output <file>]`

1. 解析 `$DSH_HOME`（`DSH_HOME` env 或默认），定位 `sessions/`，压缩编码按根目录已有 JSONL 文件检测（默认 zstd）。
2. 以 write 打开目标会话获取独占租约（有活跃写者即失败，实现「空闲检查」），读取/校验存储日志；用 repair 辅助判定无未闭合 turn（`openTurnClosers`/`interruptedTurnClosers` 非空即拒绝并说明先恢复完成），不自动追加 closers。flush/close 完成持久性屏障后释放租约。
3. 读取 header/事件（当前格式），生成归档：manifest、`session.jsonl`（`encodeCurrentHeader` + `encodeCurrentEvent`，保留 source format version 字段）、相关 workspace 子集、白名单 profile config subset、若 cwd 是 git 工作树且至少有一个提交则 `git bundle create --all`（用临时固定父目录内临时文件，完成后即清理）；非 git 或无提交记录 `git.kind=none` 与原因；脏工作树写入 manifest `dirty:true` 并提示未包含未提交内容。
4. 默认输出 `<cwd>/<id>.dsh-session.zip`；先写临时文件再原子 rename，已存在输出文件 fail-loud 不覆盖（或 `--force`？MVP 不提供覆盖，避免误删）。
5. stdout 输出简洁摘要（包路径、session id、format version、是否含 workspace/config/git、fence 状态、warnings）。

### 5.3 `dsh session import <file|-> [--cwd <abs-dir>]`

1. 读入 ZIP（`-` 从 stdin），校验 manifest 格式/版本/字段、入口白名单、摘要与大小、sources 完整性；拒绝未知未来包版本、路径穿越、摘要不匹配、损坏 ZIP。日志头用官方 `sessionFormatCatalog.readHeader` 分类：`unsupported`（更新版本/不支持迁移）与 `malformed` fail-loud；`migration-required` 走官方 v0→v4 迁移链：`createRestore(header, {recovery:'strict', validation:'current'})` 逐行 `decodeRow` + `finish`，`validation:'current'` 确保当前格式强校验（未知必需事件类型拒绝，ignorable 保持规则）。校验 manifest 记录版本与物理头版本一致；拒绝 JSONL 中多余空白/非 JSON 行、空日志、头 id 与 manifest 不符。
2. 解析目标 cwd（3.1 规则）；校验目标 id 在 `$DSH_HOME/sessions` 下任意项目目录不存在、目标会话目录不存在（冲突 fail-loud，绝不覆盖）。目标根压缩编码检测（空根默认 zstd）。
3. 放置：构造当前 v4 header（必要时改写 cwd），用 JSONL 持久化创建会话并追加全部当前事件（`create` + `append` + `flush` + `close`，保持 inheritedEventCount/seed 标记语义；通过官方 `validateStoredEvents` 校验）。导入先写 accepted fence（普通 export 包 epoch=1，transfer 包用 manifest epoch；`session.fence.json` 位于目标会话目录），确保恢复后可继续写且旧 handle 无法写。若有 rebind 写 `session.rebind.json` 并输出通知。
4. 恢复 workspace（3.1 规则，仅针对该 session，保留其他记录与字段；损坏 storage fail-loud；使用锁与原子写）。恢复 config subset：为缺失 profile 写入最小 `package.json`（name + `dsh.profile.bundles`），已有 profile 不覆盖并报告 skipped。若有 git bundle：校验摘要后写入 `$DSH_HOME/transfers/imported/<id>/repo.bundle` 并在输出提示可用 `git clone` 查看；不自动改写/覆盖目标工作目录。
5. 输出 JSON 摘要（sessionId、path、cwd、migrated fromVersion→4、rebind 信息、workspace/config/git 处理结果、fence 状态）。
6. 任一失败按 3.1 回滚本次新建会话目录与 workspace 前像并明确报错。

### 5.4 `dsh session transfer <id> --to <user@host> [--remote-dsh <cmd>] [--remote-cwd <abs-dir>]`

1. `<id>` 语义同 export；`--to` 必填且校验主机字符串（拒绝以 `-` 开头/非法字符）。
2. 源端按 4.4 获取独占写租约、确认平衡空闲、构建 transfer 包（与 export 相同内容，但 manifest `fence:{required:true, epoch:N+1}`），原子写入源目录 handed-off marker（需要源已存在 marker 则 epoch 递增；无 marker 则 epoch=1），保持源 handler 不写日志且随后关闭/封存。
3. 通过 `ssh -o BatchMode=yes -o ConnectTimeout=15 -- <dest> <remoteCmd>` 把包经 stdin 传给远端 `dsh session import -`（OpenSSH 的 `--` 位于 destination 之前以终止选项解析，同时 `--to` 拒绝以 `-` 开头或含非法字符的 host；不覆盖用户 ssh_config 主机密钥策略；默认远端命令 `dsh session import -`，`--remote-dsh` 仅允许安全命令字符串并整体 shell 引用，`--remote-cwd` 作为 `--cwd` 传递）。转发远端 stderr，收集 stdout 报告。
4. 成功退出则保留源 handed-off（只读封存），stdout 输出 transfer 报告与源封存提示；明确失败（ssh 非零且未出现不确定）按 4.4 回滚 marker；超时/连接中断等结果未知保持 handed-off 并报未知结果。
5. 凭据绝不随包传输；ssh 加密；无人值守由 BatchMode + 远端非交互导入保证；失败信息包含下一步可操作提示（源是否仍封存、目标是否需人工核对）。

## 6. 实现映射与验收测试

### 6.1 代码映射

- Fence 核心：`packages/session/session-persistence-jsonl/src/fence.ts`（sidecar schema/读写/校验/路径），`storage.ts`（write-open/materialize/append/flush 前 freshness），`index.ts`（open write/create 钩子与公开导出），错误文档更新。
- CLI 路由：`apps/cli/src/args.ts`、`apps/cli/src/bin.ts`、`apps/cli/src/session.ts`（或拆分的命令模块），`apps/cli/package.json` 运行时依赖与 `apps/cli/tsconfig.json` 引用。
- 文档：本设计文档；相关包 README/JSDoc（按仓库双语文档规则）；最终验收报告 `experiments/session-transfer-phase1/2026-12-22-mvp-acceptance.md`。

### 6.2 测试矩阵

| 需求 | 测试 |
|---|---|
| Q4 handed-off 拒绝新写打开 | JSONL 单测：写 handed-off 后 `open(write)` 抛 `SessionOwnershipLostError`；重建 Context 重启形态同样拒绝 |
| Q4 源实例复活写拒绝（核心） | 旧 handle 已打开/缓冲，外部写 handed-off，再 `append`/`flush` 均抛 `SessionOwnershipLostError` 且日志字节不变；本地子进程重启尝试写被拒；CLI e2e transfer 后源端再次写/续写被拒 |
| Q4 freshness 全路径 | create 首写、append 批量、torn-tail 修复前、flush materialized 早返回均校验；accepted 同 epoch 可写、epoch 不匹配/标记缺失拒绝；损坏 fence fail-loud |
| Q3 rebind 矩阵三形态 | 形态 A 不同 cwd 未显式映射拒绝；形态 B 搬目录不改 header 被身份校验拒绝；形态 C `import --cwd` 重写 header+搬迁成功，stdout/JSON/`session.rebind.json` 通知、历史路径保留、workspace 对齐 |
| Q3 规则 | 相对/缺失/非目录 `--cwd` fail-loud；同路径不 rebind；源 header 无 cwd 处理；workspace 损坏 fail-loud/回滚 |
| 三命令基本功能 | export 空闲检查（活跃写者/未闭合 turn 拒绝）、包内容/摘要、git bundle（git 仓库/非 git）、config 白名单；import 校验/冲突/回滚/zip 摘要与未知版本拒绝；transfer ssh 编排/失败回滚/未知结果保持封存 |
| 官方 v0→v4 迁移 | 导入 v0 夹具包经官方 catalog 迁移为 v4 并校验；unsupported/malformed/未知必需事件拒绝；ignorable 规则保留 |
| 凭据与安全 | 包内任何条目不得出现 `.credentials.yaml`/`.env` sentinel；url/ssh 参数引用/拒绝恶意 host；不默认关闭 host key 检查 |
| 双安装端到端 | 复用 Phase 0 副本安装与 mock provider 记忆标记法：export → 第二安装 import → resume 连续性与模型请求含历史 → transfer/远端 import → 源端复活写入被拒 |
| Linux/Mars | 容器版三重启形态探针完成（旧 handle/容器重启/销毁重建 + Linux flock/rename/ext4 卷语义）；宿主内核级重启与原生 ext4 回填由 Mars 真机完成，当前标注「容器证据已完成（Owner 授权替代），原生 ext4 回填待 Mars 上电」，Mars 回归后两套证据并存 |
| 真实模型 | 环境 `DEEPSEEK_API_KEY` 返回 402 时，验收报告明确写「真实模型端到端未验证」，并披露 mock provider；密钥恢复后再补真实验证，不阻塞合并 |

### 6.3 验收口径

- 设计先行：本文先于命令代码提交/落档，实现逐条对应本文编号。
- 构建与测试：相关单元/集成/e2e 全绿，`build:artifacts` 后 `build:check`（或 `build`）通过，相关文档检查通过；git 工作树仅含交付物（不触碰未跟踪 `EvoBuddy/`），不 push。
- 验收报告必须包含：测试计数与命令、设计到实现映射、双安装端到端证据与记忆标记、rebind 矩阵与 fence 测试结果、Mars 状态、真实模型未验证边界与 mock provider 披露、已知限制。

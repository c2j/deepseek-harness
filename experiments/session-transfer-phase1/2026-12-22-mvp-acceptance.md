# dsh 会话转移 Phase 1 MVP 验收报告

- 日期：2026-12-22
- 基线：`v0.2.1-rc.2`（tag `dsh-v0.2.1-rc.2`，分支 `c2j/dsh-phase0`）
- 前置交付：[MVP 设计文档](2026-12-22-mvp-design.md)、[Phase 0 Spike 报告](../session-transfer-phase0/2026-12-22-spike-report.md)
- 结论：三命令 `dsh session export` / `dsh session import` / `dsh session transfer` 已实现并通过单元、集成、双安装端到端与 Linux 语义补测（含容器版三重启形态探针）；**真实模型端到端未验证**（环境 `DEEPSEEK_API_KEY` 返回 HTTP 402），双安装端到端使用本地 mock provider，密钥恢复后再补真实验证，不阻塞合并。**Mars 验收门标注：容器证据已完成（Owner 授权替代），原生 ext4 回填待 Mars 上电**（详见 §7）。

## 1. 交付物

- 设计文档：`experiments/session-transfer-phase1/2026-12-22-mvp-design.md`（命令代码提交前落档，本报告与实现同步修正了 §4.3 create 懒物化与 §5.4 OpenSSH 参数顺序两处实现对应描述）。
- CLI：`apps/cli/src/session-package.ts`（包编解码、官方格式迁移恢复、workspace/config/git/fence 校验与恢复）、`apps/cli/src/session.ts`（export/import/transfer 与输出）、`apps/cli/src/args.ts`、`apps/cli/src/bin.ts`。
- Fence：`packages/session/session-persistence-jsonl/src/fence.ts`、`storage.ts`、`index.ts`；错误契约更新于 `packages/session/session-persistence/src/errors.ts`。
- 测试：`packages/session/session-persistence-jsonl/tests/fence.spec.ts`、`apps/cli/tests/session.spec.ts`、`apps/cli/tests/session-package.spec.ts`、`apps/cli/tests/args.spec.ts`、`apps/cli/tests/session-transfer.e2e.ts`、`apps/cli/tests/profiles/packed-installation.ts`（新增 `includeHostPlatformPackage` 选项）。
- 容器探针：`experiments/session-transfer-phase1/container-restart-probe.mjs`（Linux 容器三重启形态、ext4 卷持久化与 flock/原子写语义；证据与覆盖边界见 §7）。
- 文档与帮助：`apps/cli/README*.md`、`apps/cli/reference/README*.md`、`packages/session/session-persistence-jsonl/README*.md`、`scripts/gen-cli-help.ts`、`scripts/gen-cli-help.spec.ts`、`docs/cli-help*.md`。
- 未修改上游会话日志格式、事件帧或 `SESSION_FORMAT_VERSION`；fence 为会话目录内独立 `session.fence.json` sidecar。

## 2. 设计到实现映射

| 设计条目 | 实现与证据 |
|---|---|
| §3.1 Q3 rebind 规则 | `resolveRebindCwd`/`canonicalSourceCwd` 在 `session-package.ts`；import 显式 `--cwd` 时改写 header.cwd、写 `session.rebind.json`、stdout 通知、workspace 对齐；同路径不 rebind；相对/缺失/非目录 `--cwd` fail-loud。 |
| §3 Q3 三形态矩阵 | `session.spec.ts`：形态 A（`rejects a missing source cwd without --cwd and invalid --cwd inputs (form A)`）、形态 B（`rejects a session directory moved without rewriting its header (form B)`）、形态 C（`rebinds with --cwd, notifies, preserves event paths, reconciles workspace, and continues writing (form C)`）；附加同路径不 rebind 与 no-cwd 用例。 |
| §4.2 Q4 状态机 | `fence.ts`：独立 sidecar，version 1、state `handed-off`/`accepted`、正安全整数 epoch、非空 owner、ISO UTC updatedAt；缺失即 epoch 0，损坏抛 `SessionPersistenceCorruptionError`；握手标记永不变 accepted。 |
| §4.3 写前 freshness 全路径 | `storage.ts`/`index.ts`：write-open、create materialize、append/批量 `persistContiguous` 的 torn-tail 修复前、`flush()` 含已 materialize 早返回前均校验；handed-off/epoch 不匹配/期望非零但标记缺失抛 `SessionOwnershipLostError`；读取路径仍允许。 |
| §4.3 create 与懒物化 | create 对可读现存 fence 在创建时拒绝 handed-off 或绑定 accepted epoch；项目目录不可达（`ENOTDIR`）保持懒物化，把存储故障推迟到首次物化写入，已有 `jsonl.spec.ts` 存储故障用例保持通过。 |
| §5.1 `dsh session export` | 空闲检查（活跃写者/未闭合 turn 拒绝）、读/写锁与 flush 屏障、白名单 ZIP（manifest/session.jsonl/workspace.json/config.json/repo.bundle）、SHA-256/大小/路径校验、凭据排除、git bundle 与脏工作树警告、stdout JSON 报告、错误走 stderr 与 exit 1。 |
| §5.2 `dsh session import` | ZIP 严格校验、官方 `sessionFormatCatalog` 头分类与 `createRestore(header,{recovery:'strict',validation:'current'})` 走 v0→v4 迁移链、当前格式强校验、冲突拒绝、accepted fence、workspace/config/git 恢复、缺失 profile 创建、失败回滚精确新建路径/workspace 前像/创建 profile、stdout 通知与 JSON 报告。 |
| §5.3 `dsh session transfer` | 源端独占写租约与平衡检查、transfer 包 `fence:{required:true,epoch:N+1}`、handed-off 标记原子写入、ssh stdin 流式导入、exact ssh 参数断言、明显失败回滚 marker（含恢复 prior accepted fence）、结果未知 fail-closed 保持 handed-off 并提示人工核对、无自动解锁。 |
| §5.4 ssh 安全参数 | 实现为 `ssh -o BatchMode=yes -o ConnectTimeout=15 -- <dest> <remoteCmd>`；`--` 位于 destination 前终止选项解析，同时 `--to` 拒绝以 `-` 开头/非法字符的 host；保留用户 ssh_config 主机密钥校验（无 `StrictHostKeyChecking=no`）；`--remote-dsh`/`--remote-cwd` 整体 shell 引用并校验；设计 §5.4 已同步为准确参数顺序。 |
| §6 测试矩阵与文档 | 见下方命令与测试结果；双语 README、JSDoc、翻译配对记录与生成 CLI help 已更新。 |

## 3. 验证命令与结果

- JSONL 包测试与覆盖率：`./node_modules/.bin/vitest run packages/session/session-persistence-jsonl/tests --coverage --coverage.include='packages/session/session-persistence-jsonl/src/**/*.ts' --coverage.reporter=text`。结果：21 个测试文件通过，768 passed / 1 skipped；包内 `src` 全部文件 statements/branches/functions/lines 100%，包括 `fence.ts`、`index.ts`、`storage.ts`。
- 聚焦单元/集成测试：`./node_modules/.bin/vitest run apps/cli/tests/session.spec.ts apps/cli/tests/session-package.spec.ts apps/cli/tests/args.spec.ts packages/session/session-persistence-jsonl/tests/fence.spec.ts scripts/gen-cli-help.spec.ts`。结果：5 文件 159 passed（`args.spec.ts` 79、`session.spec.ts` 32、`fence.spec.ts` 22、`session-package.spec.ts` 16、`gen-cli-help.spec.ts` 10）。
- 双安装端到端：`./node_modules/.bin/vitest run --config vitest.e2e.config.ts apps/cli/tests/session-transfer.e2e.ts --reporter=verbose`。结果：1 passed（测试 22.5s，总时长 23.12s），在最新 `pnpm run build` 产物上运行。
- 构建与类型检查：`pnpm run build` 通过（9 gates passed，0 failed：host/client compiler、Host Typert、host/client bundle、host/client aggregate check、Web build、Desktop bundle）；`pnpm run typecheck` 通过（5 gates passed）。
- Lint：`./node_modules/.bin/tsx scripts/run-oxlint.ts .` 在 5723 文件上 0 errors、1 warning；唯一 warning 为基线既有 `packages/experimental/client-ui-cot-translation/src/index.ts:82` 的未使用 disable 指令，与本次交付无关；本次变更的 16 个 TS 文件聚焦 lint 为 0 warnings / 0 errors。
- 文档门禁：`./node_modules/.bin/tsx scripts/gen-cli-help.ts --check` 通过（11 help pages current）；`./node_modules/.bin/tsx scripts/verify-translation-pairing.ts` 通过（1014 pairs consistent）；`./node_modules/.bin/tsx scripts/verify-export-jsdoc.ts` 通过。`pnpm run test:docs`（doc-quick）20/21 通过，唯一失败为基线既有 `python/sdk/uv.lock:113 commit-hash`（`verify-repository-references` 对未改动基线文件报错，与本次交付无关）；修正设计文档后直接运行 `verify-repository-references.ts` 仅剩该基线条目。

## 4. 双安装端到端证据

- 安装与环境：`createPackedInstallation('dsh-session-transfer-e2e-', [], { includeHostPlatformPackage: true })` 打包完整产品闭包并安装独立副本 A，复制为独立副本 B；A/B/目标 home 三套隔离 `DSH_HOME`，含独立 session 存储、workspace storage、profiles 与凭据 sentinel 文件；源项目为真实 git 仓库含提交与未提交脏文件。
- Mock provider 披露：端到端使用 `@deepseek-ai/dsh-llm-mock-server` 的 `startMockLlmServer` 本地 Anthropic Messages mock，不是真实模型调用；测试设假 `DEEPSEEK_API_KEY` 与本地 `DEEPSEEK_BASE_URL`。首轮任务要求记住标记 `ZEBRA-7419` 并回复 `STORED`，mock 只返回 `STORED`；导入后第二轮恢复任务时断言发往 mock 的 transcript 包含首轮任务文本、历史 assistant `STORED` 与第二轮任务，模型返回历史标记 `ZEBRA-7419`，验证跨安装 resume 连续性。
- Export/import 证据：A 中 export 生成的 ZIP 校验条目白名单与摘要、manifest、workspace、profile bundles 配置子集（`dev` 与自动初始化的 `headless`）、git bundle 及 source session log 未变；所有 sentinel（`.credentials.yaml`、`.env`、`*secret*`/`*token*`/`*credentials*` 及 profile patch sentinel）不出现在包内任何条目。B 上用 `import --cwd <target>` 显式 rebind：目标会话目录写入 accepted fence（epoch 1）与 `session.rebind.json`，workspace/config/git 恢复，随后 B 的 headless profile resume 成功并产生包含历史的模型请求。
- Transfer 证据：A 通过 fake `ssh`（记录参数并执行远端命令）运行 `dsh session transfer <id> --to user@host --remote-dsh <remoteDsh> --remote-cwd <projectT>`；断言实际 ssh argv 为 `-o BatchMode=yes -o ConnectTimeout=15 -- user@host '<remoteDsh>' 'session' 'import' '-' '--cwd' '<projectT>'`，未出现 `StrictHostKeyChecking=no`；远端目标 home T 写入并恢复成功，源会话 fence 变为 `handed-off` epoch 1，目标 fence 为 `accepted` epoch 1，目标端 resume 请求可继续读历史并回复标记。
- 源端只读与复活拒绝：transfer 后源端仍可只读 export（`allowHandedOffRead`），日志字节保持不变；随后在 A 上以真实独立子进程（packed CLI headless `--session-id <id>`）尝试续写，进程退出码 1、stdout JSON error 与 stderr 均含 `write ownership was lost`、mock 请求数为 0、源日志字节未变、fence 仍为 `handed-off`。

## 5. Q3 rebind 矩阵结果

| 形态 | 行为 | 验证 |
|---|---|---|
| 形态 A 不同 cwd 未显式映射 | 缺失源 cwd 且未给 `--cwd`、相对/缺失/非目录 `--cwd` 均明确拒绝，不静默重绑定 | `session.spec.ts` 形态 A 用例通过 |
| 形态 B 搬目录不改 header | 直接搬迁目录后打开被既有身份校验拒绝，不静默接受错误 cwd | `session.spec.ts` 形态 B 用例通过 |
| 形态 C 显式 `--cwd` rebind | `import --cwd <新路径>` 规范化并改写 header.cwd；stdout 与 JSON 报告含 rebind 通知；写 `session.rebind.json`；历史事件内原路径不改写；workspace 绑定对齐新路径；之后可持续写入 | `session.spec.ts` 形态 C 用例与双安装 e2e 通过 |
| 附加规则 | `--cwd` 与源 cwd 规范化后相同则不 rebind；源 header 无 cwd 时落入 `_no-cwd` 或按显式 `--cwd` rebind；workspace 损坏 fail-loud 并回滚 | `session.spec.ts` 对应用例通过 |

## 6. Q4 fence 测试结果与故障语义

- 本地旧 handle/重启拒绝：`fence.spec.ts` 验证 handed-off 后旧 write handle 的 `append`/`flush` 抛 `SessionOwnershipLostError` 且日志字节不变；关闭并重建持久化 Context 后 `open(write)` 仍拒绝，`open(read)` 允许；accepted epoch 绑定、epoch 不匹配、accepted 标记消失、handed-off 后 torn-tail 修复前拒绝、损坏 fence fail-loud 均有覆盖（22 tests 通过）。
- 子进程重启形态：双安装 e2e 用真实子进程复活源安装并尝试 headless 续写，被 `write ownership is lost` 拒绝且零模型请求、日志字节不变。
- 容器版三重启形态探针：Docker Desktop Linux arm64 容器（Node v22.24.0，命名卷 ext4，真实构建的 JSONL 后端）验证三形态：①旧 handle 存活时外部写入 handed-off fence，之后 `append`/`flush` 均被 `SessionOwnershipLostError` 拒绝且日志字节不变；②`docker restart` 容器进程重启后新进程 write-open 被拒、read 允许、日志不变，且容器存活期间第二写者被 `SessionAlreadyOwnedError` 阻止；③`docker rm` 后新容器挂同一命名卷重建，fence/日志/权限持久、写被拒而读允许。Linux flock/原子写/rename/fsync/权限/ENOTDIR/损坏 fail-loud 与 handed-off 源只读 CLI export 均通过；详细命令、输出与覆盖边界见 §7。
- Transfer fence 语义：`session.spec.ts` 与 e2e 覆盖源 handed-off 原子写入、成功保留封存、明确 ssh 失败/进程错误回滚 marker（含恢复先前 accepted fence 精确内容）、ssh runner 抛错等结果未知保持 handed-off 且不自动解锁、已有活跃写者/未闭合 turn 拒绝。
- 说明：sidecar 不进入会话日志，旧格式/旧 harness 不读取该文件；本版本 JSONL 后端在写路径上强制 freshness 校验，读路径与 export 只读不被阻断。

## 7. Mars Linux 验证与容器替代证据

- 验收门标注（Owner 授权）：**容器证据已完成（Owner 授权替代），原生 ext4 回填待 Mars 上电**。
- 当前 Mars 状态：2026-12-22 复测 `ssh -o BatchMode=yes -o ConnectTimeout=5 c2j@Mars 'uname -srm'` 返回 `ssh: connect to host mars port 22: Operation timed out`（exit 255），Mars 离线。
- 此前 Mars 在线证据（保留）：`ssh -o BatchMode=yes -o ConnectTimeout=10 c2j@Mars 'uname -srm && node --version'` 成功，远端 `Linux 6.8.0-149-generic x86_64`、`~/.nvm/versions/node/v22.21.1/bin/node`；经 ssh stdin 运行自包含 Node 22 语义脚本输出 `mars-semantics: PASS node=v22.21.1 platform=linux/x64`，覆盖目录 0700、fence 临时文件独占创建与 EEXIST、0600、`fsync` 后原子 `rename` 替换、`ENOTDIR`、`flock` 跨进程互斥与释放后重获取；OpenSSH 8.9p1 下 `ssh -o BatchMode=yes -o ConnectTimeout=2 -- c2j@localhost true` 返回 exit 255 `Host key verification failed.`（保留主机密钥校验，`--` 后 destination 正常解析）。
- 容器版三重启形态探针（Owner 授权替代，脚本 `experiments/session-transfer-phase1/container-restart-probe.mjs`）：
  - 环境：Docker Desktop 4.98.0 / Engine 29.9.2 `linux/arm64`；镜像 `node:22-bookworm-slim`（Node v22.24.0，Debian 12，glibc 2.36）；容器内核 `Linux 7.0.14-linuxkit aarch64`；命名卷 `dsh-phase1-probe-vol`（driver local，容器内 `/dev/vda1 on /probe/volume type ext4 (rw,relatime,discard,noauto_da_alloc)`）。宿主机只安装 darwin-arm64 prebuild，容器内由仓库同源 `native/system/packages/entry/src/flock.c` 用 `gcc -shared -fPIC -I/usr/local/include/node` 编译 Linux arm64 `system.node` 并只读挂载覆盖；未修改仓库文件或产品代码。
  - 命令模板：`docker run --rm -v "$PWD":/repo:ro -v <linux-arm64-addon>:/repo/native/system/packages/linux-arm64:ro -v dsh-phase1-probe-vol:/probe/volume node:22-bookworm-slim node /repo/experiments/session-transfer-phase1/container-restart-probe.mjs <mode>`；mode 依次为 `setup`、`primitives`、`old-handle`、`restart-holder`（detached 命名容器 `dsh-probe-restart`）、`handoff`；随后 `docker restart dsh-probe-restart`，`docker wait` 后 `docker rm dsh-probe-restart`，再以新容器 `dsh-probe-recreated` 运行 `verify`。
  - 形态 1（旧 handle 存活）：容器内以真实 JSONL 后端创建 `old-handle-live` 并打开写 handle/append/flush；同容器子进程通过产品 `writeSessionFence` 写入 handed-off（epoch 1）；旧 handle 之后 `append` 与 `flush` 均抛 `SessionOwnershipLostError`，日志 SHA-256 保持 `4adbe821...c878` 不变，read handle 仍读到 `turn/start`、`turn/end`。
  - 形态 2（容器进程重启）：命名容器 `dsh-probe-restart`（hostname `fa9e4de5b7e9`，容器内 PID 1，`procStart=3159761`）持有写 handle/`flock`；另一容器写打开被 `SessionAlreadyOwnedError` 拒绝（跨容器 kernel `flock`）；随后 handoff 容器写入 handed-off fence。`docker restart dsh-probe-restart` 杀死旧进程并启动新进程（`procStart=3160386`，同一 hostname/container id；`StartedAt` 变化，`docker wait` exit 0）；新进程 `open(write)` 被 `SessionOwnershipLostError`（非 `SessionAlreadyOwnedError`，说明旧锁随进程退出释放）拒绝，`open(read)` 成功读 2 个事件，日志 SHA-256 `3eeb5c14...1a24` 不变，目录/日志/fence 权限 `700/600/600`。
  - 形态 3（容器销毁重建）：`docker rm dsh-probe-restart` 后以新容器 `dsh-probe-recreated`（新 container id/hostname `b76915e1e048`，`procStart=3161820`）挂同一命名卷运行 `verify`；handed-off epoch 1 fence 持久存在，`open(write)` 仍被 `SessionOwnershipLostError` 拒绝，`open(read)` 成功，日志 SHA-256 `3eeb5c14...1a24` 不变，权限仍为 `700/600/600`。
  - Linux 语义补充（`primitives`）：独占创建临时文件第二次 `EEXIST`、临时文件/目标模式 `600`、`fsync`+`rename` 后无临时残留、`ENOTDIR` 透传、accepted fence 往返、损坏 fence 抛 `SessionPersistenceCorruptionError`；额外在新容器内运行实际构建 CLI（`node /repo/apps/cli/lib/bin.js session export container-restart --output /probe/volume/handed-off-export.zip`，`DSH_HOME=/probe/volume/home`），handed-off 源只读导出成功（`eventCount=2`，`fence={required:false,epoch:0}`），源日志 SHA-256 事后复核仍为 `3eeb5c14...1a24`。
  - 覆盖边界（如实记录）：容器重启/销毁重建覆盖的是**进程级语义 + 命名卷持久化**；`docker restart` 与重建容器均未重启 Docker Desktop Linux VM 内核（内核始终为 `7.0.14-linuxkit`），不能替代宿主内核级重启/崩溃断电与原生 host ext4 的恢复语义，也不能替代 Mars 上完整仓库构建/双安装 e2e。Mars 回归后 native ext4 复跑不取消，容器证据与 Mars native ext4 证据两套并存。
- Mars 真机补测清单（待上电后回填）：在 Mars 准备 Node 22 + pnpm 仓库 checkout，运行 `pnpm install`、`pnpm run build`、JSONL/fence 单测与 `session-transfer.e2e.ts`，并复跑 Linux 语义/原生 ext4 检查、确认目标主机 ssh_config/host key 与远端 `dsh` 路径。本机 macOS arm64 已完成完整构建、单测、e2e 与上述容器补测。

## 8. 安全红线核对

- 凭据绝不入包：包条目为固定白名单（`manifest.json`、`session.jsonl`、可选 `workspace.json`/`config.json`/`repo.bundle`）；不读取 `.credentials.yaml`、`.env` 或 cwd 敏感文件；config 子集仅来自 `profiles/<name>/package.json` 的 `dsh.profile.bundles`，不包含 patch 内容；e2e 用多个 sentinel 断言归档与解包内容均不含敏感值。
- 传输安全：仅通过 `ssh` 加密流式传输；`BatchMode=yes` 与 `ConnectTimeout=15` 保证无人值守不交互挂起；保留主机密钥校验，不设置 `StrictHostKeyChecking=no`；destination 以 `-` 开头直接拒绝，且使用 `--` 终止选项解析；`--remote-dsh`/`--remote-cwd` 先校验再整体 shell 引用。
- 最小权限/容器/无人值守：包与 fence 文件 0600、目录 0700，临时文件独占创建后原子 rename；不要求 root；无人值守导入不交互、失败回滚已建精确路径并保留原日志；结果未知保持 fail-closed 并在报告/错误中给出人工核对提示。

## 9. 已知限制

- 旧版 harness 不认识 `session.fence.json`，handed-off 后仍可写日志；强制 fence 仅覆盖实现该机制的版本及之后实例，迁移前需升级双方。
- 绕过 CLI 的离线手动拷贝不保证协调副本间的单写者；export/import 的源与目标副本各自独立，不应同时续写同一会话 id 的两个副本。
- fence 依赖会话目录所在文件系统提供原子 rename/fsync 与 POSIX flock（Linux/macOS 已验证语义；容器三重启形态探针仅覆盖进程级语义+卷持久化，宿主内核级重启/原生 ext4 回填待 Mars 上电后复跑）；Windows 进入 MVP 范围外，未做语义验证。
- 真实模型端到端未验证：环境 `DEEPSEEK_API_KEY` 返回 HTTP 402，所有端到端连续性证据来自本地 mock provider；密钥恢复后需补真实 provider 的 export → import → resume → transfer 验证。
- config 子集仅恢复缺失 profile 的 bundle 列表，不复制 profile patches/其他配置；git bundle 仅包含已提交历史，脏工作树只发出警告不包含未提交文件；ssh 结果未知时需人工确认远端状态后按提示处理，系统不自动解锁源会话。

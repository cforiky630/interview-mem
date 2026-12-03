# 拾忆 · SHIYI

拾忆是面向面试准备和日常复习的 Web 应用。把 Markdown 资料整理成学习卡，积累常用概念，用间隔复习巩固记忆。阅读时可划选原文向 AI 追问，电脑和手机共用同一份账号资料。

[GitHub 仓库](https://github.com/cforiky630/shiyi) · [验证记录](docs/VERIFICATION.md) · [部署说明](deploy/README.md) · [内容校验报告](docs/content-review-2026-11-14.md)

## 本地运行

需要 Node.js **24 或更新版本**。

```powershell
# 在仓库根目录运行
npm ci
npm run dev
```

打开 <http://localhost:3000>，创建自己的账号。首次启动会生成独立随机密钥，保存于忽略提交的 `.env.local`，并自动应用数据库迁移。数据库落盘到 `.data/postgres`，重启不会丢失。不要同时启动多个进程访问同一份嵌入式数据库。

局域网访问：开发服务已监听 `0.0.0.0:3000`。在 `.env.local` 中设置 `BETTER_AUTH_TRUSTED_ORIGINS=http://你的局域网IP:3000`（多个地址用逗号分隔，不加空格），重启 `npm run dev`，并在系统防火墙允许局域网设备访问 TCP 3000 端口。其他设备打开该地址即可；`localhost` 仍可使用。此配置同时允许登录、接口写入及 Next.js 开发资源访问。

没有安装 PostgreSQL 或 Docker 也能体验：开发环境使用 PGlite（嵌入式 PostgreSQL）。填写 `DATABASE_URL` 后会使用标准 PostgreSQL，表结构、Drizzle 查询与迁移一致。生产环境默认要求标准 PostgreSQL。

注册后，可以在「今日」载入示例资料，也可以到「我的资料」导入自己的面试题。手机底部的入口名为「资料」。

## 已实现的功能

- 支持邮箱密码注册、登录和退出，资料按账号隔离。配置邮件服务后，支持注册邮箱验证、验证码登录和密码重置。
- 用多级文件夹整理个人题目和订阅资料；订阅时可直接选择根目录或任意自有文件夹，并在同一个树状目录中统一浏览。题目支持标签、收藏、批量移动、归档和删除，回收站保留 30 天。全站的新建、导入、移动、订阅、AI 存卡和概念归档共用一套带搜索和一站式内联新建能力的文件夹选择器。
- 用概念库整理术语、释义和别名。阅读时点击正文中的概念可查看释义，也可以将批注存入概念库。
- 粘贴文本或选择 UTF-8 的 `.md` / `.txt` 文件和文件夹。预览中可编辑、勾选、合并，再确认入库。所有者可查看和下载保存的完整原文。
- 可以导入「题目与答案」或「只有题目」。只有题目时，自动切分按每行一题识别，可处理编号、列表和 Markdown 标题。无答案的题可在「我的资料」的「待整理」中找到，同一文件夹中已有的同名题目会跳过。
- 在「待整理」或无答案的学习卡中选择「AI 写答案」，用当前账号的模型生成草稿。可以补充要求、重新生成、编辑和恢复草稿，保存为参考答案后即可纳入复习。
- 整页编辑题目，正文和追问共用一份内容；支持富文本、Markdown 原文、自动识别及选中问答手动指定追问。整篇粘贴多道主问题时先预览切分，再确认更新当前题或全部新增。编辑、导入及笔记草稿按账号保存在当前浏览器。
- 整题默写和口述答题。口述可录音、回放、转成文字并编辑，再对照参考答案和自评。作答文字随复习记录按账号保存，可在回顾记录中展开。
- 段落原地默写，支持单段、嵌套列表中的单个要点或整篇遮挡，对照后可重写。草稿按账号、题目版本和段落保存在当前浏览器；不会覆盖参考答案。
- 正文、追问、笔记、记忆分栏；面试追问用独立卡片切换并按需翻答案。AI 侧栏默认收起，划选仍可随时提问。
- FSRS-7 调度支持先回忆再展开答案、四档评分、下次复习时间、单题预测遗忘曲线、学习热力图与历史记录。默认每日目标为 5 道、最多新学 3 道。同一题当天重复评分按一道计，目标可在设置中调整，也可自行选择题目练习。
- 在同一个浏览器标签页返回进行中的复习，可接续当前题和答题状态。重复提交评分只推进一次记忆状态，复习和笔记保存时会检查版本。
- 每人填写 OpenAI 兼容接口的 Base URL、API Key 与模型名；提供 OpenAI、DeepSeek、自定义预设。密钥按用户加密保存，支持替换、删除和测试连接。
- 在题目页打开「AI 助手」，可划选文字后解释、举例和追问，也可请 AI 修改自己的题目标题、答案、标签，或所属文件夹的名称和简介。修改建议在对话里预览，点应用后写入草稿。普通回答可保存为私人笔记或独立卡片。
- 文件夹支持单个或批量发布（公开或仅链接可订阅），可附加可选里程碑标签（如「2026 春招版」），界面以相对发布时间、变更摘要和里程碑标签替代递增版本号；发现页、预览弹窗、批量订阅与创作者一键订阅/补订均支持选址存放或内联新建文件夹，订阅者可按需同步更新并保留个人笔记和复习状态。
- 「设置」→「数据与备份」支持导出个人 JSON 备份及合并恢复。备份包含文件夹、资料、原文、概念、笔记、复习记录及 AI 对话。API Key 保存在服务器的加密配置中。
- 明暗主题、每日目标、中文排版和响应式界面。

资料与复习记录随账号同步。应用打开、页面重新获得焦点以及定期轮询时会通过增量同步读取最新状态；资料库按当前目录与范围游标分页加载（`GET /api/workspace/library`），大题库滚动、搜索和点题切题均无需等待全库拉取。

## 搜索与导航

「今日」的全局搜索覆盖个人资料、订阅和概念。桌面在「今日」页标题旁打开「全局搜索」，手机点顶栏的放大镜。搜索期间仍可通过手机底部导航切换模块。

结果左侧显示标题和匹配片段，右侧列出所在位置。可筛选「资料」或「概念」，选择「全部」时会标明每条结果来自资料、订阅或概念。关闭搜索或切换模块后再打开，会保留关键词和筛选。

在「今日」按 `Ctrl+K` 或 `⌘K` 打开全局搜索。在「资料」和「概念」中，同一快捷键聚焦当前模块的搜索框，保留当前目录和筛选。桌面用左侧文件夹树切换目录，手机和较窄的窗口可点页面上方的路径返回任一上级。

资料库搜索直接在数据库侧按关键词缩小候选集并分页返回（保留中文子串匹配及订阅题固定发布版本语义，不截断长答案与笔记）；在列表中打开题目时，阅读器直接使用当前范围的相邻题目列表切换上下题，不阻塞于全库加载。

## 资料、文件夹与回收站

可在「我的资料」根目录或任意自有文件夹新建资料和导入题目，也可将订阅放进同一套文件夹。新建题目、导入、批量移动、AI 存为卡片、订阅存放位置与概念分类共用同一个可搜索文件夹选择器，支持在选择器内一站式新建文件夹并自动选中。用「解散文件夹」可把直接包含的题目、子文件夹和订阅上移一级。用「删除文件夹（移入回收站）」会删除该文件夹及其子文件夹，将自有题目送入回收站，并把订阅上移。

单个题目可从资料列表或阅读页菜单移入回收站。题目在回收站保留 30 天，恢复时保留答案、私人笔记和复习进度。随文件夹删除的题目恢复到上级目录，顶层文件夹的题目恢复到「我的资料」根目录。归档用于暂停常规复习，原笔记和历史仍可查看。

已发布内容与作者草稿独立。删除已发布的文件夹后，已有订阅者可继续查看已同步的版本。作者删除单题后，可发布新版让订阅者同步变更。

Node 服务启动及每小时清理过期题目；读取回收站和导出也会触发清理。超过 30 天即不能恢复，清理本人题目内容和对应私人笔记、作答、聊天，不删除其他订阅者的数据。仍被其他题目引用的完整导入原文及已发布快照按独立来源保留。

## 编辑题目

题目菜单 → 编辑题目，进入整页编辑。正文和追问写在一起，文档 / 原文可切换；预览展示学习时的正文与追问，不提供第二套追问编辑区。已有 Obsidian 标记、公式等复杂原文默认用原文模式打开。

系统识别 `> [!question]`、`## 追问` / `## 面试追问` 下的 Q/A、问/答、编号问题和问句小标题。无法完整识别的内容仍留在正文；也可选中一段问答，点“指定追问”，或用“插入追问”在同一篇内容里补充。

粘贴多道主问题后，可选择“保留为当前一题”，或“预览切分”。切分预览允许选择自动 / AI / 整篇解析，检查、合并和勾选后再保存。只有唯一同名项时才默认选为更新当前题，其余情况默认全部新增；“当前题的处理”可手动调整。更新当前题会保留题目 ID、标签、私人笔记和复习记录，其余题目新增。版本冲突时整批停止，草稿保留。

未保存的编辑草稿按账号、题目和起始版本保存在本机；重新进入会恢复。其他页面已保存新版本时，需要先查看并合并，再明确保存。只修改标题或标签不会重写原答案的 BOM、换行和空格。

## 导入方式

在「我的资料」中打开目标文件夹，点击「导入」，选择资料类型和解析方式。可以直接粘贴文本、选择文件或拖入文件。选择文件夹会读取子目录中的 Markdown 和纯文本，并在预览中按相对路径分组。

````markdown
## 什么是闭包？

闭包是函数与其词法环境的组合。

```javascript
function counter() {
  let n = 0;
  return () => ++n;
}
```

## 什么是事件循环？

先说明调用栈，再解释任务与微任务的执行时机。
````

点击“解析并预览”，检查题目与答案，可修改标题或答案、取消选择、合并相邻题目、删除误切项或手动补题；最后点“确认入库”。原文或解析方式改变后必须重新解析。关闭窗口会保留当前账号的本地草稿和预览，粘贴本身不会入库或调用模型。

自动切分识别 Markdown 标题、Q/A 和编号，不调用模型。AI 解析通过本人的连接逐文件处理，每份资料最多 25,000 字符，只标记原文行号。两种方式都按原文位置提取答案，保留换行和空格。超长标题可在预览中调整。AI 结果异常时可重试或更换解析方式。整篇保留为每份文件生成一道题。

预览按来源分组，可核对每个文件的切分结果和对应追问，确认时一起保存选中的题目。每份文件的原文独立保存，所有者可在题目菜单中查看或下载。

支持 UTF-8 `.md` 和 `.txt`。每个文件最多 400 KB、10 万字符，每批最多 50 个文件、15 万字符和 200 道主问题。其他格式可先转成文本再导入。

只有题目时，选择“只有题目”，每行放一道题：

```text
什么是闭包？
1. 为什么需要数据库索引？
- CAS 是什么？
```

点击“解析并预览”，确认每道题后点“确认入库”，再点“去补答案”。没有答案时不会计入可复习的新题，首页会提示先补答案。每批最多 200 道题，单个题目最多 200 字；编号不影响拆分。

「AI 写答案」适用于自己尚无答案的题目。入库后可从「我的资料」的「待整理」手动生成，编辑草稿或填写补充要求后重新生成。点击「保存为参考答案」后，答案随账号同步。关闭窗口时，草稿按账号、题目及版本保留在当前浏览器。遇到版本冲突时仍可继续编辑草稿。订阅内容可先另存个人副本再补充答案。

## 随附资料快照

`content/interview-original/` 保存了 10 份原始 Markdown 文件，包含 8 道 RAG 主问题、28 道追问、1 份复习笔记和原始索引。导入时以原文件为单位保留资料，追问在阅读界面独立展示，索引作为原文记录。文件清单和 SHA-256 位于 `content/interview-manifest.json`。

[内容校验报告](docs/content-review-2026-11-14.md) 记录了 10 处内容问题及其来源。校验说明独立于答案，阅读页可展开；没有回写或改排原文。阅读器支持原文中的 Obsidian 关联链接、追问 callout、表格与数学公式。后续自行编辑答案时，既有校验会提示其针对导入版本。

导入脚本会核对快照哈希。重复执行会复用已有资料并保留学习状态。同一路径的原文有变化时，先重新核验快照再导入。

```powershell
# 仅校验快照并生成报告
npm run library:import -- --source content/interview-original --dry-run
# 导入或核对某个已经存在的账号（将占位符替换为账号 UUID）
npm run library:import -- --source content/interview-original --owner <OWNER_UUID>
```

账号密码不存入脚本、报告或版本库。注册密码最低长度为 8 位。

## AI 与密钥

在「设置」→「AI 模型」选择预设，填写 Base URL、API Key 与模型名后保存连接。测试连接使用当前表单，测试请求的费用计入自己的模型服务账号。自动切分、整篇导入和复习可直接使用。

文本功能使用 OpenAI Chat Completions 协议。预设只填入地址和模型建议，模型名仍可手动修改；聊天、AI 导入和连接测试共用同一份连接配置。Base URL 填接口根路径（例如 `https://api.example.com/v1`），也兼容粘贴完整的 `/chat/completions` 地址。DeepSeek 预设参考[官方兼容说明](https://api-docs.deepseek.com/)，OpenAI 请求参数参考[Chat Completions 文档](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)。

口述录音需要 HTTPS 或 `localhost`。每段最长 5 分钟、最多 4 MB，可先在当前页面回放。点击「转成文字」才把录音交给转写服务，确认后填入作答草稿，有手写内容时追加在后面。

语音转写使用 `/audio/transcriptions`，默认用账号已有的连接和 `gpt-transcribe` 模型。如果账号连接仅支持文本，可以由管理员设置 `AI_TRANSCRIPTION_API_KEY` 为登录用户提供独立的转写服务，费用计入此密钥对应的服务账号。独立服务地址默认是 `https://api.openai.com/v1`，可用 `AI_TRANSCRIPTION_BASE_URL` 修改。兼容网关使用其他转写模型时，可设置 `AI_TRANSCRIPTION_MODEL`。 [音频转写接口文档](https://developers.openai.com/api/docs/guides/speech-to-text)

省略 Key 时仅保留相同 Base URL 下已保存的 Key；换到其他接口后需要重新填写。原有 DeepSeek 配置会保留原模型和加密密钥，迁移后仍走原地址。

自定义地址使用公网 HTTPS，拒绝 URL 中的账号密码及查询参数，不跟随重定向；DNS 检查后的地址直接用于连接。若本机代理使用 `198.18.0.0/15` 虚拟地址，OpenAI 和 DeepSeek 官方来源可直接使用；其他网关由服务器管理员在 `.env.local` 中配置准确的 `AI_PROXY_TRUSTED_ORIGINS=https://your-gateway.example.com`，多个来源用逗号分隔。此配置只允许代理虚拟网段，仍不开放回环、私网和云元数据地址。

与 AI 助手对话时会发送当前题目、选文及有限的对话上下文。自己的题目还会附上所属文件夹的名称和简介，以便生成编辑建议。AI 解析发送本批原文及行号，AI 写答案发送所选题目、标签及补充要求。

在概念页打开 AI 助手，可以查询当前概念范围的释义、别名和来源题。支持工具调用的模型可以提出新增、修改、移动或删除概念的提案。点「审阅变更」可以查看原内容、变更后内容和关联批注影响，再批准或拒绝。批准以展示的版本为准，内容变化时需要重新生成提案。

密钥是**服务端托管加密**：应用服务器在请求模型时会解密使用，不能把这称为端到端加密。`KEY_ENCRYPTION_SECRET` 应与数据库分开保存并备份；直接更换该主密钥会让已有用户 Key 无法解密，需迁移或让用户重新配置。密钥不会返回页面，也不应进入日志或数据导出。

## 订阅规则

1. 作者在自有文件夹中通过「发布分享」、「发布更新」或批量发布生成不可变发布快照；批量发布会先按摘要、内容哈希和版本跳过未变化目录，再读取正文完成发布。发布时可填写最多 32 字符的可选里程碑标签（如「2026 春招版」），界面以相对发布时间、变更摘要（`+新增 / ~修改 / -移除`）和里程碑标签呈现，内部仍以单调递增快照版本保证引用固定与乐观锁一致性。
2. 公开发布的资料显示在「发现资料」及创作者主页（支持关注作者、一键订阅全部与新资料自动订阅）；选择「仅链接可订阅」的资料通过分享链接访问。
3. 订阅时（单卡订阅、详情预览、批量订阅以及创作者全部/补订订阅）均可直接选择「我的资料」根目录或现有文件夹，也可在选择器内一站式新建文件夹并存入；已订阅资料直接归入该文件夹视图展示。
4. 订阅后阅读已同步的版本快照。作者发布新版时会显示更新提醒，可按文件夹单独更新，也可在「今日」一次更新多份，更新时保留个人笔记、批注和复习进度。
5. 文字修改保留原调度；标记为重要知识修正时提示重新复习，不删除历史。
6. 订阅者不能修改作者原题，可写个人笔记、批注、向 AI 追问或另存独立副本；作者归档题目后重新发布，该题退出常规复习，原笔记与记录保留。AI 对话保留当时的选文、答案快照和版本。

取消订阅后，已有个人笔记和复习记录仍可在重新订阅时恢复。

## 备份与恢复

所有业务与账号数据（用户账号、文件夹、题目与原文、发布快照与订阅、概念与批注、笔记、FSRS 复习记录、AI 对话以及加密保存的用户 API Key）均保存在 **PostgreSQL** 中（Docker Compose 对应 `postgres-data` 数据卷，托管库对应 `DATABASE_URL`，本地开发对应 `.data/postgres` 嵌入式目录）。Redis 仅作内存态会话缓存、限流与邮件冷却使用（`--save "" --appendonly no`），应用容器无本地状态，两者均无需备份。

**密钥需与数据库分开保管**：备份 `.env` 或 `.env.local` 中的 `KEY_ENCRYPTION_SECRET` 与 `BETTER_AUTH_SECRET`，不要与数据库归档放在同一个压缩包中。`KEY_ENCRYPTION_SECRET` 丢失会导致已有用户的 AI API Key 无法解密；`BETTER_AUTH_SECRET` 丢失会导致已有登录会话失效。

### 生产服务器整站备份与恢复（PostgreSQL / Docker Compose）

1. **在线热备（无需停服）**

   在服务器项目目录执行，将归档保存在项目目录与 Web 目录之外，建议搭配 `cron` 定时执行并同步到异地机器或私有对象存储：

   ```sh
   mkdir -p ../shiyi-backups
   docker compose exec -T db pg_dump -U shiyi -d shiyi -Fc > ../shiyi-backups/shiyi-$(date +%F-%H%M%S).dump
   ```

   若使用外部托管 PostgreSQL（配置了 `DATABASE_URL`），除云厂商自动快照外，可执行 `pg_dump "$DATABASE_URL" -Fc -f shiyi-$(date +%F).dump` 导出归档。

2. **恢复演练（先验证，不覆盖线上库）**

   ```sh
   docker compose exec -T db createdb -U shiyi shiyi_restore_check
   docker compose exec -T db pg_restore -U shiyi -d shiyi_restore_check --no-owner --no-privileges < ../shiyi-backups/shiyi-xxxx.dump
   # 核对表与数据无误后删除演练库
   docker compose exec -T db dropdb -U shiyi shiyi_restore_check
   ```

3. **正式全库恢复（使用已验证的归档）**

   恢复前确认 `.env` 中保留了原来的 `KEY_ENCRYPTION_SECRET` 与 `BETTER_AUTH_SECRET`。操作期间**不要**执行 `docker compose down -v`（`-v` 会删除 `postgres-data` 数据卷）。

   ```sh
   docker compose stop app
   docker compose exec -T db dropdb -U shiyi --if-exists --force shiyi
   docker compose exec -T db createdb -U shiyi shiyi
   docker compose exec -T db pg_restore -U shiyi -d shiyi --no-owner --no-privileges < ../shiyi-backups/shiyi-xxxx.dump
   docker compose up -d --no-build --wait
   ```

   使用外部托管 PostgreSQL 时，先停止应用实例，再执行 `pg_restore -d "$DATABASE_URL" --no-owner --no-privileges < shiyi-xxxx.dump` 还原到干净的目标库后重启应用。更多运维细节见 [部署备份说明](deploy/README.md#更新与备份)。

### 本地嵌入式数据库备份与恢复（PGlite）

本地未配置 `DATABASE_URL` 时数据位于 `.data/postgres` 目录。因为 PGlite 为单进程嵌入式数据库，**备份与恢复前都必须先完全停止** `npm run dev` 或本地 `npm run start`，并单独妥善保存 `.env.local` 中的密钥。

1. **备份**

   ```powershell
   $ts = Get-Date -Format "yyyyMMdd-HHmmss"
   Compress-Archive -Path .data\postgres -DestinationPath "..\shiyi-local-db-$ts.zip"
   ```

2. **恢复**

   先停掉本地开发/预览进程，核对 `.env.local` 中的原密钥未变化，再移走旧目录并解压恢复：

   ```powershell
   if (Test-Path .data\postgres) { Move-Item .data\postgres ".data\postgres.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')" }
   Expand-Archive -Path "..\shiyi-local-db-xxxx.zip" -DestinationPath ".data"
   ```

### 单账号应用内备份与合并恢复（`.json.gz`）

在「设置」→「数据与备份」的「本地备份与恢复」中选择「导出备份」，可下载当前登录账号的 `.json.gz` 压缩备份；恢复时用「选择备份文件」校验并预览，再确认合并（也兼容早期导出的 `.json`，单次在线恢复限制 20 MiB 上传、64 MiB 解压后 JSON）。合并仅补回缺失的资料与记录，保留当前账号已有数据；该方式**不含**其他用户数据、账号登录凭证和加密存储的 AI API Key，只适用于个人迁移，不能替代后台整库备份。

## 验证

```powershell
npm run typecheck
npm test
npm run build
```

核心与后端集成测试默认使用内存 PGlite（嵌入式 PostgreSQL），覆盖导入、分页与搜索、FSRS、账号隔离、密钥加密、发布订阅、复习状态、笔记冲突和备份恢复。测试中的 AI 响应由模拟服务提供。

如需在本地独立可丢弃的原生 PostgreSQL 上验证真实行锁、事务并发排序、批量发布并发校验和语句级复习日触发器，可设置环境变量后额外运行：

- `SHIYI_TEST_POSTGRES_URL=postgresql://...`（库名需为 `shiyi_test_*` 或 `shiyi_review_*`）：执行 [并发回归测试](tests/postgres-study-concurrency.test.ts)。
- `SHIYI_TEST_POSTGRES=1` 配合测试库连接串：以原生 PostgreSQL 引擎执行 [性能契约测试](tests/workspace-performance.test.ts)。

## 云端部署

同一应用部署到服务器后，电脑和手机访问同一个 HTTPS 地址，使用相同账号即可同步。

推送代码到 `main` 后，[shiyi CI and Linux image](https://github.com/cforiky630/shiyi/actions/workflows/image.yml) 会运行检查、构建 Linux amd64 镜像，并用 PostgreSQL 和 Redis 验证镜像。通过后发布到 `ghcr.io/cforiky630/shiyi`。手动运行时可用 `publish` 设置是否发布。服务器使用 `compose.yaml` 下载镜像，部署方式见 [部署说明](deploy/README.md)。镜像采用 standalone 产物，启动前执行数据库迁移，通过 `/api/health` 检查数据库状态。项目根目录创建忽略提交的 `.env`，填写：

```dotenv
BETTER_AUTH_URL=https://your-domain.example
BETTER_AUTH_SECRET=GENERATE_A_RANDOM_SECRET
KEY_ENCRYPTION_SECRET=GENERATE_A_DIFFERENT_RANDOM_SECRET
POSTGRES_PASSWORD=GENERATE_A_DATABASE_PASSWORD
REDIS_PASSWORD=GENERATE_A_REDIS_PASSWORD
# 从 Actions 摘要复制固定 digest 引用；首次也可使用 main 标签。
SHIYI_IMAGE=ghcr.io/cforiky630/shiyi:main
```

每次运行下面的命令生成一个独立随机值。不要将真实值提交到 Git：

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
docker compose pull
docker compose up -d --no-build --wait
```

GHCR 的 `ghcr.io/cforiky630/shiyi` 镜像已公开，服务器可以匿名拉取。CI 通过 `GITHUB_TOKEN` 发布。更新或回退时修改服务器 `.env` 中的 `SHIYI_IMAGE`，然后拉取镜像并启动。回退前确认数据库迁移的兼容性。

提供 [Nginx 配置](deploy/nginx.conf) 与 [Cloudflare Tunnel Nginx 配置](deploy/nginx-tunnel.conf)，反向代理关闭 API 缓存和流式缓冲。密钥校验失败或数据库迁移失败时容器不会启动。请备份 PostgreSQL 数据与加密主密钥；目标服务器的 HTTPS、网络及本地数据迁移仍需部署时验收。需要在服务器构建源码时，使用 `docker compose -f compose.yaml -f compose.build.yaml up -d --build --wait`。

本地生产构建体验先停止开发服务器，设置 `ALLOW_LOCAL_DATABASE=true`，依次执行 `npm run db:migrate`、`npm run build`、`npm run start`。标准 PostgreSQL 的非 Docker 部署也要在启动前执行 `npm run db:migrate`；生产请求不自动修改表结构。

## 清理生成文件

停止开发、预览和测试服务后执行：

```powershell
npm run clean -- --dry-run
npm run clean -- --cache
```

清理仅覆盖 Next.js 构建、TypeScript 缓存及可选的项目 npm 缓存。日常数据库 `.data/postgres`、备份、导入记录、原文、账号和 `.env.local` 均保留。日常开发直接运行 `npm run dev`；清理后需要重新构建才能启动生产服务。

## 项目结构

```text
src/app/              Next.js 页面与按领域划分的 API
src/components/       资料、概念、阅读、复习、AI 与设置界面
src/server/           权限、内容版本、AI 调用、加密与调度
src/db/               Drizzle PostgreSQL 表结构与连接
src/lib/              导入解析、客户端类型与工具
drizzle/              已生成的 SQL 迁移
deploy/               容器迁移入口、HTTPS 代理及部署说明
tests/                核心与后端集成测试
```

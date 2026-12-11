# Obsidian-->Windows&iPhone

> **分享版说明（v1.0.2）**：本包已移除全部运行时数据（`data.json`、`state/` 目录）以及前任使用者的 Bark Device Key。收件人只需按下面「二、安装教程」的 3 步操作：**解压放入 `.obsidian/plugins` → 复制自己的 `device_key` → 启用插件后在设置页填入 Device Key 并重启**，即可同时收到 Windows 通知与 iPhone 推送。**全程不需要修改 `main.js` 或任何代码文件**。本版已包含「到点通知不再闪命令窗口」的修复。

把 Obsidian **Reminder 插件**的提醒，直接注册成 **Windows 任务计划程序**里的「一次性任务」。到点由 Windows 自己唤醒一个短命令弹出系统通知（并推送 Bark 到 iPhone），**不需要 Obsidian 一直开着**。

> 无额外常驻进程 · 无定时轮询 · 无全量循环扫描

---

## 一、它能做到这三条

| 约束          | 本插件的做法                                                                                                                                                                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **无额外常驻进程** | 插件只是 Obsidian 内的一个模块。唯一的额外进程是 `powershell.exe`，它只在两个时刻出现：① 提醒数据变更时跑一次同步脚本（几百毫秒后退出）；② 到点时由 Windows 唤醒跑一次通知脚本（弹完通知就退出）。没有守护进程、托盘、后台服务。                                                                                                                                                       |
| **无定时轮询**   | 没有 `setInterval`，没有 `fs.watchFile`（那是 stat 轮询），没有「每 N 秒检查一次」。用的是 `fs.watch()`，Windows 底层是 `ReadDirectoryChangesW` —— 操作系统级的**文件变更事件**。事件来了才干活，事件不来就完全静止。                                                                                                                                   |
| **无全量循环扫描** | 默认模式只监听 **一个文件**：`.obsidian/plugins/obsidian-reminder-plugin/data.json`。Reminder v1.8 的 `save()` 里有 `if (!force && !this.changed) return`，**只在新增 / 修改 / 完成提醒时才写盘**。所以这个文件本身就是「仅发生变更时」的信号源。启动时只读这一个 JSON 做一次校准，之后全靠事件；还加了内容哈希，重复写入直接跳过。同步侧维护 `state/index.json` 索引，只碰真正增删改的那几个任务，不枚举全部计划任务。 |

### 数据流

```
Reminder：新增 / 改时间 / 完成任务
        ↓  （Reminder 自己写盘，仅在变更时）
.obsidian/plugins/obsidian-reminder-plugin/data.json
        ↓  fs.watch 事件（OS 级，非轮询）→ 700ms 一次性去抖
内容哈希比对 → 没变就结束；变了才继续
        ↓
解析 + diff（新增 / 更新 / 删除）
        ↓
一次短命令：powershell -File sync-tasks.ps1
        ↓
Register-ScheduledTask / Unregister-ScheduledTask  → 进程退出
        ↓
Windows 任务计划程序（一次性触发器，精确日期时间）
        ↓  到点，即使 Obsidian 已关闭
powershell -File notify.ps1  →  Windows 原生 Toast + Bark 推送到手机 → 进程退出
```

「去抖」是事件触发后的一次性 `setTimeout`，不是周期性定时器。

---

## 二、安装教程（3 步）

> 操作见配图。**全程不需要修改插件里的任何代码文件**，密钥在插件设置页里填。

### Step 1｜解压并放入插件库

解压插件压缩包，将整个文件夹放入知识库的 `.obsidian/plugins` 目录下，**注意不要多套一层文件夹**。

正确的最终结构 —— `.obsidian/plugins/` 下面直接就是插件文件夹，`manifest.json` 在这一层就能看到：

```
<知识库>/.obsidian/plugins/obsidian-reminder-bridge/
├── manifest.json     ← 必须能在这一层直接看到
├── main.js
├── styles.css
├── README.md
└── windows/
    ├── sync-tasks.ps1
    ├── notify.ps1
    └── self-test.ps1
```

❌ **常见错误**：解压工具自动建了同名目录，变成 `.obsidian/plugins/Reminder-Windows-iPhone_v1.0.2/obsidian-reminder-bridge/…`，或把文件夹又套了一层 `.obsidian/plugins/obsidian-reminder-bridge/obsidian-reminder-bridge/…`。这两种情况 Obsidian 都**读不到插件**，第三方插件列表里不会出现它。判断方法很简单：打开 `.obsidian/plugins/obsidian-reminder-bridge/`，能直接看到 `manifest.json` 就对了。

> 文件夹名不必与插件显示名一致：Obsidian 按 `manifest.json` 里的 `id`（`obsidian-reminder-task-bridge`）识别插件，列表里显示的名字来自 `name`（`Obsidian-->Windows&iPhone`）。

### Step 2｜下载 Bark，复制自己的 device_key

在 iPhone 上下载 **Bark**，允许通知权限，打开首页并**切换至 JSON**，复制自己的 `device_key`。它是一串类似 `Ab3dEfGhIjKlMnOpQrSt` 的字符。

### Step 3｜启用插件，在设置页填入 Device Key，重启

打开 Obsidian，进入「设置 → 第三方插件」，启用 **「Obsidian-->Windows&iPhone」**；进入插件设置，把刚才复制的密钥填入 **Device Key** 一栏，最后**重启 Obsidian**。

- 设置页路径：设置 → 第三方插件 → 找到该插件 → 点击进入设置 → 「Bark 推送」区块 → **Device Key**。
- 若列表里没有这个插件，说明 Step 1 的目录层级不对（回去核对 `manifest.json` 的位置），或 Obsidian 需要刷新：点第三方插件列表的刷新按钮，或先完全重启一次 Obsidian。
- 填入后插件会在半秒内自动保存（`data.json`）并重新同步已注册的任务，**其实不重启也会生效**；按教程重启一次更保险，也能刷新列表里显示的名字。
- 启用后状态栏出现 `⏰ N` 即成功（N = 已注册的未来提醒数，点一下可立即同步）。不填 Device Key 也能正常弹 Windows 本地通知，只是不会推送到手机。

> **前提（教程里没写但必须满足）**：Windows 桌面版 Obsidian ≥ 1.4.0；已安装并启用 **Reminder 插件**（`obsidian-reminder-plugin`，已针对 v1.8.0 验证）。没装 Reminder 插件也能用：在插件设置里把「数据源」切成 **Markdown 兼容模式**，直接读 `.md` 里的 `(@…)` / `📅` / `⏰` 等语法。详见下方「收件人运行条件自查」。
>
> 不需要管理员权限。任务注册在当前用户下，使用 `Interactive` 登录类型（仅在用户登录时运行），因此通知能显示在当前桌面会话里。

### 收件人运行条件自查

插件本身**不绑定任何特定电脑**：仓库路径、插件目录、PowerShell 路径、任务计划用户、提醒数据和 Bark key 全部在运行时按当前环境生成，包里没有写死的盘符或用户名。只要满足下面几项就能用：

| 条件 | 说明 |
| --- | --- |
| Windows 桌面版 Obsidian ≥ 1.4.0 | macOS / Linux / 移动端不支持（依赖 PowerShell 与 Windows 任务计划程序）。 |
| Windows 10 1809+ 或 Windows 11 | 更老系统没有 `conhost.exe --headless`，会回退成启动 PowerShell 的方式：通知照常，但到点会闪一下命令窗口。 |
| 系统自带 Windows PowerShell 5.1 + 任务计划程序服务 | 两者默认都启用；脚本调用时带 `-ExecutionPolicy Bypass`，无需手动改执行策略。 |
| 已登录的桌面会话 | 任务用 `Interactive` 登录类型；注销或从未登录时不触发，锁屏时能否看到通知取决于 Windows 通知设置。 |
| 按 Step 3 在插件设置页填 Device Key | 分享版默认为空。不填只弹 Windows 本地通知；填入后才推送到手机。填完自动保存并重新同步，无需改代码。 |
| 已安装 Reminder 插件 **或** 切到 Markdown 兼容模式 | 见上一条说明；两者都不满足时状态栏会显示 `⏰ 0` 且没有任何任务。 |

---

## 三、验证

**看任务**：`Win + R` → 输入 `taskschd.msc` → 任务计划程序库，找 `ObsRem_` 开头的任务。点开「触发器」能看到精确的一次性时间，「操作」里是 `notify.ps1 -Payload ...`。

**跑自检**（普通 PowerShell，无需管理员）：

```powershell
cd "<仓库>/.obsidian/plugins/obsidian-reminder-bridge/windows"
powershell -ExecutionPolicy Bypass -File .\self-test.ps1
powershell -ExecutionPolicy Bypass -File .\self-test.ps1 -ShowTest   # 额外弹一条真实通知
```

自检会检查：PowerShell 版本、ScheduledTasks 模块、WinRT Toast API、无管理员注册/删除一次性任务、`notify.ps1` 干跑、以及插件生成的 `state/*.json`。

**做一条 2 分钟后的提醒**，例如在笔记里写：

```markdown
- [ ] 测试系统通知 (@2026-11-29 15:30)
```

保存后状态栏数字 +1；到点即使关掉 Obsidian 也会弹 Windows 通知。

---

## 四、设置说明

| 设置                   | 说明                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **监听方式**             | `Reminder 数据文件`（默认，零扫描）／`Markdown 增量解析`（兼容模式，启动时建一次索引后纯增量）／`两者并用`（自动去重）。                                                       |
| **Reminder 数据文件路径**  | 留空自动探测。换仓库或自定义插件目录时可手填。                                                                                                        |
| **继承 Reminder 插件设置** | 自动读取它的 `reminderTime`（默认 09:00）、各语法开关、排除路径，避免两边配置打架。                                                                           |
| **无时间提醒的默认时间**       | `(@2026-11-30)`、`📅 2026-11-30` 这类没写时间时按此时间。                                                                                   |
| **视为未完成的复选框字符**      | 默认空格和 `/`；`x`、`X`、`-` 视为已完成/取消，不注册。带 `✅`/`❌` 的行也不注册。                                                                           |
| **通知方式**             | `Windows 原生 Toast`（推荐，进通知中心）／`弹窗 MessageBox`（最稳，超时自动关）／`两者都发`。Toast 失败会自动回退到弹窗。                                                |
| **Bark 推送**          | 默认 **开启**，密钥按教程 Step 3 在设置页 **Device Key** 一栏填写。到点由任务计划直接 POST 到 Bark：标题 = 提醒时间（如 `13:30`），正文 = 完整提醒内容。关闭「启用 Bark 推送」开关后只弹 Windows 本地通知、完全不联网。详见下方「Bark 推送的请求格式」。 |
| **过期宽限 / 保留天数**      | 已过期的提醒不会新建任务（避免启动时补发一堆旧通知）；超过保留天数的过期任务会被清理。                                                                                    |
| **任务名前缀**            | 默认 `ObsRem_`。改名后建议执行一次「强制校准」清理旧前缀任务。                                                                                           |

命令面板里额外提供：`立即同步`、`强制校准`、`发送 Bark 测试推送`、`删除本插件创建的全部计划任务`、`打开 Windows 任务计划程序`、`复制运行状态目录路径`。

### Bark 推送的请求格式

到点时 `notify.ps1` 发出的请求与下面的 curl 等价（中文以 UTF-8 原始字节发送，不会乱码）：

```bash
curl -X POST https://api.day.app/push \
  -H "Content-Type: application/json" \
  -d '{
    "device_key": "YOUR_DEVICE_KEY",
    "title": "13:30",
    "body": "提交本周周报",
    "group": "Obsidian Reminder"
  }'
```

| 字段           | 取值                     | 说明                                                                  |
| ------------ | ---------------------- | ------------------------------------------------------------------- |
| `device_key` | 设置页的 Device Key          | 首次使用按教程 Step 3 填入自己 Bark App 里的 key。换手机 / 换账号时改设置页即可。                     |
| `title`      | `HH:mm`，如 `13:30`      | 从提醒时间自动提取，只显示时间，不带日期和多余前缀。                                          |
| `body`       | 完整提醒内容                 | 即 Reminder 里那条任务文字（已去掉 `(@…)`、`📅` 等标签）。可在设置页勾选「正文附加笔记名与日期」再补一行上下文。 |
| `group`      | 默认 `Obsidian Reminder` | Bark 通知中心里的分组名，可改；留空则不分组。                                           |
| `ttl`        | **不发送**                | 见下方说明。                                                              |

**`ttl: 600` 可以不要，已经去掉了。** 它表示 Bark 服务端保存这条消息的时长（秒），到期自动删除、也不再补推。省略时 Bark 会保留消息直到送达，对「提醒」更合适——电脑关机、断网、睡眠时不会因为 10 分钟没送出去就丢掉提醒。若以后确实想限制保留时长，在 `windows/notify.ps1` 的 `$obj` 里加一行 `$obj['ttl'] = 600` 即可。

> **隐私提示**：`device_key` 相当于给你手机发推送的权限。按教程填完后它保存在插件自身的 `data.json` 以及 `state/payloads/*.json` 里。请不要把这两个目录提交到公开仓库或分享给别人；分享插件包给别人前，确认包里不含这两个目录。

**验证推送**：设置页点「发送测试推送」，或在 `windows/` 目录运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\self-test.ps1 -BarkTest
```

Bark 推送失败只写日志，不会影响 Windows 本地通知；排查看 `state/bridge.log` 里的 `bark failed`。

---

## 五、支持的提醒语法

| 来源               | 示例                                                                    | 时间                                   |
| ---------------- | --------------------------------------------------------------------- | ------------------------------------ |
| Reminder 原生      | `- [ ] 交房租 (@2026-11-30 14:45)`                                       | 14:45                                |
| Reminder 原生（无时间） | `- [ ] 交房租 (@2026-11-30)`                                             | 默认 09:00                             |
| 日记链接             | `- [ ] 交房租 (@[[2026-11-30]] 14:45)`                                   | 14:45                                |
| 循环               | `- [ ] 浇水 (@2026-07-13 09:00 🔁every monday)`                         | 09:00（循环由 Reminder 自己生成下一行，本插件跟着事件走） |
| Tasks 插件         | `- [ ] 交房租 📅 2026-11-30` / `📅 2026-11-30 10:00`                     | 默认 / 10:00                           |
| Tasks 分离提醒日      | `- [ ] 交房租 ⏰ 2026-11-29 10:00 📅 2026-11-30`                          | ⏰ 优先                                 |
| Kanban           | `- [ ] 交房租 @{2026-11-30} @@{20:26}`                                   | 20:26                                |
| Dataview         | `- [ ] 交房租 [reminder:: 2026-11-30 09:00]`                             | 09:00                                |
| 笔记属性             | frontmatter `follow-up: 2026-11-20` / `reminder: 2026-11-21T09:00:00` | 默认 / 09:00                           |

支持缩进、引用块 / callout、有序列表、行内代码块跳过、围栏代码块跳过；`[x]` / `[-]` / `✅` / `❌` 不提醒；`muted: true` 的提醒不提醒。

> **默认模式其实不需要解析语法** —— 它直接读 Reminder 已经解析好的 `data.json`（含 `title` / `time` / `muted`）。上表的解析器用于「Markdown 兼容模式」和「两者并用」。

---

## 六、任务与状态文件

每个提醒对应一个任务，命名 `ObsRem_<日期>_<时间>_<12位哈希>`，例如 `ObsRem_20261130_1445_a1b2c3d4e5f6`。哈希由「笔记路径 + 时间 + 标题」得出：

- 改时间 / 改标题 → 旧任务删除、新任务注册（即「更新」）
- 点 Mark as Done / 删除任务行 → 对应任务自动删除
- 新增 → 自动注册

运行时状态写在插件目录的 `state/`（自动生成，可安全删除，删后下次同步会重建）：

```
state/
├── desired.json        本次期望的提醒集合（便于排查）
├── config.json         脚本运行参数
├── index.json          已注册任务索引（taskName -> 签名），用于增量 diff
├── payloads/*.json     每个任务到点要读的通知内容
└── bridge.log          同步与触发日志（超过 512KB 自动裁剪）
```

**「仅发生变更时执行」在同步侧也有保障**：`index.json` 里存了每个任务的签名（时间 + 标题 + 正文 + 通知配置 + Bark 配置）。改了 Device Key 或分组会触发相关任务重建，其余任务不动。签名没变就完全不动该任务，连一次 `Register-ScheduledTask` 都不会调用。

---

## 七、升级 Reminder 版本后会发生什么

**结论：小版本基本稳，大版本不保证。** 因为默认模式依赖的是 Reminder 的**内部缓存文件**，不是公开 API。下面把依赖面、风险和兜底讲清楚。

### 依赖了什么（按风险从低到高）

| 依赖                                      | 变化概率                        | 坏了会怎样             | 兜底                         |
| --------------------------------------- | --------------------------- | ----------------- | -------------------------- |
| 插件目录 ID `obsidian-reminder-plugin`      | 极低（改 ID 等于换插件）              | 找不到数据文件           | 另有 2 个候选 ID + 自定义路径设置      |
| 提醒语法 `(@YYYY-MM-DD HH:mm)` / `📅` / `⏰` | 低（要兼容 Tasks/Kanban，作者不会轻易改） | Markdown 模式解析不到   | 解析器支持 5 类语法 + 字段别名         |
| `data.json` 里的 `settings.*`（默认时间、格式开关）  | 中                           | 退回本插件默认值（09:00 等） | 可关掉「继承 Reminder 插件设置」手填    |
| `data.json` 里 `reminders` 的结构／文件名       | **中高（内部实现，非公开契约）**          | 解析到 0 条           | **防误删保护 + Markdown 兼容模式**  |
| `save()` 只在变更时写盘                        | 低                           | 若改成每次周期都写，事件变多    | SHA256 内容哈希把无效写入全部吃掉，不增加同步 |

**不依赖**：Reminder 的 UI、命令、通知弹窗、内部模块、导出 API、版本号常量。这些恰恰是升级时最常改的部分，所以耦合面比看起来小。

### 最危险的场景，以及现在怎么防

如果新版把 `reminders` 改名、从 map 改成 array、或干脆不再写进 `data.json`，旧逻辑会解析出 0 条提醒 —— 而「期望集合为空」在同步脚本里等于「删除所有任务」。于是**一次启动校准就把你全部提醒任务清空，而且不报错**。

现在有四层保护：

1. **防误删保险（默认开）**：`state/last-good.json` 记住上次成功同步的条数。当「上次 > 0、这次 = 0」且数据形态不对（`reminders` 容器整个消失、或容器里有条目却一条都解析不出来）时，**拒绝同步、保留全部任务**，状态栏变 `⏰ !` 并给出明确告警。只有「强制校准」命令能放行。注意：如果你是**真的把所有提醒都完成了**，数据文件里 `reminders` 会是一个空容器，插件能识别为「显式为空」并照常删除任务，不会误拦。
2. **结构指纹 + 版本诊断**：记录 Reminder 版本与 `data.json` 结构指纹，变化时提示；设置页「当前状态」下方常驻显示版本、指纹、本次解析条数、上次成功同步时间；命令面板有「检查 Reminder 数据源兼容性」。
3. **写到一半不误判**：JSON 尚未写完（解析失败）时跳过本轮、不更新哈希，等下一个文件事件重试，绝不把半截文件当成「0 条」。
4. **防御性解析**：容器支持 map / array，字段支持 `time|date|due|when`、`title|text|name`、`muted|muteNotification` 等别名；探测 `data.json / reminders.json / reminder-data.json / …` 多个候选文件；监听整个插件目录的 `*.json`（因此升级时 `manifest.json` 变化也会触发一次核对）。

### 升级后建议做的 3 件事

1. 看状态栏 `⏰ N` 是否和 Reminder 面板里的提醒条数大致对得上。
2. 跑一次命令 **「检查 Reminder 数据源兼容性」**，或 `windows/self-test.ps1`。
3. 若出现 `⏰ !` 告警：说明数据结构不兼容 → 在设置页点 **「切换到 Markdown 兼容模式」**（直接读 .md 文本，**完全不依赖 Reminder 任何内部实现**）；或把新版 `data.json` 结构发我，加一段适配即可。

> 想做到「升级完全无感」，直接把监听方式设成 `Markdown 增量解析`。代价是启动时建一次索引（一次性，不是循环扫描），换来与 Reminder 版本彻底解耦。

---

## 八、已知限制

1. **仅 Windows 桌面端**。`isDesktopOnly: true`，移动端 / 网页端加载后自动禁用。
2. **任务是一次性的**。Windows 到点触发一次；错过时 `-StartWhenAvailable` 会让它在电脑下次开机登录后补跑一次。重复提醒依赖 Reminder 插件生成新的任务行（本插件会跟着新事件注册新任务）。
3. **改系统时间 / 跨时区搬家**后，建议跑一次「强制校准」。
4. 通知脚本首次运行会在 `HKCU\Software\Classes\AppUserModelId\Obsidian.Reminder.Bridge` 注册一个用户级 AppUserModelId（Win32 程序发原生 Toast 必需，**不需要管理员权限**）。卸载插件后可手动删除该键。
5. 如果手动在任务计划程序里删了任务，跑一次「强制校准」即可重建。
6. 修改「任务名前缀」后，旧前缀任务请用「强制校准」+ 手动清理，或先用「删除本插件创建的全部计划任务」——注意该命令只清理**当前前缀**的任务。

---

## 九、卸载

1. Obsidian 设置里关闭插件（可选：先执行「删除本插件创建的全部计划任务」）。
2. 删除 `obsidian-reminder-bridge/` 整个文件夹。
3. 如有残留，`taskschd.msc` 里手动删除 `ObsRem_*` 任务。
4. 可选：删除注册表键 `HKCU\Software\Classes\AppUserModelId\Obsidian.Reminder.Bridge`。

---

## 十、排错

| 现象                      | 处理                                                                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态栏显示 `⏰ 仅 Windows`     | 不是 Windows 桌面端，或 `getBasePath()` 拿不到仓库路径。                                                                                                                                                             |
| 数字是 0，任务计划里没有任务         | 打开设置点「立即同步」；看 `state/bridge.log`；确认 Reminder 插件已启用且 `data.json` 存在。                                                                                                                                   |
| 同步报「无法监听 Reminder 数据文件」 | 检查「Reminder 数据文件路径」是否指对了；或改用「Markdown 增量解析」。                                                                                                                                                          |
| 到点没弹通知                  | 跑 `self-test.ps1 -ShowTest`；检查 Windows「专注助手 / 勿扰」是否关闭；把「通知方式」临时切成 `弹窗 MessageBox` 验证。                                                                                                                 |
| 状态栏变成 `⏰ !`             | 防误删保护生效：解析到 0 条但上次有 N 条。现有任务已全部保留。点「数据源自检」看版本和指纹，再切到 Markdown 兼容模式；若确实清空了所有提醒，执行「强制校准」。                                                                                                               |
| 升级 Reminder 后提醒数量骤降     | 会弹警告但仍同步。先用「数据源自检」核对，必要时切换数据源。                                                                                                                                                                        |
| 手机收到两份提醒                | Reminder 插件自身的 ntfy 与本插件的 Bark 是两个不同通道。想只留一份，关掉其中任意一个即可。                                                                                                                                              |
| 手机没收到 Bark 推送           | 先点设置页「发送测试推送」或跑 `self-test.ps1 -BarkTest`；核对 Device Key、网络，以及 `state/bridge.log` 里的 `bark failed`。Bark 失败不影响 Windows 本地通知。                                                                            |
| 到点时桌面闪过一个命令窗口           | **已修复**：计划任务改用 `conhost.exe --headless`（无窗口控制台宿主）启动 PowerShell。旧任务点一次「立即同步」即自动重建；`state/bridge.log` 里出现 `launcher=conhost-headless` 表示生效。原因是 `-WindowStyle Hidden` 要等 PowerShell 启动后才生效，窗口已被系统先创建出来了。 |
| PowerShell 执行策略报错       | 插件调用时已带 `-ExecutionPolicy Bypass`；手动运行自检时请照第三节的命令加上该参数。                                                                                                                                               |

日志位置：`<插件目录>/state/bridge.log`。

---

**版本**：1.0.2 ｜ **最低 Obsidian**：1.4.0 ｜ **无第三方依赖、无需构建**。
v1.0.2：移除 ntfy，改用 Bark 推送（title = 提醒时间、body = 完整提醒内容、group 可配置、不发送 ttl）；新增「发送测试推送」按钮与 `self-test.ps1 -BarkTest`；修复到点通知闪命令窗口（`conhost.exe --headless`）；安装流程改为 3 步（解压放文件夹 → 复制 `device_key` → 启用后在设置页填 Device Key），**无需修改任何代码文件**。
v1.0.1：新增 Reminder 版本升级防护（防误删保险、结构指纹、多候选文件、防御性解析、一键切换兼容模式）。

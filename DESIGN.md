# Podcast DeepRead 笔记系统设计文档

## 一、产品目标与用户旅程

面向长时间、高强度阅读的播客深度研究者，围绕以下完整旅程设计：

```text
阅读 → 产生想法 → 快速记录 → 跨访谈回顾 → 主题整理 → 写作复用
```

核心原则：
1. **阅读优先**：记录动作尽量发生在当前段落附近，不弹大窗遮挡正文，不强迫先填标题或分类。
2. **思考优先**：在独立笔记库中，用户自己的笔记正文是视觉主体，原文、译文与出处作为可展开的辅助上下文。
3. **关联稳固**：使用稳定的访谈 ID 与段落 ID（基于时间戳与英文原文规范化摘要），在重新导入文稿后仍能保持关联；同时在每条笔记中保存上下文快照，避免源文件变动导致信息丢失。
4. **本地优先**：无后端、无账号、无云依赖。笔记、高亮、收藏、集合与编辑草稿均存储于浏览器 `localStorage`，并支持 JSON 备份与恢复、Markdown 导出。

---

## 二、信息架构

```text
Podcast DeepRead
├── 左侧主导航
│   ├── 工作区切换
│   │   ├── Library（精读文库）
│   │   └── Notes（笔记库 · 实时计数）
│   ├── [Library 模式] 访谈列表
│   ├── [Notes 模式]
│   │   ├── 全部笔记
│   │   ├── 高亮与收藏
│   │   ├── Collections（主题集合 + 新建）
│   │   └── Tags（标签筛选）
│   └── 底部：统计信息 / 备份与恢复
├── 主工作区
│   ├── Library 精读视图
│   │   ├── 顶部工具栏（目录、面包屑、搜索、字号、主题、专注模式）
│   │   ├── 访谈头信息与双语/英/中切换栏
│   │   ├── 双语段落列表（选中浮层 + 行内高亮 + 段落微标记 + 段落下方内联笔记编辑器）
│   │   └── 底部常驻原声播放器
│   └── Notes 笔记库视图
│       ├── 顶部搜索、访谈筛选、排序、批量选择、导出 Markdown
│       ├── 集合头信息（当前处于某个 Collection 时）
│       └── 笔记流（思考正文 → 出处与时间戳 → 展开双语原文 → 编辑 / 集合 / 删除）
└── 轻量模态框
    ├── Markdown 导出（含实时预览、复制、下载 .md）
    ├── 新建/编辑主题集合
    └── 备份与恢复（导出 JSON / 合并或覆盖导入）
```

---

## 三、交互细节

### 1. 阅读时交互
- **划词浮层**：在任意英文或中文段落中选中文本，浮层出现于选区上方（靠近视口顶部时自动翻转到选区下方），提供三项克制操作：`高亮`、`记笔记`、`收藏`。
- **无选区快速记录**：悬停段落时，时间戳旁淡入 `记笔记` 入口，移动端与键盘用户同样可用。
- **不遮挡阅读**：点击 `记笔记` 后，编辑器直接展开在**当前段落正下方**，自动聚焦输入框；展示选中引文摘要、草稿自动保存状态、可选标签与集合标签。
- **自然回到阅读**：按 `Cmd/Ctrl + Enter` 或点击 `保存` 后，收起编辑器、更新段落克制的左侧细线与计数标记，保持原阅读滚动位置。按 `Esc` 收起并保留草稿。
- **段落回顾**：点击段落的笔记计数标记，可直接在阅读页内查看、编辑该段已有的笔记或高亮，无需切换工作区。

### 2. 跨访谈笔记库与跳回原文
- 支持跨访谈全文搜索（检索笔记正文、选中引文、双语段落、访谈标题、讲者、标签）。
- 支持按最近修改、最新创建、最早创建排序，以及按访谈、标签、类型（全部 / 高亮与收藏）、主题集合筛选。
- **跳回原文**：优先按 `paragraphId` 精确匹配，若重新导入导致 ID 微调，则回退到 `episodeId` + 最接近时间戳（±2s）匹配。跳转后居中滚动并呈现一次克制的柔和脉冲高亮。
- **播放原声**：点击时间戳跳转到对应访谈与时间点并播放；若当前访谈未挂载本地音频文件，则给出清晰提示而不报错。

---

## 四、数据结构（`deepread-notes-v1`）

存储在 `localStorage["deepread-notes-v1"]`：

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-29T13:40:00.000Z",
  "notes": [
    {
      "id": "n_...",
      "type": "note",
      "episodeId": "demo-local-tools",
      "episodeName": "本地工具与思考主权",
      "episodeTitle": "Local Tools and Sovereign Thinking",
      "episodeChannel": "Podcast DeepRead · 原创示例",
      "sourceUrl": "https://example.com/episodes/local-tools",
      "paragraphId": "seg-0-a1b2c3d4",
      "start": 0,
      "end": 28,
      "speaker": "林远",
      "selectedText": "...",
      "selectedLang": "zh",
      "enParagraph": "...",
      "zhParagraph": "...",
      "content": "用户自己的思考正文",
      "tags": ["工具", "长期主义"],
      "collectionIds": ["c_tech_sovereignty"],
      "isStarred": false,
      "createdAt": "2026-12-29T13:40:00.000Z",
      "updatedAt": "2026-12-29T13:40:00.000Z"
    }
  ],
  "collections": [
    {
      "id": "c_tech_sovereignty",
      "name": "技术主权",
      "description": "关于本地优先、数据所有权与独立工具的思考。",
      "createdAt": "2026-12-29T13:40:00.000Z",
      "updatedAt": "2026-12-29T13:40:00.000Z"
    }
  ],
  "drafts": {
    "demo-local-tools::seg-0-a1b2c3d4": {
      "selectedText": "...",
      "selectedLang": "zh",
      "content": "自动保存的草稿",
      "tagsText": "",
      "collectionIds": [],
      "updatedAt": "2026-12-29T13:41:00.000Z"
    }
  }
}
```

### 稳定段落 ID 规则
`build.py` 与前端 `store.js` 采用完全一致的确定性算法：
- 对英文原文规范化（转小写、压缩空白、取前 80 字符）
- 计算 8 位短哈希（FNV-1a / SHA-256 兼容方案，确保浏览器端与 Python 端输出一致，或用简单的纯 FNV-1a 32-bit 十六进制，在 Python 与 JS 中 100% 字节一致、零依赖）
- 组合为 `seg-{int(round(start))}-{hash8}`

这样即使译文被修订、或前后插入/删除了其他段落，原有笔记依然能精准回到对应原文段落。

---

## 五、V3 架构升级：数据可靠性与长阅读体验

### 1. SQLite Schema v2 与在线迁移
本地 SQLite 数据库（`user_data/deepread.db`，WAL 模式 + `synchronous=NORMAL`）升级至 `schema_version = 2`：
- `notes`、`collections`、`drafts` 表新增 `version INTEGER NOT NULL DEFAULT 1` 与 `deleted_at TEXT`（软删除墓碑列）。
- `progress` 表新增 `version INTEGER NOT NULL DEFAULT 1`。
- **在线无损升级**：`server.py` 启动时通过 `PRAGMA table_info` 检测旧版 v1 数据库，在 `BEGIN IMMEDIATE` 事务中自动执行 `ALTER TABLE ADD COLUMN` 补齐缺失列并更新 `meta.schema_version = '2'`，完整保留既有笔记、集合、草稿与阅读进度。

### 2. 持久化 Outbox 队列与四态同步模型
为彻底消除“断线后任意新请求覆盖先前写入失败”的假保存问题，`store.js` 将所有写操作统一收敛至持久化 Outbox 队列（`localStorage['deepread-outbox-v2']`）：
- **按 `(entity, id)` 合并去重**：连续快速编辑同一条笔记/草稿时合并为最新 payload；删除操作覆盖该实体尚未提交的 upsert，杜绝乱序回写。
- **单通道原子提交**：`flushOutbox()` 串行发送 `POST /api/sync`，服务端在单个 `BEGIN IMMEDIATE ... COMMIT` 事务内执行整批操作，并返回确认的 `applied` opId 列表。前端**仅移除服务端确认已提交的 opId**。
- **断线与刷新恢复**：浏览器关闭或刷新后，启动时自动加载未完成的 Outbox 队列并尝试同步。
- **严格四态 UI**：
  - `Saving…`（正在提交至 SQLite）
  - `Local SQLite · Saved`（Outbox 为空且所有变更均已落盘）
  - `Pending sync (N)`（已暂存本地队列，等待同步）
  - `Sync failed (N) · Retry`（同步失败，点击触发重试）

### 3. 软删除墓碑与冲突解决
- **墓碑机制**：删除笔记、高亮、收藏、集合或草稿时，不再物理 `DELETE`，而是写入 `deleted_at` 时间戳并递增 `version`。
- **普通同步/迁移绝不复活已删数据**：`POST /api/migrate`、`POST /api/sync` 与默认 `Merge` 恢复严格遵守墓碑规则，旧缓存不会让已删除内容死灰复燃。
- **草稿版本冲突与原子转正**：草稿更新采用 `(updated_at, version)` 统一比较，较新草稿正确覆盖旧草稿；草稿保存为正式笔记时，通过单条 `note.createFromDraft` 原子操作在同一 SQLite 事务内完成“写入笔记 + 标记草稿墓碑”，避免旧草稿重新出现。
- **多标签页同步**：监听 `window.addEventListener('storage', ...)` 自动拉取最新状态与 Outbox。

### 4. 完整备份 v2（含校验和与安全快照）
- 覆盖 `notes`、`collections`、`drafts`、`progress` 及 `tombstones`，附带确定性规范化 JSON 的 `sha256:` `checksum` 与统计摘要。
- **完整性校验**：导入时校验 `checksum`，篡改或损坏文件返回 HTTP 400 拒绝写入，避免半截恢复。
- **双模式恢复**：
  - `Merge`（默认遵守墓碑；提供显式勾选 *Also restore items previously deleted* 供用户主动找回历史删除项）
  - `Replace`（执行前自动生成 `pre-replace-*.json` 安全快照，再于单事务内原子替换）
- 向后兼容 V1/V2 旧版仅含 `notes` 与 `collections` 的 JSON 备份。
- 在备份弹窗中展示最近一次成功备份时间，磁盘备份失败时展示可见错误提示。

### 5. 侧栏独立滚动与 Container Query 双语自适应布局
- **侧栏独立滚动与克制滚动条**：`.sidebar-pane` 采用 `flex: 1 1 0; min-height: 0; overflow-y: auto; scrollbar-gutter: stable;` 与固定底部 `.side-foot` 隔离；滚动条参考 GitHub Primer / Linear 风格，默认隐藏、悬停时浮现 `6px` 柔和圆角滑块。
- **Container Query 双语布局**：在 `#libraryView` 启用 `container-type: inline-size; container-name: reading-pane;`。当实际阅读区宽度 `<= 760px`（如 `976×768` 窗口或加宽侧栏）时，自动由双栏对照切换为上下对照布局，避免英文频繁折行；同时在栏头提供 `Auto layout` / `Side-by-side` / `Stacked` 手动切换选项。

---

## 六、V3.1 专项加固：恢复代次、持久化幂等与多标签页并发控制

### 1. SQLite Schema v3（在线无损升级 `v1 / v2 → v3`）
- `meta` 新增单调递增键 `db_generation`（初始为 `'1'`），每次执行 **Replace** 完整替换恢复时在同一个 `BEGIN IMMEDIATE ... COMMIT` 事务内原子递增（`G → G + 1`）。
- 新增持久化操作去重表 `processed_ops(op_id PRIMARY KEY, db_generation, entity, action, target_id, payload_hash, status, processed_at)`，保留最近 `MAX_PROCESSED_OPS = 5000` 条记录以兼顾长期去重与空间收敛。
- Replace 恢复时有意保留 `processed_ops`，确保历史删除操作在恢复或重启后重放仍能被识别为幂等重复。

### 2. 恢复代次（Database Generation）防旧缓存复活
- 客户端本地镜像（`deepread-notes-v1`）与 Outbox 中每条操作均携带 `dbGeneration`。
- `POST /api/migrate` 与 `POST /api/sync` 校验客户端代次：当服务端 `db_generation > 1` 且收到更旧代次（或无代次旧缓存）的自动迁移/操作重放时，返回 HTTP `409`（`code: 'stale_generation'`）拒绝写入，彻底阻止 Replace 恢复后已被移除的数据被旧缓存重新写回。
- 客户端收到 `stale_generation` 时，不会静默丢弃旧代次中尚未同步的用户编辑，而是将其转入 `localStorage['deepread-conflicts-v1']`，通过顶部克制提示栏与备份弹窗的 **Review & Recover** 提供一键恢复（按新代次重新提交）或忽略。

### 3. 持久化操作幂等与内容冲突检测
- `apply_sync_ops` 在同一 SQLite 事务内完成：`processed_ops` 查重 → 代次校验 → 实体变更 → 写入 `processed_ops`。
- 相同 `opId` 且语义内容哈希（`payload_hash`，已做整数值浮点规范化以保证 Python/JS 往返一致）一致：直接返回 `duplicates` 并确认，不再重复执行（跨服务重启及备份恢复后依然生效）。
- 相同 `opId` 但 `payload_hash` 不同：回滚事务并返回 HTTP `409`（`code: 'op_id_conflict'`），客户端将该异常操作隔离至冲突列表以免阻塞队列。

### 4. 多标签页并发控制
- **Web Locks API 互斥**：`flushOutbox` 与 `importBackup` 通过 `navigator.locks.request('deepread-sync-flush', ...)` 串行化（无 Web Locks 环境自动降级为进程内 Promise 锁）。
- **防队列覆盖**：`enqueueOp` 与 `flushOutbox` 在写入 `localStorage` Outbox 前均重新读取最新磁盘队列，仅按服务端确认的 `applied` `opId` 移除已完成操作，确保同步期间其他标签页追加的新操作绝不丢失。
- **实时跨标签页广播**：结合 `BroadcastChannel('deepread-sync-v3')` 与 `storage` 事件，任意标签页的新增、编辑、删除、草稿转正或 Replace 代次变更都会即时同步至兄弟标签页；若并发编辑命中版本落后（`conflict_stale`），服务端返回 `version_conflict` 并由客户端保存在可恢复冲突列表中。



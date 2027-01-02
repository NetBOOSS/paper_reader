<div align="center">
  <img src="src/assets/logo.png" width="128" alt="OpenResearch Logo" />
  <h1>OpenResearch</h1>
  <p>本地优先的中文文献精读与科研助手</p>
</div>

OpenResearch 是一款面向科研用户的桌面文献阅读器。它把 PDF 精读、排版保真翻译、章节脉络、知识图谱、文献库和科研助手放进同一个窗口，适合从日常读论文到系统性综述。当前基线已完成新 Logo 替换，下方截图来自新 Logo 后的真实 macOS 窗口。

## 界面预览

|                                          新 Logo 主窗口                                          |                                  排版保真翻译                                  |                                                  脉络与要点                                                  |
| :----------------------------------------------------------------------------------------------: | :----------------------------------------------------------------------------: | :----------------------------------------------------------------------------------------------------------: |
| ![新 Logo 后的 macOS 主窗口](docs/reports/assets/logo-replacement/macos-window-dock-sidebar.png) | ![原文与译文并排同步阅读](docs/reports/assets/p3r5b-b1-side-by-side-light.png) | ![章节脉络、要点与术语](docs/reports/assets/v047-knowledge-manual-extract/window-05-outline-digest-done.png) |

|                              知识图谱                               |                               科研助手                               |                                  文献库                                  |
| :-----------------------------------------------------------------: | :------------------------------------------------------------------: | :----------------------------------------------------------------------: |
| ![知识图谱与三元组详情](docs/reports/assets/v04r2-detail-2d-01.png) | ![科研助手与内置技能](docs/reports/assets/ars-launcher-selected.jpg) | ![文献库与全文检索](docs/reports/assets/p3r4-final-03-library-light.jpg) |

## 核心功能

- **PDF 精读**：单页 / 双页 / 连续滚动、书签、进度记忆、全文检索、备注与高亮。
- **排版保真翻译**：左原文右译文同步翻页，图表、公式、表格保持原位；支持句级对齐与划选翻译。
- **脉络与图谱**：按章节生成摘要、要点、双语术语和数据结果；支持 2D / 3D 图谱、三元组编辑与出处跳转。
- **科研助手**：内置学术技能包，支持文档级 / 软件级作用域、学术检索、研究现状扫描和文献导入。
- **文献库**：目录导入、SHA-256 去重、FTS5 全文检索、页级文本缓存，未读过的文献也能搜索。
- **本地优先**：PDF、笔记、图谱、翻译缓存与会话保存在本机 SQLite；只有你配置的模型供应商和学术检索会联网。

## 下载安装

|        平台         |                            GitHub Release                            |                        Gitee Release                        |
| :-----------------: | :------------------------------------------------------------------: | :---------------------------------------------------------: |
| macOS Apple Silicon | [最新版本](https://github.com/NetBOOSS/OpenResearch/releases/latest) | [国内镜像](https://gitee.com/netboss/OpenResearch/releases) |
|     Windows x64     | [最新版本](https://github.com/NetBOOSS/OpenResearch/releases/latest) | [国内镜像](https://gitee.com/netboss/OpenResearch/releases) |

安装说明：

1. macOS 下载 DMG 后拖入「应用程序」；若系统提示“已损坏”，执行 `xattr -cr /Applications/OpenResearch.app`。
2. Windows 下载 NSIS 安装包后直接运行，默认安装到当前用户目录。
3. 应用内更新优先访问 Gitee 清单，资产从 RustFS 镜像下载；失败时自动回退 GitHub 权威源。

## 快速上手

1. 打开应用，在设置里添加任意 OpenAI 兼容供应商，填入 API Key 并测试连接。
2. 在文献库点击「+」导入 PDF，或直接把文件 / 目录拖进窗口。
3. 打开文献后，使用顶部工具栏切换阅读模式，右键选中文本即可翻译、解释、问 AI 或加备注。
4. 在右侧「知识」面板切换「脉络」或「图谱」，按需点击「立即抽取」生成章节要点和三元组。
5. 在「AI 助手」选择技能或直接提问；需要跨文献综合时，把作用域切到软件级。

## 架构设计

```mermaid
flowchart TB
  subgraph UI[Vue 前端]
    Reader[阅读与翻译]
    Brain[脉络与图谱]
    Assistant[科研助手]
    Library[文献库]
  end

  subgraph Shell[Tauri 2 壳]
    Window[窗口与事件]
    Updater[更新与资源]
  end

  subgraph Core[Rust 后端]
    Commands[命令层]
    Services[翻译 / 图谱 / 导入 / 检索]
  end

  subgraph Runtime[执行层]
    MinerU[内置 MinerU CPU 解析]
    Sidecar[pi-agent-core Node sidecar]
    Bridge[本地工具桥]
  end

  subgraph Storage[数据层]
    SQLite[(SQLite)]
    Files[(PDF 与缓存)]
  end

  UI -->|Tauri invoke| Shell
  Shell --> Core
  Core --> MinerU
  Core --> Sidecar
  Sidecar --> Bridge
  Bridge --> SQLite
  Core --> SQLite
  Core --> Files
  Core -->|OpenAI 兼容| Providers[模型供应商]
  Bridge -->|arXiv / Semantic Scholar / OpenAlex| Academic[学术检索]
  Updater -->|Gitee / GitHub| Release[Release 与更新]
```

### 模块划分

- `src/`：Vue 3 + TypeScript 前端，包含阅读器、翻译视图、知识面板、助手面板和文献库。
- `src-tauri/`：Tauri 壳、Rust 后端、SQLite 迁移、命令层和领域服务。
- `sidecar/`：pi-agent-core Node sidecar，负责 Agent 循环与工具调用。
- `src-tauri/resources/mineru/`：内置 MinerU CPU 解析、便携 Python 和 ONNX 模型。
- `docs/`：设计文档、验收报告和发布记录。
- `scripts/`：构建、打包、Release、RustFS 资产镜像与 Gitee 清单同步脚本。

### 数据流

1. 前端通过 Tauri invoke 调用 Rust 命令，不直接访问数据库或本地文件。
2. Rust 后端调度 MinerU、sidecar、翻译和图谱抽取，并统一管理权限与审计。
3. sidecar 通过本地工具桥访问文献库、笔记、图谱和学术检索，操作前需要用户确认。
4. 解析结果、翻译缓存、三元组、笔记和会话写入 SQLite；PDF 原文和页级缓存保存在本机。
5. 更新器先访问 Gitee 清单，资产优先走 RustFS 镜像，失败时回退 GitHub；签名校验失败会拒绝安装。

## 技术栈

| 层     | 技术                                                |
| :----- | :-------------------------------------------------- |
| 桌面壳 | Tauri 2                                             |
| 前端   | Vue 3、TypeScript、pdf.js                           |
| 后端   | Rust 2024、rusqlite、FTS5                           |
| Agent  | pi-agent-core、Node SEA sidecar、本地工具桥         |
| 解析   | MinerU 4.5 CPU、ONNX、便携 Python                   |
| 数据   | SQLite、本地 PDF、内容指纹缓存                      |
| 更新   | tauri-plugin-updater、minisign、GitHub / Gitee 双源 |

## 目录结构

```text
.
├── docs/                       # 设计、验收、发布记录
├── scripts/                    # 构建、打包、Release、镜像同步
├── sidecar/                    # pi-agent-core Node sidecar
├── src/                        # Vue 前端
├── src-tauri/                  # Rust 后端与 Tauri 壳
│   ├── resources/mineru/       # 内置 MinerU runtime 与模型
│   └── src/                    # 命令层与领域服务
└── package.json
```

## 开发构建

前置：Node 26+、Rust stable、pnpm、uv；首次构建会自动下载并校验 MinerU runtime 和模型包。

```sh
pnpm install
pnpm tauri dev     # 本地开发
pnpm tauri build   # macOS .app / DMG，Windows NSIS
pnpm verify        # 格式、lint、类型、单测、clippy
```

如果要单独重建 MinerU 资源：

```sh
pnpm mineru:package -- --ensure
```

如果要打包 sidecar：

```sh
pnpm sidecar:build
```

## 发版与更新

`scripts/release.sh <version>` 一条龙：升版本号 → 全量门禁 → 打包签名 → 生成 `latest.json` → 建 GitHub Release → 同步 RustFS 资产镜像 → 同步 Gitee 清单。GitHub 是唯一权威源，更新端点先访问 Gitee 清单，资产优先走 RustFS，失败时回退 GitHub。Actions 按 MinerU 依赖与平台 triple 精确缓存 bundle；版本和打包输入不变时直接复用上次归档，只做 manifest、平台和 SHA-256 校验。

**RustFS 资产镜像（更新下载加速）。** `scripts/release-sync-rustfs.mjs` 从 GitHub Release 下载权威产物，生成指向 RustFS 的 `latest.json` 和 `SHA256SUMS`，经 SSH 上传到独立 bucket 并匿名回读校验。`scripts/release-sync-gitee.mjs --manifest-only --no-rewrite` 只把这份清单发布到 Gitee；GitHub Release 仍保留原 `latest.json` 与全部安装包作为兜底。

## 路线图

- 稳定 macOS 与 Windows 双平台发布、更新和回退链路。
- 优化 MinerU 首次解压、磁盘占用和失败回退体验。
- 加强知识图谱与科研助手的作用域联动、技能扩展和翻译质量。
- 持续补充中文文献、扫描件和复杂表格的解析能力。

## 许可

[MIT](LICENSE)

# BOBs-Dictation-Skill

> 面向英语单词与短语的 **AI PDF 听写制卡 Skill + GitHub Pages 沉浸式听写网站**。  
> 给 AI 一份词表 PDF → 按节抽取、清洗音标并生成自然人声音频 → 推送 GitHub → 手机 / iPad / 电脑打开网址即可选节、乱序、连播听写与红笔批改。

---

## 核心特性

- **真·课堂级连续听写**：选好一节（或多节），点一下「开始听写」即可放下手机低头手写，自动连续播报到底，全程免碰屏幕。
- **每次重新乱序**：Fisher-Yates 真乱序，每次听写都打乱顺序，避免靠位置记忆。
- **两种书写留白模式**：
  - **动态留白（默认）**：按单词字母数与短语长度自动计算书写时间（短词利落、长词充裕）。
  - **固定秒数**：自由调节每题停顿 `3s ~ 20s`。
- **播音级自然发音 + 离线兜底**：
  - Skill 通过 `edge-tts` 增量预生成自然美音 / 英音 MP3，手机、iPad、Safari、电脑发音完全一致。
  - 若缺失音频文件，自动无缝降级到浏览器 Web Speech API。
- **纸笔友好控制**：支持手机防息屏（Screen Wake Lock）、切后台自动暂停、盲写防偷看（长按偷看）、单手大按钮与快捷键（`Space` 暂停、`R` 重读、`→` 下一题、`←` 上一题、`M` 标星）。
- **乱序核对单 & 错词闭环**：听写结束严格按刚才播报的 `1 ~ N` 顺序出答案单，一键标错存入错词本，支持立刻「只重听本次错词（再次乱序）」。

---

## 目录结构

```text
BOBs-Dictation-Skill/
├── SKILL.md                      # AI Agent Skill 规范
├── requirements.txt              # Python 依赖（pymupdf、edge-tts）
├── inbox_pdfs/                   # 本地待处理 PDF 目录（.pdf 已加入 .gitignore）
├── scripts/
│   ├── extract_pdf.py            # PDF 目录与文本块提取工具
│   ├── validate_bank.py          # 词库 JSON 与音频完整性校验
│   ├── generate_audio.py         # edge-tts 美/英音增量音频生成器
│   ├── build_index.py            # 自动生成 data/index.json 总索引
│   └── serve.py                  # 本地一键预览服务器
├── data/
│   ├── index.json                # 书目索引（自动生成）
│   └── books/
│       └── demo-academic-core/   # 内置示范词库（2 节 · 24 个学术核心词与短语）
├── web/                          # 零构建纯静态 GitHub Pages 听写网站（支持 PWA）
└── .github/workflows/
    └── deploy-pages.yml          # push main 自动校验并部署 GitHub Pages
```

---

## 快速开始

### 1. 安装 Python 依赖（仅制卡与生成语音时需要）

```bash
pip install -r requirements.txt
```

### 2. 本地试听示范词库

```bash
python scripts/serve.py
```

浏览器打开提示的地址（默认 `http://127.0.0.1:8765`）即可立刻体验内置示范词库听写。

### 3. 添加你自己的 PDF 词表

1. 将英语词表 PDF 放到 `inbox_pdfs/` 目录（不会上传到 GitHub）。
2. 在 AI 助手中触发 `BOBs-Dictation-Skill`，告诉它处理该 PDF 及需要抽取的章节范围。
3. 核对 AI 提取的分节词表后，由脚本自动完成校验、配音与索引更新：

```bash
python scripts/validate_bank.py --book <your-book-id>
python scripts/generate_audio.py --book <your-book-id> --accents us uk
python scripts/build_index.py
```

### 4. 部署到 GitHub Pages

1. 在 GitHub 新建仓库 `BOBs-Dictation-Skill` 并推送本仓库代码到 `main` 分支：

```bash
git remote add origin https://github.com/<你的用户名>/BOBs-Dictation-Skill.git
git push -u origin main
```

2. 打开仓库的 **Settings → Pages → Build and deployment → Source**，选择 **GitHub Actions**。
3. 等待工作流 `Deploy Dictation Site to GitHub Pages` 运行完成（约 20 秒），即可访问：

```text
https://<你的用户名>.github.io/BOBs-Dictation-Skill/
```

以后每次新增 PDF 词库后，只需要 `git add data/ && git commit && git push`，网站就会自动更新。

---

## 键盘快捷键（听写进行中）

| 按键 | 功能 |
| --- | --- |
| `Space` | 暂停 / 继续 |
| `R` | 重读当前词 |
| `→` | 写完了，直接下一题 |
| `←` | 返回上一题 |
| `M` | 标星「没听清 / 疑难词」 |
| 长按 `P` | 临时偷看当前单词（松开隐藏） |

---

## License

MIT License（内置示范词库为原创教学样例；使用个人 PDF 词表时请自行遵守原教材版权要求。）

---
name: BOBs-Dictation-Skill
description: >-
  英语单词与短语 PDF 听写制卡与 GitHub Pages 听写网站维护技能。负责解析英文词表 PDF、按节抽取并清洗词条与音标、增量生成 edge-tts 自然美/英音音频、校验词库并发布到 GitHub Pages 听写站。
  Use when converting an English vocabulary PDF into dictation sections, updating wordbanks, generating dictation audio, or maintaining BOBs-Dictation-Skill.
---

# BOBs-Dictation-Skill（英语 PDF 听写插件与网站）

用中文与用户沟通。本技能把用户提供的英语单词/短语 PDF 转换为按章节组织的听写词库与高质量语音，同步到配套的 GitHub Pages 听写网站，实现**选节、真乱序、自然人声连播、留白手写、乱序核对与错词重听**。

## 仓库关键路径

- `inbox_pdfs/`：本地待处理 PDF 暂存目录（`.gitignore` 默认忽略 `.pdf`，切勿将受版权保护的原书 PDF 提交到公开仓库）。
- `data/books/<book-id>/book.json`：单本书的分节词库数据（每个词条携带全局规范词条号 `lexId`）。
- `data/audio_pool/{us,uk}/{a..z}/lex-*.mp3`：全局跨书共享音频池（`edge-tts` 按 `lexId` 去重合成，带 `.cache.json` 增量缓存；新书复用已有词音频零重复生成）。
- `data/index.json`：前端自动读取的书目总索引（由 `scripts/build_index.py` 生成，勿手改）。
- `web/`：零构建纯静态 GitHub Pages 听写前端。
- `scripts/`：PDF 提取、词库校验、音频合成、索引构建与本地预览脚本。

## 4 阶段标准工作流

每次用户投喂新的英语词表 PDF，严格按以下 4 个阶段推进；**每阶段结束后简要汇总结果并等待用户确认**（用户明确要求一次跑完全部阶段时除外）：

| 阶段 | 核心动作 | 本阶段交付 |
| --- | --- | --- |
| 1. 探测与分节 | 运行 `scripts/extract_pdf.py --inspect` 分析 PDF 目录、页数与文本提取质量；若为扫描版或音标乱码，改用页面渲染+视觉识别 | 书名建议、页码范围、检测到的各节（Section/Unit）清单与样例词条，待用户确认范围 |
| 2. 抽取与校对 | 按节抽取单词/短语、音标、词性、中文释义，清洗换行断词与 `tts_text` 朗读稿 | 分节词表预览、去重/疑似拼写异常/缺失音标提示，待用户核对 |
| 3. 入库与配音 | 写入 `data/books/<book-id>/book.json` → 运行 `validate_bank.py` → 运行 `generate_audio.py` 增量生成音频 → 运行 `build_index.py` | 校验通过报告、音频生成统计、更新后的书目索引 |
| 4. 预览与发布 | 运行 `scripts/serve.py` 本地验收 → 核对 `git status` 确保不含原书 PDF 或隐私文件 → 提交并推送 `main` 触发 GitHub Pages 自动部署 | 本地预览地址、待提交清单与线上网站链接 |

## 词条数据结构与清洗规则

每本书的 `data/books/<book-id>/book.json` 必须符合以下结构：

```json
{
  "id": "book-slug",
  "title": "书名或词表名",
  "subtitle": "简短说明（如：考研核心 / 学术写作高频）",
  "sourceNote": "来源说明（不附带受版权保护原文）",
  "defaultAccent": "us",
  "updatedAt": "2026-12-14",
  "sections": [
    {
      "id": "u01-l01",
      "unit": "Unit 1",
      "lesson": "Lesson 1",
      "category": "核心主词",
      "title": "Unit 1 · Lesson 1 · 核心主词",
      "words": [
        {
          "id": "u01-001",
          "lexId": "lex-ambiguity",
          "word": "ambiguity",
          "tts_text": "ambiguity",
          "phonetic_us": "/ˌæmbɪˈɡjuːəti/",
          "phonetic_uk": "/ˌæmbɪˈɡjuːəti/",
          "pos": "n.",
          "meaning": "歧义；模棱两可",
          "note": "可选：复数/不规则变化/同音词辨析",
          "audio": {
            "us": "audio_pool/us/a/lex-ambiguity.mp3",
            "uk": "audio_pool/uk/a/lex-ambiguity.mp3"
          }
        }
      ]
    }
  ]
}
```

### 英语词表清洗硬性规则

1. **短语朗读稿 `tts_text`**：
   - `word` 保留词表规范展示形式（如 `take (sth.) into account`、`comply with`）。
   - `tts_text` 必须是自然可读的英文短语（如 `take something into account`），去掉括号缩写（`sb.` → `somebody`，`sth.` → `something`，`one's` → `one's`），去除斜杠干扰（如 `in / on` 保留自然读法）。单词无特殊符号时 `tts_text` 与 `word` 相同即可省略或保持一致。
2. **音标乱码修复**：
   - 许多 PDF 使用私有字体编码音标，直接抽文本会出现方框、拉丁扩展乱码或控制字符。发现乱码必须修复为标准 IPA（形如 `/.../`），不可原样入库。
3. **同音词提示**：
   - 遇到明显同音易混词（如 `principle` / `principal`、`stationary` / `stationery`、`complement` / `compliment`），在 `note` 中标注简短辨析，方便用户在核对或开启“易混提示”时区分。
4. **节内去重、全局 `lexId` 与共享音频池**：
   - 同一 `book.json` 内每个 `word.id` 唯一；每个词条同时具有全局规范号 `lexId`（由 `scripts/lexicon.py:make_lex_id` 按标准化拼写生成，如 `lex-ambition`），跨书打通红/黄/绿/蓝 5 色记忆曲线，并由 `scripts/generate_audio.py` 自动指向 `data/audio_pool/{us,uk}/{首字母}/{lexId}.mp3` 复用已有语音。

## 常用命令行速查

```bash
# 1. 探测 PDF 页数、目录与样本页
python scripts/extract_pdf.py inbox_pdfs/your_vocab.pdf --inspect

# 2. 按页码范围导出纯文本/行块草稿供分析
python scripts/extract_pdf.py inbox_pdfs/your_vocab.pdf --pages 1-12 --out .tmp/draft.txt

# 3. 校验全部词库结构（可加 --require-audio 校验音频文件均已存在）
python scripts/validate_bank.py
python scripts/validate_bank.py --book demo-academic-core --require-audio

# 4. 增量生成 edge-tts 音频（默认美音+英音；可用 --accents us 仅生成美音）
python scripts/generate_audio.py --book <book-id> --accents us uk

# 5. 重建前端书目总索引 data/index.json
python scripts/build_index.py

# 6. 本地启动听写网站预览
python scripts/serve.py
```

## 公开仓库与版权提醒

- `inbox_pdfs/` 下的原始 PDF 仅供本地解析，严禁提交到公开仓库。
- 提交词库至公开 GitHub 仓库前，提示用户确认该词表内容可公开存放，或建议改用私有仓库部署。

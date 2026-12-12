# fixtures

测试书签数据，用于在隔离 profile 里灌入调试，也是评估各模型分类命中率的标准答案。

| 文件 | 内容 |
|---|---|
| `zh.json` | 中文用户，13 个文件夹，80 条 |
| `en.json` | 英文用户，14 个文件夹，80 条 |
| `mixed.json` | 中英混合，12 个文件夹，60 条 |
| `large.json` | 约 500 条、24 个文件夹，由 `scripts/gen-large-fixture.mjs` 生成（固定种子，不要手改） |

格式：`{ name, description, folders, bookmarks }`。

- `folders`：建在「书签栏」下的文件夹树，`key` 是稳定的短标识（全局唯一），`children` 是子文件夹。
- `bookmarks[].at`：灌入时所在的文件夹 key；`inbox` 表示直接放在书签栏根下（未整理）。约 70% 在 inbox，20% 已放对，10% 故意放错。
- `bookmarks[].expect`：人工标注的正确文件夹 key；没有合适文件夹时为 `null`。
- `bookmarks[].expectNew`：仅 `expect` 为 `null` 时有，合理的新文件夹名；同类书签用同一个名字。

灌入 / 重置 / 导出见调试页（`npm run build:dev` 后的 `dev.html`）的「测试书签」一节。校验：`npx vitest run shared/test/fixtures.test.ts`。

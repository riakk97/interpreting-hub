# 口譯備課總部 Interpreting Hub（零資料外殼＋私人 Google Drive 版）

跨裝置（Mac／iPhone／iPad）共用的口譯備課 PWA：
- **公開 GitHub Pages 僅含零資料互動外殼**（`index.html`、`styles.css`、`app.js`、`sw.js`、`manifest.json`）。
- **所有課堂 JSON 與 `.mp3` 音檔 100% 存放於私人 Google Drive 資料夾（`Interpreting_Hub_Data`）**，登入 Google OAuth（`drive.readonly`）後才載入。

## 每週新增材料流程

1. 使用打包腳本轉換音檔（`.wav` → 64 kbps 單聲道 `.mp3`）並輸出至 `/Users/nhmtw/projects/interpreting-hub-local-data/`：

```bash
python3 scripts/import_week.py \
  --week-id 115-1_interp3_w16_topic \
  --json /path/to/week16.json \
  --audio-dir /path/to/week16_wavs
```

2. 將 `/Users/nhmtw/projects/interpreting-hub-local-data/` 內的 `data/` 與 `audio/` 上傳／覆蓋至 Google Drive 的 `Interpreting_Hub_Data` 資料夾，三台裝置重新整理即可取得最新教材。

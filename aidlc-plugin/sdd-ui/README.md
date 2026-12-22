# sdd-ui の AI-DLC plugin (v0.3)

AI-DLC の既存ID（`FR` / `NFR` / `AC` / `BR`）、`traceability.json`、質問ファイル、監査ログをそのまま取り込み、仕様の因果グラフと失効ガードを追加する薄いプラグインです。

## 構成と振る舞い

- **単一ワーカー** (`tools/aidlc-sensor-sdd-ui.ts`): 1回の `sdd-ui aidlc check --json` 呼び出しで同期・検査を完結します。
- **`sdd-ui-write` センサー** (`advisory`): 執筆中の作業を止めず、失効ノードと未承認提案のみを簡潔に通知します。
- **`sdd-ui-gate` センサー** (`blocking`): ゲート直前に未処理の失効ノードや未承認提案が残っている場合、後続ステージへの進行をブロックします。
- **承認・復旧UI**: 失効が発生したら `sdd-ui serve` でローカル承認画面を開き、差分とAIの復旧提案を見ながら人間が直接「承認」「再有効化」「親付け替え」「破棄」を確定します（Claude Code 専用フックは不要です）。

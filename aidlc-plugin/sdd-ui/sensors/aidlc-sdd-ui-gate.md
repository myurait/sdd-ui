---
id: sdd-ui-gate
kind: deterministic
command: bun {{HARNESS_DIR}}/tools/aidlc-sensor-sdd-ui.ts --mode gate
default_severity: blocking
description: ステージゲート直前に sdd-ui で失効・未承認提案を検査し、未処理が残っていれば通過をブロックする
category: document-provenance
fire_on: gate
matches: "**/intents/**/*.md"
input_schema:
  output_path: string
  stage_slug: string
output_schema:
  pass: boolean
  findings: string[]
  findings_count: integer
timeout_seconds: 120
---

# sdd-ui-gate sensor (sdd-ui v0.3)

ゲート直前に `sdd-ui aidlc check --mode gate --json` を実行する。未処理の失効ノード（`invalidated`）または未承認の提案（`proposed`）が残っている場合は `pass: false` を返し、矛盾した仕様のまま後続ステージへ進むことを防ぐ。

## 遮断時の復帰プロトコル
1. ユーザーは `sdd-ui serve` で失効差分と AI 提案を確認・確定する（特定ノードを共有する場合は `#<UID>` ハッシュリンクを使う）。
2. AI は `sdd-ui context` を再読み込みし、最新の有効仕様・参照禁止リスト・オーバーライド判断（`overrides`）を確認する。
3. AI 推奨と異なるユーザー確定判断（`overrides`）がある場合は、実装前に 1 往復だけ意図を確認し、ステージの Adversarial Reviewer へ申し送りする。
4. AI-DLC 管理下成果物（`aidlc/spaces/...`）の差し替え時は、`sdd-ui` から直接 Markdown へ追記しないため、AI-DLC の正規フォーマットおよび `traceability.json` と整合する形で AI が反映し、`sdd-ui sync <intent>` 後にゲートを再評価する。

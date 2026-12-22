---
id: sdd-ui-write
kind: deterministic
command: bun {{HARNESS_DIR}}/tools/aidlc-sensor-sdd-ui.ts --mode write
default_severity: advisory
description: 仕様・質問ファイルの保存時に sdd-ui で軽量同期し、失効ノードと未承認提案を通知する（非ブロッキング）
category: document-provenance
fire_on: write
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

# sdd-ui-write sensor (sdd-ui v0.3)

成果物・質問ファイルの保存時に `sdd-ui aidlc check --mode write --json` を1回実行し、変更によって発生した失効ノードと未承認提案のみを簡潔に通知する。`advisory` のため執筆作業は止めない。

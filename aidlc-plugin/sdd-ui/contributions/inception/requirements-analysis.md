---
target: requirements-analysis
plugin: sdd-ui
adds:
  sensors:
    - sdd-ui-write
    - sdd-ui-gate
fragments:
  - anchor: end-of-steps
    order: 100
---

## fragment: end-of-steps

### Step (sdd-ui): 仕様の因果同期と失効チェック

ステージ開始前に `sdd-ui context` で有効な仕様と参照禁止（失効・破棄済み）ノードを確認する。元の AI-DLC 成果物には `<!-- sdd-ui: ... -->` 等の管理メタデータを一切書かず（完全非侵襲 Sidecar 原則）、既存ID（`FR`/`NFR`/`AC`/`BR`/`ADR`）をそのまま利用しつつ、親リンクや提案は `.sdd-ui/` 側（`sdd-ui register` / `sdd-ui propose` / `sdd-ui adopt`）で管理する。ゲート前に未処理の失効ノードがあれば `sdd-ui propose` で復旧案を作成し、ユーザーに `sdd-ui serve` での確定を依頼する。

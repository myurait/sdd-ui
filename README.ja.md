# sdd-ui

[English](README.md) | 日本語 | [简体中文](README.zh.md)

`sdd-ui` は、Spec-Driven Development（SDD）および AI-DLC プロジェクト向けのローカル承認・仕様 DAG 可視化 UI です。

**AI-DLC**・**Kiro / cc-sdd**・**GitHub Spec Kit**・独自 Markdown の仕様書・ユーザーストーリー・設計コンポーネント・Q&A・タスクを、元文書へ管理タグを一切書き込まずに `.sdd-ui/` サイドカーへ取り込みます。

## ライブデモ（GitHub Pages）

インストール不要でブラウザ上から AI-DLC / Kiro / Spec Kit の仕様グラフ・失効伝播・差分監査・提案プレビューを試せます（確定操作はブラウザ内サンドボックスで動作）：

- **デモ URL**: https://myurait.github.io/sdd-ui/
- 収録している MIT・AWS 公式 MIT-0 デモ事例（上部プルダウンで切替可能）：
  - **AI-DLC（ドックフーディング）— SDD-UI** — `sdd-ui` 自身をコメントなしの標準 AI-DLC で記述した仕様グラフ（`aidlc/spaces/default/intents/01-sdd-ui-core`：`requirements-analysis` → `application-design` → `functional-design`）
  - **AI-DLC（失効・承認デモ）** — 直接失効・連鎖失効・Markdown 差分付き差し替え（`replace`）・親付け替え（`rebind`）・再有効化（`revalidate`）・新規承認（`approve`）を一通り体験できるウォークスルー（`examples/aidlc-walkthrough`）
  - **AI-DLC（AWS 公式 MIT-0）** — `aws-samples/sample-auto-map-tagger`（`requirements` + `user-stories`、第 2 段セマンティック親付け替え提案付き）
  - **Kiro（AWS 公式 MIT-0）** — `aws-samples/eks-multi-cluster-gitops`（58 ノード、要件→タスクの決定論結合 100%）
  - **GitHub Spec Kit（タスク DAG デモ）** — `examples/speckit-sample`（`Stories → Requirements → Q&A → Criteria`、`research.md`、`data-model.md`、4 段階 `depends on` タスクウェーブ）

## 解決する課題

SDD 開発では `requirements.md` / `spec.md` / `research.md` / `data-model.md` / `design.md` / `tasks.md` / `*-questions.md` といった Markdown 成果物が増えていきますが、ファイル単体の閲覧では次の 3 点が見えなくなります。

1. **依存の系譜（Lineage）**: どの下流設計・タスクがどの要件を前提にしているか
2. **失効と影響範囲（Blast Radius）**: 上流要件を改定・破棄したとき、どの下流仕様が再検証待ちになったか
3. **AI 提案の人間承認**: AI がどのノードに再有効化・差し替え・親付け替え・破棄を提案し、どの差分が根拠になっているか

`sdd-ui` は工程別・サブ列別のグラフ上で依存関係と動的失効を可視化し、ローカルブラウザ UI 上で差分確認と承認確定を行ったうえで、`sdd-ui check --strict` で実装前ゲートを担保します。

## 対応フォーマット

| 形式 | 対象ディレクトリ構成 | 抽出・結合対象 |
|---|---|---|
| **AI-DLC** | `aidlc/spaces/<space>/intents/<intent>/` または `aidlc-docs/`（v1 / 2.x） | 各ステージ仕様（`FR-*`, `NFR-*`, `US-*`, `BR-*`, `ADR-*`, 表形式）、Q&A（`*-questions.md`）、クロスステージ参照 |
| **Kiro / cc-sdd** | `.kiro/specs/<feature>/`（`requirements.md`, `design.md`, `tasks.md`, `research.md`） | `REQ-*`, `COMP-*`（`Summary-only` 含む）, `TASK-N.M`, `_Requirements:` / `\| Requirements \|` 参照 |
| **GitHub Spec Kit** | `specs/<feature>/`（`spec.md`, `research.md`, `data-model.md`, `plan.md`, `tasks.md`） | `US-*`, `FR-*`（`FR-005b` 等の枝番含む）, `SC-*`, `## Clarifications`, `### Decision:`, `ENT-*`, `T###`（`[USN]`, `depends on`） |
| **独自 Markdown** | `sdd-ui doc add` で登録した任意文書 | `[UID]` や `FR-*` / `ADR-*` / `BR-*` の見出し・箇条書き |

## 主な特徴

- **完全非侵襲 Sidecar（`.sdd-ui/`）**: 元の Markdown 文書へ `<!-- ... -->` のような管理メタデータを一切書き込みません。
- **ステージ＆サブ列レイアウト**:
  - AI-DLC ステージは `起点仕様 → Q&A → Q&A派生仕様` へ自動分離
  - Spec Kit `spec.md` は `ストーリー → 要件 → Q&A → 検証基準` へ自動分離
  - 大量タスクはステージ内依存深さ（`Step 1 → Step N`）・User Story 別レーン・2 列コンパクトグリッドへ自動展開
- **動的失効伝播とコンテキスト折りたたみ差分**: 親の変更・破棄で下流を自動失効させ、直接失効／連鎖失効をプレビュー・Split・Unified 差分で確認可能。
- **承認 UI 起点の運用フロー**: AI は `sdd-ui propose` で提案を積み、人間が UI 上で適用前後のゲート状態をプレビュー確認してから確定します。
- **2 段ハイブリッド導入**: 決定論的な明示参照リンク（`sdd-ui adopt`）に続き、未結合ノードのみ AI が文脈推論で親候補を提案できます。
- **多言語対応（英語 / 日本語 / 簡体字中国語）**: 初回表示はブラウザの言語設定から自動選択し、UI メニューから `EN / 日本語 / 中文` を即時切替できます（`?lang=en|ja|zh` 指定可）。CLI も日英中のアクション・出所表記を受理します。
- **複数リポジトリ切替**: `sdd-ui ui --add-repo <path>` で 1 つの UI から複数プロジェクトを切り替え閲覧できます。

## クイックスタート

Node.js 20 以上が必要です。

### まず 1 コマンドで試す（初期化不要・リポジトリ無汚染）

```bash
# 既存の AI-DLC / Kiro / GitHub Spec Kit リポジトリ直下で実行するだけ
# .sdd-ui/ を作らずに自動検出して単一 HTML ビューを出力・表示します
npx sdd-ui view --open
```

### 継続運用（承認 UI・失効ゲート付き）

```bash
# npx でそのまま実行（または npm i -g sdd-ui でグローバル導入）
npm i -g sdd-ui

# Kiro / GitHub Spec Kit リポジトリへの導入
sdd-ui init
sdd-ui baseline set
sdd-ui sdd sync .kiro/specs/my-feature   # または specs/001-my-feature
sdd-ui adopt
sdd-ui ui                                # 対話型の承認 UI を起動（http://127.0.0.1:8765/）
sdd-ui view -o spec-dag.html             # サーバー不要の単一 HTML 閲覧ファイルを出力
```

AI-DLC の場合：

```bash
sdd-ui init
sdd-ui baseline set
sdd-ui aidlc sync --record aidlc/spaces/default/intents/my-intent
sdd-ui adopt
sdd-ui ui
```

ゲート検査・整合度計測：

```bash
sdd-ui check --strict   # 未処理の失効・未承認提案があれば終了コード 2
sdd-ui eval             # DAG非循環・下流結合率・最大Blast Radius比を計測
```

## 主な CLI コマンド

| コマンド | 説明 |
|---|---|
| `sdd-ui init` | `.sdd-ui/` サイドカーおよび `.gitignore` / `.gitattributes` を初期化 |
| `sdd-ui sdd sync <dir>` | Kiro / cc-sdd・GitHub Spec Kit 仕様ディレクトリを非侵襲取り込み |
| `sdd-ui aidlc sync --record <dir>` | AI-DLC の intent ディレクトリを取り込み |
| `sdd-ui sync` | 登録済み Markdown の変更を再読込し、失効状態を再計算 |
| `sdd-ui adopt` | 明示参照から親リンク候補を決定論的に推論し提案を作成 |
| `sdd-ui propose <UID> --action <act> --text <reason>` | AI 提案を作成（`approve`, `revalidate`, `rebind`, `replace`, `discard` および日・中表記対応） |
| `sdd-ui ui [--port 8765] [--add-repo <path>] [--allow-host <host[:port]>]` | 対話型のローカル承認 Web UI を起動（待ち受けは `127.0.0.1` 専用。Tailscale Serve やリバースプロキシ経由で開くときは、その `Host` を `--allow-host` で許可） |
| `sdd-ui view [-o <path>] [--open]` | サーバー不要で開ける単一 HTML ビューを出力（`.sdd-ui/` 未初期化時は AI-DLC / Kiro / Spec Kit を自動検出してリポ無汚染で出力） |
| `sdd-ui check [--strict] [--json]` | 失効・未承認を検査（`--strict` は未解消があれば終了コード 2） |
| `sdd-ui eval [--json]` | 結合率・最大階層・単体成文率・最大 Blast Radius 比を出力 |
| `sdd-ui context` | AI プロンプト向けに有効仕様と参照禁止（失効・破棄）一覧を出力 |

## セキュリティ設計

- ローカル UI サーバーは `127.0.0.1` のみにバインドし、非ループバック指定を拒否します。
- 状態変更を伴う `POST /api/*` は同一オリジン検証および `application/json` 検証を強制します。
- ローカル一時ファイル（`.sdd-ui/.clone-id`, `.sdd-ui/.view/`, `.sdd-ui/proposals/`）は `.gitignore` で自動除外します。

## ライセンス

MIT（[LICENSE](LICENSE)）

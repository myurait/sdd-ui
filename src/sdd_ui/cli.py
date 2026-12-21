import argparse
import json
import os
import sys
from pathlib import Path

from sdd_ui import __version__, adopt, context, eval_metrics, i18n, records, ui_server, views
from sdd_ui.aidlc import import_record
from sdd_ui.sdd import import_sdd
from sdd_ui.errors import LedgerError
from sdd_ui.hooks import EVENTS, hook_main, install_hooks
from sdd_ui.init_store import init_store
from sdd_ui.marks import run_check
from sdd_ui.provenance import open_provenance
from sdd_ui.store import STORE_DIRNAME, find_store, target_store
from sdd_ui.sync import sync_documents
from sdd_ui.vocab import APPROVAL, OBSERVED, ORGANIZED, PRIMARY, SUPPLEMENT

STORE_HELP = "保存場所のパス（既定は上位ディレクトリから自動検出する .sdd-ui/）"
REPO_HELP = "リポジトリルート（既定は保存場所の親ディレクトリ）"


def _add_location(parser):
    parser.add_argument("--store", help=STORE_HELP)
    parser.add_argument("--repo", help=REPO_HELP)


def _add_list(parser, name, help_text):
    parser.add_argument(name, nargs="+", action="extend", default=[], metavar="UID", help=help_text)


def build_parser():
    parser = argparse.ArgumentParser(prog="sdd-ui", description="仕様・仮説・意思決定の因果グラフと失効を管理するツール")
    commands = parser.add_subparsers(dest="command", required=True, metavar="コマンド")

    commands.add_parser("version", help="バージョンを表示する")

    init = commands.add_parser("init", help="保存場所（.sdd-ui/）を初期化する")
    init.add_argument("--store", help="保存場所のパス（既定は ./.sdd-ui）")
    init.add_argument("--repo", help=REPO_HELP)
    init.add_argument("--hooks", action="store_true", help=".claude/settings.json に軽量同期フックを追加する")

    doc = commands.add_parser("doc", help="管理対象の定義文書を扱う")
    doc_commands = doc.add_subparsers(dest="doc_command", required=True, metavar="操作")
    doc_add = doc_commands.add_parser("add", help="定義文書を管理対象へ登録する")
    doc_add.add_argument("path", help="リポジトリルートからの相対パス")
    _add_location(doc_add)

    baseline = commands.add_parser("baseline", help="導入ベースラインを扱う")
    baseline_commands = baseline.add_subparsers(dest="baseline_command", required=True, metavar="操作")
    baseline_set = baseline_commands.add_parser("set", help="導入時点のコミットを保存する")
    baseline_set.add_argument("commit", nargs="?", help="コミットハッシュ（既定は HEAD）")
    _add_location(baseline_set)

    sync = commands.add_parser("sync", help="定義文書の宣言的仕様アイテムを一括同期する")
    sync.add_argument("paths", nargs="*", metavar="文書のパス", help="同期対象（省略時は全登録文書）")
    _add_location(sync)

    adopt_cmd = commands.add_parser(
        "adopt",
        help="途中導入の親未設定ノードに対して親候補を推論し、ユーザー承認用の提案として登録する",
    )
    adopt_cmd.add_argument("--scope", action="append", default=[], metavar="対象", help="対象とする文書パス・ディレクトリ・IDプレフィックス")
    adopt_cmd.add_argument("--dry-run", action="store_true", help="提案ファイルを書き出さずに推論結果のみ表示する")
    adopt_cmd.add_argument("--json", action="store_true", help="JSON形式で出力する")
    _add_location(adopt_cmd)

    ask = commands.add_parser("ask", help="AIの質問・提案ノードを登録する")
    ask.add_argument("--doc", help="関連する文書のパス")
    ask.add_argument("--uid", help="明示的なノードID")
    ask.add_argument("--text", required=True, help="質問・提案の本文")
    _add_list(ask, "--premise", "前提とする親ノードID")
    _add_location(ask)

    answer = commands.add_parser("answer", help="Record a user answer or approval node")
    answer.add_argument(
        "--origin",
        required=True,
        choices=sorted(k for k, v in i18n.ORIGIN_ALIASES.items() if v in (PRIMARY, APPROVAL)),
        help="Origin: primary|approval (or 一次回答|承認 / 原始回答|批准)",
    )
    answer.add_argument("--text", required=True, help="回答・承認の本文")
    answer.add_argument("--uid", help="明示的なノードID")
    _add_list(answer, "--to", "回答・承認対象のノードID")
    _add_list(answer, "--premise", "前提とする親ノードID")
    answer.add_argument("--doc", help="関連する文書のパス")
    answer.add_argument("--verbatim-ref", dest="verbatim_ref", default="", help="監査ログや決定記録への参照")
    answer.add_argument("--said-at", help="導入前の発言時刻（ISO 8601）")
    answer.add_argument("--replaces", metavar="UID", help="置き換えて破棄する旧回答ノードID")
    _add_location(answer)

    register = commands.add_parser("register", help="Directly register a spec, decision, or observation node")
    register.add_argument("--doc", help="Target document path")
    register.add_argument(
        "--origin",
        required=True,
        choices=sorted(k for k, v in i18n.ORIGIN_ALIASES.items() if v in (ORGANIZED, SUPPLEMENT, OBSERVED)),
        help="Origin: organized|supplement|observed (or 整理|補完|観測 / 整理|补充|观测)",
    )
    register.add_argument("--text", required=True, help="仕様の本文")
    register.add_argument("--uid", help="明示的なノードID（例: FR1, SPEC-01）")
    _add_list(register, "--parent", "親ノードID")
    _add_location(register)

    approve = commands.add_parser("approve", help="提案中（proposed）のノードをユーザー承認して有効（active）にする")
    approve.add_argument("uids", nargs="+", metavar="UID", help="承認するノードID")
    approve.add_argument("--reason", default="", help="承認理由・メモ")
    approve.add_argument("--ref", default="", help="参照先（監査ログやPRなど）")
    _add_location(approve)

    revalidate = commands.add_parser("revalidate", help="失効したノードを上位から順に再有効化する")
    revalidate.add_argument("uids", nargs="+", metavar="UID", help="再有効化するノードID")
    revalidate.add_argument("--reason", default="", help="再有効化の理由・確認メモ")
    revalidate.add_argument("--ref", default="", help="参照先")
    _add_location(revalidate)

    rebind = commands.add_parser("rebind", help="ノードの親を新しい有効ノードへ付け替えて再有効化する")
    rebind.add_argument("uid", metavar="UID", help="対象のノードID")
    _add_list(rebind, "--parent", "付け替え先の新しい親ノードID")
    rebind.add_argument("--reason", default="", help="付け替え理由")
    rebind.add_argument("--ref", default="", help="参照先")
    _add_location(rebind)

    replace_cmd = commands.add_parser("replace", help="旧ノードを破棄しつつ後継ノードを作成し、子要素を親破棄失効として付け替え対象にする")
    replace_cmd.add_argument("uid", metavar="UID", help="差し替え元の旧ノードID")
    replace_cmd.add_argument("--text", action="append", required=True, help="後継ノードの本文（複数指定で分割Split）")
    replace_cmd.add_argument("--new-uid", dest="new_uids", action="append", default=[], help="後継ノードの明示ID（--text と同順）")
    _add_list(replace_cmd, "--parent", "後継ノードの親ID（省略時は旧ノードの有効な親を継承）")
    replace_cmd.add_argument("--reason", default="", help="差し替え理由")
    replace_cmd.add_argument("--ref", default="", help="参照先")
    replace_cmd.add_argument("--no-markdown", action="store_true", help="Markdown正本への追記を行わない")
    _add_location(replace_cmd)

    discard = commands.add_parser("discard", help="ノードを破棄（discarded）にする（履歴は保持）")
    discard.add_argument("uids", nargs="+", metavar="UID", help="破棄するノードID")
    discard.add_argument("--reason", default="", help="破棄の理由")
    discard.add_argument("--ref", default="", help="参照先")
    _add_list(discard, "--replaced-by", "後継ノードID（複数指定可・1件破棄時のみ）")
    _add_list(discard, "--discarded-by", "破棄の根拠となったノードID（下流観測・Q&A等、複数指定可）")
    _add_location(discard)

    propose = commands.add_parser("propose", help="Create an AI proposal for review in the Approval UI")
    propose.add_argument("uid", metavar="UID", help="Target node UID")
    propose.add_argument(
        "--action",
        required=True,
        choices=sorted(i18n.ACTION_ALIASES),
        help="Action: approve|revalidate|rebind|replace|discard (also accepts JA/ZH labels)",
    )
    propose.add_argument("--text", required=True, help="提案理由の説明")
    propose.add_argument("--suggested-text", default="", help="差し替え時の後継仕様ドラフト本文")
    propose.add_argument("--suggested-uid", default="", help="差し替え時の推奨後継ID")
    _add_list(propose, "--suggest-parent", "親付け替え時の推奨親ノードID")
    _add_location(propose)

    check = commands.add_parser("check", help="失効ノードと整合性を検査する（ファイルは変更しない）")
    check.add_argument("--strict", action="store_true", help="未処理の失効または未承認提案があれば終了コード2でブロックする（ゲート用）")
    _add_list(check, "--scope", "ゲート判定を絞り込む文書パスまたはノードIDプレフィックス")
    check.add_argument("--json", action="store_true", help="JSON形式で出力する")
    _add_location(check)

    ctx = commands.add_parser("context", help="AI向けに有効仕様と参照禁止（失効・破棄）リストを出力する")
    ctx.add_argument("--doc", help="特定の文書に絞り込む")
    ctx.add_argument("--json", action="store_true", help="JSON形式で出力する")
    _add_location(ctx)

    tree = commands.add_parser("tree", help="選択ノードの上流・下流ツリーを表示する")
    tree.add_argument("uid", metavar="UID", help="起点ノードID")
    tree.add_argument("--up", action="store_true", help="上流（前提）方向へ辿る")
    tree.add_argument("--json", action="store_true", help="JSON形式で出力する")
    _add_location(tree)

    show = commands.add_parser("show", help="ノードの詳細（親差分・履歴）を表示する")
    show.add_argument("uid", metavar="UID", help="ノードID")
    show.add_argument("--json", action="store_true", help="JSON形式で出力する")
    _add_location(show)

    docs = commands.add_parser("docs", help="文書ごとの4状態集計を表示する")
    docs.add_argument("--json", action="store_true", help="JSON形式で出力する")
    _add_location(docs)

    ev = commands.add_parser("eval", help="取り込み・親推論結果の整合度評価指標（決定論メトリクス＋推論評価軸）を出力する")
    ev.add_argument("--json", action="store_true", help="JSON形式で出力する")
    _add_location(ev)

    sdd = commands.add_parser("sdd", help="Kiro / cc-sdd / GitHub Spec Kit の仕様ディレクトリと統合する")
    sdd_commands = sdd.add_subparsers(dest="sdd_command", required=True, metavar="操作")
    sdd_sync = sdd_commands.add_parser("sync", help="SDD仕様ディレクトリ（.kiro/specs/... や specs/...）を非侵襲で取り込む")
    sdd_sync.add_argument("spec_dir", metavar="DIR", help="SDD仕様ディレクトリのパス")
    _add_location(sdd_sync)

    aidlc = commands.add_parser("aidlc", help="AI-DLCの記録と統合する")
    aidlc_commands = aidlc.add_subparsers(dest="aidlc_command", required=True, metavar="操作")
    for sub_name, sub_help in (
        ("sync", "AI-DLC記録と宣言的仕様を一括同期する"),
        ("check", "AI-DLC記録の同期と失効検査を1コマンドで実行する（センサー用）"),
    ):
        sub = aidlc_commands.add_parser(sub_name, help=sub_help)
        sub.add_argument("--record", required=True, help="AI-DLC の intent 記録ディレクトリ")
        if sub_name == "check":
            sub.add_argument("--mode", choices=["write", "gate"], default="write", help="センサー実行モード")
            _add_list(sub, "--scope", "ゲート判定を絞り込む文書パスまたはノードIDプレフィックス")
            sub.add_argument("--json", action="store_true", help="JSON形式で出力する")
        _add_location(sub)

    ui = commands.add_parser("ui", help="Start the local interactive approval Web UI (127.0.0.1)")
    ui.add_argument("--add-repo", action="append", default=[], metavar="PATH", help="Additional repository paths to switch between in the UI (repeatable)")
    ui.add_argument("--port", type=int, default=8765, help="Port to listen on (default: 8765)")
    ui.add_argument("--no-open", action="store_true", help="Do not auto-open browser")
    _add_location(ui)

    view = commands.add_parser("view", help="Generate a standalone single-file HTML view (no server)")
    view.add_argument("-o", "--out", default=None, metavar="PATH", help="Output HTML path (default: .sdd-ui/.view/index.html)")
    view.add_argument("--open", action="store_true", help="Open the generated HTML file in the default browser")
    _add_location(view)

    hook = commands.add_parser("hook", help="AIツールフックから呼び出される")
    hook.add_argument("event", choices=sorted(EVENTS), metavar="イベント")
    return parser


def run(args):
    if args.command == "version":
        print(f"sdd-ui {__version__}")
        return 0
    if args.command == "init":
        _run_init(args)
        return 0
    if args.command == "hook":
        return hook_main(args.event)

    store = find_store(args.store, os.environ)
    repo = Path(args.repo) if args.repo else None
    if args.command == "ui":
        extra_projects = []
        for extra in args.add_repo or ():
            extra_repo = Path(extra).resolve()
            extra_store = extra_repo / STORE_DIRNAME
            if not extra_store.is_dir():
                raise LedgerError(f"追加リポジトリに {STORE_DIRNAME}/ が見つかりません: {extra_repo}")
            extra_projects.append((extra_store, extra_repo))
        ui_server.serve_ui(
            store,
            repo or store.parent,
            port=args.port,
            open_browser=not args.no_open,
            extra_projects=extra_projects,
        )
        return 0

    if args.command == "view":
        out_file = ui_server.export_static_html(
            store,
            repo or store.parent,
            out_path=args.out,
            open_browser=args.open,
        )
        print(f"HTML を出力しました: {out_file}")
        return 0

    with open_provenance(store, repo) as prov:
        return _run_with_provenance(args, prov) or 0


def _run_init(args):
    store = target_store(args.store, os.environ)
    repo = Path(args.repo) if args.repo else None
    created = init_store(store, repo)
    if created:
        print(f"保存場所を初期化しました: {store}")
        for name in created:
            print(f"  作成: {name}")
    else:
        print(f"保存場所はすでに初期化済みです: {store}")
    if args.hooks:
        added = install_hooks(repo or store.parent)
        print("軽量フックを追加しました。" if added else "軽量フックはすでに設定済みです。")


def _run_with_provenance(args, prov):
    if args.command == "doc":
        print(f"文書を登録しました: {records.doc_add(prov, args.path)}")
    elif args.command == "baseline":
        print(f"ベースラインコミットを保存しました: {records.baseline_set(prov, args.commit)}")
    elif args.command == "sync":
        lines = sync_documents(prov, args.paths)
        print("\n".join(lines) if lines else "変更はありませんでした。")
    elif args.command == "adopt":
        res = adopt.adopt_unparented(prov, scopes=args.scope, dry_run=args.dry_run)
        print(adopt.to_json(res) if args.json else adopt.format_adopt_text(res))
    elif args.command == "ask":
        print(records.ask(prov, args.text, args.premise, args.doc, uid=args.uid))
    elif args.command == "answer":
        if not args.text.strip():
            raise LedgerError("回答・承認の本文が空です")
        print(
            records.answer(
                prov,
                i18n.normalize_origin(args.origin) or args.origin,
                args.text,
                args.to,
                args.premise,
                args.doc,
                args.verbatim_ref,
                said_at=args.said_at,
                replaces=args.replaces,
                uid=args.uid,
            )
        )
    elif args.command == "register":
        print(records.register(prov, args.doc, i18n.normalize_origin(args.origin) or args.origin, args.text, args.parent, uid=args.uid))
    elif args.command == "approve":
        print("\n".join(records.approve(prov, args.uids, reason=args.reason, ref=args.ref or None)))
    elif args.command == "revalidate":
        print("\n".join(records.revalidate(prov, args.uids, reason=args.reason, ref=args.ref or None)))
    elif args.command == "rebind":
        print(records.rebind(prov, args.uid, args.parent, reason=args.reason, ref=args.ref or None))
    elif args.command == "replace":
        new_items = []
        for idx, text in enumerate(args.text):
            uid = args.new_uids[idx] if idx < len(args.new_uids) else None
            new_items.append({"uid": uid, "text": text, "parents": args.parent})
        res = records.replace(
            prov,
            args.uid,
            new_items,
            reason=args.reason,
            ref=args.ref or None,
            write_markdown=not args.no_markdown,
        )
        print(json.dumps(res, ensure_ascii=False))
    elif args.command == "discard":
        print(
            "\n".join(
                records.discard(
                    prov,
                    args.uids,
                    reason=args.reason,
                    ref=args.ref or None,
                    replaced_by=args.replaced_by,
                    discarded_by=args.discarded_by,
                )
            )
        )
    elif args.command == "propose":
        entry = prov.save_proposal(
            args.uid,
            i18n.normalize_action(args.action) or args.action,
            args.text,
            args.suggest_parent,
            suggested_text=args.suggested_text,
            suggested_uid=args.suggested_uid,
        )
        print(json.dumps({args.uid: entry}, ensure_ascii=False))
    elif args.command == "check":
        result = run_check(prov, scopes=args.scope)
        print(result.to_json() if args.json else result.format_text())
        if args.strict and result.gate_blocked:
            return 2
    elif args.command == "context":
        data = context.build_context(prov, doc=args.doc)
        print(context.to_json(data) if args.json else context.format_context_markdown(data))
    elif args.command == "tree":
        data = views.tree(prov, args.uid, up=args.up)
        print(views.to_json(data) if args.json else views.format_tree(data))
    elif args.command == "show":
        data = views.show(prov, args.uid)
        print(views.to_json(data) if args.json else views.format_show(data))
    elif args.command == "docs":
        data = views.documents(prov)
        print(views.to_json(data) if args.json else views.format_documents(data))
    elif args.command == "eval":
        report = eval_metrics.evaluate_workspace(prov)
        if args.json:
            print(json.dumps(report, ensure_ascii=False, indent=2))
        else:
            print(
                f"整合度スコア（決定論）: {report['deterministic_score']}/100\n"
                f"  ノード数: {report['total_nodes']}（内訳: {report['by_kind']}） / 提案数: {report['proposals_count']}\n"
                f"  DAG非循環: {report['dag_acyclic']} / 最大階層: {report['max_depth']}（分布: {report['depth_distribution']}）\n"
                f"  下流結合率: {report['downstream_linked_count']}/{report['downstream_spec_count']} ({report['downstream_linkage_rate']*100:.1f}%)\n"
                f"  単体成文率: {report['self_contained_rate']*100:.1f}% / 最大Q&Aファンアウト: {report['max_qa_fanout']}\n"
                f"  元文書diff行数: {report['origin_diff_lines']} / 最大Blast Radius比: {report['max_blast_ratio']*100:.1f}%"
            )
    elif args.command == "sdd":
        if args.sdd_command == "sync":
            all_lines = import_sdd(prov, args.spec_dir)
            print("\n".join(all_lines) if all_lines else "変更はありませんでした。")
    elif args.command == "aidlc":
        import_lines = import_record(prov, args.record)
        sync_lines = sync_documents(prov)
        if args.aidlc_command == "sync":
            all_lines = import_lines + sync_lines
            print("\n".join(all_lines) if all_lines else "変更はありませんでした。")
        else:
            result = run_check(prov, scopes=args.scope)
            gate_reports = [line for line in import_lines if line.startswith("報告:")]
            payload = {
                "mode": args.mode,
                "gate_blocked": result.gate_blocked,
                "synced": [line for line in import_lines + sync_lines if not line.startswith("報告:")],
                "import_reports": gate_reports,
                "marks": result.marks,
                "reports": result.reports,
            }
            if args.json:
                print(json.dumps(payload, ensure_ascii=False, indent=2))
            else:
                print(result.format_text())
            if args.mode == "gate" and result.gate_blocked:
                return 2
    return 0


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        return run(args)
    except LedgerError as error:
        print(f"エラー: {error}", file=sys.stderr)
        return 1

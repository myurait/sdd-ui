"""実リポジトリ投入時のグラフ整合度を定量評価・推論評価するためのメトリクス計算モジュール。

決定論的メトリクス（カバレッジ・DAG健全性・下流結合率・異常ハブ検知・Blast Radius・非侵襲性）を算出し、
非決定論的なエージェント推論評価（5軸ルーブリック）の入力となる評価レポートを生成する。
"""

import subprocess
from collections import Counter
from pathlib import Path

from sdd_ui.adopt import _stage_rank
from sdd_ui.vocab import KIND_ANSWER, KIND_SPEC, STATUS_DISCARDED


def evaluate_workspace(prov):
    """ワークスペースの取り込み・親推論結果に対する整合度指標を算出する。"""
    nodes = prov.nodes()
    props = prov.load_proposals()
    active_nodes = {uid: n for uid, n in nodes.items() if n.status != STATUS_DISCARDED}

    # 有効な親リンク（確定済み親 + 未設定時の提案親）
    eff_parents = {}
    eff_children = {uid: [] for uid in active_nodes}
    for uid, node in active_nodes.items():
        ps = [link.id for link in node.parents if link.id in active_nodes]
        if not ps and uid in props:
            ps = [pid for pid in (props[uid].get("suggested_parents") or []) if pid in active_nodes]
        eff_parents[uid] = list(dict.fromkeys(ps))
        for pid in eff_parents[uid]:
            eff_children[pid].append(uid)

    # 1. DAG 非循環チェック（確定＋提案エッジ合算）
    has_cycle = False
    state = {}  # 0=visiting, 1=visited

    def _dfs_cycle(u):
        nonlocal has_cycle
        state[u] = 0
        for p in eff_parents.get(u, ()):
            st = state.get(p)
            if st == 0:
                has_cycle = True
                return
            if st is None:
                _dfs_cycle(p)
        state[u] = 1

    for uid in active_nodes:
        if uid not in state:
            _dfs_cycle(uid)

    # 2. 階層深さ分布
    depths = {}

    def _depth(u, seen=frozenset()):
        if u in depths:
            return depths[u]
        if u in seen:
            return 1
        ps = eff_parents.get(u, ())
        d = 1 if not ps else 1 + max(_depth(p, seen | {u}) for p in ps)
        depths[u] = d
        return d

    for uid in active_nodes:
        _depth(uid)
    depth_dist = dict(sorted(Counter(depths.values()).items()))
    max_depth = max(depths.values()) if depths else 0

    # 3. ステージ別・下流結合率（最上流ランクより下流の仕様ノードのうち親または親提案がある割合）
    ranks = {uid: _stage_rank(n.path) for uid, n in active_nodes.items()}
    min_rank = min(ranks.values()) if ranks else 0
    downstream_specs = [
        uid for uid, n in active_nodes.items() if n.kind == KIND_SPEC and ranks[uid] > min_rank
    ]
    linked_downstream = [uid for uid in downstream_specs if eff_parents.get(uid)]
    downstream_linkage_rate = (
        round(len(linked_downstream) / len(downstream_specs), 4) if downstream_specs else 1.0
    )

    # 4. 単体成文性（本文が極端に短い10文字未満の断片・空本文を検知）
    short_fragments = []
    for uid, n in active_nodes.items():
        body = prov.body_of(n).strip()
        if len(body) < 12:
            short_fragments.append(uid)
    self_contained_rate = (
        round((len(active_nodes) - len(short_fragments)) / len(active_nodes), 4)
        if active_nodes
        else 1.0
    )

    # 5. 異常ハブ（単一 Q&A に 5 件以上の仕様が誤結合していないか等）の最大 fan-out 計測
    qa_fanout = {
        uid: len(eff_children.get(uid, ()))
        for uid, n in active_nodes.items()
        if n.kind == KIND_ANSWER
    }
    max_qa_fanout = max(qa_fanout.values()) if qa_fanout else 0
    top_hubs = sorted(
        [(uid, len(cs)) for uid, cs in eff_children.items() if cs],
        key=lambda x: (-x[1], x[0]),
    )[:5]

    # 6. 代表的な起点ノード 1 件改定時の失効 Blast Radius シミュレーション
    roots = [uid for uid, ps in eff_parents.items() if not ps and active_nodes[uid].kind == KIND_SPEC]

    def _descendants(start):
        visited = set()
        stack = list(eff_children.get(start, ()))
        while stack:
            cur = stack.pop()
            if cur not in visited:
                visited.add(cur)
                stack.extend(eff_children.get(cur, ()))
        return visited

    blast_samples = []
    for r in sorted(roots):
        desc = _descendants(r)
        if desc:
            blast_samples.append(
                {
                    "root": r,
                    "affected_count": len(desc),
                    "affected_ratio": round(len(desc) / max(1, len(active_nodes)), 4),
                }
            )
    blast_samples.sort(key=lambda x: (-x["affected_count"], x["root"]))
    max_blast_ratio = blast_samples[0]["affected_ratio"] if blast_samples else 0.0

    # 7. 元文書ディレクトリの完全非侵襲性（git diff = 0）
    origin_diff_lines = _origin_git_diff_lines(prov)

    # 8. 総合決定論スコア（100点満点）
    score = 0
    if not has_cycle:
        score += 20
    if origin_diff_lines == 0:
        score += 20
    score += round(25 * downstream_linkage_rate)
    score += round(20 * self_contained_rate)
    score += 15 if max_depth >= 2 else 0

    return {
        "total_nodes": len(active_nodes),
        "by_kind": dict(Counter(n.kind for n in active_nodes.values())),
        "proposals_count": len(props),
        "dag_acyclic": not has_cycle,
        "max_depth": max_depth,
        "depth_distribution": depth_dist,
        "root_spec_count": len(roots),
        "downstream_spec_count": len(downstream_specs),
        "downstream_linked_count": len(linked_downstream),
        "downstream_linkage_rate": downstream_linkage_rate,
        "self_contained_rate": self_contained_rate,
        "short_fragments": short_fragments,
        "max_qa_fanout": max_qa_fanout,
        "top_hubs": top_hubs,
        "blast_radius_top": blast_samples[:5],
        "max_blast_ratio": max_blast_ratio,
        "origin_diff_lines": origin_diff_lines,
        "deterministic_score": score,
        "rubric_axes": [
            "1. 起点仕様の妥当性（一次要件・User Story が正しく起点列に立っているか）",
            "2. 親子因果の精度 Precision（親の変更で子が失効すべき真の前提関係か）",
            "3. 欠落エッジの検出 Recall（未解決下流ノードに繋ぐべき上流が漏れていないか）",
            "4. 単体成文・UI 可読性（タイトル＋本文のみで人間が承認判断できるか）",
            "5. 失効 Blast Radius の業務的妥当性（1件改定で過剰爆発・無反応にならないか）",
        ],
    }


def _origin_git_diff_lines(prov):
    docs = [entry.get("path") for entry in prov.config().get("documents", []) if entry.get("path")]
    if not docs or not (Path(prov.repo) / ".git").exists():
        return 0
    try:
        out = subprocess.check_output(
            ["git", "diff", "--", *docs],
            cwd=prov.repo,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        return len(out.splitlines())
    except Exception:
        return 0

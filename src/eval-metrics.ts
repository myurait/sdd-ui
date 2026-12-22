import { existsSync } from "node:fs";
import path from "node:path";

import { stageRank } from "./adopt.js";
import { git } from "./history.js";
import type { Node, Provenance } from "./provenance.js";
import { compareStrings, sortedStrings, splitLines, uniqueStrings } from "./text-utils.js";
import { KIND_ANSWER, KIND_SPEC, STATUS_DISCARDED } from "./vocab.js";

export interface EvalReport {
  total_nodes: number;
  by_kind: Record<string, number>;
  proposals_count: number;
  dag_acyclic: boolean;
  max_depth: number;
  depth_distribution: Record<string, number>;
  root_spec_count: number;
  downstream_spec_count: number;
  downstream_linked_count: number;
  downstream_linkage_rate: number;
  self_contained_rate: number;
  short_fragments: string[];
  max_qa_fanout: number;
  top_hubs: Array<[string, number]>;
  blast_radius_top: Array<{ root: string; affected_count: number; affected_ratio: number }>;
  max_blast_ratio: number;
  origin_diff_lines: number;
  deterministic_score: number;
  rubric_axes: string[];
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function originGitDiffLines(prov: Provenance): number {
  const docs = prov.config().documents.map((e) => e.path).filter(Boolean);
  if (docs.length === 0 || !existsSync(path.join(prov.repo, ".git"))) {
    return 0;
  }
  const out = git(prov.repo, "diff", "--", ...docs);
  return out ? splitLines(out).length : 0;
}

export function evaluateWorkspace(prov: Provenance): EvalReport {
  const nodes = prov.nodes();
  const props = prov.loadProposals();
  const activeNodes = new Map<string, Node>();
  for (const [uid, n] of nodes.entries()) {
    if (n.status !== STATUS_DISCARDED) {
      activeNodes.set(uid, n);
    }
  }

  const effParents = new Map<string, string[]>();
  const effChildren = new Map<string, string[]>();
  for (const uid of activeNodes.keys()) {
    effChildren.set(uid, []);
  }
  for (const [uid, node] of activeNodes.entries()) {
    let ps = node.parents.map((l) => l.id).filter((pid) => activeNodes.has(pid));
    if (ps.length === 0 && props[uid]) {
      ps = (props[uid].suggested_parents ?? []).filter((pid) => activeNodes.has(pid));
    }
    const deduped = uniqueStrings(ps);
    effParents.set(uid, deduped);
    for (const pid of deduped) {
      effChildren.get(pid)!.push(uid);
    }
  }

  // 1. Cycle check
  let hasCycle = false;
  const visitState = new Map<string, 0 | 1>();
  const dfsCycle = (u: string): void => {
    visitState.set(u, 0);
    for (const p of effParents.get(u) ?? []) {
      const st = visitState.get(p);
      if (st === 0) {
        hasCycle = true;
        return;
      }
      if (st === undefined) {
        dfsCycle(p);
      }
    }
    visitState.set(u, 1);
  };
  for (const uid of activeNodes.keys()) {
    if (!visitState.has(uid)) dfsCycle(uid);
  }

  // 2. Depth distribution
  const depths = new Map<string, number>();
  const depthOf = (u: string, seen: Set<string>): number => {
    if (depths.has(u)) return depths.get(u)!;
    if (seen.has(u)) return 1;
    const ps = effParents.get(u) ?? [];
    let d = 1;
    if (ps.length > 0) {
      const nextSeen = new Set(seen);
      nextSeen.add(u);
      d = 1 + Math.max(...ps.map((p) => depthOf(p, nextSeen)));
    }
    depths.set(u, d);
    return d;
  };
  for (const uid of activeNodes.keys()) {
    depthOf(uid, new Set());
  }

  const depthCounts = new Map<number, number>();
  let maxDepth = 0;
  for (const d of depths.values()) {
    if (d > maxDepth) maxDepth = d;
    depthCounts.set(d, (depthCounts.get(d) ?? 0) + 1);
  }
  const depthDistribution: Record<string, number> = {};
  for (const d of Array.from(depthCounts.keys()).sort((a, b) => a - b)) {
    depthDistribution[String(d)] = depthCounts.get(d)!;
  }

  // 3. Downstream linkage rate
  const ranks = new Map<string, number>();
  let minRank = Infinity;
  for (const [uid, n] of activeNodes.entries()) {
    const r = stageRank(n.path);
    ranks.set(uid, r);
    if (r < minRank) minRank = r;
  }
  if (!Number.isFinite(minRank)) minRank = 0;
  const downstreamSpecs: string[] = [];
  for (const [uid, n] of activeNodes.entries()) {
    if (n.kind === KIND_SPEC && (ranks.get(uid) ?? 0) > minRank) {
      downstreamSpecs.push(uid);
    }
  }
  const linkedDownstream = downstreamSpecs.filter((uid) => (effParents.get(uid)?.length ?? 0) > 0);
  const downstreamLinkageRate =
    downstreamSpecs.length > 0 ? round4(linkedDownstream.length / downstreamSpecs.length) : 1.0;

  // 4. Self-contained rate
  const shortFragments: string[] = [];
  for (const [uid, n] of activeNodes.entries()) {
    if (prov.bodyOf(n).trim().length < 12) {
      shortFragments.push(uid);
    }
  }
  const selfContainedRate =
    activeNodes.size > 0
      ? round4((activeNodes.size - shortFragments.length) / activeNodes.size)
      : 1.0;

  // 5. Fan-out & top hubs
  let maxQaFanout = 0;
  for (const [uid, n] of activeNodes.entries()) {
    if (n.kind === KIND_ANSWER) {
      const fanout = effChildren.get(uid)?.length ?? 0;
      if (fanout > maxQaFanout) maxQaFanout = fanout;
    }
  }
  const topHubs: Array<[string, number]> = Array.from(effChildren.entries())
    .filter(([, cs]) => cs.length > 0)
    .map(([uid, cs]): [string, number] => [uid, cs.length])
    .sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]))
    .slice(0, 5);

  // 6. Blast radius simulation
  const roots = sortedStrings(
    Array.from(activeNodes.entries())
      .filter(([uid, n]) => n.kind === KIND_SPEC && (effParents.get(uid)?.length ?? 0) === 0)
      .map(([uid]) => uid),
  );
  const descendantsOf = (start: string): Set<string> => {
    const visited = new Set<string>();
    const stack = [...(effChildren.get(start) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (!visited.has(cur)) {
        visited.add(cur);
        for (const c of effChildren.get(cur) ?? []) {
          stack.push(c);
        }
      }
    }
    return visited;
  };
  const blastSamples = roots
    .map((r) => {
      const desc = descendantsOf(r);
      return {
        root: r,
        affected_count: desc.size,
        affected_ratio: round4(desc.size / Math.max(1, activeNodes.size)),
      };
    })
    .filter((s) => s.affected_count > 0)
    .sort((a, b) => b.affected_count - a.affected_count || compareStrings(a.root, b.root));
  const maxBlastRatio = blastSamples.length > 0 ? blastSamples[0].affected_ratio : 0.0;

  // 7. Non-invasiveness (git diff = 0)
  const originDiffLines = originGitDiffLines(prov);

  // 8. Composite deterministic score (0..100)
  let score = 0;
  if (!hasCycle) score += 20;
  if (originDiffLines === 0) score += 20;
  score += Math.round(25 * downstreamLinkageRate);
  score += Math.round(20 * selfContainedRate);
  score += maxDepth >= 2 ? 15 : 0;

  const byKind: Record<string, number> = {};
  for (const n of activeNodes.values()) {
    byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
  }

  return {
    total_nodes: activeNodes.size,
    by_kind: byKind,
    proposals_count: Object.keys(props).length,
    dag_acyclic: !hasCycle,
    max_depth: maxDepth,
    depth_distribution: depthDistribution,
    root_spec_count: roots.length,
    downstream_spec_count: downstreamSpecs.length,
    downstream_linked_count: linkedDownstream.length,
    downstream_linkage_rate: downstreamLinkageRate,
    self_contained_rate: selfContainedRate,
    short_fragments: shortFragments,
    max_qa_fanout: maxQaFanout,
    top_hubs: topHubs,
    blast_radius_top: blastSamples.slice(0, 5),
    max_blast_ratio: maxBlastRatio,
    origin_diff_lines: originDiffLines,
    deterministic_score: score,
    rubric_axes: [
      "1. 起点仕様の妥当性（一次要件・User Story が正しく起点列に立っているか）",
      "2. 親子因果の精度 Precision（親の変更で子が失効すべき真の前提関係か）",
      "3. 欠落エッジの検出 Recall（未解決下流ノードに繋ぐべき上流が漏れていないか）",
      "4. 単体成文・UI 可読性（タイトル＋本文のみで人間が承認判断できるか）",
      "5. 失効 Blast Radius の業務的妥当性（1件改定で過剰爆発・無反応にならないか）",
    ],
  };
}

export function formatEvalText(report: EvalReport): string {
  return [
    `整合度スコア（決定論）: ${report.deterministic_score}/100`,
    `  ノード数: ${report.total_nodes}（内訳: ${JSON.stringify(report.by_kind)}） / 提案数: ${report.proposals_count}`,
    `  DAG非循環: ${report.dag_acyclic} / 最大階層: ${report.max_depth}（分布: ${JSON.stringify(report.depth_distribution)}）`,
    `  下流結合率: ${report.downstream_linked_count}/${report.downstream_spec_count} (${(report.downstream_linkage_rate * 100).toFixed(1)}%)`,
    `  単体成文率: ${(report.self_contained_rate * 100).toFixed(1)}% / 最大Q&Aファンアウト: ${report.max_qa_fanout}`,
    `  元文書diff行数: ${report.origin_diff_lines} / 最大Blast Radius比: ${(report.max_blast_ratio * 100).toFixed(1)}%`,
  ].join("\n");
}

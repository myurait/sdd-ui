#!/usr/bin/env node
/**
 * Build a self-contained static GitHub Pages demo bundle for sdd-ui.
 *
 * Usage:
 *   node scripts/build-pages-demo.mjs \
 *     --out demo \
 *     --project "sdd-ui-aidlc=AI-DLC (Dogfooding) — SDD-UI:." \
 *     --project "aidlc-walkthrough=AI-DLC (Invalidation & Approval Demo):examples/aidlc-walkthrough" \
 *     --existing "aws-aidlc-sample=AI-DLC (AWS Official MIT-0) — sample-auto-map-tagger" \
 *     --existing "aws-kiro-sample=Kiro (AWS Official MIT-0) — eks-multi-cluster-gitops" \
 *     --project "speckit-sample=GitHub Spec Kit (Task DAG Demo):examples/speckit-sample"
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  buildUiState,
  openProvenance,
  resolveCanvasHtmlPath,
  STORE_DIRNAME,
} from "../dist/index.js";

function exportProject(repoPath, projectId, label) {
  const store = path.join(repoPath, STORE_DIRNAME);
  if (!existsSync(store) || !statSync(store).isDirectory()) {
    throw new Error(`No ${STORE_DIRNAME}/ store found in ${repoPath}`);
  }
  const prov = openProvenance(store, repoPath);
  const state = buildUiState(prov);
  state.project_id = projectId;
  state.name = label;
  return state;
}

function parseArgs(argv) {
  let outDir = "demo";
  const entries = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      outDir = argv[++i];
    } else if (arg === "--project") {
      const raw = argv[++i];
      const eq = raw.indexOf("=");
      const pid = raw.slice(0, eq).trim();
      const rest = raw.slice(eq + 1);
      const colon = rest.lastIndexOf(":");
      const label = rest.slice(0, colon).trim();
      const repoPath = rest.slice(colon + 1).trim();
      entries.push({ kind: "project", pid, label, repoPath });
    } else if (arg === "--existing") {
      const raw = argv[++i];
      const eq = raw.indexOf("=");
      const pid = raw.slice(0, eq).trim();
      const label = raw.slice(eq + 1).trim();
      entries.push({ kind: "existing", pid, label });
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (entries.length === 0) {
    throw new Error("At least one --project or --existing entry is required.");
  }
  return { outDir, entries };
}

function main() {
  const { outDir, entries } = parseArgs(process.argv.slice(2));
  const out = path.resolve(outDir);
  const dataDir = path.join(out, "demo-data");
  mkdirSync(dataDir, { recursive: true });

  const projectsMeta = [];
  for (const entry of entries) {
    if (entry.kind === "project") {
      const state = exportProject(path.resolve(entry.repoPath), entry.pid, entry.label);
      writeFileSync(path.join(dataDir, `${entry.pid}.json`), JSON.stringify(state), "utf8");
      projectsMeta.push({ id: entry.pid, name: entry.label });
    } else {
      const jsonPath = path.join(dataDir, `${entry.pid}.json`);
      if (!existsSync(jsonPath) || !statSync(jsonPath).isFile()) {
        throw new Error(`Expected existing demo bundle not found: ${jsonPath}`);
      }
      projectsMeta.push({ id: entry.pid, name: entry.label });
    }
  }

  const manifest = {
    default: projectsMeta[0]?.id ?? "",
    projects: projectsMeta,
  };
  writeFileSync(
    path.join(dataDir, "projects.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  const canvasHtml = readFileSync(resolveCanvasHtmlPath(), "utf8");
  const idx = canvasHtml.indexOf("<script>");
  if (idx < 0) {
    throw new Error("Could not locate <script> tag in canvas.html");
  }
  const demoBoot = "<script>window.SDD_UI_DEMO = true;</script>\n<script>";
  const indexHtml = `${canvasHtml.slice(0, idx)}${demoBoot}${canvasHtml.slice(idx + "<script>".length)}`;
  writeFileSync(path.join(out, "index.html"), indexHtml, "utf8");
  writeFileSync(path.join(out, ".nojekyll"), "", "utf8");

  console.log(`Built static demo in ${outDir}/ with ${projectsMeta.length} project(s).`);
}

main();

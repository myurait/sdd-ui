#!/usr/bin/env node
import { chmodSync, copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcCanvas = path.join(root, "src", "ui_assets", "canvas.html");
const distAssets = path.join(root, "dist", "ui_assets");
mkdirSync(distAssets, { recursive: true });
copyFileSync(srcCanvas, path.join(distAssets, "canvas.html"));

const cliPath = path.join(root, "dist", "cli.js");
try {
  chmodSync(cliPath, 0o755);
} catch {
  // Ignore on filesystems that do not support chmod
}

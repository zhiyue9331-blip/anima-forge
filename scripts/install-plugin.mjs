#!/usr/bin/env node
/**
 * 将编译完成的 plugin-bundle 同步安装至 ~/.gemini/config/plugins/anima-forge
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const repoRoot = path.resolve(__dirname, "..");
const bundleSrc = path.join(repoRoot, "plugin-bundle");
const targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "anima-forge");

const requiredFiles = [
  path.join(bundleSrc, "plugin.json"),
  path.join(bundleSrc, "mcp_config.json"),
  path.join(bundleSrc, "bin", "anima-forge-server.mjs"),
  path.join(bundleSrc, "ui", "index.html"),
  path.join(bundleSrc, "workers", "colab_bridge.py"),
  path.join(bundleSrc, "workers", "remote_daemon.py")
];

for (const reqFile of requiredFiles) {
  if (!fs.existsSync(reqFile)) {
    console.error(`❌ 缺少构建产物: ${reqFile}\n请先运行 npm run build 完成前后端编译。`);
    process.exit(1);
  }
}

fs.mkdirSync(targetDir, { recursive: true });
fs.cpSync(bundleSrc, targetDir, { recursive: true, force: true });

console.log(`✅ Anima Forge 插件已成功安装至: ${targetDir}`);

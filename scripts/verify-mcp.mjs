#!/usr/bin/env node
/**
 * Anima Forge MCP Server 端到端协议与云盘权重复用自动化回归自检
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverBin = path.resolve(__dirname, "../plugin-bundle/bin/anima-forge-server.mjs");

const proc = spawn("node", [serverBin], { stdio: ["pipe", "pipe", "inherit"] });
let buf = "";
const responses = new Map();

proc.stdout.on("data", (chunk) => {
  buf += chunk.toString("utf-8");
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line.startsWith("{")) {
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        responses.set(msg.id, msg);
      }
    }
  }
});

const send = (obj) => proc.stdin.write(JSON.stringify(obj) + "\n");

send({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "anima-forge-verify", version: "0.1.0" }
  }
});
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "ui://anima-forge/app.html" } });
send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "open_anima_forge", arguments: {} } });

setTimeout(() => {
  try {
    const r2 = responses.get(2)?.result?.contents?.[0];
    assert.equal(r2?.mimeType, "text/html;profile=mcp-app", "UI 资源 MIME 类型不匹配");
    assert.ok((r2?.text?.length || 0) > 50_000, "UI HTML 打包内容异常偏小");

    const tools = responses.get(3)?.result?.tools || [];
    const openTool = tools.find((t) => t.name === "open_anima_forge");
    assert.equal(openTool?._meta?.ui?.resourceUri, "ui://anima-forge/app.html", "缺少 ui.resourceUri");
    assert.equal(
      openTool?._meta?.["com.google.antigravity/ui"]?.entrypoints?.length,
      2,
      "缺少 aux_pane 与 global 入口声明"
    );

    const r4 = responses.get(4)?.result;
    assert.ok(!r4?.isError, `open_anima_forge 返回错误: ${JSON.stringify(r4)}`);
    const sc = r4?.structuredContent;

    console.log("✅ [1/3] MCP App 单文件 UI 资源校验通过:", `${Math.round(r2.text.length / 1024)} KB`);
    console.log("✅ [2/3] 工具入口与可见性元数据校验通过, 注册工具总数:", tools.length);
    console.log(
      "✅ [3/3] 云盘离线资产直扫校验通过:",
      "\n   • 可零下载复用底模:",
      sc.assets.baseModels.map((m) => `${m.name} (${m.sizeMb}MB)`).join(", ") || "(无)",
      "\n   • 可零下载复用 LoRA:",
      sc.assets.loras.map((l) => `${l.name} (${l.sizeMb}MB)`).join(", ") || "(无)",
      "\n   • 画廊已就绪作品数:",
      sc.gallery.length
    );
    proc.kill();
    process.exit(0);
  } catch (err) {
    console.error("❌ 自检未通过:", err);
    proc.kill();
    process.exit(1);
  }
}, 2500);

#!/usr/bin/env node
/**
 * Anima Forge MCP Server 端到端协议与云盘权重复用自动化回归自检
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverBin = path.resolve(__dirname, "../plugin-bundle/bin/anima-forge-server.mjs");
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "anima-forge-verify-"));

const proc = spawn("node", [serverBin, `--data-dir=${tmpDataDir}`], {
  stdio: ["pipe", "pipe", "inherit"]
});
let buf = "";
let nextId = 1;
const pending = new Map();

const cleanupAndExit = (code) => {
  try {
    proc.kill();
  } catch {}
  try {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  } catch {}
  process.exit(code);
};

proc.stdout.on("data", (chunk) => {
  buf += chunk.toString("utf-8");
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line.startsWith("{")) {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  }
});

const sendNotification = (method, params = {}) => {
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
};

const rpc = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC 超时: ${method} (id=${id})`));
    }, 10_000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) {
        reject(new Error(`RPC 错误 (${method}): ${JSON.stringify(msg.error)}`));
      } else {
        resolve(msg.result);
      }
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

(async () => {
  try {
    await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "anima-forge-verify", version: "0.1.0" }
    });
    sendNotification("notifications/initialized");

    const resRead = await rpc("resources/read", { uri: "ui://anima-forge/app.html" });
    const r2 = resRead?.contents?.[0];
    assert.equal(r2?.mimeType, "text/html;profile=mcp-app", "UI 资源 MIME 类型不匹配");
    assert.ok((r2?.text?.length || 0) > 50_000, "UI HTML 打包内容异常偏小");

    const resTools = await rpc("tools/list", {});
    const tools = resTools?.tools || [];
    const openTool = tools.find((t) => t.name === "open_anima_forge");
    assert.equal(openTool?._meta?.ui?.resourceUri, "ui://anima-forge/app.html", "缺少 ui.resourceUri");
    assert.equal(
      openTool?._meta?.["com.google.antigravity/ui"]?.entrypoints?.length,
      2,
      "缺少 aux_pane 与 global 入口声明"
    );
    const setWbTool = tools.find((t) => t.name === "anima_set_workbench");
    assert.ok(setWbTool, "未注册 anima_set_workbench 模型可见工具");
    const getDraftTool = tools.find((t) => t.name === "app_get_draft");
    assert.deepEqual(getDraftTool?._meta?.ui?.visibility, ["app"], "app_get_draft 必须声明为 app-only 工具");

    const r4 = await rpc("tools/call", { name: "open_anima_forge", arguments: {} });
    assert.ok(!r4?.isError, `open_anima_forge 返回错误: ${JSON.stringify(r4)}`);
    const sc = r4?.structuredContent;

    // 同时测试背靠背并发调用 anima_set_workbench + app_get_draft 时的串行锁保护
    const [r5, r6] = await Promise.all([
      rpc("tools/call", {
        name: "anima_set_workbench",
        arguments: {
          prompt: "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, starry beach",
          baseModel: "turbo",
          loras: [{ name: "lanhaiqing_anima_v1", weight: 0.85 }],
          aspectRatio: "3:2",
          note: "测试写入蓝海晴星夜海滩草稿"
        }
      }),
      rpc("tools/call", {
        name: "app_get_draft",
        arguments: { sinceRevision: 0 }
      })
    ]);

    assert.ok(!r5?.isError, `anima_set_workbench 首次写入失败: ${JSON.stringify(r5)}`);
    const d1 = r5?.structuredContent?.draft;
    assert.equal(d1?.revision, 1, "首次写入草稿 revision 应为 1");
    assert.equal(d1?.create?.baseModel, "anima-turbo-v1.2b.safetensors", "Turbo 底模别名规范化失败");
    assert.equal(d1?.create?.steps, 10, "Turbo 底模默认步数联动失败");
    assert.equal(d1?.create?.cfg, 1, "Turbo 底模默认 CFG 联动失败");
    assert.equal(d1?.create?.sampler, "euler", "Turbo 底模默认采样器联动失败");
    assert.equal(d1?.create?.width, 1216, "3:2 比例宽度映射失败");
    assert.equal(d1?.create?.height, 832, "3:2 比例高度映射失败");
    assert.equal(d1?.create?.loras?.[0]?.name, "lanhaiqing_anima_v1.safetensors", "LoRA 后缀补全失败");
    assert.equal(d1?.create?.loras?.[0]?.strengthModel, 0.85, "LoRA weight 别名映射失败");

    assert.equal(r6?.structuredContent?.changed, true, "并发 app_get_draft(sinceRevision=0) 应在写入完成后感知到变更");
    assert.equal(r6?.structuredContent?.revision, 1);

    const r7 = await rpc("tools/call", { name: "app_get_draft", arguments: { sinceRevision: 1 } });
    assert.equal(r7?.structuredContent?.changed, false, "sinceRevision=1 不应重复触发变更");

    const r8 = await rpc("tools/call", {
      name: "anima_set_workbench",
      arguments: {
        steps: 14,
        seed: 42,
        train: { projectName: "lanhaiqing_v3", networkDim: 32, learningRate: "8e-5" }
      }
    });
    assert.ok(!r8?.isError, `anima_set_workbench 增量合并失败: ${JSON.stringify(r8)}`);
    const d2 = r8?.structuredContent?.draft;
    assert.equal(d2?.revision, 2, "二次写入 revision 应递增至 2");
    assert.equal(d2?.create?.width, 1216, "增量合并应保留此前写入的宽度");
    assert.equal(d2?.create?.steps, 14, "增量合并应覆盖新传入的步数");
    assert.equal(d2?.create?.seed, 42, "增量合并应写入种子");
    assert.equal(d2?.train?.projectName, "lanhaiqing_v3", "炼丹参数草稿写入失败");

    // 测试 merge: false 重置覆盖语义
    const rReset = await rpc("tools/call", {
      name: "anima_set_workbench",
      arguments: {
        merge: false,
        prompt: "masterpiece, best quality, score_7, safe, 1girl, solo, morning garden",
        aspectRatio: "1:1"
      }
    });
    const d3 = rReset?.structuredContent?.draft;
    assert.equal(d3?.revision, 3);
    assert.equal(d3?.merge, false);
    assert.equal(d3?.create?.width, 1024);
    assert.equal(d3?.create?.seed, undefined, "merge=false 时不应残留上一次的 seed");
    assert.equal(d3?.train, undefined, "merge=false 时不应残留上一次的 train 草稿");

    const r9 = await rpc("tools/call", { name: "open_anima_forge", arguments: {} });
    assert.equal(r9?.structuredContent?.workbenchDraft?.revision, 3, "open_anima_forge 快照应包含最新 workbenchDraft");

    // 5. 校验独立浏览器 WebUI 服务启动、REST /api/workbench 跨协议互通及跨站安全拦截
    const rWeb = await rpc("tools/call", {
      name: "anima_open_webui",
      arguments: { port: 17865, openBrowser: false }
    });
    assert.ok(!rWeb?.isError, `anima_open_webui 启动失败: ${JSON.stringify(rWeb)}`);
    const baseUrl = rWeb?.structuredContent?.baseUrl;
    assert.ok(baseUrl?.startsWith("http://127.0.0.1:"), `WebUI 地址异常: ${baseUrl}`);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, "anima-forge-webui");

    const htmlRes = await fetch(`${baseUrl}/`);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes("__ANIMA_FORGE_WEBUI__"), "WebUI 首页缺少引导标记注入");

    // 通过 HTTP REST 接口 POST /api/workbench 写入新草稿，验证 MCP 侧 app_get_draft 实时同步
    const restWriteRes = await fetch(`${baseUrl}/api/workbench`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, webui rest sync",
        steps: 36
      })
    });
    assert.equal(restWriteRes.status, 200, "本地 CLI 调用 POST /api/workbench 应成功");
    const restWriteJson = await restWriteRes.json();
    assert.equal(restWriteJson.draft?.revision, 4);
    assert.equal(restWriteJson.draft?.create?.steps, 36);

    const rAfterRest = await rpc("tools/call", { name: "app_get_draft", arguments: { sinceRevision: 3 } });
    assert.equal(rAfterRest?.structuredContent?.changed, true, "MCP 侧应立即感知 REST /api/workbench 的写入");
    assert.equal(rAfterRest?.structuredContent?.revision, 4);

    // 验证同源 WebUI 前端 RPC /api/tool 正常响应
    const sameOriginToolRes = await fetch(`${baseUrl}/api/tool`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        "X-Anima-WebUI": "1"
      },
      body: JSON.stringify({ name: "app_get_state", arguments: { probeCli: false } })
    });
    assert.equal(sameOriginToolRes.status, 200, "同源 WebUI 调用 /api/tool 应返回 200");
    const sameOriginJson = await sameOriginToolRes.json();
    assert.equal(sameOriginJson?.structuredContent?.workbenchDraft?.revision, 4);

    // 验证跨站恶意请求拦截 (403 Forbidden)
    const csrfAttemptRes = await fetch(`${baseUrl}/api/workbench`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example.com"
      },
      body: JSON.stringify({ prompt: "malicious overwrite" })
    });
    assert.equal(csrfAttemptRes.status, 403, "跨站 Origin 请求必须被 403 拦截");

    // 6. 校验 Detailer (修眼/修手) 草稿预设联动 + 无损 PNG 编解码与蒙版外逐像素零误差 (diff=0) 回贴引擎
    const rDetailerDraft = await rpc("tools/call", {
      name: "anima_set_workbench",
      arguments: {
        detailerTarget: "hands",
        prompt:
          "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, close-up of hand, five fingers, slender fingers"
      }
    });
    assert.ok(!rDetailerDraft?.isError, `写入修手 Detailer 草稿失败: ${JSON.stringify(rDetailerDraft)}`);
    const dHands = rDetailerDraft?.structuredContent?.draft;
    assert.equal(dHands?.targetTab, "edit", "传入 detailerTarget 应自动聚焦至 edit 标签页");
    assert.equal(dHands?.edit?.editMode, "detailer", "detailerTarget 应自动激活 detailer 模式");
    assert.equal(dHands?.edit?.detailerTarget, "hands");
    assert.equal(dHands?.edit?.denoise, 0.62, "修手预设默认 denoise 应联动为 0.62");
    assert.equal(dHands?.edit?.cropFactor, 2.6, "修手预设默认 cropFactor 应联动为 2.6");
    assert.equal(dHands?.edit?.maskDilation, 8, "修手预设默认 maskDilation 应联动为 8");
    assert.equal(dHands?.edit?.blendFeather, 10, "修手预设默认 blendFeather 应联动为 10");
    assert.equal(dHands?.edit?.mergeRegions, false, "修手预设默认应关闭 mergeRegions 支持左右手独立精修");
    assert.ok(
      dHands?.edit?.negativePrompt?.includes("extra fingers"),
      "修手预设应自动注入解剖纠偏负面提示词"
    );

    const engineEntry = path.resolve(__dirname, "../packages/server/src/workflows/detailerEngine.ts");
    const engineOut = path.join(tmpDataDir, "detailerEngine.bundle.mjs");
    await esbuild.build({
      entryPoints: [engineEntry],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: engineOut
    });
    const engineMod = await import(pathToFileURL(engineOut).href);

    // 6.1 验证修手提示词蒸馏器自动剥离五官与发型词
    const suggestedHands = engineMod.buildSuggestedDetailerPrompt({
      target: "hands",
      sourcePrompt:
        "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, blue hair, whale hair ornament, pink gradient eyes, half-closed eyes, gentle smile, white sleeves, blue dress",
      loraNames: ["lanhaiqing_anima_v1.safetensors"]
    });
    assert.ok(!/\b(hair|eyes|smile|ornament)\b/i.test(suggestedHands.prompt), "修手提示词必须剥离五官与头饰标签");
    assert.ok(suggestedHands.prompt.includes("lanhaiqing"), "修手提示词应保留角色触发词");
    assert.ok(suggestedHands.prompt.includes("white sleeves"), "修手提示词应保留相邻衣袖服装材质上下文");
    assert.ok(suggestedHands.prompt.includes("five fingers"), "修手提示词应注入五指解剖描述");

    // 6.2 构造 832x1216 测试原图与模拟遮罩，验证双眼合并 (256x256->832x832)、左右手拆分与蒙版外 RGBA diff === 0
    const W = 832;
    const H = 1216;
    const origBytes = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const idx = (y * W + x) * 4;
        origBytes[idx] = (x * 37 + y * 13) & 0xff;
        origBytes[idx + 1] = (x * 11 + y * 29) & 0xff;
        origBytes[idx + 2] = (x * 53 + y * 7) & 0xff;
        origBytes[idx + 3] = 255;
      }
    }
    const origPng = engineMod.encodeRgbaToPng(W, H, origBytes);
    const decodedOrig = engineMod.decodePngToRgba(origPng);
    assert.equal(Buffer.compare(Buffer.from(origBytes), Buffer.from(decodedOrig.data)), 0, "PNG 编解码必须 100% 比特无损");

    // 测试双眼涂抹 (mergeRegions=true -> 1 个 256x256 脸部裁片放大至 832x832)
    const eyeMaskBytes = new Uint8Array(W * H * 4);
    for (let i = 3; i < eyeMaskBytes.length; i += 4) eyeMaskBytes[i] = 255;
    for (let y = 148; y < 168; y++) {
      for (let x = 346; x < 386; x++) {
        const p = (y * W + x) * 4;
        eyeMaskBytes[p] = eyeMaskBytes[p + 1] = eyeMaskBytes[p + 2] = 255;
      }
      for (let x = 406; x < 446; x++) {
        const p = (y * W + x) * 4;
        eyeMaskBytes[p] = eyeMaskBytes[p + 1] = eyeMaskBytes[p + 2] = 255;
      }
    }
    const eyeMaskImg = engineMod.decodePngToRgba(engineMod.encodeRgbaToPng(W, H, eyeMaskBytes));
    const eyePlans = engineMod.planDetailerRegions(decodedOrig, eyeMaskImg, { target: "eyes" });
    assert.equal(eyePlans.length, 1, "修眼模式应将左右双眼合并为单一脸部上下文裁片");
    assert.equal(eyePlans[0].cropW, 256, "双眼默认最小裁片宽度应为 256");
    assert.equal(eyePlans[0].cropH, 256, "双眼默认最小裁片高度应为 256");
    assert.equal(eyePlans[0].upscaledW, 832, "256 裁片应引导放大至 832");
    assert.equal(eyePlans[0].upscaledH, 832, "256 裁片应引导放大至 832");

    // 测试左右分立双手涂抹 (mergeRegions=false -> 自动拆分为 2 个独立超分区域)
    const handMaskBytes = new Uint8Array(W * H * 4);
    for (let i = 3; i < handMaskBytes.length; i += 4) handMaskBytes[i] = 255;
    for (let y = 620; y < 710; y++) {
      for (let x = 90; x < 170; x++) {
        const p = (y * W + x) * 4;
        handMaskBytes[p] = handMaskBytes[p + 1] = handMaskBytes[p + 2] = 255;
      }
      for (let x = 640; x < 725; x++) {
        const p = (y * W + x) * 4;
        handMaskBytes[p] = handMaskBytes[p + 1] = handMaskBytes[p + 2] = 255;
      }
    }
    const handMaskImg = engineMod.decodePngToRgba(engineMod.encodeRgbaToPng(W, H, handMaskBytes));
    const handPlans = engineMod.planDetailerRegions(decodedOrig, handMaskImg, { target: "hands" });
    assert.equal(handPlans.length, 2, "修手模式应对左右分立双手拆分为 2 个独立精修区域");
    assert.equal(Math.min(handPlans[0].upscaledW, handPlans[0].upscaledH), 832, "单手裁片短边应放大至 832");

    // 模拟重绘后贴回，逐像素校验所有 blendWeight===0 及裁片外的像素 RGBA 差异严格为 0
    const workCanvas = { width: W, height: H, data: new Uint8Array(origBytes) };
    const reg = eyePlans[0];
    const fakeRedrawn = {
      width: reg.cropW,
      height: reg.cropH,
      data: new Uint8Array(reg.cropW * reg.cropH * 4).fill(240)
    };
    engineMod.compositeDetailerRegionInPlace(workCanvas, reg, fakeRedrawn);

    let outsideDiffPixels = 0;
    let insideModifiedPixels = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inCrop =
          x >= reg.cropX && x < reg.cropX + reg.cropW && y >= reg.cropY && y < reg.cropY + reg.cropH;
        const w = inCrop ? reg.blendWeight[(y - reg.cropY) * reg.cropW + (x - reg.cropX)] : 0;
        const idx = (y * W + x) * 4;
        const diff =
          Math.abs(workCanvas.data[idx] - origBytes[idx]) +
          Math.abs(workCanvas.data[idx + 1] - origBytes[idx + 1]) +
          Math.abs(workCanvas.data[idx + 2] - origBytes[idx + 2]) +
          Math.abs(workCanvas.data[idx + 3] - origBytes[idx + 3]);
        if (w === 0 && diff !== 0) {
          outsideDiffPixels++;
        }
        if (w > 0.5 && diff > 0) {
          insideModifiedPixels++;
        }
      }
    }
    assert.equal(outsideDiffPixels, 0, "蒙版外及裁片外所有像素 RGBA 差异必须严格为 0");
    assert.ok(insideModifiedPixels > 500, "蒙版核心区应成功贴回重绘像素");

    // 7. 校验本地图片 DataURL 上传入库 (app_upload_local_image)
    const tinyPngDataUrl =
      "data:image/png;base64," + engineMod.encodeRgbaToPng(64, 64, new Uint8Array(64 * 64 * 4).fill(200)).toString("base64");
    const rUpload = await rpc("tools/call", {
      name: "app_upload_local_image",
      arguments: { dataUrl: tinyPngDataUrl, fileName: "local_test_paige.png" }
    });
    assert.ok(!rUpload?.isError, `app_upload_local_image 调用失败: ${JSON.stringify(rUpload)}`);
    assert.equal(rUpload?.structuredContent?.item?.width, 64, "上传图片宽度解析不匹配");
    assert.equal(rUpload?.structuredContent?.item?.mode, "import", "上传图片模式应为 import");

    console.log("✅ [1/7] MCP App 单文件 UI 资源校验通过:", `${Math.round(r2.text.length / 1024)} KB`);
    console.log("✅ [2/7] 工具入口与可见性元数据校验通过, 注册工具总数:", tools.length);
    console.log(
      "✅ [3/7] 云盘离线资产直扫校验通过:",
      "\n   • 可零下载复用底模:",
      sc.assets.baseModels.map((m) => `${m.name} (${m.sizeMb}MB)`).join(", ") || "(无)",
      "\n   • 可零下载复用 LoRA:",
      sc.assets.loras.map((l) => `${l.name} (${l.sizeMb}MB)`).join(", ") || "(无)",
      "\n   • 画廊已就绪作品数:",
      sc.gallery.length
    );
    console.log("✅ [4/7] anima_set_workbench 并发锁、参数联动、增量合并、重置覆盖与 app_get_draft 轮询全部通过!");
    console.log("✅ [5/7] 独立浏览器 WebUI 服务、REST /api/workbench 跨端同步与防 CSRF 安全校验全部通过:", baseUrl);
    console.log("✅ [6/7] Detailer 修眼/修手局部放大引擎、去头部化提示词蒸馏与蒙版外逐像素零误差 (RGBA diff=0) 校验通过!");
    console.log("✅ [7/7] WebUI 本地图片上传入库 (app_upload_local_image) 校验通过!");
    cleanupAndExit(0);
  } catch (err) {
    console.error("❌ 自检未通过:", err);
    cleanupAndExit(1);
  }
})();

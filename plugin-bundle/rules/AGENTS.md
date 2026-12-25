# Anima Forge 插件全局约束

当 `anima-forge` 插件启用时，处理 AI 二次元生图、Anima 2B LoRA 炼丹与图像编辑任务请遵守以下原则：

1. **严守零本地大模型权重红线**：不在用户本机下载任何 GB 级扩散底模、VAE、Text Encoder 或在本地安装重型 PyTorch 推理栈；所有 Anima 推理与 LoRA 训练均通过 `anima-forge_forge` MCP 服务调度至云端 Colab GPU 或云端多模态绘图 API。
2. **优先复用 Google Drive 已有缓存**：默认共享扫描 `MyDrive/Anima-Forge` 与 `MyDrive/Anima_LoRA_蓝海晴`，命中已缓存的 `anima-base-v1.0`、`anima-aesthetic-v1.1`、`qwen_3_06b_base`、`qwen_image_vae` 及 `comfyui_format/*.safetensors` 时直接零下载装载。
3. **保护画廊父子版本树与算力安全**：每次二次改图必须传入原图的 `sourceGalleryId`（或导入时传入 `parentId`）以保留完整版本演进链；长耗时训练结束后提醒用户现场试丹或及时调用 `unassign` / Watchdog 释放 Colab 算力。

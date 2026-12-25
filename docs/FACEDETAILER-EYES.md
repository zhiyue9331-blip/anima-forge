# 用 FaceDetailer 局部重绘眼睛

本次在 Colab L4 上用第二轮蓝海晴原图做局部重绘。先在本机裁出脸部，交给 ComfyUI 放大重绘，再用原始眼部蒙版贴回。四张成图都做过逐像素比较，蒙版外的 RGBA 差异均为 0。

**工作台内置入口与独立 API 参考**　工作台「改图」页与 `anima_edit_image(editMode="detailer")` 现已将本流程通用化内置，提供 **修眼 (`eyes`) / 修手 (`hands`) / 通用细节 (`custom`)** 三档预设（采用本机精确欧氏距离场裁片羽化 + 原生 ComfyUI `832` 超分重绘 + 蒙版外零误差贴回，无需额外安装 `ComfyUI-Impact-Pack`）。若需在外部独立 ComfyUI 实例上复现原始 `FaceDetailer` 节点图，[ComfyUI API 请求体](facedetailer-eye.api.json) 保存了第一张的完整节点和参数，可提交到 `POST /prompt`。

## 节点怎样连接

```text
本机原图 → 256×256 RGBA 脸部裁片 → LoadImage (1)
                                    ├─ IMAGE ──────────────────┐
                                    └─ MASK → EyeRegion (8) ───┤
UNETLoader (2) ─┐                                              │
CLIPLoader (3) ─┴→ LoraLoader (5) ┬─ MODEL / CLIP ─────────────┤
                                  └─ CLIPTextEncode (6,7) ─────┤
VAELoader (4) ─────────────────────────────────────────────────┤
                                                               ↓
                                            FaceDetailer (9) → PreviewImage (10)
                                                               ↓
                                            本机取回裁片 → 蒙版合成 → 新 PNG
```

手工标定眼睛能避开刘海和发饰，也能只选侧脸可见的一只眼。两眼合并成一个区域交给 FaceDetailer，让模型同时看到两眼的相对位置。无需额外的 YOLO 或 SAM 权重。

## 1. 准备运行环境

使用已有 Anima 权重和 ComfyUI 环境。在独立 ComfyUI 的 `custom_nodes` 下安装 [ComfyUI Impact Pack](https://github.com/ltdrdata/ComfyUI-Impact-Pack) 及其 requirements.txt 依赖。把下列代码保存为同目录的 `eyes.py`，重启该服务。实测端口为 8190，仅监听回环地址。确认 `GET /object_info/FaceDetailer` 和 `GET /object_info/EyeRegion` 均返回节点定义。

```python
class Eyes:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"mask": ("MASK",)}}

    RETURN_TYPES = ("BBOX_DETECTOR",)
    FUNCTION = "make"
    CATEGORY = "detail"

    def make(self, mask):
        self.mask = mask
        return (self,)

    def setAux(self, x):
        pass

    def detect(self, image, threshold, dilation, crop_factor, drop_size, detailer_hook=None):
        from impact import core
        return core.mask_to_segs(self.mask, True, crop_factor, False,
                                 drop_size=1, label="eyes", detailer_hook=detailer_hook)

NODE_CLASS_MAPPINGS = {"EyeRegion": Eyes}
```

| 加载节点 | 文件 |
|---|---|
| UNETLoader | `anima-aesthetic-v1.1.safetensors` |
| CLIPLoader | `qwen_3_06b_base.safetensors`，类型 `stable_diffusion` |
| VAELoader | `qwen_image_vae.safetensors` |
| LoraLoader | `lanhaiqing_anima_v1.safetensors`，模型和 CLIP 权重均为 0.98 |

## 2. 裁片与蒙版

以下数据只适用于本次四张第二轮原图。换图时重新标定。坐标从左上角开始，向右为 x 正方向，向下为 y 正方向。以原图坐标 (X,Y) 为左上角裁出 **256×256** 像素，不缩放。每只眼用裁片内的 `(中心 x, 中心 y, 横半轴, 纵半轴, 旋转弧度)` 表示。

| 原图 | 尺寸 | (X,Y) | 眼部椭圆 |
|---|---|---|---|
| Safe | 832×1216 | (263,28) | (103,128,20,10,-0.05) 和 (162,127,20,10,0.02) |
| Sensitive | 832×1216 | (352,70) | (120,131,24,11,0.35) |
| NSFW | 896×1152 | (285,117) | (46,128,29,12,0.32) 和 (131,147,22,11,-0.15) |
| Explicit | 1216×832 | (146,80) | (78,141,28,12,-0.53) 和 (165,108,25,12,-0.40) |

对每个像素计算它到各椭圆中心的归一化距离，取最小值。保留原始 RGB，只改裁片的 Alpha。ComfyUI 的 LoadImage 会将透明处读成重绘区。避免导出时把透明像素的 RGB 清零。

```js
// eyes 是上表一行中的椭圆数组，x、y 为裁片像素坐标
const d = Math.min(...eyes.map(([cx, cy, a, b, r]) => {
  const dx = x - cx, dy = y - cy
  return Math.hypot((dx*Math.cos(r) + dy*Math.sin(r))/a,
                    (dy*Math.cos(r) - dx*Math.sin(r))/b)
}))
const alpha = d < 1.03 ? 0 : 255
const weight = Math.min(1, Math.max(0, (1.03 - d) * 4))
```

## 3. 提交和调参

用 `POST /upload/image` 上传裁片 PNG，将响应的文件名写到节点 1 的 `inputs.image`。节点 6 正向提示词的末尾按表替换，节点 9 修改下列参数。四个等级来自原图，局部重绘一律使用 safe 脸部提示词。

| 原图 | 提示词末尾 | seed | denoise | bbox_crop_factor |
|---|---|---:|---:|---:|
| Safe | front view | 735512 | 0.46 | 2.15 |
| Sensitive | profile, one visible eye | 735649 | 0.36 | 4.00 |
| NSFW | head tilt | 735786 | 0.34 | 2.15 |
| Explicit | tilted head | 735923 | 0.36 | 2.15 |

固定参数为 22 步、CFG 4.3、`er_sde`、`simple`、单轮。按裁片尺寸引导放大（`guide_size_for=false`），引导尺寸 832，上限 1024。打开 `noise_mask` 和 `force_inpaint`，羽化为 3，噪声蒙版羽化为 8。

正向沿用 `lanhaiqing, 1girl, solo, looking at viewer`，局部额外加入 `half-closed eyes, detailed irises, pink gradient eyes, cyan highlights, delicate eyelashes`。这些眼部描述是这次重绘的美术选择，原始训练标签里没有独立瞳色触发词。

## 4. 下载、贴回和检查

1. 提交 JSON 后轮询 `GET /history/{prompt_id}`。读取节点 10 的 `images[0]`，用其 filename、subfolder、type 请求 `GET /view`。取 FaceDetailer 的第一路完整图像输出，尺寸应为 256×256。
2. 复制原图，对裁片像素 (x,y) 对应的原图位置 (X+x,Y+y)，逐 RGB 通道计算 `round(原值 + (重绘值 - 原值) * weight)`。保留原图 Alpha。**只贴回眼部**，整张脸直接覆盖会引入 VAE 解码色差。
3. 在原文件名后追加 `_FaceDetailer.png`，保留原图。解码两张 PNG 后比较所有权重为 0 的像素及裁片外像素，差异计数应为 0。放大检查瞳孔方向、眼睑和发丝交界。

本轮第一张 0.46 让玫红色更明显，眼睑也变化较大。想保留眼神时，建议从 0.34–0.38 开始。这个范围来自本轮观察，四张构图不同，尚未做同图多强度对照。

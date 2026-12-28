# PanoRepair · ComfyUI 全景局部修复节点

给 2:1 等距柱状（equirectangular）360° 全景图做**局部修复**：接缝错位、接缝缺内容、天顶 / 天底拉伸。

核心思路是**只让编辑模型重画有问题的那一小块，再把结果按精确权重贴回原图**——其余区域保持原始像素不动，避免整图重绘导致的细节丢失和画面跑偏。

## 安装

1. 把本仓库放到 ComfyUI 的 `custom_nodes/ComfyUI-PanoRepair` 目录（可直接 `git clone`，或解压 release zip）。
2. 重启 ComfyUI。

无额外第三方依赖（只使用 ComfyUI 自带的 `torch`、`numpy`、`Pillow`、`aiohttp`）。节点分类位于 `Fox/Panorama/...`。

## 包含节点

插件提供三组「准备（Prepare）→ 编辑 → 贴回（Apply）」修复节点，外加一个自研 360° 查看器节点：

| 场景 | Prepare 节点（注册 ID） | Apply 节点（注册 ID） | 分类 |
|---|---|---|---|
| 接缝轻微错位（同一场景） | `FoxPanoramaSeamRepairPrepare` | `FoxPanoramaSeamRepairApply` | `Fox/Panorama/Seam` |
| 接缝缺内容 / 两端不同场景 | `FoxPanoramaSeamFillPrepare` | `FoxPanoramaSeamFillApply` | `Fox/Panorama/Seam` |
| 天顶 / 天底拉伸 | `FoxPanoramaPoleRepairPrepare` | `FoxPanoramaPoleRepairApply` | `Fox/Panorama/Pole` |
| 360° 球面查看与修前修后对比 | `FoxPanoramaViewer` | — | `Fox/Panorama/Viewer` |

> 另保留了 6 个带 `(Legacy)` 后缀的旧版中文输入节点注册 ID，仅用于兼容已有工作流；新搭建工作流请使用上表中的 `FoxPanorama...` 节点。

## 通用接线方式（Prepare → 编辑模型 → Apply）

三组修复节点的接线逻辑一致：

1. **Prepare**：接收原始全景 `panorama_image`，裁出/投影出待修区域，并把工作图写入 ComfyUI 的 `input/` 目录（文件名由 `filename` 或 `filename_prefix` 指定），同时通过图像输出直接传给下游。
2. **编辑模型**：用你喜欢的图像编辑 / 外扩（outpaint）模型处理这张工作图。提示词按所用模型的外扩格式编写（例如支持 `<Picture 1>` 引用的模型按模型要求书写）。
3. **Apply**：接收**原始全景 `panorama_image`**、**编辑结果 `edited_image`**，以及 Prepare 的几何输出（或相同的覆盖/羽化参数），把修好的部分贴回原图，输出 `repaired_panorama_image`。

---

## 1. 接缝小修（Seam Repair）：同场景轻微错位

把接缝左右两端（全景最左列与最右列）拼到一个工作方块里：方块**左半来自全景右端，右半来自全景左端**，接缝正好落在方块竖直中线。编辑完成后只把中线附近的一条竖带贴回原图两端。

### 参数说明

**Prepare（`FoxPanoramaSeamRepairPrepare`）**
- `crop_width_pct`：工作方块宽度占全景宽度的百分比（默认 30）。越大模型看到的两侧上下文越多。
- `crop_height_pct`：工作方块高度占全景高度的百分比（默认 55）。
- `work_megapixels`：交给编辑模型的工作分辨率，**1 单位 = 1,048,576 像素（1024²）**。工作块宽高自动对齐 32 的倍数。
- `carve_width_pct`：中央涂灰竖条的宽度，占**工作方块宽度**的百分比。`0` = 不挖灰（适合白墙、纯天空等简单表面）；接缝切过物体时建议挖灰（如 `9.4`），让模型按外扩方式补齐两侧内容。
- `vertical_offset_pct`：方块中心垂直偏移，占全景高度的百分比（`0` = 居中，**负值向上移**，如 `-10` 上移 10%）。接缝上方的天花板/吊顶交界有问题时可上移方块。
- `filename`：写入 `input/` 的文件名（默认 `pano_seam_sq.png`）。

输出：`seam_crop_image`（若挖灰则为涂灰后的方块）、`crop_y_px`、`crop_width_px`、`crop_height_px`。

**Apply（`FoxPanoramaSeamRepairApply`）**
- `crop_y_px`、`crop_width_px`、`crop_height_px`：**直接连接 Prepare 的同名输出**，不要手填。
- `apply_width_pct`：实际贴回带总宽度，占原始方块宽度的百分比，平均分在全景左右两端（默认 11）。
- `horizontal_feather_px`：贴回带左右外边界的横向羽化宽度（原始全景像素，默认 16）。
- `vertical_feather_px`：贴回带上下边界的纵向羽化像素（默认 0；拉高修复整条接缝时可保持 0，常规小修可用 32 让上下边界更柔和）。
- `seam_smoothing_px`：贴回后跨接缝额外做平滑的列数（默认 8，用来消除编辑模型在中线留下的 1~2px 亮线；设 0 关闭）。

### 关键规则：贴回带必须盖住挖灰区加两侧羽化

`apply_width_pct` 决定「哪些像素真正被换掉」。如果挖了灰（`carve_width_pct > 0`），但贴回带太窄，贴回带外缘就会落在坏像素/灰带边缘上，羽化过渡会把**原图里的缺陷混回来**（注意：漏回来的通常不是灰本身，而是没被盖住的原始坏边）。

估算公式（以原始全景宽 `W`、高 `H` 计）：
- 灰带宽（原图像素）≈ `W × crop_width_pct% × carve_width_pct%`
- 贴回带宽（原图像素）= `crop_width_px × apply_width_pct%`
- 需满足：**贴回带宽 ≥ 灰带宽 + 2 × 横向羽化像素**

贴回带小于「灰洞 + 两侧羽化」时，区域预览面板会显示红字警告。

### 参考提示词（纯表面不挖灰 / 挖灰外扩）

不挖灰、纯表面接缝：
```text
This is a square crop of a 360-degree panorama cut exactly at the wrap point: the left half continues into the right half at the vertical center line. Heal the join so the scene is continuous across the center line: no seam, no duplicated objects, matching light, color and perspective. Keep the two outer halves unchanged.
```

挖灰后按外扩补齐（水平线不倾斜）：
```text
Outpaint the solid gray vertical strip in the center of the image with a seamless continuation of the scene, keeping the existing picture unchanged. Continue everything the strip crosses - objects, patterns, lines and colours - so it looks like one continuous photo. All horizontal edges must stay exactly at their original height and slope: do not tilt, do not bend, do not shift anything up or down. Do not leave any gray and do not add new objects.
```

### 常用参数组合参考
- **常规局部保真**：`crop_width_pct=16`、`crop_height_pct=41`、`work_megapixels=2.0`、`carve_width_pct=25`、`apply_width_pct=35`、`horizontal_feather_px=16`、`vertical_feather_px=32`。改动范围小、保留原图细节多，适合接缝局部缺陷。
- **整条接缝上下全部断开（拉高拉通）**：`crop_width_pct=16`、`crop_height_pct=100`、`carve_width_pct=25`、`apply_width_pct=55`、`vertical_feather_px=0`、`horizontal_feather_px=16`。纵向铺满整圈接缝但贴回宽度控制在裁窗的 55% 左右，避免整张图大范围重绘变软。区域预览里有一键预设 `⭐ 整条拉满(高100%贴55%)`。

---

## 2. 接缝补洞（Seam Fill）：两端缺内容 / 不同场景

当全景在接缝处缺了一块角度，或者左右两端本来就不是同一个场景（直接小修会合并不了物体）时，把全景**旋转 180°**，在正中央挖掉指定角度的灰色缺口交给模型外扩。

### 参数说明

**Prepare（`FoxPanoramaSeamFillPrepare`）**
- `gap_width_deg`：中央挖掉的缺口总角度（度，相对整圈 360°，默认 30，范围 5~90）。**这是改动量的硬下限**——缺多少度就至少挖多少度。
- `work_megapixels`：重绘分辨率，**1 单位 = 1,000,000 像素**（注意与 Seam Repair 的 1,048,576 不同）。保持 2:1 画幅并对齐 32 的倍数（默认 4.0）。
- `filename`：写入 `input/` 的文件名（默认 `pano_wedge.png`）。

输出 `prepared_panorama_image`：**这张图仍是旋转了 180° 的方向**，编辑时保持这个方向即可，不要预先转回去。

**Apply（`FoxPanoramaSeamFillApply`）**
- `gap_width_deg`：必须与 Prepare 一致。
- `apply_mode`：
  - `Repair Area Only`（默认）：只把中央缺口区域贴回原图，**保持原始全景分辨率**，缺口外像素不动（启用接缝平滑时除外）。
  - `Full Image`：把整张编辑结果旋回原方向直接输出，分辨率等于重绘工作图分辨率（全图都会被模型重绘）。
- `horizontal_feather_px`：缺口两侧羽化像素（默认 64，仅 `Repair Area Only` 使用）。
- `seam_smoothing_px`：贴回后跨接缝平滑列数（默认 8，仅 `Repair Area Only` 使用）。

### 参考提示词
```text
Outpaint the solid gray areas in the center of the image with a seamless continuation of the scene, keeping the existing picture unchanged. Scene: <场景描述>
```

> 提示：避免在提示词里使用「胶水 / 撕裂 / 粘贴」这类比喻词（如 glue、tear），部分编辑模型会把胶水痕迹真的画进画面。

---

## 3. 极点修复（Pole Repair）：天顶与天底

把天顶（`Zenith (Up)`）或天底（`Nadir (Down)`）投影成一张**方形透视窗**（普通平面视角，不再有天球极点拉伸），交给编辑模型修复后反投影回原全景。

### 参数说明

**Prepare（`FoxPanoramaPoleRepairPrepare`）**
- `pole`：`Zenith (Up)` 或 `Nadir (Down)`。
- `coverage_radius_deg`：距极点多少度以内**完全使用编辑结果**（默认 20°）。
- `feather_width_deg`：覆盖半径外侧多宽的角度平滑过渡回原图（默认 20°）。
- `view_size_px`：方形透视窗边长像素（默认 1024，最大不超过原图高度，向下对齐 32 的倍数）。想要更清晰的补丁可调大到 1536 或 2048。
- `filename_prefix`：写入 `input/` 的文件名前缀，会自动追加 `_up.png` 或 `_down.png`（默认 `pano_pole_up.png` / `pano_pole_down.png`）。
- `carve_radius_deg`（可选，放在最后）：中央涂灰圆盘的角半径，**单位是度，不是百分比**。`0` = 不挖灰（整张透视窗原图直送编辑模型）。

透视窗视场角 FOV 自动计算：`FOV = clamp(2 × (coverage_radius_deg + feather_width_deg + 15°), 60°, 140°)`（默认 20+20 → 110°）。

**Apply（`FoxPanoramaPoleRepairApply`）**
- `pole`、`coverage_radius_deg`、`feather_width_deg`：**必须与 Prepare 保持相同数值**，Apply 用同一 FOV 公式把编辑后的透视窗反投影回全景。

### 使用要点与室内配方

- **适用边界**：适合天空、纯色天花板、地面等材质。极点位置若有人脸/人物，重绘后容易出现重影，不建议使用。
- **室内吊顶/地板避免画出「天窗 / 圆吸顶灯」**：经验上挖灰色圆盘（`carve_radius_deg > 0`）容易诱导模型把圆盘补成天窗或圆形灯具。室内极点推荐 **`carve_radius_deg = 0` 不挖圆盘**，直接写周围材质延续的提示词，并缩小覆盖区：
  - 参数参考：`coverage_radius_deg = 10`、`feather_width_deg = 25`、`view_size_px = 1536`、`carve_radius_deg = 0`（FOV 自动为 100°，距极点 35° 以外 100% 原图不动）。
  - 天顶提示词参考（按实际吊顶颜色替换）：
    ```text
    Smooth, continuous flat indoor ceiling plaster with warm neutral colour and soft even lighting. Clean, uninterrupted matte ceiling surface. No skylight, no lamp, no round opening.
    ```
  - 天底提示词参考：
    ```text
    Smooth, continuous indoor floor surface matching the surrounding floor colour, texture and material. Clean, uninterrupted flat floor surface.
    ```
- **接缝穿过极点区域时**：先做接缝修复，再做极点修复，可以避免接缝补丁破坏极点过渡带。

---

## 区域可视化预览（在 360° 场景里调参、避开人脸）

三组修复的 Prepare 和 Apply 节点底部都有一个原生按钮 **`🗺️ 区域预览（点击展开/调参避人脸）`**（旁边还有一个 `内嵌预览在节点内` 开关，可把简易预览直接显示在节点卡片里）。

点击按钮会打开**一整块可交互的 360° WebGL 球面场景**（不用再对着平面小图凭感觉猜参数）：

- **蓝线 = 模型参考边界**：蓝框内的像素会被裁给编辑模型作为上下文参考，**但不会被贴回原图**。
- **橙色热力 = 实际贴回权重**：着色深浅与后端 Apply 的真实羽化/融合公式一致；**没有橙色的地方像素保持原图不动**。
- **红色区域 = 挖灰重画洞**：`carve_width_pct`（接缝灰条）或 `carve_radius_deg`（极点灰盘）实际涂灰的位置。
- **直接在场景里转视角与调框**：
  - 鼠标按住画面空白处拖动旋转视角、滚轮缩放；顶部有「正对缝 / 缝上半段 / 缝中 / 缝下半段 / 广角看全高」（极点模式为「正对所选极点 / 看外圈过渡带」）等快捷视角按钮。
  - 接缝模式下可直接**拖动蓝框的上边、下边、侧边调整大小，或拖动框内部上下移动位置**（例如把框移开，避开旁边的人脸）。
  - 鼠标移到接缝附近时，底部提示栏会实时显示该像素属于「100% 被替换 / 羽化混合 / 模型看得到但不贴回 / 100% 原图」。
- **底部嵌入式滑条（候选高亮）**：鼠标悬停到任意滑条上，360° 场景里对应的区域会高亮闪烁；拖动滑条直接写回节点参数：
  - 接缝模式：蓝框宽、蓝框高、垂直偏移、灰洞宽（写回 Prepare）+ 贴回带宽、横向羽化、纵向羽化（写回自动找到的连线 Apply）。
  - 极点模式：选择天顶/天底、灰盘半径（写回 Prepare）+ 完全替换半径、羽化过渡宽（优先写回连线 Apply，未连线时写 Prepare）。
- **一键预设（接缝模式）**：`⭐ 整条拉满(高100%贴55%)`、`常规保真(高41%贴35%)`、`避开中景人(上移10%)`、`下移修地面(+12%)` 等，点击同时写入 Prepare 和 Apply。
- **安全提示**：若贴回带宽小于「灰洞宽 + 两侧羽化」，面板会红字提示可能露灰边；修改完点 `✕ 关闭 (Esc)` 即可，参数已经保存在节点上。

> 注意：预览会自动沿节点连线查找同组的 Prepare / Apply。建议先把连线接好再打开预览调参；如果单独从 Apply 打开且没有连到 Prepare，蓝框几何参数会按当前连线状态读取。

---

## Fox-Panorama 360 查看器（`FoxPanoramaViewer`）

自研的球面查看节点，**不修改任何图像数据**：主图 `images` 原样透传到输出 `image`，可以串在工作流末端或中间任何位置。无需安装第三方全景预览插件。

- 输入：`images`（必填，主图 / 修后图），`before_images`（可选，修前原图）。
- 点击节点上的按钮 **`🔭 打开 360° 查看器（缺陷标记·修前修后对比·批量截图）`** 打开全屏查看器：
  - **环视**：拖动画面旋转视角、滚轮缩放，顶部有「接缝视角」等快捷机位。
  - **修前/修后对比**：接入 `before_images` 后，可切换 `原图 (1)`（快捷键 `1`）、`修后 (2)`（快捷键 `2`）、`叠化对比`、`分界擦除`；比例滑条 `0% = 全原图`、`100% = 全修后`。
  - **缺陷标记点**：在球面上**双击任意位置**添加命名标记，或点「＋ 标记当前中心」；右侧列表点击标记可一键跳转视角（靠近时自动吸附对准），勾选「入清单」的标记会参与批量截图。标记按节点持久化保存在 `output/_fox_pano_viewer_store.json`，下次打开还在。
  - **多视角批量截图与拼图导出**：可手动「📸 截图当前视角」加入清单，也可设置导出 FOV 后点「导出清单全部截图 + 对比大图」。后端会把每个视角的修前/修后 PNG 分别保存，并自动拼接一张带中文标注的「左修前｜右修后」对比汇总大图，默认输出到 `output/fox_pano_shots/<时间戳>/`（也可在界面中指定自定义输出文件夹）。

---

## 通用注意事项

- **补丁清晰度**：贴回补丁的锐度受编辑工作分辨率限制（`work_megapixels` / `view_size_px`）。低分辨率工作块贴回高分辨率全景时补丁会偏软，追求细节时把 `work_megapixels` 提到 4.0 左右、或把 `view_size_px` 提到 1536~2048（显存占用和耗时随之增加）。
- **原图边缘白边**：如果输入全景左右边缘本身有 1~4px 的白边或黑边，请先裁掉再修复，否则模型和贴回都可能保留这条边。
- **对比原图用全分辨率**：`LoadImage` 等节点缩略图和预览图在 ComfyUI 里可能被缩放显示；本插件的预览与查看器会优先拉取原始分辨率图像，但最终画质请以 `SaveImage` 保存的文件为准。

## License

MIT License，详见 [LICENSE](./LICENSE)。

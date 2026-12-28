# 全景修复 (PanoRepair) · ComfyUI 自定义节点

给 AI 生成的 360 等距柱状全景做**局部修复**：接缝、极点。核心思路：
**只让模型重画有问题的那一块**——整图下指令让它“修接缝/修极点”实测无效，还会把画面重绘掉。

## Fox 命名与兼容性

新建节点使用以下英文注册 ID 和显示名称：

| 注册 ID | 显示名称 | 分类 |
|---|---|---|
| `FoxPanoramaSeamRepairPrepare` | Fox-Panorama Seam Repair Prepare | `Fox/Panorama/Seam` |
| `FoxPanoramaSeamRepairApply` | Fox-Panorama Seam Repair Apply | `Fox/Panorama/Seam` |
| `FoxPanoramaSeamFillPrepare` | Fox-Panorama Seam Fill Prepare | `Fox/Panorama/Seam` |
| `FoxPanoramaSeamFillApply` | Fox-Panorama Seam Fill Apply | `Fox/Panorama/Seam` |
| `FoxPanoramaPoleRepairPrepare` | Fox-Panorama Pole Repair Prepare | `Fox/Panorama/Pole` |
| `FoxPanoramaPoleRepairApply` | Fox-Panorama Pole Repair Apply | `Fox/Panorama/Pole` |

六个旧注册 ID `PanoSeamPrepare/Apply`、`PanoWedgePrepare/Apply`、`PanoPolePrepare/Apply` 保留，显示名称加 `Fox-` 前缀和 `(Legacy)` 后缀，并标记为 deprecated。旧输入名、中文选项和输出保持兼容，已有工作流无需修改；英文节点通过适配器调用同一算法。

- 英文图像输入为 `panorama_image`、`edited_image`。小修准备输出 `seam_crop_image`、`crop_y_px`、`crop_width_px`、`crop_height_px`；补洞准备输出 `prepared_panorama_image`；极点准备输出 `pole_view_image`；所有贴回节点输出 `repaired_panorama_image`。
- 极点选项为 `Zenith (Up)` / `Nadir (Down)`；补洞贴回选项为 `Repair Area Only` / `Full Image`。旧节点仍使用原来的中文选项。
- 极点准备保留原顺序：图像、极点、覆盖半径、羽化宽度、视窗大小、文件名前缀；可选挖洞半径放在最后。旧参数 `carve_pct` 对应英文 `carve_radius_deg`，单位是**度**；接缝小修的 `carve_width_pct` 才是工作方块宽度的百分比。
- 数值默认值和范围不变。小修的 `work_megapixels` 每单位为 **1,048,576 像素**，补洞每单位为 **1,000,000 像素**，均按原算法对齐尺寸。

## 三对节点（3 个方法 / 4 个使用场景）

| 场景 | 节点 | 关键参数 | 改多少 |
|---|---|---|---|
| 接缝 · 像素误差（同场景轻微错位） | **Fox-Panorama Seam Repair Prepare / Apply** | `crop_width_pct` 16、`crop_height_pct` 32、`work_megapixels` 1.0、`carve_width_pct` 9.4、`apply_width_pct` 12.5 | 只动贴回带内的像素 |
| 接缝 · 内容缺失（两端不同场景） | **Fox-Panorama Seam Fill Prepare / Apply** | `gap_width_deg` 30°、`apply_mode` Repair Area Only、`horizontal_feather_px` 64 | 洞区重画，其余像素不动 |
| 天顶 · 极点拉伸 | **Fox-Panorama Pole Repair Prepare / Apply** | `pole`=Zenith (Up)、`coverage_radius_deg` 20°、`feather_width_deg` 20° | 极点盖帽区 |
| 天底 · 极点拉伸 | 同上，`pole`=Nadir (Down)、指令改地面 | 同上 | 同上 |

## 用法（两遍走）

准备节点会把工作图写进 `input/`（`pano_seam_sq.png`、`pano_wedge.png`、`pano_pole_up/down.png`），
编辑链的底图 LoadImage 直接选它。编辑完再用对应的「贴回」节点。

### 接缝小修（同场景）

**范围用占比定义，与分辨率无关**（2026-12-07 v3 起默认）：

- `crop_width_pct` 方块宽 = 全景宽的 16%（示例；节点默认 30%，提供更多上下文）
- `crop_height_pct` 方块高 = 全景高的 32%（示例；节点默认 55%，70% 覆盖大部分纵向）
- `work_megapixels` 交给编辑链的工作分辨率，默认 1.0（=1024²，所有实测数字的口径）
- `vertical_offset_pct` 方块垂直偏移，全景高的百分比（0=居中；天花板交界在上方填 **-9**）
- `carve_width_pct` 挖缝宽度 = 方块宽的百分比：0=不挖（白墙/天空）；缝切到物体 → **9.4**（≈1MP 下的 96px）
- 贴回端 `crop_y_px/crop_width_px/crop_height_px` **从准备节点连线**，不用手算
- `apply_width_pct` 贴回带总宽 = 裁窗宽的百分比，节点默认 11；**节点不会自动提升它**（`band = max(8, round(bw*pct/100)//2*2)`），
  挖灰时必须自己保证「贴回带 ≥ 灰带 + 两侧羽化」。示例配方 carve 9.4 + 羽化 16×2 需要 128px，
  16%/1MP 下对应 **12.5**。实测（6464×3232，接缝两侧各 60px 纯黑缺陷）：11 只有 112px，
  贴回带外缘落在灰带外沿之上，羽化渐变会把**原始缺陷像素混回**灰带区（平均 3.7~4.7%、最差 50%）；
  12.5 的 128px 正好盖住，残留 0%。**注意这里不会残留灰带本身**（灰带 96px 已被 112px 盖住），
  泄漏的是原图里那条没被挖掉的坏边。
  换算：灰带(原图) = `carve_width_pct% × crop_width_px`；需要 `apply_width_pct ≥ (灰带 + 2×horizontal_feather_px) / crop_width_px × 100`。

20MP（6464×3232）上上述示例占比 = 1024² 方块 @y1104，即全部实测配置。

**缺陷偏上/下 → 调 `crop_height_pct` + `vertical_offset_pct` 把方块挪过去**（vertical_offset_pct 是全景高的百分比，负=上移）。
纵向跨多处的缺陷群**拉高一块即可**，不用多块串链。实测配方（6464×3232 餐厅，一次修完吊顶格线+交界+贴纸/招牌）：
`crop_width_pct 16 / crop_height_pct 41 / work_megapixels 1.0 / carve_width_pct 9.4 / vertical_offset_pct -5` → 接缝 11.42 → **1.44**（比值 0.3）。

编辑指令照抄：
```
This is a square crop of a 360-degree panorama cut exactly at the wrap point: the left half continues into the
right half at the vertical center line. Heal the join so the scene is continuous across the center line: no seam,
no duplicated objects, matching light, color and perspective. Keep the two outer halves unchanged.
```

**缝切到了物体（牌子/徽章/吊顶格线）→ 打开 `carve_width_pct` 挖缝（建议 9.4；更宽合并得更自然：挖缝越宽重塑感越好）**，
指令换成外扩句式并加"水平线不许倾斜"（2026-12-07 实测：说理式提示词「连续照片/配对合并/规则清单」全部无效，
比值 2.7~3.4，物体永远不合并；挖灰按外扩补，比值 1.1~1.5）：
```
Outpaint the solid gray vertical strip in the center of the image with a seamless continuation of the scene, keeping the
existing picture unchanged. Continue everything the strip crosses - objects, patterns, lines and colours - so it
looks like one continuous photo. All horizontal edges must stay exactly at their original height and slope: do not
tilt, do not bend, do not shift anything up or down. Do not leave any gray and do not add new objects.
```

### 接缝补洞（两端不同场景）——**默认推荐**

1. `gap_width_deg` 选缺多少度（20°~60°；**这是改动量的硬下限**）
2. 编辑指令用外扩：
```
Outpaint the solid gray areas in the center of the image with a seamless continuation of the scene, keeping the existing
picture unchanged. Scene: <场景描述>
```
3. 贴回选 **Repair Area Only**（默认）→ 其余像素完全不动、保住原分辨率；选 **Full Image** 则输出整张重绘图（分辨率=重绘档位）

### 极点（只适合天空/天花板/地面）

编辑指令写画面内容 + `no streaks, no smearing`。**极点里有人脸/人物不要用**（会重影）。
`coverage_radius_deg` 是距极点多少度以内完全替换；`feather_width_deg` 是往外过渡的角度。
fov 由两者自动推导（`2×(cover+horizontal_feather_px+15)`，默认 20+20 → 110°），控制台会打印。

## 实测数字（2026-12-06/07）

- 接缝小修：外扩生成全景 51.6 → 18.8 /255（自然列差 4.6）
- 接缝小修·物体级接缝（carve 挖缝 + outpaint 句式）：1024 方块中线台阶 18.1 → 5.0~5.4（自然 4.5，比值 1.1~1.2）；
  十种「说理式」提示词（连续照片/胶合/规则/单次曝光/泛类名词/配对合并/受损窄带）只有 12.3~15.3，物体不合并
- 接缝补洞：`smp_lcm.jpg` 灰区 14% → 0.11%，洞两侧边界 38.6→2.6 / 41.0→7.0，补完后新 wrap 3.15（自然 4.55）
- 极点：透视窗纹理能量 +82%（天顶）/ +104%（天底）
- 反例：整图“修接缝/修极点”指令无效，重绘 16% 像素；比喻词（glue/tear）会被模型画出来（白胶痕）

## 注意

- 贴回宽度不能小于洞宽（缺 50° 就至少补 50°）。
- 洞区/极点区的内容是新画的；要更清晰就把 `work_megapixels`（补洞）或 `view_size_px`（极点）调高。
- 源图边缘若有 1~4px 白边，先裁掉。
- 节点包需要**重启 ComfyUI** 才会加载。

## 集成进生成工作流（第四版，2026-12-13）

第四版右侧新增修复区（默认全关）：修复A 居中小修 / 修复B 拉高块 / 修复C 补洞，三阶段横排，
每组一个 **LazySwitch 布尔开关**（true=执行修复，false=直通原图——惰性求值，关的阶段整段不执行）。
输入自动接生图/编辑共用的解码出口；种子「修复种子」固定、三阶段共用；每阶段出一张预览图；
最终成品 SaveImage 在最右。全关时 = 纯生成工作流，行为不变。

注意：本实例 **未装 rgthree**（独立版里的 rgthree 标签/FGB 是缺失占位，不影响执行）；
集成版因此用 LazySwitch 而不是 Fast Groups Bypasser。
## 区域可视化预览（防误改人脸 / 看清三层区域）

在 `Fox-Panorama Seam Repair Prepare`、`Fox-Panorama Seam Fill Prepare`、`Fox-Panorama Pole Repair Prepare`（以及对应 Apply 节点）底部有一个原生按钮 **`🗺️ 区域预览（点击展开/调参避人脸）`**。点击后弹出大窗口：

- **蓝框 = 模型参考可见区**：模型看得到这一圈用来理解周围环境，但**不会贴回**这里。
- **橙色热力 = 实际贴回权重**（与后端 `PanoSeamApply` / `PanoPoleApply` 逐像素 `linspace` / `smoothstep` 公式一致）：越深改动越彻底，**无色处像素 100% 保持原图**。
- **模型实际收到的工作图**同步显示：接缝旋转 180° 拼合后的裁窗与灰条位置；极点透视窗 FOV 与灰盘大小。
- **鼠标悬停查改动率**：把鼠标移到接缝附近任意位置（比如人脸），顶部实时显示「100% 被替换 / xx% 羽化混合 / 模型看得到但不贴回 / 100% 原图」。
- **直接拖动调位置避开人脸**：在弹窗下方的接缝实景展开图上**按住鼠标左键上下拖动**，或在右侧滑条调 `vertical_offset_pct`（垂直位置偏移）、`crop_height_pct`（裁窗高），把人脸上移到橙红热力区之外；也可一键点「避开中景人物 / 窄带保人脸」预设。所有调整直接写回节点参数，并自动读取连线上 Apply 节点的贴回参数（未接贴回节点时读取不到，标签会提示「未接贴回」）。
- 若贴回带宽小于「灰洞宽 + 两侧羽化」，面板会红字警告可能露灰边。

## 极点与接缝默认配方（2026-12-27 端到端实测通过）

### 天顶 / 天底（室内吊顶/地板）
实测证明：**挖圆形灰盘（任何 carve>0）配 `gray circle` 外扩句，模型容易把圆洞画成天窗或圆形吸顶灯**；`carve=0` 配合纯材质延续句最稳：
- `carve_radius_deg = 0`（不挖圆洞）
- `coverage_radius_deg = 10`、`feather_width_deg = 25`、`view_size_px = 1536`（`fov = 2×(10+25+15) = 100°`，距极点 35° 以外 100% 原图不动）
- 种子固定（工作流默认 `19960422`）
- 提示词写周围表面的具体颜色材质延续（不写 sky、window、gray 等词）：
  - 天顶：`Smooth, continuous flat indoor ceiling plaster with warm pastel peach-orange colour and soft even lighting. Clean, uninterrupted matte ceiling surface.`
  - 天底：`Smooth, continuous indoor floor surface matching the surrounding floor colour, texture and material. Clean, uninterrupted flat floor surface.`

### 接缝小修
- `crop_width_pct = 16`、`crop_height_pct = 41`、`work_megapixels = 2.0`、`carve_width_pct = 25`
- `apply_width_pct = 35`（**贴回带宽必须大于灰带宽 + 两侧羽化，否则会露灰边**，预览面板会自动红字报警）、`horizontal_feather_px = 16`、`vertical_feather_px = 32`
- 提示词用 `Outpaint <Picture 1>: replace the solid gray vertical strip ...`
- 实测接缝列差从 **3.04（自然波动比 0.68）降至 0.36（比值 0.088）**。

### 补丁发软怎么改善（实测有效）
- 默认 1MP 接缝修补块的贴回区锐度约为原图同区域的 **42%**（补丁偏软）；
- 提升到 **`work_megapixels = 4.0` + 透视窗 `view_size_px = 2048`（在 `MiniMaxH3ImageConditioning` 上显式给 `width=2048, height=2048`）**，接缝贴回区锐度提升至原图的 **约 90%**（天顶甚至超过原图 1.6 倍），耗时相应增加。

独立版工作流 `全景修复 I 接缝与极点 I 独立版.json` 已按上述实测最终参数设置并默认开启「接缝 → 天顶 → 天底」直接串联主链（接缝补洞组默认关闭作为独立分支，原始文件已在 `_backups` 备份）。

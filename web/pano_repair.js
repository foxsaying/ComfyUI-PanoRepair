import { app } from "../../scripts/app.js";

// 全景修复节点配色: 准备=深青, 贴回=蓝灰
const COLORS = {
  PanoSeamPrepare: ["#2e5f5a", "#16302e"],
  PanoWedgePrepare: ["#2e5f5a", "#16302e"],
  PanoPolePrepare: ["#2e5f5a", "#16302e"],
  PanoSeamApply: ["#35617a", "#1a3340"],
  PanoWedgeApply: ["#35617a", "#1a3340"],
  PanoPoleApply: ["#35617a", "#1a3340"],
  FoxPanoramaSeamRepairPrepare: ["#2e5f5a", "#16302e"],
  FoxPanoramaSeamFillPrepare: ["#2e5f5a", "#16302e"],
  FoxPanoramaPoleRepairPrepare: ["#2e5f5a", "#16302e"],
  FoxPanoramaSeamRepairApply: ["#35617a", "#1a3340"],
  FoxPanoramaSeamFillApply: ["#35617a", "#1a3340"],
  FoxPanoramaPoleRepairApply: ["#35617a", "#1a3340"],
};

app.registerExtension({
  name: "PanoRepair.Colors",
  nodeCreated(node) {
    const c = COLORS[node.comfyClass];
    if (!c) return;
    node.color = c[0];
    node.bgcolor = c[1];
    node.title_text_color = "#ffffff";
  },
});
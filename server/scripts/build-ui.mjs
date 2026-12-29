import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(scriptDir, "..");
const uiEntry = path.join(serverRoot, "ui", "panel.ts");
const cssPath = path.join(serverRoot, "ui", "panel.css");
const outDir = path.join(serverRoot, "dist");
const outHtmlPath = path.join(outDir, "studio.html");

const bundled = await esbuild.build({
  entryPoints: [uiEntry],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});

const jsCode = bundled.outputFiles?.[0]?.text ?? "";
if (jsCode.length === 0) {
  throw new Error("esbuild produced empty UI bundle.");
}

const cssCode = fs.readFileSync(cssPath, "utf8");
const safeInlineJs = jsCode.replace(/<\/script>/gi, "<\\/script>");
const safeInlineCss = cssCode.replace(/<\/style>/gi, "<\\/style>");

const htmlDocument = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ChatGPT &amp; Codex Control Panel</title>
  <style>${safeInlineCss}</style>
</head>
<body>
  <div id="app" class="shell">
    <div class="loading-box">Đang kết nối bảng điều khiển ChatGPT &amp; Codex...</div>
  </div>
  <script>${safeInlineJs}</script>
</body>
</html>
`;

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outHtmlPath, htmlDocument, "utf8");
console.log(`Built MCP App UI: ${outHtmlPath} (${Buffer.byteLength(htmlDocument, "utf8")} bytes)`);

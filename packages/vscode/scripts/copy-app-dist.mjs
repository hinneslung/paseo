import { cp, mkdir, rm, stat } from "node:fs/promises";

const appDist = new URL("../../app/dist/", import.meta.url);
const target = new URL("../media/app-dist/", import.meta.url);

async function pathExists(url) {
  try {
    await stat(url);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

if (!(await pathExists(appDist))) {
  console.error(
    "packages/app/dist is missing. Run `npm run build:web --workspace=@getpaseo/app` before building @getpaseo/vscode.",
  );
  process.exit(1);
}

await rm(target, { recursive: true, force: true });
await mkdir(new URL("../media/", import.meta.url), { recursive: true });
await cp(appDist, target, { recursive: true });

// The webview HTML rewriter only rewrites same-origin asset URLs it can see in
// index.html plus the runtime chunks under _expo/static. A missing export
// (wrong platform, split bundles the rewriter cannot reach) would ship a
// blank panel, so fail the package build here instead.
const indexHtml = new URL("index.html", target);
if (!(await pathExists(indexHtml))) {
  console.error("packages/app/dist/index.html is missing from the Expo web export.");
  process.exit(1);
}
const { readdir, stat: statFile } = await import("node:fs/promises");
const jsDir = new URL("_expo/static/js/web/", target);
let jsFiles = [];
try {
  jsFiles = (await readdir(jsDir)).filter((name) => name.endsWith(".js"));
} catch {
  jsFiles = [];
}
if (jsFiles.length === 0) {
  console.error(
    "No JS bundles found under packages/app/dist/_expo/static/js/web/. " +
      "Build with PASEO_WEB_PLATFORM=vscode and EXPO_NO_BUNDLE_SPLITTING=1 so the " +
      "webview rewriter can reach every runtime chunk.",
  );
  process.exit(1);
}
for (const name of jsFiles) {
  const info = await statFile(new URL(name, jsDir));
  if (!info.isFile() || info.size === 0) {
    console.error(`Exported web bundle is missing or empty: _expo/static/js/web/${name}`);
    process.exit(1);
  }
}
console.log(`Verified Expo web export: index.html + ${jsFiles.length} JS bundle(s).`);

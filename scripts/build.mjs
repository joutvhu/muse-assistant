import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT_DIR, "dist");

const require = createRequire(import.meta.url);

function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      out.push(fullPath);
    }
  }
  return out;
}

function runTsc() {
  const tscBin = require.resolve("typescript/bin/tsc");
  const result = spawnSync(
    process.execPath,
    [tscBin, "--sourceMap", "false"],
    {
      cwd: ROOT_DIR,
      stdio: "inherit",
    },
  );

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

async function minifyDist() {
  const jsFiles = collectJsFiles(DIST_DIR);
  let beforeBytes = 0;
  let afterBytes = 0;

  await Promise.all(
    jsFiles.map(async (filePath) => {
      const source = fs.readFileSync(filePath, "utf8");
      beforeBytes += Buffer.byteLength(source, "utf8");

      const result = await transform(source, {
        loader: "js",
        format: "esm",
        target: "node22",
        minify: true,
        legalComments: "none",
      });

      afterBytes += Buffer.byteLength(result.code, "utf8");
      fs.writeFileSync(filePath, result.code, "utf8");
    }),
  );

  const savedPct =
    beforeBytes > 0
      ? (((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(1)
      : "0.0";
  console.log(
    `Minified ${jsFiles.length} JS files: ${(beforeBytes / 1024).toFixed(1)} kB -> ${(afterBytes / 1024).toFixed(1)} kB (-${savedPct}%)`,
  );
}

fs.rmSync(DIST_DIR, { recursive: true, force: true });
runTsc();
await minifyDist();

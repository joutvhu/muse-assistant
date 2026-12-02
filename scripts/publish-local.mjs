import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

function runNpm(args, options = {}) {
  const npmExecPath = process.env.npm_execpath;
  const stdio = options.capture ? ["ignore", "pipe", "inherit"] : "inherit";

  let result;
  if (npmExecPath && fs.existsSync(npmExecPath)) {
    result = spawnSync(process.execPath, [npmExecPath, ...args], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      stdio,
    });
  } else if (process.platform === "win32") {
    const quotedArgs = args.map((arg) =>
      /[\s"&<>|^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg,
    );
    result = spawnSync("cmd.exe", ["/d", "/s", "/c", `npm ${quotedArgs.join(" ")}`], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      stdio,
    });
  } else {
    result = spawnSync("npm", args, {
      cwd: ROOT_DIR,
      encoding: "utf8",
      stdio,
    });
  }

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !options.allowFailure) {
    process.exit(result.status ?? 1);
  }
  return result;
}

function readPackageJson() {
  const pkgPath = path.join(ROOT_DIR, "package.json");
  return JSON.parse(fs.readFileSync(pkgPath, "utf8"));
}

function cleanBuild() {
  const distDir = path.join(ROOT_DIR, "dist");
  console.log("Cleaning dist/...");
  fs.rmSync(distDir, { recursive: true, force: true });
  console.log("Building project...");
  runNpm(["run", "build"]);
}

function packTo(destDir) {
  const res = runNpm(["pack", "--json", "--pack-destination", destDir], {
    capture: true,
  });
  const parsed = JSON.parse(res.stdout.trim());
  const info = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!info || !info.filename) {
    throw new Error("Failed to parse `npm pack --json` output.");
  }
  return {
    ...info,
    tarballPath: path.join(destDir, info.filename),
  };
}

function getGlobalPrefix() {
  const res = runNpm(["prefix", "-g"], { capture: true });
  return res.stdout.trim();
}

function getGlobalRoot() {
  const res = runNpm(["root", "-g"], { capture: true });
  return res.stdout.trim();
}

function findRunningPackagePids(pkgName) {
  if (process.platform !== "win32") {
    return [];
  }
  try {
    const escapedName = pkgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const psCommand = [
      "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\"",
      `| Where-Object { $_.CommandLine -match '${escapedName}' -and $_.CommandLine -notmatch 'publish-local\\.mjs' }`,
      "| Select-Object -ExpandProperty ProcessId",
    ].join(" ");
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psCommand],
      { encoding: "utf8", timeout: 5000 },
    );
    if (res.status !== 0 || !res.stdout) {
      return [];
    }
    return res.stdout
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

function cleanupLeftoverTempDirs(globalRoot, pkgName) {
  const lockedDirs = [];
  if (!globalRoot || !fs.existsSync(globalRoot)) {
    return lockedDirs;
  }
  const prefix = `.${pkgName}-`;
  for (const entry of fs.readdirSync(globalRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) {
      continue;
    }
    const dirPath = path.join(globalRoot, entry.name);
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {
      lockedDirs.push(dirPath);
    }
  }
  return lockedDirs;
}

function reportPostActionNotices(pkgName, actionLabel, exitStatus) {
  const globalRoot = getGlobalRoot();
  const lockedDirs = cleanupLeftoverTempDirs(globalRoot, pkgName);
  const runningPids = findRunningPackagePids(pkgName);
  const pidInfo = runningPids.length > 0 ? ` (PIDs: ${runningPids.join(", ")})` : "";

  if (exitStatus !== 0) {
    console.error("");
    console.error(`Error: \`${actionLabel}\` failed (exit code ${exitStatus}).`);
    if (runningPids.length > 0 || lockedDirs.length > 0) {
      console.error(
        `Why:   Running \`${pkgName}\` process(es)${pidInfo} may be locking installed native files (e.g. \`impit-node.*.node\`) on Windows.`,
      );
      console.error(
        `Next:  Close your IDE / MCP client(s) or stop those processes, then re-run the command.`,
      );
    }
    process.exit(exitStatus);
  }

  if (lockedDirs.length > 0) {
    console.warn("");
    console.warn(
      `Note:  \`${actionLabel}\` completed, despite the \`npm warn cleanup\` / \`EPERM\` warning above.`,
    );
    console.warn(
      `Why:   Running \`${pkgName}\` process(es)${pidInfo} still hold native \`.node\` files in memory:`,
    );
    for (const dirPath of lockedDirs) {
      console.warn(`       - ${dirPath}`);
    }
    console.warn(
      `Next:  Restart your IDE / MCP client(s) to load the updated \`${pkgName}\` version and release the file lock.`,
    );
  } else if (runningPids.length > 0) {
    console.log("");
    console.log(
      `Note:  Running \`${pkgName}\` process(es) detected${pidInfo}. Restart your IDE / MCP client(s) to load the updated version.`,
    );
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const packOnly = process.argv.includes("--pack-only");
const pkg = readPackageJson();

if (packOnly) {
  cleanBuild();
  const info = packTo(ROOT_DIR);
  console.log("");
  console.log(`Packed: ${info.tarballPath}`);
  console.log(`Size:   ${formatBytes(info.size)} (${info.entryCount} files)`);
  console.log(`Test globally with: npm install -g "${info.tarballPath}"`);
} else {
  cleanBuild();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-assistant-pack-"));
  try {
    console.log("Packing tarball...");
    const info = packTo(tmpDir);
    console.log(`Installing ${info.filename} globally...`);
    const installRes = runNpm(["install", "-g", info.tarballPath], { allowFailure: true });
    if (installRes.status !== 0) {
      reportPostActionNotices(pkg.name, `npm install -g ${info.filename}`, installRes.status ?? 1);
    } else {
      const globalPrefix = getGlobalPrefix();
      const binNames =
        typeof pkg.bin === "string" ? [pkg.name] : Object.keys(pkg.bin ?? {});
      console.log("");
      console.log(`Published locally: ${pkg.name}@${pkg.version}`);
      console.log(`Global prefix:     ${globalPrefix}`);
      if (binNames.length > 0) {
        console.log(`Global commands:   ${binNames.join(", ")}`);
      }
      reportPostActionNotices(pkg.name, `npm install -g ${info.filename}`, 0);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

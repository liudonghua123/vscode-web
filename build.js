const process = require("process");
const child_process = require("child_process");
const fs = require("fs");
const fse = require("fs-extra");
const { version } = require("./package.json");

const vscodeVersion = version.split("-")[0];

function error(msg) {
  console.info("\x1b[31merror %s\x1b[0m", msg);
}
function ok(msg) {
  console.info("\x1b[32m%s\x1b[0m", msg);
}
function note(msg) {
  console.info("\x1b[90m%s\x1b[0m", msg);
}
function exec(cmd, opts) {
  console.info("\x1b[36m%s\x1b[0m", cmd);
  return child_process.execSync(cmd, opts);
}

const requiredTools = ["node", "git", "python"];
note(`required tools ${JSON.stringify(requiredTools)}`);
for (const tool of requiredTools) {
  try {
    child_process.execSync(`${tool} --version`, { stdio: "ignore" });
  } catch (e) {
    error(`"${tool}" is not available.`);
    process.exit(1);
  }
}
ok("required tools installed");

const node_version_out = child_process.execSync(`node -v`);
const node_version = node_version_out.toString().trim();

if (node_version < "v20.0") {
  error(`Want node > 20. Got "${node_version}"`);
  process.exit(1);
}

function compareVersions(a, b) {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

// Verify the running node version matches what upstream vscode requires
// (from its .nvmrc). Must run AFTER cloning vscode since the file lives there.
// A mismatched major version breaks native module compilation
// (e.g. tree-sitter fails with node 26 headers).
function checkUpstreamNodeVersion() {
  const nvmrcPath = "vscode/.nvmrc";
  if (!fs.existsSync(nvmrcPath)) {
    note("vscode/.nvmrc not found, skipping node version check");
    return;
  }
  const requiredNode = fs.readFileSync(nvmrcPath, "utf8").trim();
  const majorRequired = parseInt(requiredNode.split(".")[0], 10);
  const majorCurrent = parseInt(node_version.replace(/^v/, "").split(".")[0], 10);
  if (majorCurrent !== majorRequired || compareVersions(node_version, requiredNode) < 0) {
    error(`Upstream vscode requires Node.js v${requiredNode} (same major version). Got "${node_version}".`);
    error(`Install the matching Node.js version (e.g. via nvm: nvm install ${requiredNode} && nvm use ${requiredNode}) and re-run.`);
    process.exit(1);
  }
  ok(`node version ok (${node_version}, required v${requiredNode})`);
}

if (!fs.existsSync("vscode")) {
  note("cloning vscode");
  // allow mirror override via VSCODE_GIT_MIRROR, e.g. https://gh-proxy.com/https://github.com/microsoft/vscode.git
  const vscodeRepo = process.env.VSCODE_GIT_MIRROR || "https://github.com/microsoft/vscode.git";
  exec(`git clone --depth 1 ${vscodeRepo} -b ${vscodeVersion}`, {
    stdio: "inherit",
  });
} else {
  ok("vscode already installed");
  note("delete vscode folder to clone again");
}

// Now that vscode (and its .nvmrc) is present, verify the node version
checkUpstreamNodeVersion();

note("changing directory to vscode");
process.chdir("vscode");

if (!fs.existsSync("node_modules")) {
  // Windows: @vscode/deviceid requires Spectre-mitigated MSVC libs which most
  // setups don't have installed (MSB8040). We don't ship the deviceid native
  // module in the web build, so patch its binding.gyp to not require them.
  if (process.platform === "win32") {
    const deviceidGyp = "node_modules/@vscode/deviceid/binding.gyp";
    if (fs.existsSync(deviceidGyp)) {
      note("patching @vscode/deviceid binding.gyp (drop Spectre requirement)");
      const gyp = fs.readFileSync(deviceidGyp, "utf8");
      fs.writeFileSync(
        deviceidGyp,
        gyp.replace('"SpectreMitigation": "Spectre"', '"SpectreMitigation": "SpectreLoad"')
      );
      // Also patch any pre-generated vcxproj files
      const vcxprojDir = "node_modules/@vscode/deviceid/build";
      if (fs.existsSync(vcxprojDir)) {
        for (const f of fs.readdirSync(vcxprojDir)) {
          if (f.endsWith(".vcxproj")) {
            const p = `${vcxprojDir}/${f}`;
            const s = fs.readFileSync(p, "utf8");
            fs.writeFileSync(
              p,
              s.replace("<SpectreMitigation>SpectreLoad</SpectreMitigation>", "<SpectreMitigation>false</SpectreMitigation>")
                .replace("<SpectreMitigation>Spectre</SpectreMitigation>", "<SpectreMitigation>false</SpectreMitigation>")
            );
          }
        }
      }
    }
  }

  exec("npm install", {
    stdio: "inherit",
    env: {
      ...process.env,
      ELECTRON_SKIP_BINARY_DOWNLOAD: 1,
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: 1,
    },
  });
} else {
  ok("node_modules exists. Skipping npm install");
}

// Use simple workbench
note("copying workbench file");
fs.copyFileSync(
  "../workbench.ts",
  "src/vs/code/browser/workbench/workbench.ts"
);

// Compile
note("starting compile");
exec("npm run gulp vscode-web-min", { stdio: "inherit" });
ok("compile completed");

// Windows: preinstall downloads electron.d.ts from github.com which may be
// unreachable in some networks. If the download step failed but we already
// have a valid copy (checksum verified), keep going.
const electronTypesPath = ".build/typings/electron.d.ts";
if (!fs.existsSync(electronTypesPath)) {
  note("electron.d.ts missing from .build/typings");
  note("if the build failed downloading it, fetch it manually from");
  note(`https://github.com/electron/electron/releases/ (see build/checksums/electron.txt)`);
}

// Extract compiled files
if (fs.existsSync("../dist")) {
  note("cleaning ../dist");
  fs.rmdirSync("../dist", { recursive: true });
} else {
  ok("../dist did not exist. No need to clean");
}

fs.mkdirSync("../dist");
fse.copySync("../vscode-web", "../dist");
ok("copied ../vscode-web to ../dist");

// New-style demo bootstrap: since vscode 1.130+ the web build is an esbuild
// bundle (no more AMD loader.js / webPackagePaths.js). The demo index.html
// must load the ESM bundles directly.
note("demo: use demo/index.html (updated for esbuild bundles)");

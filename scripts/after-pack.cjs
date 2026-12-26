"use strict";

const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join } = require("node:path");

/**
 * electron-builder afterPack hook.
 * On macOS without an Apple Developer certificate (CSC_LINK unset),
 * re-apply an ad-hoc signature so Apple Silicon (arm64) can execute
 * the bundle cleanly after Info.plist / icon / extraResources injection.
 */
exports.default = async function afterPack(context) {
  if (
    context.electronPlatformName !== "darwin" ||
    process.platform !== "darwin"
  ) {
    return;
  }
  if (process.env.CSC_LINK) {
    return;
  }

  const productFilename = context.packager.appInfo.productFilename;
  const appPath = join(context.appOutDir, `${productFilename}.app`);
  if (!existsSync(appPath)) {
    return;
  }

  const ptyHostPath = join(
    appPath,
    "Contents",
    "Resources",
    "bin",
    "celestite-pty-host",
  );
  if (existsSync(ptyHostPath)) {
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", ptyHostPath], {
      stdio: "inherit",
    });
  }

  execFileSync(
    "/usr/bin/codesign",
    ["--force", "--deep", "--sign", "-", appPath],
    {
      stdio: "inherit",
    },
  );
};

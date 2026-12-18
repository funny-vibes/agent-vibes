import { execFileSync, spawnSync } from "node:child_process"
import manifest from "../package.json" with { type: "json" }

const vsix = `${manifest.name}-${manifest.version}.vsix`
const shell = process.platform === "win32"
const probe = spawnSync("cursor", ["--version"], { shell, stdio: "ignore" })

if (probe.status !== 0) {
  console.warn(
    `[pack] Warning: Cursor IDE CLI unavailable. Skipping installation of ${vsix} and bridge restart.`
  )
} else {
  execFileSync("cursor", ["--install-extension", vsix, "--force"], {
    shell,
    stdio: "inherit",
  })
  await import("./restart-bridge-after-pack.mjs")
}

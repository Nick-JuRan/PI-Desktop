import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { getModuleDirectory } from "./module-path";

export function resolveHostBinary(): string {
  if (process.env.PI_DESKTOP_HOST_BIN && existsSync(process.env.PI_DESKTOP_HOST_BIN)) {
    return process.env.PI_DESKTOP_HOST_BIN;
  }
  const binary = `pi-desktop-host-core${process.platform === "win32" ? ".exe" : ""}`;
  const packaged = join(process.resourcesPath || "", "bin", binary);
  if (packaged && existsSync(packaged)) return packaged;
  const target = join(getModuleDirectory(import.meta.url), "../../../../target");
  // Monorepo dev/build (fork): the freshest build wins so an up-to-date release
  // binary is not shadowed by an older debug build.
  const newest = ["debug", "release"]
    .map((profile) => join(target, profile, binary))
    .flatMap((path) => {
      try {
        return [{ path, mtimeMs: statSync(path).mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (newest) return newest.path;
  throw new Error("host-core binary not found. Run `cargo build -p host-core` first.");
}

// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(process.cwd(), "scripts/release-sync-rustfs.mjs");
const manifest = {
  version: "0.7.0",
  notes: "- test",
  pub_date: "2027-01-02T00:00:00Z",
  platforms: {
    "darwin-aarch64": {
      signature: "signature",
      url: "https://github.com/NetBOOSS/OpenResearch/releases/download/v0.7.0/OpenResearch.app.tar.gz",
    },
    "windows-x86_64": {
      signature: "signature",
      url: "https://github.com/NetBOOSS/OpenResearch/releases/download/v0.7.0/OpenResearch_0.7.0_x64-setup.exe",
    },
  },
};

let dir = "";

function importScript() {
  return import(pathToFileURL(SCRIPT).href);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paper-reader-rustfs-sync-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("release-sync-rustfs：镜像清单", () => {
  it("把平台下载地址改写成 RustFS 公网地址，其他字段保持不变", async () => {
    const { buildRustfsManifest } = await importScript();
    const mirror = buildRustfsManifest(manifest, "http://example.test/downloads", "v0.7.0");
    expect(mirror.version).toBe("0.7.0");
    expect(mirror.notes).toBe("- test");
    expect(mirror.platforms["darwin-aarch64"].url).toBe(
      "http://example.test/downloads/v0.7.0/OpenResearch.app.tar.gz",
    );
    expect(mirror.platforms["windows-x86_64"].url).toBe(
      "http://example.test/downloads/v0.7.0/OpenResearch_0.7.0_x64-setup.exe",
    );
  });

  it("拒绝非法版本号、非法公网前缀和版本不匹配的清单", async () => {
    const { buildRustfsManifest, parseVersion, publicAssetUrl } = await importScript();
    expect(() => parseVersion("0.7.0")).toThrow();
    expect(() => publicAssetUrl("ftp://example.test", "v0.7.0", "file")).toThrow();
    expect(() => buildRustfsManifest(manifest, "http://example.test", "v0.8.0")).toThrow();
  });
});

describe("release-sync-rustfs：CLI", () => {
  it("解析 RustFS 参数并支持公网前缀配置", async () => {
    const { parseArgs } = await importScript();
    const options = parseArgs([
      "--tag",
      "v0.7.0",
      "--manifest",
      "latest.json",
      "--assets",
      "a.tar.gz",
      "b.exe",
      "--public-base",
      "http://example.test/downloads",
      "--ssh-key",
      "key.pem",
    ]);
    expect(options.tag).toBe("v0.7.0");
    expect(options.assets).toEqual(["a.tar.gz", "b.exe"]);
    expect(options.publicBase).toBe("http://example.test/downloads");
    expect(options.sshKey).toBe("key.pem");
  });

  it("dry-run 生成 RustFS 清单和 SHA256SUMS，不连服务器", () => {
    const manifestPath = join(dir, "latest.json");
    const assetPath = join(dir, "OpenResearch.app.tar.gz");
    const checksumsPath = join(dir, "SHA256SUMS");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(assetPath, "asset");
    const result = spawnSync(
      process.execPath,
      [
        SCRIPT,
        "--dry-run",
        "--tag",
        "v0.7.0",
        "--manifest",
        manifestPath,
        "--assets",
        assetPath,
        "--manifest-out",
        join(dir, "latest-rustfs.json"),
        "--checksums-out",
        checksumsPath,
      ],
      { encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    expect(result.status, result.stderr).toBe(0);
    const mirror = JSON.parse(readFileSync(join(dir, "latest-rustfs.json"), "utf8"));
    expect(mirror.platforms["darwin-aarch64"].url).toContain(
      "http://47.116.192.50:8088/downloads/v0.7.0/",
    );
    const checksums = readFileSync(checksumsPath, "utf8");
    expect(checksums).toContain("OpenResearch.app.tar.gz");
    expect(checksums).toContain("latest-rustfs.json");
  });
});

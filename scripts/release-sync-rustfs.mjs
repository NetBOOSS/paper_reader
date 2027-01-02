#!/usr/bin/env node
// 把一次 GitHub Release 的安装包同步到 RustFS：
//   node scripts/release-sync-rustfs.mjs --tag v0.7.0 --manifest latest.json \
//     --assets OpenResearch.app.tar.gz OpenResearch_0.7.0_aarch64.dmg ...
// 环境变量：RUSTFS_SSH_KEY、RUSTFS_SSH_HOST、RUSTFS_SSH_USER、RUSTFS_BUCKET、RUSTFS_PUBLIC_BASE。
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export const DEFAULT_BUCKET = "openresearch-releases";
export const DEFAULT_PUBLIC_BASE = "http://47.116.192.50:8088/downloads";
export const DEFAULT_SSH_HOST = "47.116.192.50";
export const DEFAULT_SSH_USER = "root";
export const DEFAULT_REMOTE_ENV = "/root/.openresearch/rustfs-release.env";
export const DEFAULT_GITHUB_REPO = "NetBOOSS/OpenResearch";
export const MANIFEST_NAME = "latest.json";
export const CHECKSUMS_NAME = "SHA256SUMS";

const SEMVER = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;

export class RustfsSyncError extends Error {
  constructor(message) {
    super(message);
    this.name = "RustfsSyncError";
  }
}

export function parseVersion(tag) {
  const match = SEMVER.exec(tag ?? "");
  if (!match) {
    throw new RustfsSyncError(`--tag 要写成 vX.Y.Z（可带 -预发布 后缀），收到的是「${tag}」`);
  }
  return match[1];
}

export function publicAssetUrl(publicBase, tag, file) {
  const base = String(publicBase ?? "").replace(/\/+$/u, "");
  if (!/^https?:\/\/[^/]/u.test(base)) {
    throw new RustfsSyncError(
      `--public-base 必须是 http(s):// 开头的绝对地址，收到的是「${publicBase}」`,
    );
  }
  return `${base}/${tag}/${encodeURIComponent(file)}`;
}

export function buildRustfsManifest(sourceManifest, publicBase, tag) {
  if (!sourceManifest || typeof sourceManifest !== "object" || Array.isArray(sourceManifest)) {
    throw new RustfsSyncError("latest.json 不是一个 JSON 对象");
  }
  const version = parseVersion(tag);
  if (sourceManifest.version !== version) {
    throw new RustfsSyncError(`清单里的版本 ${sourceManifest.version} 和 --tag ${tag} 对不上`);
  }
  if (!sourceManifest.platforms || typeof sourceManifest.platforms !== "object") {
    throw new RustfsSyncError("清单里没有 platforms 对象");
  }
  const mirror = structuredClone(sourceManifest);
  for (const [target, entry] of Object.entries(mirror.platforms)) {
    if (!entry || typeof entry.url !== "string") {
      throw new RustfsSyncError(`清单里平台 ${target} 没有 url`);
    }
    let file = "";
    try {
      file = basename(new URL(entry.url).pathname);
    } catch {
      throw new RustfsSyncError(`清单里平台 ${target} 的 url 不是合法地址：${entry.url}`);
    }
    if (!file || file === "/") {
      throw new RustfsSyncError(`清单里平台 ${target} 的 url 没有文件名：${entry.url}`);
    }
    mirror.platforms[target].url = publicAssetUrl(publicBase, tag, file);
  }
  return mirror;
}

export function parseArgs(argv) {
  const options = {
    tag: null,
    manifest: null,
    assets: [],
    bucket: process.env.RUSTFS_BUCKET ?? DEFAULT_BUCKET,
    publicBase: process.env.RUSTFS_PUBLIC_BASE ?? DEFAULT_PUBLIC_BASE,
    sshHost: process.env.RUSTFS_SSH_HOST ?? DEFAULT_SSH_HOST,
    sshUser: process.env.RUSTFS_SSH_USER ?? DEFAULT_SSH_USER,
    sshKey: process.env.RUSTFS_SSH_KEY ?? null,
    remoteEnv: process.env.RUSTFS_REMOTE_ENV ?? DEFAULT_REMOTE_ENV,
    githubRepo: process.env.RUSTFS_GITHUB_REPO ?? DEFAULT_GITHUB_REPO,
    manifestOut: null,
    checksumsOut: null,
    fromGithub: false,
    dryRun: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length || argv[index].startsWith("--")) {
        throw new RustfsSyncError(`${arg} 后面少了一个值`);
      }
      return argv[index];
    };
    switch (arg) {
      case "--tag":
        options.tag = next();
        break;
      case "--manifest":
        options.manifest = next();
        break;
      case "--bucket":
        options.bucket = next();
        break;
      case "--public-base":
        options.publicBase = next();
        break;
      case "--ssh-host":
        options.sshHost = next();
        break;
      case "--ssh-user":
        options.sshUser = next();
        break;
      case "--ssh-key":
        options.sshKey = next();
        break;
      case "--remote-env":
        options.remoteEnv = next();
        break;
      case "--github-repo":
        options.githubRepo = next();
        break;
      case "--manifest-out":
        options.manifestOut = next();
        break;
      case "--checksums-out":
        options.checksumsOut = next();
        break;
      case "--from-github":
        options.fromGithub = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--assets": {
        index += 1;
        while (index < argv.length && !argv[index].startsWith("--")) {
          options.assets.push(argv[index]);
          index += 1;
        }
        index -= 1;
        break;
      }
      default:
        throw new RustfsSyncError(`不认识的参数 ${arg}`);
    }
  }
  return options;
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function sshBaseArgs(options) {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
  if (options.sshKey) {
    args.push("-i", options.sshKey);
  }
  args.push(`${options.sshUser}@${options.sshHost}`);
  return args;
}

function remoteUploadScript(options, remoteDir) {
  const bucketPath = `${options.bucket}/${options.tag}`;
  return `set -eu
MC_CONFIG_DIR=$(mktemp -d)
trap 'rm -rf "$MC_CONFIG_DIR" "${remoteDir}"' EXIT
set -a
. "${options.remoteEnv}"
set +a
mc alias set rustfs http://127.0.0.1:9000 "$RUSTFS_ACCESS_KEY" "$RUSTFS_SECRET_KEY" >/dev/null
for file in "${remoteDir}"/*; do
  mc cp "$file" "rustfs/${bucketPath}/$(basename "$file")"
done
`;
}

async function verifyPublicFile(url, localPath) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new RustfsSyncError(`回读 ${url} 失败：HTTP ${response.status}`);
  }
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of response.body) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  const localHash = await sha256File(localPath);
  if (hash.digest("hex") !== localHash || bytes !== statSync(localPath).size) {
    throw new RustfsSyncError(`回读 ${basename(localPath)} 与本机不一致`);
  }
  return { bytes, sha256: localHash };
}

export async function syncRustfs(options) {
  if (!options.tag) {
    throw new RustfsSyncError("缺 --tag vX.Y.Z");
  }
  if (options.fromGithub) {
    const downloadDir = mkdtempSync(join(tmpdir(), "openresearch-rustfs-download-"));
    const gh = spawnSync(
      "gh",
      [
        "release",
        "download",
        options.tag,
        "--repo",
        options.githubRepo,
        "--dir",
        downloadDir,
        "--clobber",
      ],
      { stdio: "inherit" },
    );
    if (gh.status !== 0) {
      throw new RustfsSyncError(`gh release download ${options.tag} 失败（退出码 ${gh.status}）`);
    }
    const downloadedAssets = readdirSync(downloadDir)
      .filter((name) => name !== MANIFEST_NAME && name !== CHECKSUMS_NAME)
      .map((name) => join(downloadDir, name));
    options = {
      ...options,
      manifest: join(downloadDir, MANIFEST_NAME),
      assets: options.assets.length > 0 ? options.assets : downloadedAssets,
    };
  }
  if (!options.manifest) {
    throw new RustfsSyncError("缺 --manifest <GitHub 版 latest.json>");
  }
  if (options.assets.length === 0) {
    throw new RustfsSyncError("缺 --assets <安装包> [签名文件 …]");
  }
  for (const path of [options.manifest, ...options.assets]) {
    if (!existsSync(path)) {
      throw new RustfsSyncError(`找不到文件 ${path}`);
    }
  }
  const version = parseVersion(options.tag);
  const sourceManifest = JSON.parse(readFileSync(options.manifest, "utf8"));
  const mirrorManifest = buildRustfsManifest(sourceManifest, options.publicBase, options.tag);
  const localDir = mkdtempSync(join(tmpdir(), "openresearch-rustfs-sync-"));
  const manifestPath = join(localDir, MANIFEST_NAME);
  const outputManifestPath = options.manifestOut ?? manifestPath;
  const checksumsPath = join(localDir, CHECKSUMS_NAME);
  const outputChecksumsPath = options.checksumsOut ?? checksumsPath;
  writeFileSync(outputManifestPath, `${JSON.stringify(mirrorManifest, null, 2)}\n`);
  const uploadFiles = [...options.assets, outputManifestPath];
  const sums = [];
  for (const path of uploadFiles) {
    sums.push(`${await sha256File(path)}  ${basename(path)}`);
  }
  writeFileSync(outputChecksumsPath, `${sums.join("\n")}\n`);
  uploadFiles.push(outputChecksumsPath);

  if (options.dryRun) {
    return {
      version,
      manifestPath: outputManifestPath,
      checksumsPath: outputChecksumsPath,
      uploadFiles,
      urls: uploadFiles.map((path) =>
        publicAssetUrl(options.publicBase, options.tag, basename(path)),
      ),
    };
  }

  if (!options.sshKey) {
    throw new RustfsSyncError("缺 RUSTFS_SSH_KEY 环境变量（本地 Mac 执行，SSH 私钥不进仓库）");
  }
  const remoteDir = execFileSync(
    "ssh",
    [...sshBaseArgs(options), "mktemp -d /tmp/openresearch-rustfs-sync.XXXXXX"],
    { encoding: "utf8" },
  ).trim();
  const rsyncArgs = [
    "-a",
    "--info=progress2",
    "-e",
    `ssh ${sshBaseArgs(options)
      .map((arg) => (arg.includes(" ") ? `"${arg}"` : arg))
      .join(" ")}`,
    ...uploadFiles,
    `${options.sshUser}@${options.sshHost}:${remoteDir}/`,
  ];
  const rsync = spawnSync("rsync", rsyncArgs, { stdio: "inherit" });
  if (rsync.status !== 0) {
    throw new RustfsSyncError(`rsync 上传到服务器失败（退出码 ${rsync.status}）`);
  }
  const upload = spawnSync("ssh", [...sshBaseArgs(options), "bash", "-s"], {
    input: remoteUploadScript(options, remoteDir),
    stdio: "inherit",
  });
  if (upload.status !== 0) {
    throw new RustfsSyncError(`服务器 mc 上传失败（退出码 ${upload.status}）`);
  }
  const verified = [];
  for (const path of uploadFiles) {
    const url = publicAssetUrl(options.publicBase, options.tag, basename(path));
    verified.push({ name: basename(path), ...(await verifyPublicFile(url, path)) });
  }
  return {
    version,
    manifestPath: outputManifestPath,
    checksumsPath: outputChecksumsPath,
    uploadFiles,
    urls: uploadFiles.map((path) =>
      publicAssetUrl(options.publicBase, options.tag, basename(path)),
    ),
    verified,
  };
}

async function main() {
  const say = (line) => console.log(line);
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    const result = await syncRustfs(options);
    say(`RustFS 同步${options.dryRun ? "试跑" : "完成"}：${options.tag}`);
    say(`Bucket：${options.bucket}/${options.tag}`);
    say(`公网前缀：${String(options.publicBase).replace(/\/+$/u, "")}/${options.tag}`);
    for (const url of result.urls) {
      say(`  ${url}`);
    }
    say(`校验和：${result.checksumsPath}`);
    if (result.verified) {
      say(`回读校验：${result.verified.length}/${result.uploadFiles.length} 一致`);
    }
  } catch (error) {
    console.error(`\nRustFS 未同步：${error.message}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}

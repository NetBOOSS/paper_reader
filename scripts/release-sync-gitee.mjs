// 把一次 GitHub Release 同步到 Gitee 镜像（更新下载加速）。GitHub 是唯一权威源：这里只读 GitHub、只写 Gitee。
//
// 用法（仓库根目录；发版脚本会在 GitHub Release 发出后自动调，也可以单独重跑补发）：
//   node scripts/release-sync-gitee.mjs --tag v0.4.5 --repo netboss/OpenResearch \
//        --notes <release-notes.md> --manifest <latest.json> \
//        --assets <latest.json 引用的所有产物> [其他安装包 / 签名附件 …] [--keep 3]
//   node scripts/release-sync-gitee.mjs --tag v0.4.5 --repo netboss/OpenResearch --from-github
//       本机 bundle 没有了（或补发旧版）时用：Release 上的全部附件从 GitHub 下载下来再上传，GitHub 是权威源，下载到的就是权威字节。
//   node scripts/release-sync-gitee.mjs --dry-run --tag v0.4.5 --manifest <latest.json> --assets …
//       只生成并打印 Gitee 版清单，不连网、不要 token（发版试跑用）。
//   node scripts/release-sync-gitee.mjs --tag v0.4.5 --manifest-only --no-rewrite \
//        --manifest <已指向 RustFS 的 latest.json>
//       只把清单上传到 Gitee，附件仍走 RustFS；用于「Gitee 清单 + RustFS 资产」的镜像布局。
//   --api-base / --download-base / --github-api-base / --github-web-base：把地址指到本地假服务器（单测用），发版时不用。
//
// 鉴权：GITEE_TOKEN 环境变量，或 ~/.paper_reader/gitee.token 文件（Personal Access Token，需要 projects 权限；
// 与签名私钥 ~/.paper_reader/updater.key 同样不入库、不打印）。没有 token 直接失败，不会静默跳过。
//
// 步骤：找/建 Release → 由 GitHub 版 latest.json 生成 Gitee 版（只有 platforms.*.url 不同）→ 逐个上传附件，
// 清单最后传 → 走匿名直链回读校验（每个二进制附件逐字节，清单除 url 外全等）→ 核对 latest 别名指向本次版本 → 滚动清理只留最近 N 版。
// 任何一步失败：非零退出，打印补发命令。Gitee 上可能留下半成品 Release，重跑会覆盖同名附件。
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

export const DEFAULT_GITEE_REPO = "netboss/OpenResearch";
export const DEFAULT_GITHUB_REPO = "NetBOOSS/OpenResearch";
export const DEFAULT_KEEP = 3;
export const GITEE_API = "https://gitee.com/api/v5";
export const GITEE_WEB = "https://gitee.com";
export const GITHUB_API = "https://api.github.com";
export const TOKEN_FILE = join(homedir(), ".paper_reader", "gitee.token");
export const MANIFEST_NAME = "latest.json";

const SEMVER = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;
const UPLOAD_TIMEOUT_MS = 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;

/** 同步失败。message 是给主理人看的一句话，已经不含 token。 */
export class SyncError extends Error {
  constructor(message) {
    super(message);
    this.name = "SyncError";
  }
}

export function parseRepo(slug) {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(slug ?? "");
  if (!match) {
    throw new SyncError(`--repo 要写成 owner/repo，收到的是「${slug}」`);
  }
  return { owner: match[1], repo: match[2] };
}

export function parseVersion(tag) {
  const match = SEMVER.exec(tag ?? "");
  if (!match) {
    throw new SyncError(`--tag 要写成 vX.Y.Z（可带 -预发布 后缀），收到的是「${tag}」`);
  }
  return match[1];
}

/** 镜像上的附件地址：按版本定死（不用 latest 别名），清单永远指向自己那版的字节。 */
export function mirrorAssetUrl(repo, tag, file) {
  return `${GITEE_WEB}/${repo.owner}/${repo.repo}/releases/download/${tag}/${file}`;
}

/**
 * 由 GitHub 版清单生成 Gitee 版：整份复制，只把每个平台的 url 换成镜像地址。
 * 文件名沿用 GitHub 地址里的（签名是为这个名字打的，改了验签就不过）；地址里的版本就是清单 version。
 */
export function buildMirrorManifest(githubManifest, repo) {
  if (!githubManifest || typeof githubManifest !== "object" || Array.isArray(githubManifest)) {
    throw new SyncError("GitHub 版 latest.json 不是一个 JSON 对象");
  }
  const { version, platforms } = githubManifest;
  if (typeof version !== "string" || !platforms || typeof platforms !== "object") {
    throw new SyncError("GitHub 版 latest.json 缺 version 或 platforms");
  }
  const tag = `v${version}`;
  const mirror = structuredClone(githubManifest);
  for (const [target, entry] of Object.entries(platforms)) {
    if (!entry || typeof entry.url !== "string") {
      throw new SyncError(`清单里平台 ${target} 没有 url`);
    }
    let file = "";
    try {
      file = basename(new URL(entry.url).pathname);
    } catch {
      throw new SyncError(`清单里平台 ${target} 的 url 不是合法地址：${entry.url}`);
    }
    if (!file || file === "/") {
      throw new SyncError(`清单里平台 ${target} 的 url 没有文件名：${entry.url}`);
    }
    mirror.platforms[target].url = mirrorAssetUrl(repo, tag, file);
  }
  return mirror;
}

/** 两份清单的差异路径（如 platforms.darwin-aarch64.url）；`ignore` 是允许不同的精确路径集合。 */
export function manifestDifferences(left, right, ignore = new Set(), path = "") {
  if (left === right) {
    return [];
  }
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return [path];
  }
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  const diffs = [];
  for (const key of keys) {
    const child = path === "" ? key : `${path}.${key}`;
    if (ignore.has(child)) {
      continue;
    }
    diffs.push(...manifestDifferences(left[key], right[key], ignore, child));
  }
  return diffs;
}

/** 清单里所有平台的 url 路径（深比较时只有这些允许不同）。 */
export function platformUrlPaths(manifest) {
  return new Set(Object.keys(manifest?.platforms ?? {}).map((target) => `platforms.${target}.url`));
}

/** token：环境变量优先，其次 ~/.paper_reader/gitee.token（与签名私钥同一目录、同样不入库）。 */
export function loadToken(env = process.env) {
  const fromEnv = env.GITEE_TOKEN?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  if (existsSync(TOKEN_FILE)) {
    return readFileSync(TOKEN_FILE, "utf8").trim() || null;
  }
  return null;
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 报错文案里绝不能带 token。 */
function scrub(text, token) {
  return token ? String(text).split(token).join("***") : String(text);
}

function describeHttpError(what, status, bodyText, token) {
  const snippet = scrub(bodyText ?? "", token)
    .replace(/\s+/gu, " ")
    .slice(0, 300);
  return `${what}：HTTP ${status}${snippet ? ` ${snippet}` : ""}`;
}

async function readText(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/**
 * Gitee OpenAPI 的 JSON 调用。token 只进 query（GET/DELETE）或表单（POST），不进日志。
 * `ctx` 带 fetch（测试换成打到本地假服务器的那一个）。
 */
async function giteeApi(ctx, { method, path, body, query = {} }) {
  const url = new URL(`${ctx.apiBase}${path}`);
  for (const [key, value] of Object.entries({ ...query, access_token: ctx.token })) {
    url.searchParams.set(key, value);
  }
  const headers = { Accept: "application/json" };
  let payload = body;
  if (body !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(body).toString();
  }
  const response = await ctx.fetch(url, { method, headers, body: payload });
  const text = await readText(response);
  return {
    status: response.status,
    ok: response.ok,
    text,
    json: response.ok ? safeJson(text) : null,
  };
}

async function expectOk(result, what, token) {
  if (!result.ok) {
    throw new SyncError(describeHttpError(what, result.status, result.text, token));
  }
  if (result.json === null) {
    throw new SyncError(`${what}：响应不是 JSON（${scrub(result.text, token).slice(0, 120)}）`);
  }
  return result.json;
}

/** 流式算 sha256（53 MB 的 DMG 不整个读进内存）。 */
async function sha256Of(stream) {
  const hash = createHash("sha256");
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function sha256File(path) {
  return sha256Of(createReadStream(path));
}

/** 走匿名直链下载（与 updater 同一条路：两次 302 到 CDN），算 sha256 和字节数；不带任何 cookie / token。 */
async function fetchAnonymousDigest(fetchImpl, url) {
  const response = await fetchImpl(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new SyncError(`回读 ${url} 失败：HTTP ${response.status}`);
  }
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of response.body) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

async function fetchAnonymousJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(60_000),
    headers: { Accept: "application/json" },
  });
  const text = await readText(response);
  if (!response.ok) {
    throw new SyncError(`回读 ${url} 失败：HTTP ${response.status}`);
  }
  const json = safeJson(text);
  if (json === null) {
    throw new SyncError(`回读 ${url}：不是 JSON`);
  }
  return { json, text };
}

/** 比 tag 的新旧：按数字位逐个比；同号时预发布版比正式版旧。 */
export function compareTags(a, b) {
  const parts = (tag) => {
    const [core, pre] = parseVersion(tag).split("-");
    return { nums: core.split(".").map(Number), pre };
  };
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < 3; index += 1) {
    if (left.nums[index] !== right.nums[index]) {
      return left.nums[index] - right.nums[index];
    }
  }
  if (left.pre === right.pre) {
    return 0;
  }
  if (left.pre === undefined) {
    return 1;
  }
  if (right.pre === undefined) {
    return -1;
  }
  return left.pre < right.pre ? -1 : 1;
}

async function repoDefaultBranch(ctx) {
  const result = await giteeApi(ctx, {
    method: "GET",
    path: `/repos/${ctx.repo.owner}/${ctx.repo.repo}`,
  });
  const repo = await expectOk(
    result,
    `读仓库 ${ctx.repo.owner}/${ctx.repo.repo} 失败（仓库不存在或是私有？镜像必须是公开仓库）`,
    ctx.token,
  );
  return typeof repo.default_branch === "string" && repo.default_branch
    ? repo.default_branch
    : "master";
}

async function findReleaseByTag(ctx, tag) {
  const result = await giteeApi(ctx, {
    method: "GET",
    path: `/repos/${ctx.repo.owner}/${ctx.repo.repo}/releases/tags/${encodeURIComponent(tag)}`,
  });
  // 没有 Release 的 tag：接口文档说 404，真实 Gitee 实测是 200 + 正文 "null"（2026-12-30 首次回填时碰到）。
  if (result.status === 404 || (result.ok && /^null$/u.test(result.text.trim()))) {
    return null;
  }
  return expectOk(result, `查 Gitee 上的 Release ${tag} 失败`, ctx.token);
}

async function createRelease(ctx, tag, notes) {
  const result = await giteeApi(ctx, {
    method: "POST",
    path: `/repos/${ctx.repo.owner}/${ctx.repo.repo}/releases`,
    body: {
      tag_name: tag,
      name: tag,
      body: notes,
      prerelease: "false",
      target_commitish: ctx.defaultBranch,
    },
  });
  return expectOk(result, `在 Gitee 上创建 Release ${tag} 失败`, ctx.token);
}

async function listAttachments(ctx, releaseId) {
  const result = await giteeApi(ctx, {
    method: "GET",
    path: `/repos/${ctx.repo.owner}/${ctx.repo.repo}/releases/${releaseId}/attach_files`,
    query: { per_page: 100 },
  });
  const list = await expectOk(result, `列 Release ${ctx.tag} 的附件失败`, ctx.token);
  if (!Array.isArray(list)) {
    throw new SyncError(`列 Release ${ctx.tag} 的附件：响应不是数组`);
  }
  return list;
}

async function deleteAttachment(ctx, releaseId, attachment) {
  const result = await giteeApi(ctx, {
    method: "DELETE",
    path: `/repos/${ctx.repo.owner}/${ctx.repo.repo}/releases/${releaseId}/attach_files/${attachment.id}`,
  });
  if (!result.ok) {
    throw new SyncError(
      describeHttpError(
        `删除旧附件 ${attachment.name} 失败`,
        result.status,
        result.text,
        ctx.token,
      ),
    );
  }
}

/** multipart 上传：file + access_token 都放表单（官方 gitee-release-cli 的做法）。手工拼 body，保证带 Content-Length。 */
async function uploadAttachment(ctx, releaseId, path) {
  const boundary = `----OpenResearch${randomUUID()}`;
  const name = basename(path);
  const prefix = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    "utf8",
  );
  const suffix = Buffer.from(
    `\r\n--${boundary}\r\nContent-Disposition: form-data; name="access_token"\r\n\r\n${ctx.token}\r\n--${boundary}--\r\n`,
    "utf8",
  );
  const body = Buffer.concat([prefix, readFileSync(path), suffix]);
  const url = `${ctx.apiBase}/repos/${ctx.repo.owner}/${ctx.repo.repo}/releases/${releaseId}/attach_files`;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await ctx.fetch(url, {
        method: "POST",
        body,
        headers: {
          Accept: "application/json",
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(body.length),
        },
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      const text = await readText(response);
      if (!response.ok) {
        throw new SyncError(
          describeHttpError(`上传 ${name} 失败`, response.status, text, ctx.token),
        );
      }
      return safeJson(text) ?? { name };
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }
  throw lastError;
}

/**
 * 从 GitHub Release 下载权威产物到 dir（本机 bundle 没有了 / 补发旧版时用）。
 * 按 GitHub API 的附件清单下载，核对字节数与（若提供）sha256 摘要；GitHub 是权威源，不做二次比对。
 */
export async function downloadFromGitHub({
  githubRepo,
  tag,
  dir,
  log = () => {},
  fetchImpl = fetch,
  apiBase = GITHUB_API,
  webBase = "https://github.com",
  githubToken,
}) {
  const [ghOwner, ghRepo] = githubRepo.split("/");
  mkdirSync(dir, { recursive: true });
  const meta = await fetchImpl(`${apiBase}/repos/${ghOwner}/${ghRepo}/releases/tags/${tag}`, {
    headers: {
      Accept: "application/vnd.github+json",
      ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  if (!meta.ok) {
    throw new SyncError(
      `读 GitHub Release ${tag} 失败：HTTP ${meta.status}（仓库是私有的？--from-github 需要公开仓库）`,
    );
  }
  const release = await meta.json();
  const wanted = (release.assets ?? []).filter((asset) => asset.name);
  if (wanted.length === 0) {
    throw new SyncError(`GitHub Release ${tag} 上没有附件`);
  }
  if (!wanted.some((asset) => asset.name === MANIFEST_NAME)) {
    throw new SyncError(`GitHub Release ${tag} 上没有 ${MANIFEST_NAME}`);
  }
  const paths = {};
  for (const asset of wanted) {
    const target = join(dir, asset.name);
    const started = Date.now();
    log(`  下载 ${asset.name}（${asset.size} 字节）…`);
    const response = await fetchImpl(
      `${webBase}/${ghOwner}/${ghRepo}/releases/download/${tag}/${encodeURIComponent(asset.name)}`,
      { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) },
    );
    if (!response.ok || !response.body) {
      throw new SyncError(`下载 GitHub 附件 ${asset.name} 失败：HTTP ${response.status}`);
    }
    const hash = createHash("sha256");
    let bytes = 0;
    const out = createWriteStream(target);
    for await (const chunk of response.body) {
      hash.update(chunk);
      bytes += chunk.length;
      if (!out.write(chunk)) {
        await new Promise((resolve) => out.once("drain", resolve));
      }
    }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
    if (bytes !== asset.size) {
      throw new SyncError(`${asset.name} 下载不完整：${bytes} 字节，GitHub 记录 ${asset.size}`);
    }
    const digest = typeof asset.digest === "string" ? asset.digest.replace(/^sha256:/u, "") : null;
    const sha256 = hash.digest("hex");
    if (digest && digest !== sha256) {
      throw new SyncError(`${asset.name} 的 sha256 与 GitHub 记录的不一致`);
    }
    log(
      `  ${asset.name}：${bytes} 字节，sha256 ${sha256.slice(0, 12)}…，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
    paths[asset.name] = target;
  }
  return {
    manifestPath: paths[MANIFEST_NAME],
    assets: Object.keys(paths)
      .filter((name) => name !== MANIFEST_NAME)
      .map((name) => paths[name]),
  };
}

/**
 * 同步主体。任何失败抛 SyncError（文案不含 token）。返回每一步的结果，CLI 打摘要、测试做断言。
 * `fetchImpl` 可替换（测试打到本地假 Gitee）；`tmpDir` 放生成的镜像清单。
 */
export async function syncMirror(options) {
  const {
    repo,
    tag,
    notes = "",
    keep = DEFAULT_KEEP,
    apiBase = GITEE_API,
    downloadBase = GITEE_WEB,
    fetchImpl = fetch,
    log = () => {},
    tmpDir,
  } = options;
  const version = parseVersion(tag);
  if (!Number.isInteger(keep) || keep < 1) {
    throw new SyncError(`--keep 至少是 1，收到的是 ${keep}`);
  }
  const token = options.token ?? loadToken();
  if (!token) {
    throw new SyncError(
      `没有 Gitee token：设 GITEE_TOKEN 环境变量，或把 Personal Access Token（projects 权限）放到 ${TOKEN_FILE}`,
    );
  }
  const ctx = {
    repo,
    tag,
    token,
    apiBase,
    downloadBase,
    fetch: fetchImpl,
    defaultBranch: "master",
  };

  const githubManifest = safeJson(readFileSync(options.manifestPath, "utf8"));
  if (githubManifest === null) {
    throw new SyncError(`${options.manifestPath} 不是合法 JSON`);
  }
  if (githubManifest.version !== version) {
    throw new SyncError(`清单里的版本 ${githubManifest.version} 和 --tag ${tag} 对不上`);
  }
  if (!options.manifestOnly) {
    for (const path of options.assets) {
      if (!existsSync(path)) {
        throw new SyncError(`找不到产物 ${path}`);
      }
    }
    const assetNames = options.assets.map((path) => basename(path));
    if (new Set(assetNames).size !== assetNames.length) {
      throw new SyncError("--assets 里有同名文件，Gitee 附件名必须唯一");
    }
    const manifestFiles = expectedAssetNames(githubManifest);
    for (const name of manifestFiles) {
      if (!assetNames.includes(name)) {
        throw new SyncError(`--assets 缺清单引用的产物 ${name}`);
      }
    }
  }
  const mirror = options.noRewrite ? githubManifest : buildMirrorManifest(githubManifest, repo);
  const mirrorText = `${JSON.stringify(mirror, null, 2)}\n`;
  const manifestPath = join(tmpDir, MANIFEST_NAME);
  writeFileSync(manifestPath, mirrorText);
  log(
    `镜像清单已生成：${Object.values(mirror.platforms)
      .map((entry) => entry.url)
      .join("，")}`,
  );

  ctx.defaultBranch = await repoDefaultBranch(ctx);
  let release = await findReleaseByTag(ctx, tag);
  const created = release === null;
  if (release === null) {
    release = await createRelease(ctx, tag, notes);
    log(`已创建 Gitee Release ${tag}（id ${release.id}，目标分支 ${ctx.defaultBranch}）`);
  } else {
    log(`Gitee Release ${tag} 已存在（id ${release.id}），覆盖同名附件`);
  }
  if (!release?.id) {
    throw new SyncError("Gitee 没有返回 Release id");
  }

  const uploads = options.manifestOnly
    ? [{ path: manifestPath, kind: "manifest" }]
    : [
        ...options.assets.map((path) => ({ path, kind: "bytes" })),
        { path: manifestPath, kind: "manifest" },
      ];
  const uploaded = [];
  for (const { path } of uploads) {
    const name = basename(path);
    const existing = (await listAttachments(ctx, release.id)).filter(
      (attachment) => attachment.name === name,
    );
    for (const attachment of existing) {
      await deleteAttachment(ctx, release.id, attachment);
      log(`  已删除旧附件 ${name}`);
    }
    await uploadAttachment(ctx, release.id, path);
    log(`  已上传 ${name}`);
    uploaded.push(name);
  }

  // 回读校验：走匿名直链（updater 同一条路）。每个二进制附件逐字节（sha256），清单除 url 外全等。
  const verified = [];
  for (const { path, kind } of uploads) {
    const name = basename(path);
    const url = `${downloadBase}/${repo.owner}/${repo.repo}/releases/download/${tag}/${name}`;
    if (kind === "bytes") {
      const [local, remote] = await Promise.all([
        sha256File(path),
        fetchAnonymousDigest(fetchImpl, url),
      ]);
      if (remote.sha256 !== local) {
        throw new SyncError(
          `回读 ${name} 的 sha256 与本机不一致（镜像 ${remote.sha256.slice(0, 12)}…，本机 ${local.slice(0, 12)}…）`,
        );
      }
      log(`  回读一致：${name}（${remote.bytes} 字节）`);
    } else {
      const [local, { text }] = await Promise.all([
        sha256File(path),
        fetchAnonymousJson(fetchImpl, url),
      ]);
      const remote = createHash("sha256").update(text).digest("hex");
      if (remote !== local) {
        throw new SyncError(
          `回读 ${MANIFEST_NAME} 的 sha256 与生成的镜像清单不一致（镜像 ${remote.slice(0, 12)}…，本机 ${local.slice(0, 12)}…）`,
        );
      }
      if (text.trim() !== mirrorText.trim()) {
        throw new SyncError(`回读的 ${MANIFEST_NAME} 与生成的镜像清单不是同一份`);
      }
      log(`  回读一致：${MANIFEST_NAME}（sha256 一致）`);
    }
    verified.push(name);
  }

  // latest 别名必须解析到本次版本：否则 Gitee 上有更新的 Release 把别名抢走了，更新器会拿到别的清单。
  const aliasUrl = `${downloadBase}/${repo.owner}/${repo.repo}/releases/download/latest/${MANIFEST_NAME}`;
  let alias;
  try {
    alias = (await fetchAnonymousJson(fetchImpl, aliasUrl)).json;
  } catch (error) {
    throw new SyncError(`latest 别名（${aliasUrl}）读不到清单：${error.message}`);
  }
  if (alias?.version !== version) {
    throw new SyncError(
      `latest 别名指向 ${alias?.version ?? "?"}，不是本次的 ${version}：Gitee 上有更新的 Release？`,
    );
  }
  log(`latest 别名已指向 ${tag}`);

  // 滚动清理：只留最近 keep 个（含本次），更旧的删掉。只碰 vX.Y.Z 形式的 Release，别的名字不动。
  const listResult = await giteeApi(ctx, {
    method: "GET",
    path: `/repos/${repo.owner}/${repo.repo}/releases`,
    query: { per_page: 100, direction: "desc" },
  });
  const releases = await expectOk(listResult, "列 Gitee Release 失败", token);
  if (!Array.isArray(releases)) {
    throw new SyncError("列 Gitee Release：响应不是数组");
  }
  const older = releases
    .filter(
      (entry) =>
        typeof entry?.tag_name === "string" &&
        SEMVER.test(entry.tag_name) &&
        entry.tag_name !== tag,
    )
    .sort((left, right) => compareTags(right.tag_name, left.tag_name));
  const deleted = [];
  for (const entry of older.slice(Math.max(0, keep - 1))) {
    const result = await giteeApi(ctx, {
      method: "DELETE",
      path: `/repos/${repo.owner}/${repo.repo}/releases/${entry.id}`,
    });
    if (!result.ok) {
      throw new SyncError(
        describeHttpError(`清理旧版 ${entry.tag_name} 失败`, result.status, result.text, token),
      );
    }
    deleted.push(entry.tag_name);
    log(`  已清理旧版 ${entry.tag_name}`);
  }

  return { releaseId: release.id, created, uploaded, verified, deleted, mirror };
}

export function parseArgs(argv) {
  const options = {
    repo: DEFAULT_GITEE_REPO,
    githubRepo: DEFAULT_GITHUB_REPO,
    keep: DEFAULT_KEEP,
    fromGithub: false,
    dryRun: false,
    dir: null,
    apiBase: undefined,
    downloadBase: undefined,
    githubApiBase: undefined,
    githubWebBase: undefined,
    assets: [],
    tag: null,
    notes: null,
    manifest: null,
    manifestOnly: false,
    noRewrite: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length || argv[index].startsWith("--")) {
        throw new SyncError(`${arg} 后面少了一个值`);
      }
      return argv[index];
    };
    switch (arg) {
      case "--repo":
        options.repo = next();
        break;
      case "--tag":
        options.tag = next();
        break;
      case "--notes":
        options.notes = next();
        break;
      case "--manifest":
        options.manifest = next();
        break;
      case "--manifest-only":
        options.manifestOnly = true;
        break;
      case "--no-rewrite":
        options.noRewrite = true;
        break;
      case "--keep":
        options.keep = Number(next());
        break;
      case "--github-repo":
        options.githubRepo = next();
        break;
      case "--dir":
        options.dir = next();
        break;
      case "--api-base":
        options.apiBase = next();
        break;
      case "--download-base":
        options.downloadBase = next();
        break;
      case "--github-api-base":
        options.githubApiBase = next();
        break;
      case "--github-web-base":
        options.githubWebBase = next();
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
        // 让外层 for 的 index += 1 落在下一个 --参数 上，而不是跳过它。
        index -= 1;
        break;
      }
      default:
        throw new SyncError(`不认识的参数 ${arg}（用法见文件头部注释）`);
    }
  }
  return options;
}

export function rerunCommand(options) {
  const parts = [
    "node scripts/release-sync-gitee.mjs",
    `--tag ${options.tag}`,
    `--repo ${options.repo}`,
    "--from-github",
  ];
  if (options.keep !== DEFAULT_KEEP) {
    parts.push(`--keep ${options.keep}`);
  }
  return parts.join(" ");
}

/** 清单里每个平台要下载的文件名；这些是更新链路的必需产物。 */
function expectedAssetNames(githubManifest) {
  const platforms = githubManifest?.platforms;
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
    throw new SyncError("清单里没有 platforms 对象");
  }
  const names = [];
  for (const [target, entry] of Object.entries(platforms)) {
    if (!entry || typeof entry.url !== "string") {
      throw new SyncError(`清单里平台 ${target} 没有 url`);
    }
    let name;
    try {
      name = basename(new URL(entry.url).pathname);
    } catch {
      throw new SyncError(`清单里平台 ${target} 的 url 不是合法地址：${entry.url}`);
    }
    if (!name || name === "/") {
      throw new SyncError(`清单里平台 ${target} 的 url 没有文件名：${entry.url}`);
    }
    names.push(name);
  }
  if (names.length === 0) {
    throw new SyncError("清单里没有任何平台的下载地址");
  }
  return [...new Set(names)];
}

function readManifest(path) {
  const manifest = safeJson(readFileSync(path, "utf8"));
  if (manifest === null) {
    throw new SyncError(`${path} 不是合法 JSON`);
  }
  return manifest;
}

async function main() {
  const say = (line) => console.log(line);
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    const repo = parseRepo(options.repo);
    if (!options.tag) {
      throw new SyncError("缺 --tag vX.Y.Z");
    }
    const version = parseVersion(options.tag);
    if (options.dryRun) {
      if (!options.manifest) {
        throw new SyncError("--dry-run 需要 --manifest <GitHub 版 latest.json>");
      }
      const githubManifest = readManifest(options.manifest);
      if (githubManifest.version !== version) {
        throw new SyncError(
          `清单里的版本 ${githubManifest.version} 和 --tag ${options.tag} 对不上`,
        );
      }
      if (!options.manifestOnly) {
        for (const path of options.assets) {
          if (!existsSync(path)) {
            throw new SyncError(`找不到产物 ${path}`);
          }
        }
        const assetNames = options.assets.map((path) => basename(path));
        if (new Set(assetNames).size !== assetNames.length) {
          throw new SyncError("--assets 里有同名文件，Gitee 附件名必须唯一");
        }
        const manifestFiles = expectedAssetNames(githubManifest);
        for (const name of manifestFiles) {
          if (!assetNames.includes(name)) {
            throw new SyncError(`--assets 缺清单引用的产物 ${name}`);
          }
        }
      }
      const mirror = options.noRewrite ? githubManifest : buildMirrorManifest(githubManifest, repo);
      say("试跑：Gitee 版清单（没有连 Gitee，GitHub 是权威源）");
      say(`版本：${version}`);
      say(`镜像仓库：${repo.owner}/${repo.repo}`);
      for (const [target, entry] of Object.entries(mirror.platforms)) {
        say(`平台 ${target}：${entry.url}`);
      }
      const uploadPaths = options.manifestOnly
        ? [options.manifest]
        : [...options.assets, options.manifest];
      say(`附件 ${uploadPaths.length} 个（latest.json 最后上传）：`);
      for (const path of uploadPaths) {
        const name = basename(path);
        const bytes = statSync(path).size;
        const digest = await sha256File(path);
        say(`  ${name}：${bytes} 字节，sha256 ${digest}`);
      }
      say("校验计划：附件上传后匿名回读 sha256；latest.json 与生成的清单逐字节一致");
      say(JSON.stringify(mirror, null, 2));
      return;
    }
    if (options.fromGithub) {
      const dir = options.dir ?? mkdtempSync(join(tmpdir(), "openresearch-gitee-sync-"));
      say(`从 GitHub Release ${options.tag} 下载权威产物到 ${dir}`);
      const files = await downloadFromGitHub({
        githubRepo: options.githubRepo,
        tag: options.tag,
        dir,
        log: say,
        apiBase: options.githubApiBase,
        webBase: options.githubWebBase,
        githubToken: process.env.GITHUB_TOKEN,
      });
      options.manifest = files.manifestPath;
      options.assets = files.assets;
    }
    if (!options.manifest || (!options.manifestOnly && options.assets.length === 0)) {
      throw new SyncError(
        `需要 --manifest <latest.json> 和至少一个 --assets <产物>（或 --from-github）`,
      );
    }
    const githubManifest = readManifest(options.manifest);
    if (githubManifest.version !== version) {
      throw new SyncError(`清单里的版本 ${githubManifest.version} 和 --tag ${options.tag} 对不上`);
    }
    if (!options.manifestOnly) {
      const assetNames = options.assets.map((path) => basename(path));
      if (new Set(assetNames).size !== assetNames.length) {
        throw new SyncError("--assets 里有同名文件，Gitee 附件名必须唯一");
      }
      const expected = expectedAssetNames(githubManifest);
      for (const name of expected) {
        if (!assetNames.includes(name)) {
          throw new SyncError(`--assets 缺清单引用的产物 ${name}`);
        }
      }
    }
    say(
      `同步到 Gitee 镜像 ${repo.owner}/${repo.repo}：${options.tag}（GitHub 是权威源，这一步只写 Gitee）`,
    );
    const tmpDir = mkdtempSync(join(tmpdir(), "openresearch-gitee-manifest-"));
    const result = await syncMirror({
      repo,
      tag: options.tag,
      notes: options.notes ? readFileSync(options.notes, "utf8") : "",
      keep: options.keep,
      manifestPath: options.manifest,
      manifestOnly: options.manifestOnly,
      noRewrite: options.noRewrite,
      assets: options.assets,
      tmpDir,
      apiBase: options.apiBase,
      downloadBase: options.downloadBase,
      log: say,
    });
    say(
      `Gitee 镜像已同步：${options.tag}（Release id ${result.releaseId}${result.created ? "，新建" : "，已有"}；` +
        `上传 ${result.uploaded.length} 个附件，回读校验 ${result.verified.length}/${result.uploaded.length} 一致；` +
        `清理旧版 ${result.deleted.length} 个，保留最近 ${options.keep} 版）`,
    );
  } catch (error) {
    console.error(`\n镜像未同步：${error.message}`);
    if (options?.tag && !options?.dryRun) {
      console.error(
        `补发（从 GitHub 拉权威产物，不依赖本机 bundle；若 Gitee 上留着半成品 Release ${options.tag}，重跑会覆盖同名附件）：`,
      );
      console.error(`  ${rerunCommand(options)}`);
    }
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}

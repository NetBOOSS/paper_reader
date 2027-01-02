// @vitest-environment node
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * Gitee 镜像同步脚本（scripts/release-sync-gitee.mjs）对着一个假的 Gitee 跑一遍：
 * OpenAPI 的几条路由、两次 302 的匿名下载链、token 校验都按真实行为模拟（见 docs/design/更新下载加速-Gitee镜像.md 的实测）。
 * 真实 Gitee 上的首次同步要等 GITEE_TOKEN；这里守住的是逻辑：顺序、逐字节校验、latest 别名、滚动清理、失败必须大声。
 */
const SCRIPT = resolve(process.cwd(), "scripts/release-sync-gitee.mjs");
const TOKEN = "test-token-xyz";
const OWNER = "netboss";
const REPO = "OpenResearch";
const TAR = "OpenResearch.app.tar.gz";
const SIG = `${TAR}.sig`;
const DMG = "OpenResearch_0.4.5_aarch64.dmg";
const WINDOWS_EXE = "OpenResearch_0.4.5_x64-setup.exe";
const WINDOWS_SIG = `${WINDOWS_EXE}.sig`;
const EXTRA = "checksums.txt";

interface Attachment {
  id: number;
  name: string;
  data: Buffer;
}

interface FakeRelease {
  id: number;
  tag_name: string;
  name: string;
  body: string;
  prerelease: boolean;
  target_commitish: string;
  attachments: Attachment[];
  deleted: boolean;
}

function versionOf(tag: string): number[] {
  return tag.replace(/^v/u, "").split("-")[0].split(".").map(Number);
}

/** 假 Gitee + 假 GitHub（同一个端口）。记下每个请求，用例据此断言顺序与鉴权。 */
class FakeHosts {
  releases: FakeRelease[] = [];
  requests: {
    method: string;
    url: string;
    token: string | null;
    authorization: string | null;
  }[] = [];
  uploads: { release: string; name: string }[] = [];
  nextId = 1000;
  corruptTar = false;
  corruptAsset: string | null = null;
  manifestVersionOverride: string | null = null;
  githubAssets: Record<string, Buffer> = {};
  githubSizeOffset = 0;
  server: Server | null = null;
  base = "";

  seed(tag: string, names: string[] = []): FakeRelease {
    const release: FakeRelease = {
      id: this.nextId++,
      tag_name: tag,
      name: tag,
      body: "",
      prerelease: false,
      target_commitish: "master",
      attachments: names.map((name) => ({
        id: this.nextId++,
        name,
        // 预置的 latest.json 得是一份能解析的清单（版本就是该 Release 的），否则 latest 别名测试测不到版本比对。
        data:
          name === "latest.json"
            ? Buffer.from(JSON.stringify(githubManifest(tag.replace(/^v/u, ""))))
            : Buffer.from(`stale:${name}`),
      })),
      deleted: false,
    };
    this.releases.push(release);
    return release;
  }

  live(): FakeRelease[] {
    return this.releases.filter((release) => !release.deleted);
  }

  releaseByTag(tag: string): FakeRelease | undefined {
    return this.live().find((release) => release.tag_name === tag);
  }

  attachment(tag: string, name: string): Attachment | undefined {
    return this.releaseByTag(tag)?.attachments.find((entry) => entry.name === name);
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        res.statusCode = 500;
        res.end(String(error));
      });
    });
    await new Promise<void>((done) => this.server!.listen(0, "127.0.0.1", done));
    const address = this.server!.address();
    if (address === null || typeof address === "string") {
      throw new Error("no port");
    }
    this.base = `http://127.0.0.1:${address.port}`;
    return this.base;
  }

  stop(): void {
    this.server?.close();
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /** 用 undici 的 Request.formData() 解 multipart：file + access_token 两个字段。 */
  private async multipart(
    req: IncomingMessage,
  ): Promise<{ fields: Record<string, string>; file: Attachment | null }> {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value && !["host", "connection", "content-length", "transfer-encoding"].includes(key)) {
        headers.set(key, Array.isArray(value) ? value.join(",") : value);
      }
    }
    const init = {
      method: "POST",
      headers,
      body: Readable.toWeb(req) as unknown as BodyInit,
      duplex: "half",
    };
    const form = await new Request("http://local/upload", init).formData();
    const fields: Record<string, string> = {};
    let file: Attachment | null = null;
    for (const [key, value] of form.entries()) {
      if (typeof value === "string") {
        fields[key] = value;
      } else {
        file = { id: 0, name: value.name, data: Buffer.from(await value.arrayBuffer()) };
      }
    }
    return { fields, file };
  }

  private json(res: ServerResponse, status: number, payload: unknown): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(payload));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.base);
    const method = req.method ?? "GET";
    const queryToken = url.searchParams.get("access_token");
    this.requests.push({
      method,
      url: `${url.pathname}${url.search}`,
      token: queryToken,
      authorization: (req.headers.authorization as string | undefined) ?? null,
    });

    // —— 假 GitHub：/gh-api 与 /gh（302 到 /gh-cdn，走一遍重定向）——
    if (url.pathname === `/gh-api/repos/NetBOOSS/OpenResearch/releases/tags/v0.4.5`) {
      this.json(res, 200, {
        tag_name: "v0.4.5",
        assets: Object.entries(this.githubAssets).map(([name, data]) => ({
          name,
          size: data.length + this.githubSizeOffset,
          digest: `sha256:${createHash("sha256").update(data).digest("hex")}`,
        })),
      });
      return;
    }
    const ghDownload = /^\/gh\/NetBOOSS\/OpenResearch\/releases\/download\/v0\.4\.5\/(.+)$/u.exec(
      url.pathname,
    );
    if (ghDownload) {
      res.statusCode = 302;
      res.setHeader("Location", `/gh-cdn/${encodeURIComponent(ghDownload[1])}`);
      res.end();
      return;
    }
    if (url.pathname.startsWith("/gh-cdn/")) {
      const name = decodeURIComponent(url.pathname.slice("/gh-cdn/".length));
      const data = this.githubAssets[name];
      if (!data) {
        this.json(res, 404, { message: "404 Not Found" });
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Length", String(data.length));
      res.end(data);
      return;
    }

    // —— 匿名下载链（Gitee 网页路由）：/releases/download/<tag>/<name> → /attach_files/<id>/download/<name> → /cdn/<id>/<name> ——
    const download = new RegExp(`^/${OWNER}/${REPO}/releases/download/([^/]+)/(.+)$`, "u").exec(
      url.pathname,
    );
    if (download) {
      const [, tag, name] = download;
      const release =
        tag === "latest"
          ? [...this.live()].sort((a, b) => {
              const left = versionOf(a.tag_name);
              const right = versionOf(b.tag_name);
              return right[0] - left[0] || right[1] - left[1] || right[2] - left[2];
            })[0]
          : this.releaseByTag(tag);
      const attachment = release?.attachments.find((entry) => entry.name === name);
      if (!release || !attachment) {
        this.json(res, 404, { status: 404, data: null, message: "404 Not Found" });
        return;
      }
      res.statusCode = 302;
      res.setHeader("Location", `/${OWNER}/${REPO}/attach_files/${attachment.id}/download/${name}`);
      res.setHeader("Cache-Control", "no-cache");
      res.end();
      return;
    }
    const attachHop = new RegExp(`^/${OWNER}/${REPO}/attach_files/(\\d+)/download/(.+)$`, "u").exec(
      url.pathname,
    );
    if (attachHop) {
      res.statusCode = 302;
      res.setHeader("Location", `/cdn/${attachHop[1]}/${attachHop[2]}?token=signed`);
      res.setHeader("Cache-Control", "no-cache");
      res.end();
      return;
    }
    const cdn = /^\/cdn\/(\d+)\/(.+)$/u.exec(url.pathname);
    if (cdn) {
      const attachment = this.releases
        .flatMap((release) => release.attachments)
        .find((entry) => String(entry.id) === cdn[1]);
      if (!attachment) {
        this.json(res, 404, { message: "404 Not Found" });
        return;
      }
      let data = attachment.data;
      if (this.manifestVersionOverride && attachment.name === "latest.json") {
        data = Buffer.from(
          JSON.stringify({
            ...JSON.parse(data.toString("utf8")),
            version: this.manifestVersionOverride,
          }),
        );
      }
      res.statusCode = 200;
      res.setHeader("Content-Length", String(data.length));
      res.setHeader("Cache-Control", "max-age=2592000");
      res.end(data);
      return;
    }

    // —— OpenAPI：鉴权后按路由 ——
    if (!url.pathname.startsWith(`/api/v5/repos/${OWNER}/${REPO}`)) {
      this.json(res, 404, { message: "404 Not Found" });
      return;
    }
    if (method === "POST" && url.pathname.endsWith("/attach_files")) {
      const { fields, file } = await this.multipart(req);
      // multipart 的 token 在表单体里，补记到刚推入的请求上。
      this.requests[this.requests.length - 1].token = fields.access_token ?? null;
      if (fields.access_token !== TOKEN) {
        this.json(res, 401, { message: "401 Unauthorized" });
        return;
      }
      if (!file) {
        this.json(res, 400, { message: "file is required" });
        return;
      }
      const release = this.live().find((entry) => url.pathname.includes(`/releases/${entry.id}/`));
      if (!release) {
        this.json(res, 404, { message: "404 Not Found" });
        return;
      }
      const data = Buffer.from(file.data);
      if ((this.corruptTar && file.name === TAR) || file.name === this.corruptAsset) {
        data[data.length - 1] ^= 0xff;
      }
      const stored: Attachment = { id: this.nextId++, name: file.name, data };
      release.attachments.push(stored);
      this.uploads.push({ release: release.tag_name, name: file.name });
      this.json(res, 201, {
        id: stored.id,
        name: stored.name,
        size: stored.data.length,
        browser_download_url: `${this.base}/${OWNER}/${REPO}/releases/download/${release.tag_name}/${stored.name}`,
      });
      return;
    }
    if (queryToken !== TOKEN) {
      this.json(res, 401, { message: "401 Unauthorized" });
      return;
    }
    const api = url.pathname.slice(`/api/v5/repos/${OWNER}/${REPO}`.length);
    if (api === "" && method === "GET") {
      this.json(res, 200, { full_name: `${OWNER}/${REPO}`, default_branch: "main", public: true });
      return;
    }
    const byTag = /^\/releases\/tags\/(.+)$/u.exec(api);
    if (byTag && method === "GET") {
      const release = this.releaseByTag(decodeURIComponent(byTag[1]));
      // 真实 Gitee：没有这个 tag 的 Release 时是 200 + null，不是 404（首次回填实测）。
      this.json(res, 200, release ?? null);
      return;
    }
    if (api === "/releases" && method === "POST") {
      const form = new URLSearchParams((await this.body(req)).toString("utf8"));
      const created = this.seed(form.get("tag_name") ?? "");
      created.body = form.get("body") ?? "";
      created.name = created.tag_name;
      created.prerelease = form.get("prerelease") === "true";
      created.target_commitish = form.get("target_commitish") ?? "";
      this.json(res, 201, created);
      return;
    }
    if (api === "/releases" && method === "GET") {
      this.json(res, 200, this.live());
      return;
    }
    const deleteRelease = /^\/releases\/(\d+)$/u.exec(api);
    if (deleteRelease && method === "DELETE") {
      const release = this.releases.find((entry) => String(entry.id) === deleteRelease[1]);
      if (release) {
        release.deleted = true;
      }
      res.statusCode = 204;
      res.end();
      return;
    }
    const listFiles = /^\/releases\/(\d+)\/attach_files$/u.exec(api);
    if (listFiles && method === "GET") {
      const release = this.live().find((entry) => String(entry.id) === listFiles[1]);
      this.json(
        res,
        200,
        (release?.attachments ?? []).map((entry) => ({
          id: entry.id,
          name: entry.name,
          size: entry.data.length,
          browser_download_url: `${this.base}/${OWNER}/${REPO}/releases/download/${release?.tag_name}/${entry.name}`,
        })),
      );
      return;
    }
    const deleteFile = /^\/releases\/(\d+)\/attach_files\/(\d+)$/u.exec(api);
    if (deleteFile && method === "DELETE") {
      const release = this.live().find((entry) => String(entry.id) === deleteFile[1]);
      release?.attachments.splice(
        release.attachments.findIndex((entry) => String(entry.id) === deleteFile[2]),
        1,
      );
      res.statusCode = 204;
      res.end();
      return;
    }
    this.json(res, 404, { message: "404 Not Found" });
  }
}

const hosts = new FakeHosts();
let base = "";
let home = "";
let work = "";

// 异步跑脚本：mock 服务器跑在本进程里，spawnSync 会把事件循环卡死、服务器永远应答不了。
const execFileAsync = promisify(execFile);

async function run(args: string[], env: Record<string, string | undefined> = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT, ...args], {
      cwd: process.cwd(),
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, HOME: home, GITEE_TOKEN: TOKEN, ...env },
    });
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    const failure = error as {
      code?: number | string;
      signal?: string;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    const killed = failure.killed ? `\n[killed: ${failure.signal ?? "timeout"}]` : "";
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      out: failure.stdout ?? "",
      err: (failure.stderr ?? "") + killed,
    };
  }
}

function githubManifest(version = "0.4.5") {
  return {
    version,
    notes: "- 修复了一些问题",
    pub_date: "2026-12-31T00:00:00Z",
    platforms: {
      "darwin-aarch64": {
        signature: "SIGNATURE_BASE64",
        url: `https://github.com/NetBOOSS/OpenResearch/releases/download/v${version}/${TAR}`,
      },
    },
  };
}

function dualPlatformManifest(version = "0.4.5") {
  return {
    version,
    notes: "- 修复了一些问题",
    pub_date: "2026-12-31T00:00:00Z",
    platforms: {
      "darwin-aarch64": {
        signature: "MACOS_SIGNATURE",
        url: `https://github.com/NetBOOSS/OpenResearch/releases/download/v${version}/${TAR}`,
      },
      "windows-x86_64": {
        signature: "WINDOWS_SIGNATURE",
        url: `https://github.com/NetBOOSS/OpenResearch/releases/download/v${version}/${WINDOWS_EXE}`,
      },
    },
  };
}

function writeAssets(dir: string, version = "0.4.5") {
  mkdirSync(dir, { recursive: true });
  const files: Record<string, Buffer> = {
    [TAR]: randomBytes(2048),
    [SIG]: randomBytes(16),
    [DMG.replace("0.4.5", version)]: randomBytes(4096),
  };
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(join(dir, name), data);
  }
  writeFileSync(join(dir, "latest.json"), `${JSON.stringify(githubManifest(version), null, 2)}\n`);
  writeFileSync(
    join(dir, "notes.md"),
    "- 修复了一些问题\n\n完整改动：https://github.com/x/compare\n",
  );
  return files;
}

function writeDualAssets(dir: string, version = "0.4.5") {
  mkdirSync(dir, { recursive: true });
  const windowsExe = WINDOWS_EXE.replace("0.4.5", version);
  const files: Record<string, Buffer> = {
    [TAR]: randomBytes(2048),
    [SIG]: randomBytes(16),
    [DMG.replace("0.4.5", version)]: randomBytes(4096),
    [windowsExe]: randomBytes(6144),
    [`${windowsExe}.sig`]: randomBytes(20),
    [EXTRA]: Buffer.from(`${TAR}\n${windowsExe}\n`, "utf8"),
  };
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(join(dir, name), data);
  }
  writeFileSync(
    join(dir, "latest.json"),
    `${JSON.stringify(dualPlatformManifest(version), null, 2)}\n`,
  );
  return files;
}

function standardArgs(dir: string, extra: string[] = []) {
  return [
    "--tag",
    "v0.4.5",
    "--repo",
    `${OWNER}/${REPO}`,
    "--api-base",
    `${base}/api/v5`,
    "--download-base",
    base,
    "--notes",
    join(dir, "notes.md"),
    "--manifest",
    join(dir, "latest.json"),
    "--assets",
    join(dir, TAR),
    join(dir, SIG),
    join(dir, DMG),
    ...extra,
  ];
}

function dualArgs(dir: string, extra: string[] = []) {
  const windowsExe = WINDOWS_EXE.replace("0.4.5", "0.4.5");
  return [
    "--tag",
    "v0.4.5",
    "--repo",
    `${OWNER}/${REPO}`,
    "--api-base",
    `${base}/api/v5`,
    "--download-base",
    base,
    "--manifest",
    join(dir, "latest.json"),
    "--assets",
    join(dir, TAR),
    join(dir, SIG),
    join(dir, DMG),
    join(dir, windowsExe),
    join(dir, `${windowsExe}.sig`),
    join(dir, EXTRA),
    ...extra,
  ];
}

beforeAll(async () => {
  base = await hosts.start();
});

afterAll(() => {
  hosts.stop();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  hosts.releases = [];
  hosts.requests = [];
  hosts.uploads = [];
  hosts.corruptTar = false;
  hosts.corruptAsset = null;
  hosts.manifestVersionOverride = null;
  hosts.githubAssets = {};
  hosts.githubSizeOffset = 0;
  home = mkdtempSync(join(tmpdir(), "sync-home-"));
  work = mkdtempSync(join(tmpdir(), "sync-work-"));
});

describe("release-sync-gitee：对着假 Gitee 同步一次", () => {
  it("首次同步：建 Release、按 tar.gz → sig → DMG → latest.json 的顺序上传、回读校验、latest 别名指向本次", async () => {
    const files = writeAssets(work);
    const result = await run(standardArgs(work));
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("Gitee 镜像已同步：v0.4.5");
    expect(result.out).toContain("回读校验 4/4 一致");

    expect(hosts.uploads.map((entry) => entry.name)).toEqual([TAR, SIG, DMG, "latest.json"]);
    const release = hosts.releaseByTag("v0.4.5");
    expect(release?.body).toContain("完整改动");
    expect(release?.target_commitish).toBe("main");
    expect(release?.prerelease).toBe(false);

    // 三个产物逐字节一致；清单只有 url 不同。
    for (const name of [TAR, SIG, DMG]) {
      expect(hosts.attachment("v0.4.5", name)?.data.equals(files[name])).toBe(true);
    }
    const mirror = JSON.parse(
      hosts.attachment("v0.4.5", "latest.json")?.data.toString("utf8") ?? "{}",
    );
    expect(mirror).toEqual({
      ...githubManifest(),
      platforms: {
        "darwin-aarch64": {
          signature: "SIGNATURE_BASE64",
          url: `https://gitee.com/${OWNER}/${REPO}/releases/download/v0.4.5/${TAR}`,
        },
      },
    });

    // OpenAPI 请求都带了 token；匿名下载链（updater 走的那条）一个 token 都没带。
    const apiRequests = hosts.requests.filter((entry) => entry.url.startsWith("/api/v5/"));
    expect(apiRequests.length).toBeGreaterThan(4);
    expect(apiRequests.every((entry) => entry.token === TOKEN)).toBe(true);
    const webRequests = hosts.requests.filter((entry) => !entry.url.startsWith("/api/v5/"));
    expect(webRequests.length).toBeGreaterThanOrEqual(12);
    expect(webRequests.every((entry) => !entry.url.includes("access_token"))).toBe(true);
  });

  it("重跑：Release 已存在时覆盖同名附件，别的不动", async () => {
    writeAssets(work);
    hosts.seed("v0.4.5", ["latest.json", "stray.txt"]);
    const result = await run(standardArgs(work));
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("已存在");
    const release = hosts.releaseByTag("v0.4.5");
    expect(release?.attachments.map((entry) => entry.name).sort()).toEqual(
      ["latest.json", "stray.txt", TAR, SIG, DMG].sort(),
    );
    expect(hosts.attachment("v0.4.5", "latest.json")?.data.toString("utf8")).not.toContain("stale");
    expect(hosts.attachment("v0.4.5", "stray.txt")?.data.toString("utf8")).toBe("stale:stray.txt");
  });

  it("滚动清理：只留最近 3 版（含本次），非 vX.Y.Z 的 Release 不碰", async () => {
    writeAssets(work);
    for (const tag of ["v0.4.0", "v0.4.1", "v0.4.2", "v0.4.3", "v0.4.4"]) {
      hosts.seed(tag, ["latest.json"]);
    }
    hosts.seed("nightly", ["latest.json"]);
    const result = await run(standardArgs(work));
    expect(result.code, result.err).toBe(0);
    expect(
      hosts
        .live()
        .map((entry) => entry.tag_name)
        .sort(),
    ).toEqual(["nightly", "v0.4.3", "v0.4.4", "v0.4.5"].sort());
    expect(result.out).toContain("清理旧版 3 个");
  });

  it("--keep 1：只留本次", async () => {
    writeAssets(work);
    hosts.seed("v0.4.4", ["latest.json"]);
    const result = await run(standardArgs(work, ["--keep", "1"]));
    expect(result.code, result.err).toBe(0);
    expect(hosts.live().map((entry) => entry.tag_name)).toEqual(["v0.4.5"]);
  });

  it("latest 别名被更新的 Release 抢走：失败并说明", async () => {
    writeAssets(work);
    hosts.seed("v0.4.6", ["latest.json"]);
    const result = await run(standardArgs(work));
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain("latest 别名指向 0.4.6");
    expect(result.err).toContain("--from-github");
  });

  it("回读的 tar.gz 与本机不一致（镜像损坏）：失败", async () => {
    writeAssets(work);
    hosts.corruptTar = true;
    const result = await run(standardArgs(work));
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain("sha256 与本机不一致");
  });

  it("回读的清单被改了版本号：sha256 先失败", async () => {
    writeAssets(work);
    hosts.manifestVersionOverride = "9.9.9";
    const result = await run(standardArgs(work));
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain("回读 latest.json 的 sha256 与生成的镜像清单不一致");
  });

  it("token 不对：HTTP 401，报错文案里不出现 token", async () => {
    writeAssets(work);
    const result = await run(standardArgs(work), { GITEE_TOKEN: "wrong-token-value" });
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain("HTTP 401");
    expect(result.err).not.toContain("wrong-token-value");
  });

  it("没有 token：大声失败、给补发命令，一个请求都不发", async () => {
    writeAssets(work);
    const result = await run(standardArgs(work), { GITEE_TOKEN: undefined });
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain("GITEE_TOKEN");
    expect(result.err).toContain("gitee.token");
    expect(result.err).toContain("node scripts/release-sync-gitee.mjs --tag v0.4.5");
    expect(hosts.requests).toEqual([]);
  });

  it("清单版本和 --tag 对不上：连网之前就拒绝", async () => {
    writeAssets(work, "0.4.4");
    const result = await run(standardArgs(work));
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain("清单里的版本 0.4.4 和 --tag v0.4.5 对不上");
    expect(hosts.requests).toEqual([]);
  });

  it("--dry-run：只打印镜像清单，不连网、不要 token", async () => {
    writeAssets(work);
    const result = await run(standardArgs(work, ["--dry-run"]), { GITEE_TOKEN: undefined });
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain(
      `https://gitee.com/${OWNER}/${REPO}/releases/download/v0.4.5/${TAR}`,
    );
    expect(result.out).toContain('"signature": "SIGNATURE_BASE64"');
    expect(hosts.requests).toEqual([]);
  });

  it("双平台多附件：逐个上传并回读 sha256，latest.json 最后上传", async () => {
    const files = writeDualAssets(work);
    const result = await run(dualArgs(work));
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("回读校验 7/7 一致");
    expect(hosts.uploads.map((entry) => entry.name)).toEqual([
      TAR,
      SIG,
      DMG,
      WINDOWS_EXE,
      WINDOWS_SIG,
      EXTRA,
      "latest.json",
    ]);
    for (const name of [TAR, SIG, DMG, WINDOWS_EXE, WINDOWS_SIG, EXTRA]) {
      expect(hosts.attachment("v0.4.5", name)?.data.equals(files[name])).toBe(true);
    }
    const mirror = JSON.parse(
      hosts.attachment("v0.4.5", "latest.json")?.data.toString("utf8") ?? "{}",
    );
    expect(mirror.platforms["darwin-aarch64"].url).toBe(
      `https://gitee.com/${OWNER}/${REPO}/releases/download/v0.4.5/${TAR}`,
    );
    expect(mirror.platforms["windows-x86_64"].url).toBe(
      `https://gitee.com/${OWNER}/${REPO}/releases/download/v0.4.5/${WINDOWS_EXE}`,
    );
    expect(mirror.platforms["windows-x86_64"].signature).toBe("WINDOWS_SIGNATURE");
  });

  it("双平台 dry-run：输出可审阅附件清单和 sha256，不连网、不要 token", async () => {
    writeDualAssets(work);
    const result = await run(dualArgs(work, ["--dry-run"]), { GITEE_TOKEN: undefined });
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("附件 7 个（latest.json 最后上传）");
    expect(result.out).toContain(`${WINDOWS_EXE}：6144 字节，sha256 `);
    expect(result.out).toContain(`latest.json：`);
    expect(result.out).toContain(
      `https://gitee.com/${OWNER}/${REPO}/releases/download/v0.4.5/${WINDOWS_EXE}`,
    );
    expect(result.out).toContain("校验计划：附件上传后匿名回读 sha256");
    expect(hosts.requests).toEqual([]);
  });

  it("清单引用的产物缺失：连网之前大声失败", async () => {
    writeDualAssets(work);
    const args = dualArgs(work).filter((arg) => arg !== join(work, WINDOWS_EXE));
    const result = await run(args);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain(`--assets 缺清单引用的产物 ${WINDOWS_EXE}`);
    expect(hosts.requests).toEqual([]);
  });

  it("多附件里任一附件在 Gitee 上损坏都大声失败", async () => {
    writeDualAssets(work);
    hosts.corruptAsset = WINDOWS_EXE;
    const result = await run(dualArgs(work));
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain(`回读 ${WINDOWS_EXE} 的 sha256 与本机不一致`);
    expect(result.err).toContain("--from-github");
  });

  it("--from-github：权威产物从 GitHub Release 下载（含一次 302），按 GitHub 记录核对字节数与 sha256，再上传", async () => {
    hosts.githubAssets = {
      [TAR]: randomBytes(3000),
      [SIG]: randomBytes(24),
      [DMG]: randomBytes(5000),
      "latest.json": Buffer.from(`${JSON.stringify(githubManifest(), null, 2)}\n`),
    };
    const result = await run(
      [
        "--tag",
        "v0.4.5",
        "--repo",
        `${OWNER}/${REPO}`,
        "--from-github",
        "--api-base",
        `${base}/api/v5`,
        "--download-base",
        base,
        "--github-api-base",
        `${base}/gh-api`,
        "--github-web-base",
        `${base}/gh`,
        "--dir",
        join(work, "downloaded"),
      ],
      { GITEE_TOKEN: TOKEN },
    );
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("从 GitHub Release v0.4.5 下载");
    for (const name of [TAR, SIG, DMG]) {
      expect(hosts.attachment("v0.4.5", name)?.data.equals(hosts.githubAssets[name])).toBe(true);
    }
    // 清单是派生物：url 指向 Gitee，其余字段与 GitHub 版全等。
    const { platforms, ...rest } = JSON.parse(
      hosts.attachment("v0.4.5", "latest.json")?.data.toString("utf8") ?? "{}",
    );
    const github = JSON.parse(hosts.githubAssets["latest.json"].toString("utf8"));
    expect(rest).toEqual({
      version: github.version,
      notes: github.notes,
      pub_date: github.pub_date,
    });
    expect(platforms["darwin-aarch64"].url).toBe(
      `https://gitee.com/${OWNER}/${REPO}/releases/download/v0.4.5/${TAR}`,
    );
    expect(platforms["darwin-aarch64"].signature).toBe(
      github.platforms["darwin-aarch64"].signature,
    );
    expect(
      hosts.requests.some((entry) =>
        entry.url.startsWith("/gh/NetBOOSS/OpenResearch/releases/download/"),
      ),
    ).toBe(true);
    expect(hosts.requests.some((entry) => entry.url.startsWith("/gh-cdn/"))).toBe(true);
  });

  it("--from-github：GitHub API 元数据请求会带上 Bearer token，避免匿名限流", async () => {
    hosts.githubAssets = {
      [TAR]: randomBytes(3000),
      [SIG]: randomBytes(24),
      [DMG]: randomBytes(5000),
      "latest.json": Buffer.from(`${JSON.stringify(githubManifest(), null, 2)}\n`),
    };
    const result = await run(
      [
        "--tag",
        "v0.4.5",
        "--repo",
        `${OWNER}/${REPO}`,
        "--from-github",
        "--api-base",
        `${base}/api/v5`,
        "--download-base",
        base,
        "--github-api-base",
        `${base}/gh-api`,
        "--github-web-base",
        `${base}/gh`,
        "--dir",
        join(work, "downloaded"),
      ],
      { GITHUB_TOKEN: "github-token-abc" },
    );
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(
      hosts.requests.some(
        (entry) =>
          entry.url.startsWith("/gh-api/repos/NetBOOSS/OpenResearch/releases/tags/") &&
          entry.authorization === "Bearer github-token-abc",
      ),
    ).toBe(true);
  });

  it("--from-github：双平台下载全部附件并保持 GitHub 只读", async () => {
    hosts.githubAssets = {
      [TAR]: randomBytes(3000),
      [SIG]: randomBytes(24),
      [DMG]: randomBytes(5000),
      [WINDOWS_EXE]: randomBytes(7000),
      [WINDOWS_SIG]: randomBytes(28),
      [EXTRA]: Buffer.from("checksums\n", "utf8"),
      "latest.json": Buffer.from(`${JSON.stringify(dualPlatformManifest(), null, 2)}\n`),
    };
    const result = await run([
      "--tag",
      "v0.4.5",
      "--repo",
      `${OWNER}/${REPO}`,
      "--from-github",
      "--api-base",
      `${base}/api/v5`,
      "--download-base",
      base,
      "--github-api-base",
      `${base}/gh-api`,
      "--github-web-base",
      `${base}/gh`,
      "--dir",
      join(work, "downloaded"),
    ]);
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("回读校验 7/7 一致");
    for (const name of [TAR, SIG, DMG, WINDOWS_EXE, WINDOWS_SIG, EXTRA]) {
      expect(hosts.attachment("v0.4.5", name)?.data.equals(hosts.githubAssets[name])).toBe(true);
    }
    const githubRequests = hosts.requests.filter((entry) => entry.url.startsWith("/gh"));
    expect(githubRequests.length).toBeGreaterThan(0);
    expect(githubRequests.every((entry) => entry.method === "GET" || entry.method === "HEAD")).toBe(
      true,
    );
  });

  it("--from-github：下载不完整（字节数与 GitHub 记录不符）就拒绝", async () => {
    hosts.githubAssets = {
      [TAR]: randomBytes(2048),
      [SIG]: randomBytes(24),
      [DMG]: randomBytes(5000),
      "latest.json": Buffer.from(`${JSON.stringify(githubManifest(), null, 2)}\n`),
    };
    // 假 GitHub 在 API 里多报 1 个字节：下载到的字节数对不上记录。
    hosts.githubSizeOffset = 1;
    const result = await run([
      "--tag",
      "v0.4.5",
      "--repo",
      `${OWNER}/${REPO}`,
      "--from-github",
      "--api-base",
      `${base}/api/v5`,
      "--download-base",
      base,
      "--github-api-base",
      `${base}/gh-api`,
      "--github-web-base",
      `${base}/gh`,
      "--dir",
      join(work, "downloaded"),
    ]);
    expect(result.code, result.err).toBe(1);
    expect(result.err).toContain("下载不完整：2048 字节，GitHub 记录 2049");
  });

  it("--manifest-only --no-rewrite：只上传 RustFS 清单，不改写资产地址", async () => {
    const rustfsManifest = {
      ...githubManifest(),
      platforms: {
        "darwin-aarch64": {
          signature: "SIGNATURE_BASE64",
          url: `http://47.116.192.50:8088/downloads/v0.4.5/${TAR}`,
        },
      },
    };
    writeFileSync(join(work, "latest.json"), `${JSON.stringify(rustfsManifest, null, 2)}\n`);
    const result = await run([
      "--tag",
      "v0.4.5",
      "--repo",
      `${OWNER}/${REPO}`,
      "--api-base",
      `${base}/api/v5`,
      "--download-base",
      base,
      "--manifest-only",
      "--no-rewrite",
      "--manifest",
      join(work, "latest.json"),
    ]);
    expect(result.err).toBe("");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("回读校验 1/1 一致");
    expect(hosts.uploads).toEqual([{ release: "v0.4.5", name: "latest.json" }]);
    expect(hosts.attachment("v0.4.5", "latest.json")?.data.toString("utf8")).toContain(
      "http://47.116.192.50:8088/downloads/v0.4.5/",
    );
  });
});

describe("release-sync-gitee：读回来的清单要能被更新器原样使用", () => {
  it("清单里的 signature 与 GitHub 版逐字节相同（镜像清单是派生物，签名字段原样）", async () => {
    writeAssets(work);
    expect((await run(standardArgs(work))).code).toBe(0);
    const mirror = readFileSync(join(work, "latest.json"), "utf8");
    const served = hosts.attachment("v0.4.5", "latest.json")?.data.toString("utf8") ?? "";
    expect(JSON.parse(served).platforms["darwin-aarch64"].signature).toBe(
      JSON.parse(mirror).platforms["darwin-aarch64"].signature,
    );
    expect(served).not.toContain("github.com");
  });
});

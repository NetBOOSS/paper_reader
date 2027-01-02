#!/usr/bin/env bash
# 发版：升版本号 → 门禁 → 打包并签名 → 验签并生成更新清单 → 提交、打标签、推送 → 建 GitHub Release 并上传
#      → 同步到 Gitee 镜像（更新下载加速；GitHub 是权威源，同步只写 Gitee）。
#
#   scripts/release.sh <version>                 例如 scripts/release.sh 0.2.0
#   RELEASE_DRY_RUN=1 scripts/release.sh 0.2.0   走到生成清单为止：不提交、不推送、不发版，版本号改回原样
#   RELEASE_SKIP_TESTS=1 scripts/release.sh …    跳过门禁（风险自负）
#   GITEE_SYNC=0 scripts/release.sh …            不同步 Gitee 镜像（会大声提醒；镜像落后时更新器自动回退 GitHub）
#   RUSTFS_SYNC=0 scripts/release.sh …           不同步 RustFS 资产镜像（会大声提醒）
#
# 签名私钥默认在 ~/.paper_reader/updater.key，不进仓库。丢了它，已经装出去的版本就再也收不到更新。
# Gitee 的 Personal Access Token：GITEE_TOKEN 环境变量，或 ~/.paper_reader/gitee.token（projects 权限，同样不进仓库）。
# 背景与已知限制（私有仓库拿不到清单、没有 Apple 开发者证书）见 README 的「发版与更新通道」。
set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"

readonly HELPERS=scripts/release-helpers.mjs
readonly GITEE_SYNC_SCRIPT=scripts/release-sync-gitee.mjs
readonly RUSTFS_SYNC_SCRIPT=scripts/release-sync-rustfs.mjs
readonly REPO=NetBOOSS/OpenResearch
readonly GITEE_REPO=netboss/OpenResearch
readonly BUNDLE=src-tauri/target/release/bundle
readonly VERSION_FILES="package.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json"

VERSION="${1:-}"
DRY_RUN="${RELEASE_DRY_RUN:-}"

die() {
  echo "发版中止：$*" >&2
  exit 1
}

say() {
  echo "==> $*"
}

usage() {
  echo "用法：scripts/release.sh <version>                      例如 scripts/release.sh 0.2.0"
  echo "      RELEASE_DRY_RUN=1 scripts/release.sh <version>    试跑：不提交、不推送、不发版"
  echo "      RELEASE_SKIP_TESTS=1 scripts/release.sh <version>  跳过门禁（风险自负）"
  echo "      GITEE_SYNC=0 scripts/release.sh <version>          不同步 Gitee 镜像（会大声提醒）"
  echo "      RUSTFS_SYNC=0 scripts/release.sh <version>         不同步 RustFS 资产镜像（会大声提醒）"
}

case "$VERSION" in
  "")
    usage
    exit 1
    ;;
  -h | --help)
    usage
    exit 0
    ;;
esac

[ "$(uname -s)" = "Darwin" ] || die "发版脚本目前只在 macOS 上验证过"

# 私钥：可以是文件路径，也可以直接是内容（Tauri CLI 两种都认），这里不打印它。
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  TAURI_SIGNING_PRIVATE_KEY="$HOME/.paper_reader/updater.key"
  [ -r "$TAURI_SIGNING_PRIVATE_KEY" ] || die "读不到签名私钥 $TAURI_SIGNING_PRIVATE_KEY"
fi
export TAURI_SIGNING_PRIVATE_KEY

if [ -n "$DRY_RUN" ]; then
  say "试跑（RELEASE_DRY_RUN）：不提交、不推送、不发版"
else
  command -v gh >/dev/null 2>&1 || die "没装 gh（brew install gh）"
  gh auth status >/dev/null 2>&1 || die "gh 没登录（gh auth login）"
  [ -z "$(git status --porcelain)" ] || die "工作区不干净：先提交或收起改动"
  [ "$(git branch --show-current)" = "main" ] || die "只能在 main 上发版，当前在 $(git branch --show-current)"
  for i in 1 2 3; do git -c http.version=HTTP/1.1 fetch --quiet origin main && break; say "fetch 重试 $i/3"; sleep 5; done
  [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || die "本地 main 和 origin/main 不一致，先对齐"
fi
if git rev-parse --quiet --verify "refs/tags/v$VERSION" >/dev/null; then
  die "标签 v$VERSION 已经存在"
fi
CURRENT=$(node "$HELPERS" current)
node "$HELPERS" newer "$VERSION" "$CURRENT"

if [ -n "${RELEASE_SKIP_TESTS:-}" ]; then
  say "跳过门禁（RELEASE_SKIP_TESTS）"
else
  say "门禁：pnpm verify（格式、lint、类型、单测、clippy）"
  pnpm verify
  say "门禁：cargo test"
  cargo test --quiet --manifest-path src-tauri/Cargo.toml
  cargo test --quiet --manifest-path src-tauri/Cargo.toml --example m5_ui_bridge
fi

BACKUP=$(mktemp -d -t paper_reader-release)
# 更新说明和清单放在构建产物旁边：发到一半失败时，补发的命令还要用到它们。
NOTES="$BUNDLE/release-notes.md"
LATEST="$BUNDLE/latest.json"
# 版本号已经动过、还没提交（试跑模式下始终算没提交）：退出时据此决定要不要还原、怎么提示。
bumped=0
restore_versions() {
  # 把四个文件原样拷回来：Cargo.lock 是 cargo 自己改的，没法靠改版本号还原。
  cp "$BACKUP/package.json" package.json
  cp "$BACKUP/Cargo.toml" src-tauri/Cargo.toml
  cp "$BACKUP/Cargo.lock" src-tauri/Cargo.lock
  cp "$BACKUP/tauri.conf.json" src-tauri/tauri.conf.json
}
on_exit() {
  if [ "$bumped" = 1 ]; then
    if [ -n "$DRY_RUN" ]; then
      restore_versions
      # 变量名后紧跟中文时必须写 ${…}：macOS 自带的 bash 3.2 会把后面的字节并进变量名。
      say "试跑结束：版本号已改回 ${CURRENT}。bundle 里留下的是 v${VERSION} 的产物，和工作区的版本号不一致，别拿去手动发。"
    elif [ "$1" != 0 ]; then
      echo "发版没有走完。升到 ${VERSION} 的版本号改动还在工作区，没有提交。" >&2
    fi
  fi
  rm -rf "$BACKUP"
}
trap 'on_exit $?' EXIT

if [ -n "$DRY_RUN" ]; then
  cp $VERSION_FILES "$BACKUP/"
fi
say "版本号 $CURRENT → $VERSION"
bumped=1
node "$HELPERS" bump "$VERSION"
pnpm exec vitest run src/__tests__/version.test.ts

# 记下开打的时间，用来确认包是这次构建出的，不是上一次留下的。
MARK="$BACKUP/built-after"
touch "$MARK"
say "打包并签名：pnpm tauri build"
pnpm tauri build

PRODUCT=$(node -p "JSON.parse(require('fs').readFileSync('src-tauri/tauri.conf.json','utf8')).productName")
PUBKEY="$BACKUP/pubkey"
node -p "JSON.parse(require('fs').readFileSync('src-tauri/tauri.conf.json','utf8')).plugins.updater.pubkey" >"$PUBKEY"
APP_TAR="$BUNDLE/macos/$PRODUCT.app.tar.gz"
APP_SIG="$APP_TAR.sig"
TARGET=$(node "$HELPERS" target)
for file in "$APP_TAR" "$APP_SIG"; do
  if [ ! "$file" -nt "$MARK" ]; then
    die "这次构建没有生成 $file"
  fi
done
# 无 Apple 开发者证书时，tauri 不做 bundle 签名；macOS 对「仅链接器签名、资源未封」的包
# 一旦带下载隔离标记就直接报「已损坏，无法打开」。这里从内到外补 ad-hoc 签名
# （嵌套二进制 → 主程序 → 外层 bundle），然后重建更新包并重签，让 DMG 与更新链路的包都是封好的。
say "补 ad-hoc 签名（无开发者证书）"
APP_DIR="$BUNDLE/macos/$PRODUCT.app"
for exe in "$APP_DIR/Contents/MacOS/"*; do
  codesign --force --sign - "$exe"
done
codesign --force --sign - "$APP_DIR"
codesign --verify --deep --strict "$APP_DIR" || die "ad-hoc 签名后 codesign 校验失败"

DMG=$(ls "$BUNDLE"/dmg/"$PRODUCT"_"$VERSION"_*.dmg 2>/dev/null || true)
if [ -z "$DMG" ] || [[ "$DMG" == *$'\n'* ]] || [ ! "$DMG" -nt "$MARK" ]; then
  die "这次构建没有生成唯一的 dmg（$BUNDLE/dmg/${PRODUCT}_${VERSION}_*.dmg）"
fi

# 更新包（tar.gz + tauri 版本戳签名）保持 build 原样：软件内更新不走浏览器、
# 不触发 Gatekeeper，无需封口；tauri signer sign 也不支持自定义版本戳注释，重签反而丢版本信息。
# DMG 是浏览器下载通道，必须装补签后的 app——用补签后的 app 直接重压一个压缩 DMG。
say "重建 DMG（装补签后的 app）"
rm -f "$DMG"
hdiutil create -volname "$PRODUCT" -srcfolder "$APP_DIR" -ov -format UDZO "$DMG" >/dev/null
[ -f "$DMG" ] || die "重建 DMG 失败"

# 更新说明：上个标签以来的 feat / fix / perf 提交标题，同时用作 Release 正文和应用里的更新说明。
PREV=$(git describe --tags --abbrev=0 2>/dev/null || true)
# 限额用 git 自己的 -n：接 `| head` 的话，提交一多 head 读够就关管道，git log 收到 SIGPIPE 以 141 退出，
# 在 pipefail 下整个脚本会在这里一声不吭地中止。
git log -n 50 ${PREV:+"$PREV..HEAD"} -E --grep='^(feat|fix|perf)(\([^)]*\))?!?:' --pretty='- %s' >"$NOTES"
if [ ! -s "$NOTES" ]; then
  echo "- 维护性更新" >"$NOTES"
fi
echo >>"$NOTES"
if [ -n "$PREV" ]; then
  echo "完整改动：https://github.com/$REPO/compare/$PREV...v$VERSION" >>"$NOTES"
else
  echo "完整改动：https://github.com/$REPO/releases/tag/v$VERSION" >>"$NOTES"
fi

node "$HELPERS" manifest "$VERSION" "$TARGET" "$APP_TAR" "$APP_SIG" "$PUBKEY" "$LATEST" "$NOTES"

say "产物（sha256）"
shasum -a 256 "$APP_TAR" "$APP_SIG" "$DMG" "$LATEST"

if [ -n "$DRY_RUN" ]; then
  say "试跑镜像清单（不连 Gitee）"
  node "$GITEE_SYNC_SCRIPT" --dry-run --tag "v$VERSION" --repo "$GITEE_REPO" \
    --manifest "$LATEST" --assets "$APP_TAR" "$APP_SIG" "$DMG"
  exit 0
fi

say "提交版本号并打标签"
git add $VERSION_FILES
git commit --quiet -m "chore(release): v$VERSION"
git tag -a "v$VERSION" -m "v$VERSION"
bumped=0
[ -z "$(git status --porcelain)" ] || die "提交后工作区还有改动，先看 git status"

say "推送到 origin"
for i in 1 2 3; do git -c http.version=HTTP/1.1 push --quiet origin main && break; say "push 重试 $i/3"; sleep 5; done
git -c http.version=HTTP/1.1 push --quiet origin "v$VERSION"
# gh 在标签不存在时会自己往远端 main 的头上建一个。先确认远端标签指的就是这份产物对应的提交。
PUSHED=$(git ls-remote origin "refs/tags/v$VERSION^{}" | cut -f1)
[ "$PUSHED" = "$(git rev-parse HEAD)" ] || die "远端的标签 v$VERSION 没有指向本次发布的提交"

say "创建 GitHub Release v$VERSION"
if ! gh release create "v$VERSION" "$APP_TAR" "$APP_SIG" "$DMG" "$LATEST" \
  --repo "$REPO" --verify-tag --title "v$VERSION" --notes-file "$NOTES"; then
  die "提交和标签已经推上去了，只差 Release。补发：gh release create v$VERSION $APP_TAR $APP_SIG $DMG $LATEST --repo $REPO --verify-tag --title v$VERSION --notes-file $NOTES"
fi

say "Release 附件"
gh release view "v$VERSION" --repo "$REPO" --json assets --jq '.assets[].name'

if [ "${RUSTFS_SYNC:-1}" = "0" ]; then
  say "⚠ 没有同步 RustFS 资产镜像（RUSTFS_SYNC=0）：Gitee 清单会继续指向 GitHub 直链。"
  say "  补发：RUSTFS_SSH_KEY=<私钥路径> node $RUSTFS_SYNC_SCRIPT --tag v$VERSION --from-github"
else
  say "同步 RustFS 资产镜像（本地 Mac 执行，SSH 私钥不进仓库）"
  RUSTFS_SSH_KEY="${RUSTFS_SSH_KEY:-$HOME/.ssh/id_rsa}" \
    node "$RUSTFS_SYNC_SCRIPT" --tag "v$VERSION" --from-github \
    --manifest-out "$BUNDLE/latest-rustfs.json" \
    || die "GitHub Release 已经发出，但 RustFS 资产镜像没有同步成功（GitHub 不受影响）。补发：RUSTFS_SSH_KEY=<私钥路径> node $RUSTFS_SYNC_SCRIPT --tag v$VERSION --from-github"
fi

# Gitee 镜像：GitHub 发完之后才同步，同步失败不可能污染 GitHub。失败必须大声（非零退出 + 补发命令）。
if [ "${GITEE_SYNC:-1}" = "0" ]; then
  say "⚠ 没有同步 Gitee 清单（GITEE_SYNC=0）：镜像落后于 GitHub，更新器会回退到 GitHub 直拉。"
  say "  补发：node $GITEE_SYNC_SCRIPT --tag v$VERSION --repo $GITEE_REPO --manifest-only --no-rewrite --manifest $BUNDLE/latest-rustfs.json"
else
  say "同步 Gitee 清单（GitHub 是权威源，这一步只写 Gitee）"
  node "$GITEE_SYNC_SCRIPT" --tag "v$VERSION" --repo "$GITEE_REPO" --notes "$NOTES" \
    --manifest-only --no-rewrite --manifest "$BUNDLE/latest-rustfs.json" --keep "${GITEE_KEEP:-3}" \
    || die "GitHub Release 已经发出，但 Gitee 清单没有同步成功（GitHub 不受影响）。补发：node $GITEE_SYNC_SCRIPT --tag v$VERSION --repo $GITEE_REPO --manifest-only --no-rewrite --manifest $BUNDLE/latest-rustfs.json"
fi
VISIBILITY=$(gh repo view "$REPO" --json visibility --jq .visibility 2>/dev/null || echo UNKNOWN)
if [ "$VISIBILITY" = "PRIVATE" ]; then
  say "提醒：仓库是私有的，应用里的更新检查拿不到 latest.json（404）。要让更新通道生效，见 README「发版与更新通道」里的「已知限制」。"
fi
bash scripts/prune-build-snaps.sh >/dev/null 2>&1 || true
say "发版完成：v$VERSION"

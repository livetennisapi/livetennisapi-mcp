#!/usr/bin/env bash
# Install (or upgrade) the MCP Streamable-HTTP endpoint as a systemd service.
#
#   git clone --depth 1 --branch v1.7.1 https://github.com/livetennisapi/livetennisapi-mcp.git
#   cd livetennisapi-mcp
#   sudo deploy/install-http.sh 1.7.1
#
# Run it from a checkout of a release tag. It installs the version named in
# that checkout's package.json, with the dependency tree its package-lock.json
# pins. The argument is optional; when given, it must match.
#
#   1. `npm pack` fetches the published tarball from the npm registry, which
#      checks it against the registry's integrity hash. It is the same file
#      `npx` users get, built and signed by the publish workflow.
#   2. The tarball is unpacked into /opt/livetennisapi-mcp/<version>, owned by
#      root, and the checkout's package-lock.json is copied in beside it.
#   3. `npm ci --omit=dev --ignore-scripts` installs exactly the locked
#      runtime dependencies and runs no package scripts.
#   4. The unit runs node on dist/http.js from that directory, which the
#      service user can read but not change.
#
# Idempotent: a re-run reinstalls the same version from scratch. Earlier
# versions stay under /opt/livetennisapi-mcp. To roll back, run this script
# from the older release tag.
set -euo pipefail
umask 022

UNIT_NAME='livetennisapi-mcp-http.service'
DEPLOY_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$DEPLOY_DIR")"
UNIT_SRC="$DEPLOY_DIR/$UNIT_NAME"
UNIT_DST="/etc/systemd/system/$UNIT_NAME"
PKG='livetennisapi-mcp'
INSTALL_ROOT="/opt/$PKG"
PORT=8081

die() { echo "ERROR: $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "must be run as root (sudo)"
[[ -f "$UNIT_SRC" ]] || die "$UNIT_SRC not found"
[[ -f "$REPO_DIR/package.json" && -f "$REPO_DIR/package-lock.json" ]] \
    || die "run this from a full checkout: package.json and package-lock.json must sit next to deploy/"
for tool in node npm curl ss tar; do
    command -v "$tool" >/dev/null || die "$tool is not installed"
done

# The package requires node >=20. A silent mismatch shows up later as a syntax
# error in a journal nobody is reading.
node_major=$(node -p 'process.versions.node.split(".")[0]')
(( node_major >= 20 )) || die "node >=20 required, found $(node -v)"

# The unit starts node by absolute path. The service cannot read home
# directories, so a node from a version manager under /home or /root would
# fail at start with 203/EXEC.
NODE_BIN="$(readlink -f "$(command -v node)")"
case "$NODE_BIN" in
    /home/*|/root/*) die "node resolves to $NODE_BIN, which the service cannot read. Install node system-wide." ;;
esac

# ---- which version, and is this checkout really that release --------------
json_field() { node -e 'const v = require(process.argv[1])[process.argv[2]]; process.stdout.write(String(v ?? ""))' "$1" "$2"; }

name=$(json_field "$REPO_DIR/package.json" name)
[[ "$name" == "$PKG" ]] || die "$REPO_DIR/package.json is for '$name', not $PKG"
VERSION=$(json_field "$REPO_DIR/package.json" version)
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "unexpected version '$VERSION' in package.json"
if [[ $# -ge 1 && "$1" != "$VERSION" ]]; then
    die "asked for $1, but this checkout is $VERSION. Check out tag v$1 first."
fi
lock_version=$(json_field "$REPO_DIR/package-lock.json" version)
[[ "$lock_version" == "$VERSION" ]] \
    || die "package-lock.json is for $lock_version but package.json is $VERSION"

# In a git checkout, HEAD must be the release tag and the manifest and lock
# must be as committed. A lockfile from a later commit pins a different tree
# from the one the release was tested with. The safe.directory override is
# for a checkout owned by another user, which git otherwise refuses as root.
if [[ -e "$REPO_DIR/.git" ]]; then
    git_repo() { git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" "$@"; }
    tags=$(git_repo tag --points-at HEAD)
    grep -qx "v$VERSION" <<<"$tags" || die "HEAD is not tagged v$VERSION. Check out the release tag first."
    git_repo diff --quiet HEAD -- package.json package-lock.json \
        || die "package.json or package-lock.json has local changes"
    echo "-> checkout is at v$VERSION ($(git_repo rev-parse --short HEAD))"
else
    echo "-> not a git checkout; using its package-lock.json as the one for $VERSION"
fi

# Refuse to fight another service for the port. Our own unit is fine, that is
# an upgrade. Anything else means the port was reassigned and this unit's
# HOST/PORT needs revisiting rather than silently failing to bind on restart.
if ss -lntp 2>/dev/null | grep -q ":$PORT "; then
    if ! systemctl is-active --quiet "$UNIT_NAME"; then
        ss -lntp | grep ":$PORT " >&2
        die "port $PORT is held by something other than $UNIT_NAME"
    fi
    echo "-> port $PORT held by $UNIT_NAME (upgrade in place)"
fi

# ---- build the install in a staging directory ------------------------------
install -d -m 0755 -o root -g root "$INSTALL_ROOT"
APP_DIR="$INSTALL_ROOT/$VERSION"
STAGE="$(mktemp -d "$INSTALL_ROOT/.stage-$VERSION.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

echo "==> fetching $PKG@$VERSION from the npm registry"
( cd "$STAGE" && npm pack "$PKG@$VERSION" --silent >/dev/null )
TARBALL="$STAGE/$PKG-$VERSION.tgz"
[[ -f "$TARBALL" ]] || die "npm pack did not produce $TARBALL"
# npm pack has already checked the download against the registry. Comparing
# again here puts the hash in the install log, where it can be audited later.
want=$(npm view "$PKG@$VERSION" dist.integrity)
have=$(node -e 'const c = require("node:crypto"), fs = require("node:fs");
  process.stdout.write("sha512-" + c.createHash("sha512").update(fs.readFileSync(process.argv[1])).digest("base64"))' "$TARBALL")
[[ -n "$want" && "$have" == "$want" ]] || die "tarball integrity $have does not match the registry's $want"
echo "-> integrity $have"

mkdir "$STAGE/app"
tar -xzf "$TARBALL" -C "$STAGE/app" --strip-components=1 --no-same-owner --no-same-permissions
got=$(json_field "$STAGE/app/package.json" version)
[[ "$got" == "$VERSION" ]] || die "the tarball says $got, expected $VERSION"
[[ -f "$STAGE/app/dist/http.js" ]] || die "$PKG@$VERSION does not ship dist/http.js"

install -m 0644 -o root -g root "$REPO_DIR/package-lock.json" "$STAGE/app/package-lock.json"

echo "==> npm ci --omit=dev --ignore-scripts"
( cd "$STAGE/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund )

chown -R root:root "$STAGE/app"
chmod -R u=rwX,go=rX "$STAGE/app"

# Swap the new tree in. Renames on one filesystem, so APP_DIR is never half
# written. A previous install of the same version is removed with STAGE.
if [[ -e "$APP_DIR" ]]; then
    mv "$APP_DIR" "$STAGE/previous"
fi
mv "$STAGE/app" "$APP_DIR"
echo "-> installed into $APP_DIR"

# ---- unit -------------------------------------------------------------------
echo "==> installing $UNIT_DST"
sed -e "s#__NODE_BIN__#${NODE_BIN}#g" -e "s#__APP_DIR__#${APP_DIR}#g" "$UNIT_SRC" > "$UNIT_DST.tmp"
# `grep -q ... && die` would abort the script on the SUCCESS path here: grep
# exits 1 when it finds nothing, and under `set -e` that non-zero compound
# status ends the run. Use an if-block so only a real leftover placeholder dies.
if grep -qE '__(NODE_BIN|APP_DIR)__' "$UNIT_DST.tmp"; then
    rm -f "$UNIT_DST.tmp"
    die "placeholder substitution failed"
fi
chmod 0644 "$UNIT_DST.tmp"
mv "$UNIT_DST.tmp" "$UNIT_DST"

systemctl daemon-reload
systemctl enable "$UNIT_NAME" >/dev/null
systemctl restart "$UNIT_NAME"

# ---- verify against the running service ------------------------------------
echo "==> verifying"
for _ in $(seq 30); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then break; fi
    sleep 0.5
done

health=$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/health" 2>/dev/null) \
    || { journalctl -u "$UNIT_NAME" -n 30 --no-pager >&2; die "service did not come up"; }
echo "-> /health: $health"
grep -q "\"version\":\"$VERSION\"" <<<"$health" \
    || die "the running service does not report $VERSION. Check ExecStart in $UNIT_DST"

# Bound to loopback ONLY. If this ever binds 0.0.0.0 the endpoint is exposed
# directly on the public IP, bypassing the proxy in front of it.
if ss -lnt | awk '{print $4}' | grep -qE "^(0\.0\.0\.0|\[::\]):$PORT$"; then
    ss -lnt | grep ":$PORT" >&2
    die "SERVICE IS LISTENING ON ALL INTERFACES. Stop it and fix HOST before proceeding"
fi
echo "-> bound to loopback only: $(ss -lnt | grep ":$PORT " | awk '{print $4}')"

# The whole point of the multi-tenant transport: an anonymous caller must not be
# served on the operator's key. Prove it against the RUNNING service, not the
# source, because a stale install would pass every test in the repo.
anon=$(curl -fsS --max-time 10 -X POST "http://127.0.0.1:$PORT/mcp" \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_live_matches","arguments":{"limit":1}}}' 2>/dev/null || true)
if grep -q 'No API key configured' <<<"$anon"; then
    echo "-> anonymous calls correctly get no credentials"
else
    echo "!! UNEXPECTED anonymous response. The operator key may be leaking:" >&2
    echo "$anon" | head -c 400 >&2; echo >&2
    die "refusing to leave a possibly key-leaking endpoint running"
fi

# A body that is not JSON gets the JSON-RPC parse error, with no stack trace
# and no X-Powered-By header.
parse_body=$(curl -sS --max-time 5 -D "$STAGE/parse.headers" -X POST "http://127.0.0.1:$PORT/mcp" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":' 2>/dev/null || true)
if [[ "$parse_body" != '{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"},"id":null}' ]] \
    || ! head -1 "$STAGE/parse.headers" | grep -q ' 400'; then
    echo "$parse_body" | head -c 400 >&2; echo >&2
    die "a malformed body did not get the JSON-RPC parse error"
fi
if grep -qi '^x-powered-by:' "$STAGE/parse.headers"; then
    die "the service still sends X-Powered-By"
fi
echo "-> malformed body gets the JSON-RPC parse error, no X-Powered-By"

# Count the tools array properly. Grepping for '"name"' used to be close enough,
# but tools now carry output schemas and annotations that contain their own
# "name" keys, so it over-counted. A verification line that quietly lies is
# worse than no verification line.
tools=$(curl -fsS --max-time 10 -X POST "http://127.0.0.1:$PORT/mcp" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' 2>/dev/null \
    | sed -n 's/^data: //p' \
    | node -e 'let b="";process.stdin.on("data",d=>b+=d).on("end",()=>{try{console.log(JSON.parse(b).result.tools.length)}catch{console.log("?")}})')
echo "-> tools listable unauthenticated: $tools"

# The site, the docs and the listings print the tool count from /tools.json
# (since 1.7.3). It must state the version installed and the count tools/list
# just gave, or every page that reads it would print a wrong number.
manifest=$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/tools.json" 2>/dev/null \
    | node -e 'let b="";process.stdin.on("data",d=>b+=d).on("end",()=>{try{const m=JSON.parse(b);console.log(`${m.version} ${m.count}`)}catch{console.log("? ?")}})')
[[ "$manifest" == "$VERSION $tools" ]] \
    || die "/tools.json states '$manifest' (version count), expected '$VERSION $tools'"
echo "-> /tools.json: version $VERSION, $tools tools"

# Releases before this layout were installed with `npm install -g`. The unit no
# longer runs that copy.
if npm ls -g --depth 0 "$PKG" >/dev/null 2>&1; then
    echo "-> note: a global npm install of $PKG is still present and unused. Remove it with: npm uninstall -g $PKG"
fi

echo
echo "OK. $UNIT_NAME $VERSION is running from $APP_DIR on 127.0.0.1:$PORT"
echo "Installed versions: $(cd "$INSTALL_ROOT" && ls -1 | tr '\n' ' ')"
echo "It is reachable only from this host until a reverse proxy or tunnel points at it."

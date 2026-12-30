#!/usr/bin/env bash
# Build the unsigned macOS arm64 installer on an Apple Silicon Mac and publish it to
# the Aliyun OSS website prefix, adding mac-arm64 to the latest.json that the CI
# release workflow already published for the same release tag.
set -euo pipefail

usage() {
  cat <<'EOF'
用法: bash apps/desktop/scripts/publish-macos-arm64-unsigned.sh --release-tag <zr-X.Y.Z> [--build-version <版本>]

在 Apple Silicon Mac 上构建未签名 macOS arm64 DMG，上传到 OSS 的 updates/ 并更新 latest.json。

选项:
  --release-tag <tag>     发布标签，形如 zr-0.3.0；latest.json 的 tag 必须与之一致
  --build-version <版本>  可选，默认由产品版本和标签推导（如 0.3.0-rc.5 + zr-0.3.0 -> 0.3.0-rc.5.0.3.0）

环境变量:
  OSS_ACCESS_KEY_ID       阿里云 AccessKey ID；未设置时在终端提示输入
  OSS_ACCESS_KEY_SECRET   阿里云 AccessKey Secret；未设置时在终端隐藏输入
  OSS_BUCKET              默认 mauwork-releases
  OSS_REGION              默认 cn-hangzhou
  OSS_ENDPOINT            默认 https://oss-cn-hangzhou.aliyuncs.com
  MAUWORK_DOWNLOAD_ORIGIN 默认 https://mauwork-releases.oss-cn-hangzhou.aliyuncs.com
EOF
}

die() {
  printf '错误: %s\n' "$1" >&2
  exit 1
}

release_tag=""
build_version=""
while [ $# -gt 0 ]; do
  case "$1" in
    --release-tag)
      [ $# -ge 2 ] || die '--release-tag 缺少参数'
      release_tag="$2"
      shift 2
      ;;
    --build-version)
      [ $# -ge 2 ] || die '--build-version 缺少参数'
      build_version="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "未知参数: $1（使用 --help 查看用法）"
      ;;
  esac
done

[ -n "$release_tag" ] || { usage >&2; die '必须提供 --release-tag'; }
[[ "$release_tag" =~ ^zr-[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "发布标签必须形如 zr-X.Y.Z，当前: $release_tag"

if [ "$(uname -s)" != 'Darwin' ] || [ "$(uname -m)" != 'arm64' ]; then
  die "只能在 Apple Silicon Mac 上运行（当前 $(uname -s)/$(uname -m)）"
fi
xcode-select -p >/dev/null 2>&1 || die '缺少 Xcode Command Line Tools，请先运行 xcode-select --install'
command -v python3 >/dev/null 2>&1 || die '缺少 python3，请先安装 Xcode Command Line Tools'
command -v node >/dev/null 2>&1 || die '缺少 Node.js，请安装 24.22.3+（或 26.13.1+）'
node -e '
const [major, minor, patch] = process.versions.node.split(".").map(Number);
const supported = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
  || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
  || major > 26;
if (!supported) {
  console.error(`错误: 需要 Node 24.22.3+ 或 26.13.1+，当前 v${process.versions.node}`);
  process.exit(1);
}
' || exit 1
if ! command -v pnpm >/dev/null 2>&1; then
  command -v corepack >/dev/null 2>&1 || die '缺少 pnpm，请安装 pnpm 11.28.5'
  corepack enable
fi

cd "$(dirname "$0")/../../.."
[ -f apps/desktop/scripts/package-target.ts ] || die '不在 mauwork 仓库中'

if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  die '工作区有未提交的修改，请先在干净的 checkout 上运行'
fi

: "${OSS_BUCKET:=mauwork-releases}"
: "${OSS_REGION:=cn-hangzhou}"
: "${OSS_ENDPOINT:=https://oss-cn-hangzhou.aliyuncs.com}"
: "${MAUWORK_DOWNLOAD_ORIGIN:=https://mauwork-releases.oss-cn-hangzhou.aliyuncs.com}"

if [ -z "${OSS_ACCESS_KEY_ID:-}" ]; then
  [ -t 0 ] || die '未设置 OSS_ACCESS_KEY_ID'
  read -r -p 'OSS_ACCESS_KEY_ID: ' OSS_ACCESS_KEY_ID
fi
if [ -z "${OSS_ACCESS_KEY_SECRET:-}" ]; then
  [ -t 0 ] || die '未设置 OSS_ACCESS_KEY_SECRET'
  read -r -s -p 'OSS_ACCESS_KEY_SECRET: ' OSS_ACCESS_KEY_SECRET
  printf '\n'
fi
[ -n "$OSS_ACCESS_KEY_ID" ] && [ -n "$OSS_ACCESS_KEY_SECRET" ] || die 'OSS 凭据不能为空'
export OSS_ACCESS_KEY_ID OSS_ACCESS_KEY_SECRET OSS_BUCKET OSS_REGION OSS_ENDPOINT MAUWORK_DOWNLOAD_ORIGIN

product_version=$(node -p "require('./package.json').version")
if [ -z "$build_version" ]; then
  build_version="$product_version.${release_tag#zr-}"
fi
echo "==> 发布标签: $release_tag，构建版本: $build_version"

echo '==> 安装锁定依赖'
pnpm install --frozen-lockfile

echo '==> 构建 macOS arm64 未签名安装包'
DSH_BUILD_CLIENT_PROFILE=official \
DSH_DESKTOP_UPDATE_CHANNEL=stable \
MAUWORK_DOWNLOAD_ORIGIN="$MAUWORK_DOWNLOAD_ORIGIN" \
pnpm --dir apps/desktop run package:mac:arm64:unsigned --build-version "$build_version"

dmg="apps/desktop/.desktop-build/targets/mac-arm64/unsigned-artifacts/mauwork-${build_version}-mac-arm64-unsigned.dmg"
[ -f "$dmg" ] || die "没有找到安装包: $dmg"
export RELEASE_TAG="$release_tag" DMG_PATH="$dmg"

if python3 -c 'import boto3' >/dev/null 2>&1; then
  oss_python=python3
else
  venv_dir=$(mktemp -d "${TMPDIR:-/tmp}/mauwork-oss.XXXXXX")
  trap 'rm -rf "$venv_dir"' EXIT
  python3 -m venv "$venv_dir/venv" || die '无法创建 Python 虚拟环境'
  "$venv_dir/venv/bin/python" -m pip install --quiet --disable-pip-version-check boto3 || die '安装 boto3 失败（需要访问 PyPI）'
  oss_python="$venv_dir/venv/bin/python"
fi

echo '==> 上传安装包并更新 latest.json'
"$oss_python" - <<'PY'
import json
import os
from pathlib import Path

import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config
from botocore.exceptions import ClientError

endpoint = os.environ['OSS_ENDPOINT'].strip() or 'https://oss-cn-hangzhou.aliyuncs.com'
bucket = os.environ['OSS_BUCKET'].strip() or 'mauwork-releases'
region = os.environ['OSS_REGION'].strip() or 'cn-hangzhou'
origin = os.environ['MAUWORK_DOWNLOAD_ORIGIN'].strip().rstrip('/')
tag = os.environ['RELEASE_TAG'].strip()
dmg = Path(os.environ['DMG_PATH'])
website_prefix = 'updates'
manifest_key = f'{website_prefix}/latest.json'

s3 = boto3.client(
    's3',
    endpoint_url=endpoint,
    region_name=region,
    aws_access_key_id=os.environ['OSS_ACCESS_KEY_ID'],
    aws_secret_access_key=os.environ['OSS_ACCESS_KEY_SECRET'],
    config=Config(
        signature_version='s3',
        s3={'addressing_style': 'virtual'},
        retries={'max_attempts': 10, 'mode': 'adaptive'},
        connect_timeout=10,
        read_timeout=120,
        max_pool_connections=32,
    ),
)
transfer = TransferConfig(max_concurrency=16, multipart_threshold=64 * 1024 * 1024, multipart_chunksize=16 * 1024 * 1024)

try:
    response = s3.get_object(Bucket=bucket, Key=manifest_key)
except ClientError as error:
    code = error.response.get('Error', {}).get('Code', '')
    if code in ('404', 'NotFound', 'NoSuchKey', 'NoSuchBucket'):
        raise SystemExit(f'OSS 上没有 {manifest_key}，请先用 CI 发布该标签的 Windows 安装包')
    raise
manifest = json.loads(response['Body'].read().decode('utf-8'))
if manifest.get('tag') != tag:
    raise SystemExit(f"OSS {manifest_key} 的 tag 是 {manifest.get('tag')!r}，与 --release-tag {tag} 不一致")
if not isinstance(manifest.get('files'), dict):
    raise SystemExit(f'OSS {manifest_key} 缺少 files 字段')

key = f'{website_prefix}/{dmg.name}'
size = dmg.stat().st_size


def exists(object_key, expected_size):
    try:
        return s3.head_object(Bucket=bucket, Key=object_key).get('ContentLength') == expected_size
    except ClientError as error:
        code = error.response.get('Error', {}).get('Code', '')
        if code in ('404', 'NotFound', 'NoSuchKey', 'NoSuchBucket'):
            return False
        raise


if exists(key, size):
    print(f'skipped {key} (already on OSS)', flush=True)
else:
    s3.upload_file(str(dmg), bucket, key, Config=transfer)
    print(f'uploaded {key} ({size / 1024 / 1024:.1f} MiB)', flush=True)

manifest['files']['mac-arm64'] = f'{origin}/{website_prefix}/{dmg.name}'
body = (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
s3.put_object(Bucket=bucket, Key=manifest_key, Body=body, ContentType='application/json', CacheControl='no-cache')
print(f'updated {manifest_key} (tag {tag})', flush=True)
print(f"mac-arm64: {manifest['files']['mac-arm64']}", flush=True)
PY

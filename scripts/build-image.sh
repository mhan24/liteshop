#!/usr/bin/env bash
# 用法：scripts/build-image.sh [提交] [输出.tar.gz]。标准输出为镜像 ID。
set -euo pipefail
[ "$#" -le 2 ] && [ -n "${1-HEAD}" ] || { echo "用法：$0 [提交] [输出.tar.gz]" >&2; exit 2; }
output=${2:-}
if [ "$#" -eq 2 ]; then
  [ -n "$output" ] && [ ! -d "$output" ] || { echo "请选择镜像归档文件名" >&2; exit 2; }
  case "$output" in /*) ;; *) output="$PWD/$output";; esac
fi
cd "$(dirname "$0")/.."
sha=$(git rev-parse --verify --end-of-options "${1-HEAD}^{commit}")
image="liteshop:$sha"

# 固定本机 Docker socket 和内置 builder，避免 Docker context 或 buildx 的默认选择指向远端。
context=$(docker context show)
endpoint=$(docker context inspect "$context" --format '{{.Endpoints.docker.Host}}')
case "$endpoint" in unix:///*) ;; *) echo "构建需要本机 Docker Unix socket" >&2; exit 1;; esac
unset DOCKER_CONTEXT BUILDKIT_HOST BUILDX_BUILDER
export DOCKER_HOST="$endpoint"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
metadata='{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Id}}'
details=$(docker image inspect --format "$metadata" "$image" 2>/dev/null) || details=
if [[ ! "$details" =~ ^linux/arm64\ $sha\ sha256:[0-9a-f]{64}$ ]]; then
  echo "在本机构建 $image (linux/arm64)" >&2
  git archive --format=tar "$sha" | tar -xf - -C "$work"
  docker buildx build --builder default --platform linux/arm64 \
    --provenance=false --load --label "org.opencontainers.image.revision=$sha" --tag "$image" "$work" >&2
  details=$(docker image inspect --format "$metadata" "$image")
fi
[[ "$details" =~ ^linux/arm64\ $sha\ sha256:[0-9a-f]{64}$ ]] || { echo "镜像的提交或平台校验失败" >&2; exit 1; }

if [ "$#" -eq 2 ]; then
  archive=$(mktemp "$output.XXXXXX")
  trap 'rm -rf "$work"; rm -f "$archive"' EXIT
  docker image save "$image" | gzip -1 > "$archive"
  mv -- "$archive" "$output"
fi
printf '%s\n' "${details##* }"

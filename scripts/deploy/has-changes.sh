#!/usr/bin/env bash
# BASE から HEAD の間にデプロイが必要な変更があれば true、無ければ false を出力する
set -euo pipefail

base=${1-}
head=${2-}

if ! git rev-parse --verify --quiet "$head^{commit}" >/dev/null; then
  echo 'HEAD が commit ではありません' >&2
  exit 1
fi

# 比べる相手が分からないときは、デプロイする
if [[ $base =~ ^0*$ ]] || ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
  echo true
  exit 0
fi

status=0
git diff --quiet --no-renames "$base" "$head" -- \
  ':(top)' ':(top,exclude)docs' ':(top,exclude).claude' ':(top,exclude,glob)**/*.md' || status=$?

case $status in
  0) echo false ;;
  1) echo true ;;
  *) exit "$status" ;;
esac

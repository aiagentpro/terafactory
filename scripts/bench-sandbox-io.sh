#!/usr/bin/env bash
# What gVisor costs a ticket (ADR-092): times an empty container's
# start under runc and runsc, and a given command in a given checkout under
# runc, under runsc with the checkout bind-mounted, and under runsc with the
# checkout copied onto tmpfs first. Maintainer tooling, run by hand on a
# host that already has Docker and the runsc runtime; it changes no host
# configuration. Bind-mounted runs write to the checkout, so give it a
# scratch clone. Needs bash 5 (EPOCHREALTIME).
#
# Usage: scripts/bench-sandbox-io.sh --image NAME@sha256:DIGEST --checkout DIR [--runs N] [--tmpfs-size SIZE] -- COMMAND [ARG...]
# Prints one JSON line per sample on stderr and a markdown table on stdout.
set -euo pipefail

# Three timed runs give a median that one slow start cannot move; each mode also gets one untimed warm-up.
RUNS=3
WARMUPS=1
# Room for a checkout with its dependencies installed; tmpfs takes memory only as it fills.
TMPFS_SIZE="4g"
# Where the checkout is seen inside the container, and where the tmpfs copy is made.
SRC_DIR="/src"
WORK_DIR="/work"

IMAGE=""
CHECKOUT=""

die() { printf '{"event":"bench.error","detail":"%s"}\n' "$1" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="${2:?--image needs a pinned image}"; shift 2 ;;
    --checkout) CHECKOUT="${2:?--checkout needs a directory}"; shift 2 ;;
    --runs) RUNS="${2:?--runs needs a number}"; shift 2 ;;
    --tmpfs-size) TMPFS_SIZE="${2:?--tmpfs-size needs a size such as 4g}"; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    --) shift; break ;;
    *) die "unknown option $1" ;;
  esac
done

[ -n "${EPOCHREALTIME:-}" ] || die "bash 5 or later is needed for EPOCHREALTIME"
[ -n "$IMAGE" ] || die "--image is required"
case "$IMAGE" in *@sha256:*) ;; *) die "--image must be pinned by digest (name@sha256:<digest>)" ;; esac
[ -n "$CHECKOUT" ] && [ -d "$CHECKOUT" ] || die "--checkout must name an existing directory"
[[ "$RUNS" =~ ^[1-9][0-9]*$ ]] || die "--runs must be a positive whole number"
[ $# -gt 0 ] || die "give the command to time after --"
command -v docker >/dev/null || die "docker is not installed"
docker info --format '{{json .Runtimes}}' | grep -q '"runsc"' || die "the runsc runtime is not registered with Docker; this script does not configure it"

CHECKOUT="$(cd "$CHECKOUT" && pwd)"
USER_FLAG="$(id -u):$(id -g)"

# Milliseconds since the epoch, from bash's own clock.
now_ms() {
  local t="${EPOCHREALTIME/[.,]/}"
  printf '%d' "$((10#$t / 1000))"
}

# Runs "$@" once and prints how long it took in milliseconds; the command's output is discarded, its failure is not.
time_ms() {
  local start end
  start="$(now_ms)"
  "$@" >/dev/null 2>&1 || return 1
  end="$(now_ms)"
  printf '%d' "$((end - start))"
}

median() {
  sort -n | awk '{ v[NR] = $1 } END { if (NR % 2) print v[(NR + 1) / 2]; else print int((v[NR / 2] + v[NR / 2 + 1]) / 2) }'
}

declare -a MODES=()
declare -A MEDIANS=()

# Times one mode: warm-ups first, then RUNS samples, each a JSON line; records the median.
bench() {
  local mode="$1"; shift
  local i ms samples=""
  for ((i = 1; i <= WARMUPS; i++)); do "$@" >/dev/null 2>&1 || die "$mode failed on its warm-up run"; done
  for ((i = 1; i <= RUNS; i++)); do
    ms="$(time_ms "$@")" || die "$mode failed on run $i"
    printf '{"event":"bench.sample","mode":"%s","run":%d,"ms":%d}\n' "$mode" "$i" "$ms" >&2
    samples+="$ms"$'\n'
  done
  MODES+=("$mode")
  MEDIANS["$mode"]="$(printf '%s' "$samples" | median)"
}

docker pull --quiet "$IMAGE" >/dev/null || die "could not pull $IMAGE"
printf '{"event":"bench.started","image":"%s","runs":%d,"tmpfs_size":"%s"}\n' "$IMAGE" "$RUNS" "$TMPFS_SIZE" >&2

run_in() { local runtime="$1"; shift; docker run --rm --runtime="$runtime" --user "$USER_FLAG" "$@"; }

bench "empty start, runc" run_in runc "$IMAGE" true
bench "empty start, runsc" run_in runsc "$IMAGE" true
bench "command, runc, bind mount" run_in runc -v "$CHECKOUT:$WORK_DIR" -w "$WORK_DIR" "$IMAGE" "$@"
bench "command, runsc, bind mount" run_in runsc -v "$CHECKOUT:$WORK_DIR" -w "$WORK_DIR" "$IMAGE" "$@"
# The copy is part of the cost of working on tmpfs, so it is timed with the command, and alone beside it.
bench "copy onto tmpfs, runsc" run_in runsc --tmpfs "$WORK_DIR:exec,size=$TMPFS_SIZE,mode=1777" -v "$CHECKOUT:$SRC_DIR:ro" "$IMAGE" sh -c "cp -a $SRC_DIR/. $WORK_DIR/"
bench "command, runsc, tmpfs copy" run_in runsc --tmpfs "$WORK_DIR:exec,size=$TMPFS_SIZE,mode=1777" -v "$CHECKOUT:$SRC_DIR:ro" -w "$WORK_DIR" "$IMAGE" sh -c "cp -a $SRC_DIR/. $WORK_DIR/ && exec \"\$@\"" sh "$@"

printf '| Mode | Median of %d (ms) |\n|---|---:|\n' "$RUNS"
for mode in "${MODES[@]}"; do printf '| %s | %d |\n' "$mode" "${MEDIANS[$mode]}"; done
printf '{"event":"bench.finished","modes":%d}\n' "${#MODES[@]}" >&2

#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pass=--lab-reorder-broadcast
bash build.sh
./lab-opt "$pass" --verify-each test.mlir > "$tmp/out" 2>"$tmp/count"
grep -Fx 'before=1 cached=1 fresh=0' "$tmp/count"
FileCheck-23 --implicit-check-not='tensor.splat %arg1' check.txt < "$tmp/out"
./lab-opt "$pass" "$tmp/out" > "$tmp/twice"
diff -u "$tmp/out" "$tmp/twice"
bash walk.sh
./walk-opt "$pass" test.mlir > "$tmp/walk"
grep -E 'math.exp .* : tensor<4xf32>' "$tmp/walk"
bash trace.sh
./trace-opt "$pass" test.mlir > "$tmp/traced" 2>"$tmp/events"
diff -u "$tmp/out" "$tmp/traced"
grep -Fx 'work=4 stale=4 hit=0 after=0' "$tmp/events"
test "$(grep -cx 'erase tensor.splat' "$tmp/events")" -eq 2
(cd iface && bash build.sh && ./cost) > "$tmp/cost"
grep -Fx 'total 3' "$tmp/cost"
./lab-opt "$pass" --verify-each boundaries.mlir | FileCheck-23 boundaries.mlir
./lab-opt "$pass" dynamic.mlir > "$tmp/dynamic"
grep -F ' : tensor<?xf32>' "$tmp/dynamic" | grep 'arith.addf'
./lab-opt "$pass" one.mlir > "$tmp/one"
./walk-opt "$pass" one.mlir > "$tmp/manual"
test "$(grep -c tensor.splat "$tmp/one")" -eq 1
test "$(grep -c tensor.splat "$tmp/manual")" -eq 3

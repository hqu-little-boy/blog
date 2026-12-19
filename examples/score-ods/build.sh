#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
L=${LLVM_ROOT:-$HOME/.triton/llvm/llvm-ubuntu-arm64}
out=$(mktemp -d)
printf 'Generated files: %s\n' "$out" >&2
gen() { "$L/bin/mlir-tblgen" -I "$L/include" ScoreOps.td "-gen-$1" -o "$out/$2.inc"; }
gen dialect-decls Dialect.h
gen dialect-defs Dialect.cpp
gen op-decls ScoreOps.h
gen op-defs ScoreOps.cpp
"$L/bin/clang++" -std=c++20 -fno-rtti -fno-exceptions -I"$out" -isystem "$L/include" main.cpp \
  -Wl,--start-group "$L"/lib/libMLIR*.a "$L"/lib/libLLVM*.a -Wl,--end-group \
  -lpthread -ldl -lz -lzstd -lm -o "$out/score-opt"
printf '%s\n' "$out"

#!/usr/bin/env bash
set -eu
T=${TRITON_SRC:-$HOME/git/triton}
B=${TRITON_BUILD:-$T/debug}
L=${LLVM_ROOT:-$HOME/.triton/llvm/llvm-ubuntu-arm64}
"$L/bin/clang++" -std=c++20 -fno-rtti -fno-exceptions \
  -I"$T/include" -I"$B/include" -isystem "$L/include" tt.cpp \
  "$B"/lib/Dialect/Triton/IR/CMakeFiles/TritonIR.dir/*.o \
  -Wl,--start-group "$L"/lib/libMLIR*.a "$L"/lib/libLLVM*.a -Wl,--end-group \
  -lpthread -ldl -lz -lzstd -lm -o ttir-opt

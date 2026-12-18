#!/usr/bin/env bash
set -eu
p=$(llvm-config-23 --prefix)
for kind in decls defs; do
  mlir-tblgen-23 -I "$p/include" -gen-op-interface-$kind LabInterfaces.td -o iface-$kind.inc
  mlir-tblgen-23 -I "$p/include" -gen-dialect-$kind Ops.td -o dialect-$kind.inc
  mlir-tblgen-23 -I "$p/include" -gen-op-$kind Ops.td -o ops-$kind.inc
done
clang++-23 -std=c++17 -I"$p/include" main.cpp -L"$p/lib" \
  -Wl,-rpath,"$p/lib" -lMLIR -lLLVM -o cost

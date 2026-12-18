p=$(llvm-config-23 --prefix)
clang++-23 -std=c++17 -I"$p/include" walk.cpp -L"$p/lib" \
  -Wl,-rpath,"$p/lib" -lMLIR -lLLVM -o walk-opt

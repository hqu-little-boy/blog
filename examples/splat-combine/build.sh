p=$(llvm-config-23 --prefix)
clang++-23 -std=c++17 -I"$p/include" lab.cpp -L"$p/lib" \
  -Wl,-rpath,"$p/lib" -lMLIR -lLLVM -o lab-opt

#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/OpImplementation.h"
#include "mlir/Parser/Parser.h"
#include "iface-decls.inc"
#include "dialect-decls.inc"
#define GET_OP_CLASSES
#include "ops-decls.inc"
#include "iface-defs.inc"
#include "dialect-defs.inc"
#define GET_OP_CLASSES
#include "ops-defs.inc"

using namespace mlir;
void lab::LabDialect::initialize() {
  addOperations<lab::AddOp, lab::FmaOp>();
}
int64_t lab::AddOp::getComputeCost() { return 1; }
int64_t lab::FmaOp::getComputeCost() { return 2; }

int main() {
  MLIRContext ctx;
  ctx.getOrLoadDialect<func::FuncDialect>();
  ctx.getOrLoadDialect<lab::LabDialect>();
  auto mod = parseSourceFile<ModuleOp>("cost.mlir", &ctx);
  if (!mod)
    return 1;
  int64_t total = 0;
  mod->walk([&](Operation *op) {
    if (auto c = dyn_cast<lab::ComputeCostOpInterface>(op)) {
      auto n = c.getComputeCost();
      llvm::outs() << op->getName() << " " << n << "\n";
      total += n;
    }
  });
  llvm::outs() << "total " << total << "\n";
}

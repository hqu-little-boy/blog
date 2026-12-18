#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/Math/IR/Math.h"
#include "mlir/Dialect/Tensor/IR/Tensor.h"
#include "mlir/IR/PatternMatch.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "mlir/Pass/Pass.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"
#include "mlir/Transforms/GreedyPatternRewriteDriver.h"

using namespace mlir;
namespace {
struct Lab : PassWrapper<Lab, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Lab)
  StringRef getArgument() const override { return "lab-reorder-broadcast"; }
  StringRef getDescription() const override { return "Sink splats and trace analysis"; }

  void runOnOperation() override {
    ModuleOp module = getOperation();
    IRRewriter rw(&getContext());
    module.walk<WalkOrder::PostOrder>([&](arith::AddFOp add) {
      auto a = add.getLhs().getDefiningOp<tensor::SplatOp>();
      auto b = add.getRhs().getDefiningOp<tensor::SplatOp>();
      if (!a || !b)
        return;
      auto t = cast<RankedTensorType>(add.getType());
      if (!t.hasStaticShape() || t.getNumElements() == 0 ||
          t.getEncoding() || !add->getDiscardableAttrDictionary().empty())
        return;
      rw.setInsertionPoint(add);
      auto *sum = mlir::clone(rw, add.getOperation(),
                              TypeRange{t.getElementType()},
                              ValueRange{a.getInput(), b.getInput()});
      rw.replaceOpWithNewOp<tensor::SplatOp>(add, t, sum->getResult(0));
    });
  }
};
} // namespace

int main(int argc, char **argv) {
  DialectRegistry registry;
  registry.insert<func::FuncDialect, arith::ArithDialect,
                  math::MathDialect, tensor::TensorDialect>();
  PassRegistration<Lab>();
  return failed(MlirOptMain(argc, argv, "Splat lab\n", registry));
}

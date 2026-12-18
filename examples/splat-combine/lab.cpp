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
struct Combine : OpTraitRewritePattern<OpTrait::Elementwise> {
  using OpTraitRewritePattern::OpTraitRewritePattern;

  LogicalResult matchAndRewrite(Operation *op,
                                PatternRewriter &rw) const override {
    if (op->getNumResults() != 1 || !op->getNumOperands() ||
        op->getNumRegions() || op->getNumSuccessors())
      return failure();
    auto ty = dyn_cast<RankedTensorType>(op->getResult(0).getType());
    if (!ty || !ty.hasStaticShape() || ty.getNumElements() == 0 ||
        ty.getEncoding() || !isa<IntegerType, FloatType>(ty.getElementType()))
      return failure();
    auto ns = op->getName().getDialectNamespace();
    if ((ns != "arith" && ns != "math") ||
        !op->hasTrait<OpTrait::Scalarizable>() || !isPure(op) ||
        !op->getDiscardableAttrDictionary().empty())
      return failure();

    SmallVector<Value> args;
    for (Value v : op->getOperands()) {
      auto s = v.getDefiningOp<tensor::SplatOp>();
      if (!s)
        return rw.notifyMatchFailure(op, "expected a direct splat");
      if (s.getType() != ty.clone(s.getInput().getType()))
        return failure();
      args.push_back(s.getInput());
    }

    Operation *inner = mlir::clone(rw, op, TypeRange{ty.getElementType()}, args);
    rw.replaceOpWithNewOp<tensor::SplatOp>(op, ty, inner->getResult(0));
    return success();
  }
};

struct TensorAdds {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(TensorAdds)
  unsigned count = 0;
  explicit TensorAdds(Operation *root) {
    root->walk([&](arith::AddFOp a) {
      if (isa<RankedTensorType>(a.getType()))
        ++count;
    });
    llvm::errs() << "construct " << count << "\n";
  }
};

struct Lab : PassWrapper<Lab, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Lab)
  StringRef getArgument() const override { return "lab-reorder-broadcast"; }
  StringRef getDescription() const override { return "Sink splats and trace analysis"; }

  void runOnOperation() override {
    unsigned before = getAnalysis<TensorAdds>().count;
    RewritePatternSet patterns(&getContext());
    patterns.add<Combine>(&getContext());
    if (failed(applyPatternsGreedily(getOperation(), std::move(patterns)))) {
      signalPassFailure();
      return;
    }
    unsigned cached = getAnalysis<TensorAdds>().count;
    getAnalysisManager().clear();
    unsigned fresh = getAnalysis<TensorAdds>().count;
    llvm::errs() << "before=" << before << " cached=" << cached
                 << " fresh=" << fresh << "\n";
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

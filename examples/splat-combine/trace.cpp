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

struct Trace : RewriterBase::Listener {
  void notifyOperationInserted(Operation *op,
                               OpBuilder::InsertPoint previous) override {
    llvm::errs() << (previous.isSet() ? "move " : "insert ")
                 << op->getName() << " " << op->getResultTypes() << "\n";
  }
  void notifyOperationErased(Operation *op) override {
    llvm::errs() << "erase " << op->getName() << "\n";
  }
  void notifyOperationModified(Operation *op) override {
    llvm::errs() << "modify " << op->getName() << "\n";
  }
};
struct Estimate {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Estimate)
  unsigned work;
  Estimate(Operation *, AnalysisManager &am)
      : work(am.getAnalysis<TensorAdds>().count * 4) {}
  bool isInvalidated(const AnalysisManager::PreservedAnalyses &pa) {
    return !pa.isPreserved<Estimate>() || !pa.isPreserved<TensorAdds>();
  }
};
struct Plan {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Plan)
  unsigned work;
  Plan(Operation *, AnalysisManager &am)
      : work(am.getAnalysis<Estimate>().work) {}
  bool isInvalidated(const AnalysisManager::PreservedAnalyses &pa) {
    return !pa.isPreserved<Plan>() || !pa.isPreserved<Estimate>();
  }
};
struct Lab : PassWrapper<Lab, OperationPass<ModuleOp>> {
  MLIR_DEFINE_EXPLICIT_INTERNAL_INLINE_TYPE_ID(Lab)
  StringRef getArgument() const override { return "lab-reorder-broadcast"; }
  StringRef getDescription() const override { return "Sink splats and trace analysis"; }

  void runOnOperation() override {
    auto am = getAnalysisManager();
    unsigned before = am.getAnalysis<Plan>().work;
    Trace trace;
    GreedyRewriteConfig cfg;
    cfg.setListener(&trace);
    RewritePatternSet patterns(&getContext());
    patterns.add<Combine>(&getContext());
    if (failed(applyPatternsGreedily(getOperation(), std::move(patterns), cfg))) {
      signalPassFailure();
      return;
    }
    unsigned stale = am.getAnalysis<Plan>().work;
    AnalysisManager::PreservedAnalyses pa;
    pa.preserve<Estimate, Plan>();
    am.invalidate(pa);
    bool hit = am.getCachedAnalysis<Plan>().has_value();
    unsigned after = am.getAnalysis<Plan>().work;
    llvm::errs() << "work=" << before << " stale=" << stale
                 << " hit=" << hit << " after=" << after << "\n";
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

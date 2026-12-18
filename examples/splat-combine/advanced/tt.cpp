#include "mlir/Dialect/Utils/StructuredOpsUtils.h"
#include "mlir/IR/Matchers.h"
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/Math/IR/Math.h"
#include "triton/Dialect/Triton/IR/Dialect.h"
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
    if (!op->getNumResults() || !op->getNumOperands() ||
        op->getNumRegions() || op->getNumSuccessors())
      return failure();
    auto ns = op->getName().getDialectNamespace();
    if ((ns != "arith" && ns != "math") ||
        !op->hasTrait<OpTrait::Scalarizable>() || !isPure(op) ||
        !op->getDiscardableAttrDictionary().empty())
      return failure();

    auto first = dyn_cast<RankedTensorType>(op->getResult(0).getType());
    if (!first || !first.hasStaticShape() || first.getNumElements() == 0)
      return failure();
    auto accepts = [&](Type type) {
      auto t = dyn_cast<RankedTensorType>(type);
      return t && !t.getEncoding() && t.getShape() == first.getShape() &&
             isa<IntegerType, FloatType>(t.getElementType());
    };
    SmallVector<Type> types;
    for (Type t : op->getResultTypes()) {
      if (!accepts(t))
        return failure();
      types.push_back(cast<RankedTensorType>(t).getElementType());
    }

    SmallVector<Value> args(op->getNumOperands());
    SmallVector<std::pair<unsigned, TypedAttr>> constants;
    for (auto [i, v] : llvm::enumerate(op->getOperands())) {
      if (!accepts(v.getType()))
        return failure();
      if (auto s = v.getDefiningOp<triton::SplatOp>()) {
        args[i] = s.getSrc();
        continue;
      }
      DenseElementsAttr dense;
      if (!matchPattern(v, m_Constant(&dense)) || !dense.isSplat())
        return rw.notifyMatchFailure(op, "expected uniform input");
      auto attr = dyn_cast<TypedAttr>(dense.getSplatValue<Attribute>());
      if (!attr || !arith::ConstantOp::isBuildableWith(attr, attr.getType()))
        return failure();
      constants.emplace_back(i, attr);
    }

    for (auto [i, attr] : constants)
      args[i] = arith::ConstantOp::create(rw, op->getLoc(), attr).getResult();
    Operation *inner = mlir::clone(rw, op, types, args);
    SmallVector<Value> replacements;
    for (auto [type, value] :
         llvm::zip_equal(op->getResultTypes(), inner->getResults())) {
      auto s = triton::SplatOp::create(rw, op->getLoc(), type, value);
      replacements.push_back(s.getResult());
    }
    rw.replaceOp(op, replacements);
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
                  math::MathDialect, triton::TritonDialect>();
  PassRegistration<Lab>();
  return failed(MlirOptMain(argc, argv, "Splat lab\n", registry));
}

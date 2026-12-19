#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/OpImplementation.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"
using namespace mlir;

namespace mlir::OpTrait {
template <typename Concrete>
class ScoreTensorResult : public TraitBase<Concrete, ScoreTensorResult> {
public:
  static LogicalResult verifyTrait(Operation *op) {
    if (op->getNumResults() != 1)
      return op->emitOpError("requires exactly one result");
    Type t = op->getResult(0).getType();
    if (!isa<RankedTensorType>(t))
      return op->emitOpError("requires a ranked tensor result, got ") << t;
    return success();
  }
  RankedTensorType getScoreResultType() {
    return cast<RankedTensorType>(this->getOperation()->getResult(0).getType());
  }
  Type getOutputElementType() { return getScoreResultType().getElementType(); }
};
} // namespace mlir::OpTrait
#include "Dialect.h.inc"
#define GET_OP_CLASSES
#include "ScoreOps.h.inc"
#include "Dialect.cpp.inc"
#define GET_OP_CLASSES
#include "ScoreOps.cpp.inc"

void score::ScoreDialect::initialize() {
  addOperations<AddOp, SubOp, ComputeOp, ProbeOp>();
}
LogicalResult score::AddOp::verify() {
  auto lhs = getInputElementType();
  auto rhs = getRhs().getType().getElementType();
  auto supported = [](Type t) { return t.isF16() || t.isBF16() || t.isF32(); };
  if (lhs != rhs)
    return emitOpError("requires identical input element types, got ")
           << lhs << " and " << rhs;
  if (!supported(lhs) || !supported(getOutputElementType()))
    return emitOpError("requires f16, bf16 or f32 elements");
  return success();
}
int main(int argc, char **argv) {
  DialectRegistry registry;
  registry.insert<func::FuncDialect, score::ScoreDialect>();
  return asMainReturnCode(MlirOptMain(argc, argv, "Score ODS lab\n", registry));
}

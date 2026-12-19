include "mlir/IR/OpBase.td"
include "mlir/IR/Properties.td"

def Score_Dialect : Dialect {
  let name = "score";
  let cppNamespace = "::score";
}
class Score_Op<string mnemonic, list<Trait> extra = []>
    : Op<Score_Dialect, mnemonic, extra>;

def TensorContract : NativeOpTrait<"ScoreTensorResult">;
class Score_TensorOp<string mnemonic, list<Trait> extra = []>
    : Score_Op<mnemonic, !listconcat([TensorContract], extra)> {
  let results = (outs AnyRankedTensor:$output);
}
class Score_BinaryOp<string mnemonic, list<Trait> extra = []>
    : Score_TensorOp<mnemonic, extra> {
  let arguments = (ins AnyRankedTensor:$lhs, AnyRankedTensor:$rhs);
  let extraClassDeclaration = [{
    ::mlir::Type getInputElementType();
  }];
  let extraClassDefinition = [{
    ::mlir::Type $cppClass::getInputElementType() {
      return getLhs().getType().getElementType();
    }
  }];
}
def Score_AddOp : Score_BinaryOp<"add", [Commutative]> {
  let hasVerifier = 1;
}
def Score_SubOp : Score_BinaryOp<"sub">;
def Score_ComputeOp : Score_TensorOp<"compute"> {
  let arguments = (ins AnyRankedTensor:$lhs, AnyRankedTensor:$rhs,
                       I64Attr:$axis, BoolAttr:$enable_relu, I32Prop:$mode);
}
// Intentionally weaker ODS constraint to isolate the trait check.
def Score_ProbeOp : Score_Op<"probe", [TensorContract]> {
  let results = (outs AnyType:$output);
}

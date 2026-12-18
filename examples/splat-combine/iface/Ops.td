include "LabInterfaces.td"
def Lab_Dialect : Dialect {
  let name = "lab";
  let cppNamespace = "::mlir::lab";
}
class Lab_Op<string name, list<Trait> traits = []>
    : Op<Lab_Dialect, name, traits>;
def Lab_AddOp : Lab_Op<"add",
    [DeclareOpInterfaceMethods<ComputeCostOpInterface>]> {
  let arguments = (ins F32:$lhs, F32:$rhs);
  let results = (outs F32:$result);
}
def Lab_FmaOp : Lab_Op<"fma",
    [DeclareOpInterfaceMethods<ComputeCostOpInterface>]> {
  let arguments = (ins F32:$a, F32:$b, F32:$c);
  let results = (outs F32:$result);
}

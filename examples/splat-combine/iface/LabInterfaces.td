include "mlir/IR/OpBase.td"
def ComputeCostOpInterface : OpInterface<"ComputeCostOpInterface"> {
  let cppNamespace = "::mlir::lab";
  let methods = [
    InterfaceMethod<"Count logical arithmetic operations.",
                    "int64_t", "getComputeCost", (ins)>
  ];
}

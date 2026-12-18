module {
  func.func @empty() {
    return
  }
  func.func @repeat(%a: f32) -> tensor<4xf32> {
    %x = tensor.splat %a : tensor<4xf32>
    %z = arith.addf %x, %x : tensor<4xf32>
    return %z : tensor<4xf32>
  }
  func.func @mixed(%a: f32, %x: tensor<4xf32>) -> tensor<4xf32> {
    %y = tensor.splat %a : tensor<4xf32>
    %z = arith.addf %y, %x : tensor<4xf32>
    return %z : tensor<4xf32>
  }
  func.func @cast(%a: f16) -> tensor<4xf32> {
    %x = tensor.splat %a : tensor<4xf16>
    %y = arith.extf %x : tensor<4xf16> to tensor<4xf32>
    return %y : tensor<4xf32>
  }
  func.func @select(%c: i1, %a: f32, %b: f32) -> tensor<4xf32> {
    %t = tensor.splat %a : tensor<4xf32>
    %f = tensor.splat %b : tensor<4xf32>
    %v = arith.select %c, %t, %f : tensor<4xf32>
    return %v : tensor<4xf32>
  }
}
// CHECK-LABEL: func.func @empty
// CHECK-LABEL: func.func @repeat
// CHECK: arith.addf %arg0, %arg0 : f32
// CHECK-LABEL: func.func @mixed
// CHECK: arith.addf {{.*}}, %arg1 : tensor<4xf32>
// CHECK-LABEL: func.func @cast
// CHECK: %[[X:[a-zA-Z0-9_]+]] = arith.extf %arg0 : f16 to f32
// CHECK: tensor.splat %[[X]] : tensor<4xf32>
// CHECK-LABEL: func.func @select
// CHECK: arith.select %arg0, {{.*}} : tensor<4xf32>

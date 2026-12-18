module {
  tt.func @carry(%a: i32, %b: i32) -> (tensor<4xi32>, tensor<4xi1>) {
    %x = tt.splat %a : i32 -> tensor<4xi32>
    %y = tt.splat %b : i32 -> tensor<4xi32>
    %s, %c = arith.addui_extended %x, %y : tensor<4xi32>, tensor<4xi1>
    tt.return %s, %c : tensor<4xi32>, tensor<4xi1>
  }
  tt.func @constant(%a: f32) -> tensor<4xf32> {
    %x = tt.splat %a : f32 -> tensor<4xf32>
    %k = arith.constant dense<2.0> : tensor<4xf32>
    %r = arith.subf %k, %x : tensor<4xf32>
    tt.return %r : tensor<4xf32>
  }
  tt.func @vary(%x: tensor<4xf32>) -> tensor<4xf32> {
    %k = arith.constant dense<2.0> : tensor<4xf32>
    %r = arith.subf %k, %x : tensor<4xf32>
    tt.return %r : tensor<4xf32>
  }
}

module {
  func.func @one(%a: f32, %b: f32) -> tensor<4xf32> {
    %x = tensor.splat %a : tensor<4xf32>
    %y = tensor.splat %b : tensor<4xf32>
    %z = arith.addf %x, %y : tensor<4xf32>
    return %z : tensor<4xf32>
  }
}

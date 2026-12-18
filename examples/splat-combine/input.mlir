module {
  tt.func @chain(%a: f32, %b: f32, %x: tensor<4xf32>)
      -> (tensor<4xf32>, tensor<4xi1>, tensor<4xf32>) {
    %A = tt.splat %a : f32 -> tensor<4xf32>
    %B = tt.splat %b : f32 -> tensor<4xf32>
    %s = arith.addf %A, %B fastmath<contract> : tensor<4xf32>
    %e = math.exp %s : tensor<4xf32>
    %m = arith.cmpf ogt, %s, %B : tensor<4xf32>
    %p = arith.mulf %A, %x : tensor<4xf32>
    tt.return %e, %m, %p : tensor<4xf32>, tensor<4xi1>, tensor<4xf32>
  }
}

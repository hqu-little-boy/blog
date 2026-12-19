module {
  tt.func @mixed(%x: f32, %y: tensor<8xf32>) -> (tensor<8xf32>, tensor<8xi1>, tensor<8xf32>, tensor<8xf32>) {
    %a = tt.splat %x : f32 -> tensor<8xf32>
    %c = arith.constant dense<2.0> : tensor<8xf32>
    %d = arith.constant dense<[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]> : tensor<8xf32>
    %sum = arith.addf %a, %c : tensor<8xf32>
    %gt = arith.cmpf ogt, %c, %a : tensor<8xf32>
    %unknown = arith.addf %c, %y : tensor<8xf32>
    %vary = arith.addf %a, %d : tensor<8xf32>
    tt.return %sum, %gt, %unknown, %vary : tensor<8xf32>, tensor<8xi1>, tensor<8xf32>, tensor<8xf32>
  }
}

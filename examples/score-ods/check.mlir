func.func @ok(%x: tensor<8xf16>) -> tensor<8xf32> {
  %a = "score.add"(%x, %x) : (tensor<8xf16>, tensor<8xf16>) -> tensor<8xf32>
  %b = "score.compute"(%a, %a) <{axis = 0 : i64, enable_relu = true, mode = 2 : i32}> {score.estimated_cycles = 100 : i64} : (tensor<8xf32>, tensor<8xf32>) -> tensor<8xf32>
  return %b : tensor<8xf32>
}
// -----
func.func @bad(%x: tensor<8xf16>, %y: tensor<8xbf16>) {
  // expected-error @+1 {{requires identical input element types}}
  %a = "score.add"(%x, %y) : (tensor<8xf16>, tensor<8xbf16>) -> tensor<8xf32>
  return
}
// -----
// expected-error @+1 {{requires a ranked tensor result}}
%a = "score.probe"() : () -> i32
// -----
func.func @wrong_result(%x: tensor<8xf16>) {
  // expected-error @+1 {{result #0 must be}}
  %a = "score.sub"(%x, %x) : (tensor<8xf16>, tensor<8xf16>) -> i32
  return
}
// -----
// expected-error @+1 {{expected 2 operands, but found 0}}
%a = "score.sub"() : () -> i32

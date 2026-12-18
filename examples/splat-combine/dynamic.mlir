func.func @dynamic(%a: f32, %b: f32, %n: index) -> tensor<?xf32> {
  %x = tensor.splat %a[%n] : tensor<?xf32>
  %y = tensor.splat %b[%n] : tensor<?xf32>
  %z = arith.addf %x, %y : tensor<?xf32>
  return %z : tensor<?xf32>
}

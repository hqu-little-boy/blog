module {
  func.func @cost(%a: f32, %b: f32) -> f32 {
    %x = "lab.add"(%a, %b) : (f32, f32) -> f32
    %y = "lab.fma"(%a, %b, %x) : (f32, f32, f32) -> f32
    return %y : f32
  }
}

from triton._C.libtriton import ir, passes
ctx = ir.context()
ir.load_dialects(ctx)
mod = ir.parse_mlir_module("input.mlir", ctx)
pm = ir.pass_manager(ctx)
passes.ttir.add_reorder_broadcast(pm)
pm.run(mod, "reorder")
print(mod)

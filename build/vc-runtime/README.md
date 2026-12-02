# Windows x64 runtime

The four DLLs in `x64/` come from Microsoft's Visual C++ v14 x64 Redistributable
14.44.35211.0 (`vcRuntimeMinimum_amd64`). ONNX Runtime and its Node binding
import these libraries. The Windows installer places them beside onnxruntime_binding.node
so the Windows loader can resolve them on machines without a system installation.

When updating ONNX Runtime, check the imports of both the binding and the
runtime DLL. When replacing the CRT binaries, take them from the same Microsoft
redistributable release and verify their Authenticode signatures.

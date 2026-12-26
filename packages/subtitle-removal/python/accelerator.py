"""STTN execution backends. Keep compiled graphs in memory for this batch only."""
import io
import sys
import warnings
from copy import deepcopy
from pathlib import Path

import numpy as np
import torch

_dml = Path(sys.prefix) / "directml"
if (_dml / "onnxruntime" / "__init__.py").is_file():
    sys.path.insert(0, str(_dml))

WINDOW = 6


def select_backend():
    try:
        if torch.cuda.is_available():
            return "cuda", torch.cuda.get_device_name(0)
    except Exception as error:
        print(f"CUDA 初始化失败 {error}", file=sys.stderr)
    try:
        import openvino as ov
        core = ov.Core()
        if any(d.split(".")[0] == "GPU" for d in core.available_devices):
            return "openvino", core.get_property("GPU", "FULL_DEVICE_NAME")
    except ImportError:
        pass
    except Exception as error:
        print(f"OpenVINO 初始化失败 {error}", file=sys.stderr)
    try:
        import onnxruntime as ort
        if "DmlExecutionProvider" in ort.get_available_providers():
            return "directml", "DirectML"
    except ImportError:
        pass
    return "cpu", "CPU"


def compile_intel(model, inputs):
    import openvino as ov
    # All dimensions, including the attention grids, are fixed for this graph.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", torch.jit.TracerWarning)
        traced = torch.jit.trace(model, inputs, check_trace=False)
    graph = ov.convert_model(traced, example_input=inputs)
    graph.reshape({port: list(t.shape) for port, t in zip(graph.inputs, inputs)})
    compiled = ov.Core().compile_model(graph, "GPU", {"PERFORMANCE_HINT": "LATENCY"})
    return lambda arrays: compiled(arrays[:len(compiled.inputs)])[0]


def compile_directml(model, inputs):
    import onnxruntime as ort
    data = io.BytesIO()
    torch.onnx.export(model, inputs, data, opset_version=17, dynamo=False,
                      input_names=["frames", "mask"])
    options = ort.SessionOptions()
    options.enable_mem_pattern = False
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    session = ort.InferenceSession(data.getvalue(), options, providers=["DmlExecutionProvider"])
    if session.get_providers()[0] != "DmlExecutionProvider":
        raise RuntimeError("DirectML 设备不可用")
    session.disable_fallback()
    names = {port.name for port in session.get_inputs()}
    return lambda arrays: session.run(None, {k: v for k, v in zip(("frames", "mask"), arrays)
                                           if k in names})[0]


class Accelerator:
    def __init__(self):
        self.backend, self.name = select_backend()
        self.compiled = {}
        self.device = "CPU"
        self.error = None
        self.used = set()

    def _run(self, model, inputs):
        if self.backend == "cuda":
            # Keep CPU weights intact even if the GPU becomes inaccessible.
            if "cuda" not in self.compiled:
                self.compiled["cuda"] = deepcopy(model).to("cuda")
            gpu_model = self.compiled["cuda"]
            # The same weights serve both 120- and 240-row subtitle bands.
            # Synchronize the attention grid without duplicating GPU weights.
            for src, dst in zip(model.transformer, gpu_model.transformer):
                dst.attention.patchsize = src.attention.patchsize
            return gpu_model(*(t.to("cuda") for t in inputs)).cpu()
        key = tuple(inputs[0].shape)
        if key not in self.compiled:
            compile_graph = compile_intel if self.backend == "openvino" else compile_directml
            self.compiled[key] = compile_graph(model, inputs)
        arrays = [t.contiguous().numpy() for t in inputs]
        return torch.from_numpy(self.compiled[key](arrays))

    def infer(self, model, frames, mask):
        # Never pad across scene cuts. Short windows do not justify graph compilation.
        if self.backend == "cpu" or (self.backend != "cuda" and mask.size(0) != WINDOW):
            self.device = "CPU"
            self.used.add(self.device)
            return model(frames, mask)
        try:
            result = self._run(model, (frames, mask))
            if result.shape != frames.shape[1:] or not np.isfinite(result.numpy()).all():
                raise ValueError("设备输出尺寸异常或包含非有限数值")
            self.device = self.name
            self.used.add(self.device)
            return result
        except Exception as error:
            self.error = f"{self.name} 推理失败，本批次改用 CPU。{error}"
            print(self.error, file=sys.stderr, flush=True)
            self.compiled.clear()
            self.backend, self.device = "cpu", "CPU"
        # Retry the identical window before writing any frames or audio timestamps.
        self.used.add(self.device)
        return model(frames, mask)

import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import acceleration
from acceleration import cuda_version, installation_plan


class AccelerationPlanTests(unittest.TestCase):
    def test_driver_api_without_smi_handles_5060_ti(self):
        def output(value):
            def call(*args):
                args[0]._obj.value = value
                return 0
            return call
        driver = SimpleNamespace(cuInit=lambda flags: 0, cuDriverGetVersion=output(13010),
                                 cuDeviceGetCount=output(1), cuDeviceGet=output(0),
                                 cuDeviceComputeCapability=lambda major, minor, device: output(12)(major))
        with patch('ctypes.WinDLL', create=True, return_value=driver):
            info = acceleration.windows_cuda_driver()
        self.assertEqual(info, {'cuda': [13, 1], 'compute_capability': 12.0})
        plan = installation_plan({'gpus': [{'Name': 'NVIDIA GeForce RTX 5060 Ti'}], 'nvidia': info})
        self.assertEqual(plan['packages'], ['torch==2.11.0+cu128'])

    def test_driver_output_selects_explicit_cuda_wheel_over_same_version_cpu(self):
        for text in ('| CUDA UMD Version: 13.3 |', 'CUDA Version: 13.3', 'CUDA  UMD Version : 13.3'):
            self.assertEqual(cuda_version(text), [13, 3])
            plan = installation_plan(self.hardware(cuda_version(text)))
            self.assertEqual(plan['packages'], ['torch==2.11.0+cu128'])
        self.assertIsNone(cuda_version('Driver Version: 600.10 CUDA UMD Version: N/A'))

    def hardware(self, cuda, capability=12.0, name='NVIDIA GeForce RTX 5060'):
        return {'gpus': [{'Name': name}], 'windows_build': 26100,
                'nvidia': {'cuda': cuda, 'compute_capability': capability}}

    def test_rtx_5060_uses_blackwell_capable_cuda_wheels(self):
        for cuda in ([12, 8], [13, 0]):
            with self.subTest(cuda=cuda):
                plan = installation_plan(self.hardware(cuda))
                self.assertEqual(plan['backend'], 'cuda')
                self.assertTrue(plan['index'].endswith('/cu128'))

    def test_blackwell_never_uses_pre_blackwell_wheels_on_an_old_driver(self):
        for cuda in ([12, 6], [12, 4], [11, 8]):
            for capability in (12.0, None):
                with self.subTest(cuda=cuda, capability=capability):
                    plan = installation_plan(self.hardware(cuda, capability))
                    self.assertEqual(plan['backend'], 'cpu')
                    self.assertIn('CUDA 12.8', plan['reason'])
                    self.assertNotIn('packages', plan)

    def test_other_blackwell_devices_are_guarded_by_compute_capability(self):
        plan = installation_plan(self.hardware([12, 6], 10.0, 'NVIDIA data center GPU'))
        self.assertEqual(plan['backend'], 'cpu')
        self.assertIn('Blackwell', plan['reason'])

    def test_older_gpus_keep_their_compatible_driver_choices(self):
        for capability, name, cuda, expected in (
            (8.6, 'NVIDIA GeForce RTX 3060', [12, 6], 'cu126'),
            (6.1, 'NVIDIA GeForce GTX 1060', [12, 8], 'cu118'),
        ):
            with self.subTest(name=name):
                plan = installation_plan(self.hardware(cuda, capability, name))
                self.assertEqual(plan['backend'], 'cuda')
                self.assertTrue(plan['index'].endswith('/' + expected))

    def test_missing_driver_reports_the_desktop_repair_entry(self):
        hardware = self.hardware(None)
        hardware['nvidia'] = None
        plan = installation_plan(hardware)
        self.assertEqual(plan['backend'], 'cpu')
        self.assertIn('YouTube 配置', plan['reason'])


class SeparationPolicyTests(unittest.TestCase):
    def test_nvidia_falls_back_to_cpu_for_probe_and_worker(self):
        for hardware, cuda in [
            (dict(gpus=[{'Name': 'NVIDIA Quadro M2000'}], nvidia=None), None),
            (dict(gpus=[], nvidia={'cuda': [12, 8]}), '12.8'),
        ]:
            torch = SimpleNamespace(__version__='fixture', version=SimpleNamespace(cuda=cuda),
                                    cuda=SimpleNamespace(is_available=lambda: bool(cuda)))
            with (self.subTest(cuda=cuda), patch.dict(sys.modules, {'torch': torch}),
                  patch.object(sys, 'platform', 'win32'),
                  patch.object(acceleration, 'detect_hardware', return_value=hardware),
                  patch.object(acceleration, 'kernel_check') as check):
                def compute(torch, device):
                    if device == 'cuda':
                        raise RuntimeError('kernel failed')
                check.side_effect = compute
                probe = acceleration.runtime_probe(model=True)
                self.assertEqual(probe['device'], 'cpu')
                check.assert_called_with(torch, 'cpu')
                if cuda:
                    self.assertIn('cuda: kernel failed', probe['errors'])
                self.assertIn('CUDA 12.8' if cuda else '不含 CUDA', probe['errors'][0])
                self.assertIn('自动改用 CPU', probe['errors'][0])
                self.assertEqual(acceleration.worker_device(torch), 'cpu')

    def test_no_nvidia_keeps_cpu_and_functional_gpu_skips_hardware_rescan(self):
        torch = SimpleNamespace(__version__='fixture')
        with patch.object(acceleration, 'detect_hardware', return_value={'gpus': [], 'nvidia': None}) as detect:
            self.assertEqual(acceleration.worker_device(torch), 'cpu')
            with patch.object(acceleration, 'verified_device', return_value=('cuda', [])):
                self.assertEqual(acceleration.worker_device(torch), 'cuda')
            detect.assert_called_once()

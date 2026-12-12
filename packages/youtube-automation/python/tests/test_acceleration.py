import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from acceleration import installation_plan


class AccelerationPlanTests(unittest.TestCase):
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

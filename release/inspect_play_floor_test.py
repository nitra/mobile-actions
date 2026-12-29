import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('play_floor', Path(__file__).with_name('inspect-play-floor.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class InspectPlayFloorTest(unittest.TestCase):
    def test_floor_uses_observed_versions_and_console_bootstrap(self):
        for codes, expected in [([], 109), ([100, 108], 109), ([108, 121], 122)]:
            result = module.inspect('token', '123', 'dev', create=lambda _token: 'edit-1',
                                    read=lambda _edit, _token: {'current_version_codes': codes,
                                                                 'tracks': [{'track': 'internal'}]})
            self.assertEqual(result['floor'], expected)
            self.assertFalse(result['complete_store_history_verified'])

    def test_refuses_bad_input_and_exhausted_versions(self):
        with self.assertRaisesRegex(ValueError, 'lock'):
            module.inspect('token', None, 'dev')
        for codes in [[True], [0], [2100000000], ['109']]:
            with self.subTest(codes=codes), self.assertRaises(ValueError):
                module.inspect('token', '123', 'ua', create=lambda _token: 'edit-1',
                               read=lambda _edit, _token: {'current_version_codes': codes,
                                                           'tracks': [{'track': 'production'}]})

    def test_requires_target_track_before_reservation(self):
        with self.assertRaisesRegex(ValueError, 'target track internal'):
            module.inspect('token', '123', 'dev', create=lambda _token: 'edit-1',
                           read=lambda _edit, _token: {'current_version_codes': [108],
                                                       'tracks': [{'track': 'production'}]})

    def test_validates_production_edit_before_reservation(self):
        requests = []
        result = module.inspect('token', '123', 'ua', create=lambda _token: 'edit-1',
                                read=lambda _edit, _token: {'current_version_codes': [110],
                                                            'tracks': [{'track': 'production'}]},
                                validate=lambda edit, token: requests.append((edit, token)))
        self.assertEqual(requests, [('edit-1', 'token')])
        self.assertEqual(result['floor'], 111)


if __name__ == '__main__':
    unittest.main()

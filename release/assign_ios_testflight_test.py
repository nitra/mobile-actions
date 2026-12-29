import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('assign_ios_testflight', Path(__file__).with_name('assign-ios-testflight.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AssignIosTestflightTest(unittest.TestCase):
    def setUp(self):
        self.state = {'processing_state': 'VALID', 'expired': False, 'build_in_group': False,
                      'build_id': 'build-1', 'group_id': 'group-1', 'available_to_group': False}
        self.posts = []

    def inspect(self, version, environment, token):
        self.assertEqual((version, environment, token), ('10109', 'dev', 'token'))
        return dict(self.state)

    def post(self, build, group, token):
        self.posts.append((build, group, token))
        self.state['build_in_group'] = True

    def test_assigns_once_and_verifies_membership(self):
        result = module.assign('10109', 'token', inspect=self.inspect, post=self.post)
        self.assertTrue(result['build_in_group'])
        self.assertFalse(result['available_to_group'])
        self.assertEqual(self.posts, [('build-1', 'group-1', 'token')])
        module.assign('10109', 'token', inspect=self.inspect, post=self.post)
        self.assertEqual(len(self.posts), 1)

    def test_never_assigns_unprocessed_or_expired_build(self):
        for field, value in [('processing_state', 'PROCESSING'), ('expired', True)]:
            previous = self.state[field]
            self.state[field] = value
            with self.assertRaises(ValueError):
                module.assign('10109', 'token', inspect=self.inspect, post=self.post)
            self.state[field] = previous
        self.assertEqual(self.posts, [])

    def test_uncertain_response_requires_observed_matching_membership(self):
        def lost_after_success(build, group, token):
            self.post(build, group, token)
            raise TimeoutError()
        self.assertTrue(module.assign('10109', 'token', inspect=self.inspect, post=lost_after_success)['build_in_group'])
        self.state['build_in_group'] = False
        def lost_without_change(_build, _group, _token):
            raise TimeoutError()
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            module.assign('10109', 'token', inspect=self.inspect, post=lost_without_change)

    def test_success_response_without_verified_membership_is_not_success(self):
        with self.assertRaisesRegex(ValueError, 'not yet verified'):
            module.assign('10109', 'token', inspect=self.inspect, post=lambda *_: None)

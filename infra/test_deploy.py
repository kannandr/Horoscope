"""Exercise the deployment handoff without an Azure login, network or real secrets."""

import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

from deploy import deploy


ENV = {
    "RESOURCE_GROUP": "test-group",
    "ENVIRONMENT_NAME": "prod",
    "REGISTRY_NAME": "testregistry",
    "LOCATION": "westus2",
    "GITHUB_SHA": "abc123",
    "MCP_SHARED_SECRET": "fixture-only-not-a-credential",
}
APEX = {"name": "spiritualcorner.com", "bindingType": "SniEnabled", "certificateId": "/managedCertificates/apex"}
WWW = {"name": "www.spiritualcorner.com", "bindingType": "SniEnabled", "certificateId": "/managedCertificates/www"}


def ingress(domains):
    return json.dumps({"fqdn": "app.example.org", "customDomains": domains})


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.read = patch("deploy.subprocess.check_output").start()
        self.run = patch("deploy.subprocess.run", side_effect=self.capture).start()
        patch("deploy.print").start()  # Do not announce mocked HTTP checks as live ones in CI.
        self.addCleanup(patch.stopall)
        self.checks = []

    def capture(self, args, check):
        self.assertTrue(check)
        self.assertNotIn(ENV["MCP_SHARED_SECRET"], args)
        if args[0] == "curl":
            self.assertNotIn("--insecure", args)
            self.assertIn("--fail", args)
            self.checks.append(args[-1])
            return
        self.assertEqual(args[:4], ["az", "deployment", "group", "create"])
        parameter_arg = args[args.index("--parameters") + 1]
        self.assertTrue(parameter_arg.startswith("@"))
        self.file = Path(parameter_arg[1:])
        self.params = json.loads(self.file.read_text())["parameters"]

    def test_preserve_all_domains_and_verify_both_hosts(self):
        extra = {"name": "other.example.org", "bindingType": "Disabled"}
        self.read.side_effect = [
            ingress([WWW, {**extra, "readOnlyField": True}, APEX]),
            ingress([APEX, WWW, extra]),
        ]
        deploy(ENV)
        for call in self.read.call_args_list:
            self.assertIn("panchang-prod-web", call.args[0])
            self.assertIn("properties.configuration.ingress", call.args[0])
        self.assertCountEqual(self.params["webCustomDomains"]["value"], [APEX, WWW, extra])
        self.assertEqual(self.params["webImage"]["value"], "testregistry.azurecr.io/panchang-web:abc123")
        self.assertFalse(self.file.exists())
        self.assertEqual(self.checks, ["https://spiritualcorner.com/", "https://www.spiritualcorner.com/"])

    def test_unverified_production_ingress_never_reaches_deployment(self):
        for response in [
            "null", "{}", "not json", ingress(None), ingress([]), ingress([APEX]),
            ingress([APEX, {**WWW, "certificateId": ""}]),
            ingress([APEX, {**WWW, "bindingType": "Disabled"}]),
            ingress([APEX, WWW, APEX]), ingress([APEX, WWW, {}]),
        ]:
            with self.subTest(response=response):
                self.read.return_value = response
                with self.assertRaises(ValueError):
                    deploy(ENV)
                self.run.assert_not_called()

    def test_failed_azure_reads_are_not_a_bootstrap(self):
        self.read.side_effect = subprocess.CalledProcessError(1, ["az"])
        for environment in ["prod", "stg"]:
            with self.assertRaises(subprocess.CalledProcessError):
                deploy({**ENV, "ENVIRONMENT_NAME": environment})
            self.run.assert_not_called()

    def test_first_staging_deploy_does_not_inherit_production_bindings(self):
        self.read.side_effect = [json.dumps(["panchang-prod-web"]), ingress(None)]
        deploy({**ENV, "ENVIRONMENT_NAME": "stg"})
        self.assertEqual(self.params["webCustomDomains"]["value"], [])
        self.assertEqual(self.checks, [])

    def test_existing_staging_bindings_are_preserved(self):
        domain = {**APEX, "name": "stg.example.org"}
        self.read.side_effect = [json.dumps(["panchang-stg-web"]), ingress([domain]), ingress([domain])]
        deploy({**ENV, "ENVIRONMENT_NAME": "stg"})
        self.assertEqual(self.params["webCustomDomains"]["value"], [domain])
        self.assertEqual(self.checks, [])

    def test_successful_arm_command_is_not_enough_if_tls_binding_changed(self):
        self.read.side_effect = [ingress([APEX, WWW]), ingress([APEX, {**WWW, "certificateId": "/wrong"}])]
        with self.assertRaisesRegex(ValueError, "bindings changed"):
            deploy(ENV)
        self.assertEqual(self.run.call_count, 1)

    def test_failed_public_https_check_fails_the_job(self):
        self.read.return_value = ingress([APEX, WWW])
        self.run.side_effect = [None, None, subprocess.CalledProcessError(60, ["curl"])]
        with self.assertRaises(subprocess.CalledProcessError):
            deploy(ENV)
        self.assertEqual(self.run.call_args.args[0][-1], "https://www.spiritualcorner.com/")

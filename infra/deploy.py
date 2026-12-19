"""Deploy the built images without replacing out-of-band Azure HTTPS bindings."""

import json
import os
from pathlib import Path
import subprocess
import tempfile


TEMPLATE = Path(__file__).parent / "bicep" / "main.bicep"
PROD_HOSTS = ("spiritualcorner.com", "www.spiritualcorner.com")


def az_json(*args):
    return json.loads(subprocess.check_output(["az", *args, "--output", "json"]))


def read_bindings(group, app):
    # Use the same API version as Bicep. Return only writable domain fields.
    ingress = az_json(
        "resource", "show", "--resource-group", group, "--name", app,
        "--resource-type", "Microsoft.App/containerApps", "--api-version", "2024-03-01",
        "--query", "properties.configuration.ingress",
    )
    if not isinstance(ingress, dict) or not ingress.get("fqdn"):
        raise ValueError(f"Cannot verify ingress for {app}")
    domains = ingress.get("customDomains")
    if domains is None:
        return []
    if not isinstance(domains, list):
        raise ValueError(f"Invalid customDomains for {app}")

    bindings = {}
    for domain in domains:
        if not isinstance(domain, dict) or not isinstance(domain.get("name"), str):
            raise ValueError(f"Malformed domain for {app}")
        name = domain["name"].lower()
        kind = domain.get("bindingType")
        cert = domain.get("certificateId")
        if not name or name in bindings or kind not in ("SniEnabled", "Disabled"):
            raise ValueError(f"Unexpected or duplicate binding for {name!r}")
        if kind == "SniEnabled" and not (isinstance(cert, str) and cert.strip()):
            raise ValueError(f"Missing certificate ID for {name}")
        binding = {"name": name, "bindingType": kind}
        if cert:
            binding["certificateId"] = cert
        bindings[name] = binding
    return [bindings[name] for name in sorted(bindings)]


def deploy(env):
    group = env["RESOURCE_GROUP"]
    environment = env["ENVIRONMENT_NAME"]
    app = f"panchang-{environment}-web"
    production = environment.lower() == "prod"
    if production:
        # Never infer that the live site is new from an empty resource listing.
        before = read_bindings(group, app)
        enabled = {d["name"] for d in before if d["bindingType"] == "SniEnabled"}
        missing = sorted(set(PROD_HOSTS) - enabled)
        if missing:
            raise ValueError(f"Restore HTTPS with azure-bind-domain before deploying: {', '.join(missing)}")
    else:
        # Allow a first staging deploy only after a successful inventory read.
        names = az_json(
            "resource", "list", "--resource-group", group, "--resource-type",
            "Microsoft.App/containerApps", "--query", "[].name",
        )
        if not isinstance(names, list):
            raise ValueError(f"Cannot determine whether {app} exists")
        exists = app.lower() in {name.lower() for name in names}
        before = read_bindings(group, app) if exists else []

    registry = env["REGISTRY_NAME"]
    tag = env["GITHUB_SHA"]
    params = {
        "environmentName": environment,
        "location": env["LOCATION"],
        "acrName": registry,
        "webCustomDomains": before,
        "webImage": f"{registry}.azurecr.io/panchang-web:{tag}",
        "apiImage": f"{registry}.azurecr.io/panchang-api:{tag}",
        "mcpImage": f"{registry}.azurecr.io/panchang-mcp:{tag}",
        "muhurtaImage": f"{registry}.azurecr.io/muhurta-api:{tag}",
        "horoscopeImage": f"{registry}.azurecr.io/horoscope-mcp:{tag}",
        "mcpSharedSecret": env["MCP_SHARED_SECRET"],
    }
    # Pass typed arrays and the secure parameter without shell interpolation,
    # command-line credentials or a parameter file in the build context.
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as file:
        json.dump({
            "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
            "contentVersion": "1.0.0.0",
            "parameters": {k: {"value": v} for k, v in params.items()},
        }, file)
        file.flush()
        subprocess.run([
            "az", "deployment", "group", "create", "--resource-group", group,
            "--template-file", str(TEMPLATE), "--parameters", f"@{file.name}",
            "--query", "properties.outputs",
        ], check=True)

    after = read_bindings(group, app)
    if before != after:
        raise ValueError(f"{app} domain or certificate bindings changed; inspect Azure ingress immediately")
    if production:
        for host in PROD_HOSTS:
            subprocess.run([
                "curl", "--fail", "--silent", "--show-error", "--output", os.devnull,
                "--retry", "5", "--retry-all-errors", "--retry-delay", "5",
                "--connect-timeout", "5", "--max-time", "15", f"https://{host}/",
            ], check=True)
            print(f"Verified HTTPS: {host}")


if __name__ == "__main__":
    deploy(os.environ)

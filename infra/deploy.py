"""Deploy the built images without replacing out-of-band Azure HTTPS bindings."""

import json
import os
from pathlib import Path
import subprocess
import tempfile


TEMPLATE = Path(__file__).parent / "bicep" / "main.bicep"
PROD_HOSTS = ("spiritualcorner.com", "www.spiritualcorner.com")


def verify_calculations(host):
    """Check deterministic results through the same public routes as the UI."""
    observer = {
        "latitude": 37.6819, "longitude": -121.768,
        "timezone": "America/Los_Angeles", "engine": "meeus", "ayanamsha": "lahiri",
    }

    def check(route, payload, valid):
        url = f"https://{host}/api/{route}"
        response = subprocess.check_output([
            "curl", "--fail", "--silent", "--show-error",
            "--retry", "2", "--retry-all-errors", "--connect-timeout", "5",
            "--max-time", "30", "--json", json.dumps({**observer, **payload}), url,
        ])
        try:
            if not valid(json.loads(response)):
                raise ValueError("unexpected calculation result")
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise ValueError(f"Calculation check failed: {url}: {exc}") from exc
        print(f"Verified calculation: {url}")

    check("panchang/snapshot", {"when_local": "2026-12-08T08:00:00"},
          lambda r: r["angas"]["tithi_name"] == "Amavasya" and r["next_tithi_end_jd"] > r["jd_ut"])
    check("panchang/day", {"date": "2026-12-19", "day_mode": "civil_midnight"},
          lambda r: len(r["hora"]) == 24 and r["nakshatra_intervals"][1]["name"] == "Ashwini")
    check("panchang/month", {"year": 2026, "month": 12},
          lambda r: len(r["days"]) == 31 and all(day["tithi_intervals"] for day in r["days"]))
    check("horoscope/basic", {
        "birth_local": "1990-08-15T14:32:00", "as_of_local": "2026-12-18T12:00:00",
        "dasha_horizon_years": 2,
    }, lambda r: r["birth"]["utc_iso"] == "1990-08-15T21:32:00Z" and
        len(r["grahas"]) == len(r["extensions"]["navamsa_d9"]["grahas"]) == 9)
    check("muhurta/search", {
        "date_start": "2026-12-18", "date_end": "2026-12-20", "min_duration_minutes": 45,
    }, lambda r: bool(r["windows"]) and all(w["duration_minutes"] >= 45 for w in r["windows"]))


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
        for host in PROD_HOSTS:
            verify_calculations(host)


if __name__ == "__main__":
    deploy(os.environ)

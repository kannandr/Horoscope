# Azure Deployment

This folder contains the Container Apps deployment.

## Services

- `web`: Next.js UI, **public** external ingress (Container Apps easy auth **disabled**).
- `api`: Rust HTTP API, **internal** ingress (reachable only from inside the Container Apps environment, e.g. from `web`).
- `mcp`: Panchang MCP at **`/mcp`**, **public** external ingress with an app-level shared GUID password.
- `horoscope-mcp`: Natal-chart MCP at **`/mcp`**, **public** external ingress, same shared-secret headers as `mcp`.
- `muhurta`: Rust HTTP API for auspicious-time search, **internal** ingress.

## Required parameters (Bicep)

- `acrName`: **short name** of a Container Registry that already exists in the same resource group (5–50 alphanumeric characters, globally unique in Azure). The GitHub Action creates the registry on first run if it is missing.
- `webImage`, `apiImage`, `mcpImage`, `muhurtaImage`, `horoscopeImage`: full ACR image references (e.g. `myregistry.azurecr.io/panchang-web:abc123`).
- `webCustomDomains`: current web ingress bindings (`name`, `bindingType`, `certificateId` where present). Required, with **no default**. The deployment script supplies this from the target app.
- `mcpSharedSecret`: shared password stored as a Container Apps secret and exposed to **both** MCP containers as `MCP_SHARED_SECRET`.

The deployment intentionally creates no application database. State is limited to
Container Apps runtime configuration, logs, metrics, and disposable in-process caches.

## GitHub Action bootstrap

The `platform` workflow (manual `workflow_dispatch`):

1. Creates the resource group and ACR if they do not exist.
2. Builds the images in ACR with `az acr build` (`panchang-api`, `panchang-mcp`, `horoscope-mcp`, `muhurta-api`, `panchang-web`).
3. Runs `infra/deploy.py` to read the web app's current custom domains, deploy `infra/bicep/main.bicep` with those bindings and verify them afterward.

Set repository **Variables** (Settings → Secrets and variables → Actions → Variables):

| Variable | Example | Purpose |
| -------- | ------- | ------- |
| `AZURE_RESOURCE_GROUP` | `rg-panchang-stg` | Target resource group |
| `AZURE_REGISTRY_NAME` | `panchangstgacr` | ACR short name (must be globally unique) |
| `AZURE_LOCATION` | `westus3` | Azure region (optional; defaults in workflow) |

Set **Secrets** for federated identity login (deploy job only):

| Secret | Purpose |
| ------ | ------- |
| `AZURE_CLIENT_ID` | Service principal (or app) for OIDC / `az login` |
| `AZURE_TENANT_ID` | Entra tenant |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription |
| `MCP_SHARED_SECRET` | Shared GUID password required by `/mcp` |

Configure the Azure service principal with both roles on the target resource group:

- `Contributor` to create/update Azure resources.
- `User Access Administrator` to let Bicep assign `AcrPull` to the Container Apps managed identity.

## Deploy

In GitHub: **Actions** → **platform** → **Run workflow**, and set the `environment` input (default `stg`).

That run signs in with the Actions OIDC secrets listed above. It does not read a local Azure CLI login.

The deploy job runs only on `workflow_dispatch` (not on every push). Pushes and PRs test the deployment logic, compile and check the Bicep template, and run the Rust and web checks.

### HTTPS on redeploy

Azure replaces the web ingress configuration on update. Omitting `customDomains`
can detach hostnames even when DNS and managed certificates are still valid.
The deploy job passes **all** current bindings into the same update, including
extra hostnames, then compares the names, binding types and certificate IDs.
`platform` and `azure-bind-domain` share the production concurrency group so
the manual binding job cannot modify ingress during a deployment.

- `prod` is for the existing live site. The deployment stops before the ARM update
  if it cannot read `panchang-prod-web`, or if `spiritualcorner.com` or
  `www.spiritualcorner.com` lacks an enabled SNI certificate binding. After
  deployment it checks both HTTPS endpoints with certificate verification,
  then runs fixed Panchang snapshot, day, month, natal chart and auspicious
  search examples through each public web hostname. A failed request or a
  wrong result fails the workflow even when the homepage is healthy. This
  reports a failed check after rollout; it does not automatically roll back.
- If a binding is already missing, first confirm DNS and use **Actions →
  azure-bind-domain** on `main` for that hostname. Wait for it to finish before
  submitting the next hostname. A brand-new production environment must be
  provisioned and its domains bound separately before using this update path.
- Other environments such as `stg` can bootstrap without domains after a
  successful app inventory. No production certificates are copied to staging.

Use a new run from the updated `main` branch, not a rerun of an old workflow
that predates domain preservation.

## Outputs (after deploy)

From the deployment in the Azure portal, or:

```bash
az deployment group show -g "$RG" -n <deployment-name> --query properties.outputs -o json
```

Bicep outputs include `webUrl`, `mcpUrl`, and `horoscopeMcpUrl`.

## Local / CLI deploy (same Bicep)

Create the group and registry, build and push all five images with the same tag,
and sign in to the target subscription with the Azure CLI. From the repository
root, with `MCP_SHARED_SECRET` already exported, use the same deployment script:

```bash
RESOURCE_GROUP="$AZURE_RESOURCE_GROUP" REGISTRY_NAME="$AZURE_REGISTRY_NAME" \
  LOCATION="${AZURE_LOCATION:-westus3}" ENVIRONMENT_NAME=stg GITHUB_SHA=TAG \
  python3 infra/deploy.py
```

To test the handoff without Azure credentials, run `python3 -m unittest discover -s infra -v`.

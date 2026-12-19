targetScope = 'resourceGroup'

@description('Short environment name, e.g. stg or prod.')
param environmentName string = 'stg'

@description('Azure region.')
param location string = resourceGroup().location

@description('Short name of an existing Container Registry in this resource group (create it before deploy, e.g. az acr create).')
param acrName string

@description('Container image for the Next.js web app.')
param webImage string

@description('Current web ingress bindings from Azure. Required so an omitted parameter cannot detach existing domains.')
param webCustomDomains array

@description('Container image for the Panchang calculation HTTP API.')
param apiImage string

@description('Container image for the Panchang calculation MCP endpoint.')
param mcpImage string

@description('Container image for the Muhurta (auspicious-time) usage app.')
param muhurtaImage string

@description('Container image for the Horoscope MCP endpoint (South Indian natal chart).')
param horoscopeImage string

@secure()
@minLength(16)
@description('Shared password required by the public MCP endpoint. Pass it as Authorization: Bearer <value> or x-mcp-password.')
param mcpSharedSecret string

var prefix = 'panchang-${environmentName}'
var apiName = '${prefix}-api'
var webName = '${prefix}-web'
var mcpName = '${prefix}-mcp'
var muhurtaName = '${prefix}-muhurta'
var horoscopeMcpName = '${prefix}-horoscope-mcp'

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${prefix}-logs'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: '${prefix}-appi'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
  }
}

resource acr 'Microsoft.ContainerRegistry/registries@2023-11-01-preview' existing = {
  name: acrName
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${prefix}-aca-mi'
  location: location
}

resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, identity.id, 'AcrPull')
  scope: acr
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource acaEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${prefix}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

resource api 'Microsoft.App/containerApps@2024-03-01' = {
  name: apiName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: false
        targetPort: 8080
        transport: 'http'
      }
      registries: [
        {
          server: acr.properties.loginServer
          identity: identity.id
        }
      ]
    }
    template: {
      scale: {
        minReplicas: 1
        maxReplicas: 10
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '50'
              }
            }
          }
        ]
      }
      containers: [
        {
          name: 'api'
          image: apiImage
          env: [
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsights.properties.ConnectionString
            }
          ]
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
        }
      ]
    }
  }
}

resource muhurtaApi 'Microsoft.App/containerApps@2024-03-01' = {
  name: muhurtaName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: false
        targetPort: 8090
        transport: 'http'
      }
      secrets: [
        {
          name: 'mcp-shared-secret'
          value: mcpSharedSecret
        }
      ]
      registries: [
        {
          server: acr.properties.loginServer
          identity: identity.id
        }
      ]
    }
    template: {
      scale: {
        minReplicas: 1
        maxReplicas: 5
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '50'
              }
            }
          }
        ]
      }
      containers: [
        {
          name: 'muhurta'
          image: muhurtaImage
          env: [
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsights.properties.ConnectionString
            }
            // Phase-2 wire boundary: muhurta-api calls panchang-mcp over JSON-RPC.
            {
              name: 'PANCHANG_MCP_BASE_URL'
              value: 'https://${mcp.properties.configuration.ingress.fqdn}'
            }
            {
              name: 'MCP_SHARED_SECRET'
              secretRef: 'mcp-shared-secret'
            }
          ]
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
        }
      ]
    }
  }
}

resource web 'Microsoft.App/containerApps@2024-03-01' = {
  name: webName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 3000
        transport: 'http'
        allowInsecure: false
        customDomains: webCustomDomains
      }
      registries: [
        {
          server: acr.properties.loginServer
          identity: identity.id
        }
      ]
      secrets: [
        {
          name: 'mcp-shared-secret'
          value: mcpSharedSecret
        }
      ]
    }
    template: {
      scale: {
        minReplicas: 1
        maxReplicas: 5
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '25'
              }
            }
          }
        ]
      }
      containers: [
        {
          name: 'web'
          image: webImage
          env: [
            {
              name: 'PANCHANG_API_BASE_URL'
              value: 'https://${api.properties.configuration.ingress.fqdn}'
            }
            {
              name: 'MUHURTA_API_BASE_URL'
              value: 'https://${muhurtaApi.properties.configuration.ingress.fqdn}'
            }
            {
              name: 'HOROSCOPE_MCP_BASE_URL'
              value: 'https://${horoscopeMcp.properties.configuration.ingress.fqdn}'
            }
            {
              name: 'MCP_SHARED_SECRET'
              secretRef: 'mcp-shared-secret'
            }
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsights.properties.ConnectionString
            }
          ]
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
        }
      ]
    }
  }
}

resource mcp 'Microsoft.App/containerApps@2024-03-01' = {
  name: mcpName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        transport: 'http'
        allowInsecure: false
      }
      secrets: [
        {
          name: 'mcp-shared-secret'
          value: mcpSharedSecret
        }
      ]
      registries: [
        {
          server: acr.properties.loginServer
          identity: identity.id
        }
      ]
    }
    template: {
      scale: {
        minReplicas: 1
        maxReplicas: 10
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '50'
              }
            }
          }
        ]
      }
      containers: [
        {
          name: 'mcp'
          image: mcpImage
          env: [
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsights.properties.ConnectionString
            }
            {
              name: 'MCP_SHARED_SECRET'
              secretRef: 'mcp-shared-secret'
            }
          ]
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
        }
      ]
    }
  }
}

resource horoscopeMcp 'Microsoft.App/containerApps@2024-03-01' = {
  name: horoscopeMcpName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        transport: 'http'
        allowInsecure: false
      }
      secrets: [
        {
          name: 'mcp-shared-secret'
          value: mcpSharedSecret
        }
      ]
      registries: [
        {
          server: acr.properties.loginServer
          identity: identity.id
        }
      ]
    }
    template: {
      scale: {
        minReplicas: 1
        maxReplicas: 5
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '40'
              }
            }
          }
        ]
      }
      containers: [
        {
          name: 'horoscope-mcp'
          image: horoscopeImage
          env: [
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsights.properties.ConnectionString
            }
            {
              name: 'MCP_SHARED_SECRET'
              secretRef: 'mcp-shared-secret'
            }
          ]
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
        }
      ]
    }
  }
}

/* Explicitly disable Container Apps easy auth. MCP remains protected by its
   app-level shared password; removing auth entirely would leave prior
   revisions' auth settings on upgrade. */
resource webAuth 'Microsoft.App/containerApps/authConfigs@2024-03-01' = {
  parent: web
  name: 'current'
  properties: {
    platform: {
      enabled: false
    }
  }
}

resource mcpAuth 'Microsoft.App/containerApps/authConfigs@2024-03-01' = {
  parent: mcp
  name: 'current'
  properties: {
    platform: {
      enabled: false
    }
  }
}

resource horoscopeMcpAuth 'Microsoft.App/containerApps/authConfigs@2024-03-01' = {
  parent: horoscopeMcp
  name: 'current'
  properties: {
    platform: {
      enabled: false
    }
  }
}

output registryLoginServer string = acr.properties.loginServer
output webUrl string = 'https://${web.properties.configuration.ingress.fqdn}'
output mcpUrl string = 'https://${mcp.properties.configuration.ingress.fqdn}/mcp'
output horoscopeMcpUrl string = 'https://${horoscopeMcp.properties.configuration.ingress.fqdn}/mcp'

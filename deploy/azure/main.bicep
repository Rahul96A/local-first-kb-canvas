// Low-cost Azure hosting for demos (target: under 10 USD/month).
//
//   Azure Container Registry (Basic)          the app image                      ~5 USD/month
//   Azure Container Apps (Consumption)        one container, scales to zero       ~0 USD inside the free grant
//   Azure Storage (Standard LRS, Hot blobs)   Litestream replicas of the SQLite   a few cents
//
// No Log Analytics workspace is created (it bills per GB ingested); live console logs are still
// available with `az containerapp logs show --follow`.
//
// Deploy in two passes (deploy.ps1 does this): first without `containerImage` to create the
// registry, then again with the pushed image to create the container app.

@description('Short name used for the container app and as a prefix for other resources.')
@minLength(3)
@maxLength(20)
param appName string = 'kb-canvas'

@description('Azure region for every resource.')
param location string = resourceGroup().location

@description('Full image reference, e.g. myregistry.azurecr.io/kb-canvas:20261208. Empty = infrastructure only.')
param containerImage string = ''

@description('HMAC secret that signs session and room tokens.')
@secure()
param syncSecret string

@description('Access code that grants editor access (at least 8 characters).')
@secure()
param accessCode string

@description('Optional access code that grants read-only access.')
@secure()
param viewerAccessCode string = ''

@description('0 = scale to zero when idle (cheapest, ~10 s cold start). 1 = always warm (a few USD/month).')
@minValue(0)
@maxValue(1)
param minReplicas int = 0

@description('How long a sign-in lasts, in hours.')
param sessionTtlHours int = 168

var compactName = toLower(replace(appName, '-', ''))
var suffix = uniqueString(resourceGroup().id)
var registryName = take('${compactName}${suffix}', 50)
var storageName = take('${compactName}${suffix}', 24)
var backupContainerName = 'litestream'
var deployApp = !empty(containerImage)

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: registryName
  location: location
  sku: {
    name: 'Basic'
  }
  properties: {
    // Admin credentials keep the template free of role assignments (which need Owner rights).
    adminUserEnabled: true
    publicNetworkAccess: 'Enabled'
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    deleteRetentionPolicy: {
      enabled: true
      days: 7
    }
  }
}

resource backupContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: backupContainerName
  properties: {
    publicAccess: 'None'
  }
}

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${appName}-env'
  location: location
  properties: {
    zoneRedundant: false
  }
}

var baseSecrets = [
  {
    name: 'registry-password'
    value: registry.listCredentials().passwords[0].value
  }
  {
    name: 'sync-secret'
    value: syncSecret
  }
  {
    name: 'access-code'
    value: accessCode
  }
  {
    name: 'storage-key'
    value: storage.listKeys().keys[0].value
  }
]
var viewerSecret = empty(viewerAccessCode)
  ? []
  : [
      {
        name: 'viewer-access-code'
        value: viewerAccessCode
      }
    ]

var baseEnv = [
  {
    name: 'SYNC_SECRET'
    secretRef: 'sync-secret'
  }
  {
    name: 'ACCESS_CODE'
    secretRef: 'access-code'
  }
  {
    name: 'SESSION_TTL_HOURS'
    value: string(sessionTtlHours)
  }
  {
    name: 'AZURE_STORAGE_ACCOUNT'
    value: storage.name
  }
  {
    name: 'AZURE_STORAGE_CONTAINER'
    value: backupContainerName
  }
  {
    name: 'LITESTREAM_AZURE_ACCOUNT_KEY'
    secretRef: 'storage-key'
  }
]
var viewerEnv = empty(viewerAccessCode)
  ? []
  : [
      {
        name: 'VIEWER_ACCESS_CODE'
        secretRef: 'viewer-access-code'
      }
    ]

resource app 'Microsoft.App/containerApps@2024-03-01' = if (deployApp) {
  name: appName
  location: location
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        // 'auto' negotiates HTTP/1.1 upgrades, which WebSockets need.
        transport: 'auto'
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
      }
      registries: [
        {
          server: registry.properties.loginServer
          username: registry.listCredentials().username
          passwordSecretRef: 'registry-password'
        }
      ]
      secrets: concat(baseSecrets, viewerSecret)
    }
    template: {
      terminationGracePeriodSeconds: 30
      containers: [
        {
          name: 'app'
          image: containerImage
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: concat(baseEnv, viewerEnv)
          probes: [
            {
              type: 'Startup'
              httpGet: {
                path: '/api/health'
                port: 8080
              }
              periodSeconds: 3
              failureThreshold: 40
            }
            {
              type: 'Liveness'
              httpGet: {
                path: '/api/health'
                port: 8080
              }
              periodSeconds: 30
              failureThreshold: 3
            }
          ]
        }
      ]
      scale: {
        minReplicas: minReplicas
        // Rooms live in memory: exactly one instance may serve them.
        maxReplicas: 1
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '100'
              }
            }
          }
        ]
      }
    }
  }
}

output registryName string = registry.name
output registryLoginServer string = registry.properties.loginServer
output storageAccountName string = storage.name
output appUrl string = deployApp ? 'https://${app!.properties.configuration.ingress.fqdn}' : ''

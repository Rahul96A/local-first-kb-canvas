<#
.SYNOPSIS
  Deploys the Knowledge Canvas demo to Azure Container Apps (target: under 10 USD/month).

.DESCRIPTION
  1. Creates (or reuses) secrets in deploy/azure/.deploy.env: token secret and access codes.
  2. Creates the resource group, container registry, storage account and Container Apps environment.
  3. Builds the Docker image (local Docker, or ACR Tasks with -UseAcrBuild) and pushes it.
  4. Creates or updates the container app with the new image.
  5. Optionally creates a monthly cost budget with e-mail alerts (-BudgetEmail).

  Re-running the script deploys a new image and keeps the same secrets, URL and data.

.EXAMPLE
  ./deploy/azure/deploy.ps1 -Location centralindia -BudgetEmail you@example.com
#>
[CmdletBinding()]
param(
  [string]$ResourceGroup = 'kb-canvas-demo',
  [string]$Location = 'eastus',
  [ValidatePattern('^[a-z][a-z0-9-]{2,19}$')]
  [string]$AppName = 'kb-canvas',
  [ValidateRange(0, 1)]
  [int]$MinReplicas = 0,
  [ValidateRange(1, 1000)]
  [int]$BudgetAmount = 10,
  [string]$BudgetEmail = '',
  [switch]$UseAcrBuild
)

$ErrorActionPreference = 'Stop'
# The Azure CLI streams build logs containing Unicode; the default Windows code page cannot print them.
$env:PYTHONIOENCODING = 'utf-8'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$envFile = Join-Path $PSScriptRoot '.deploy.env'
$template = Join-Path $PSScriptRoot 'main.bicep'

function Write-Step([string]$Message) {
  Write-Host ''
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Invoke-Az {
  # Windows PowerShell 5.1 turns native stderr (az warnings) into errors under 'Stop';
  # success is decided by the exit code instead.
  $ErrorActionPreference = 'Continue'
  $output = & az @args
  if ($LASTEXITCODE -ne 0) { throw "az $($args -join ' ') failed with exit code $LASTEXITCODE" }
  return $output
}

function Invoke-Native([string]$Command, [string[]]$Arguments) {
  # Output goes to the console, never into the return value, so callers get just the exit code.
  $ErrorActionPreference = 'Continue'
  & $Command @Arguments | Out-Host
  return $LASTEXITCODE
}

function New-RandomString([int]$Bytes) {
  $buffer = New-Object byte[] $Bytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($buffer).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function New-AccessCode {
  # Easy to read aloud and type: 3 groups of 4 characters, no 0/O/1/l/I.
  $alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  $buffer = New-Object byte[] 12
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
  $chars = $buffer | ForEach-Object { $alphabet[$_ % $alphabet.Length] }
  return ((-join $chars[0..3]) + '-' + (-join $chars[4..7]) + '-' + (-join $chars[8..11]))
}

function Read-EnvFile([string]$Path) {
  $values = @{}
  if (Test-Path $Path) {
    foreach ($line in Get-Content $Path) {
      if ($line -match '^\s*([A-Z_]+)=(.*)$') { $values[$Matches[1]] = $Matches[2] }
    }
  }
  return $values
}

function Invoke-Deployment([string]$Image) {
  # Parameters (including secrets) go through a temporary file, not the command line.
  $parameters = @{
    '$schema'        = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'
    contentVersion   = '1.0.0.0'
    parameters       = @{
      appName          = @{ value = $AppName }
      location         = @{ value = $Location }
      containerImage   = @{ value = $Image }
      syncSecret       = @{ value = $secrets['SYNC_SECRET'] }
      accessCode       = @{ value = $secrets['ACCESS_CODE'] }
      viewerAccessCode = @{ value = $secrets['VIEWER_ACCESS_CODE'] }
      minReplicas      = @{ value = $MinReplicas }
    }
  }
  $parameterFile = Join-Path ([System.IO.Path]::GetTempPath()) ("kb-canvas-params-" + [Guid]::NewGuid().ToString('N') + '.json')
  try {
    [System.IO.File]::WriteAllText($parameterFile, ($parameters | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
    $json = Invoke-Az deployment group create --resource-group $ResourceGroup --name "kb-canvas-$(Get-Date -Format yyyyMMddHHmmss)" `
      --template-file $template --parameters "@$parameterFile" --query properties.outputs --output json
    return ($json -join "`n") | ConvertFrom-Json
  }
  finally {
    Remove-Item $parameterFile -Force -ErrorAction SilentlyContinue
  }
}

# --- Preconditions ------------------------------------------------------------------------------
Write-Step 'Checking Azure CLI sign-in'
$account = (Invoke-Az account show --output json) -join "`n" | ConvertFrom-Json
Write-Host "Subscription: $($account.name) ($($account.id))"

$haveDocker = $false
if (-not $UseAcrBuild) {
  $dockerCommand = Get-Command docker -ErrorAction SilentlyContinue
  if ($null -ne $dockerCommand) {
    $haveDocker = ((Invoke-Native 'docker' @('info', '--format', '{{.ServerVersion}}')) -eq 0)
  }
  if (-not $haveDocker) {
    Write-Host 'Docker is not running: the image will be built in Azure (ACR Tasks) instead.' -ForegroundColor Yellow
  }
}

# --- Secrets ------------------------------------------------------------------------------------
Write-Step 'Loading deployment secrets'
$secrets = Read-EnvFile $envFile
$created = $false
if (-not $secrets.ContainsKey('SYNC_SECRET')) { $secrets['SYNC_SECRET'] = New-RandomString 48; $created = $true }
if (-not $secrets.ContainsKey('ACCESS_CODE')) { $secrets['ACCESS_CODE'] = New-AccessCode; $created = $true }
if (-not $secrets.ContainsKey('VIEWER_ACCESS_CODE')) { $secrets['VIEWER_ACCESS_CODE'] = New-AccessCode; $created = $true }
if ($created) {
  $lines = @(
    '# Generated by deploy.ps1. Keep this file private; it is git-ignored.',
    "SYNC_SECRET=$($secrets['SYNC_SECRET'])",
    "ACCESS_CODE=$($secrets['ACCESS_CODE'])",
    "VIEWER_ACCESS_CODE=$($secrets['VIEWER_ACCESS_CODE'])"
  )
  [System.IO.File]::WriteAllLines($envFile, $lines, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Created $envFile"
}
else {
  Write-Host "Reusing $envFile"
}

# --- Infrastructure ------------------------------------------------------------------------------
Write-Step 'Registering resource providers (first run only)'
foreach ($namespace in @('Microsoft.App', 'Microsoft.ContainerRegistry', 'Microsoft.Storage')) {
  Invoke-Az provider register --namespace $namespace --wait --output none | Out-Null
}

Write-Step "Creating resource group $ResourceGroup in $Location"
Invoke-Az group create --name $ResourceGroup --location $Location --tags app=$AppName purpose=demo --output none | Out-Null

$existingImage = ''
$existingApp = Invoke-Az resource list --resource-group $ResourceGroup --resource-type 'Microsoft.App/containerApps' --query "[?name=='$AppName'].id" --output tsv
if (-not [string]::IsNullOrWhiteSpace(($existingApp -join ''))) {
  $existingImage = (Invoke-Az resource show --ids ($existingApp -join '').Trim() --query 'properties.template.containers[0].image' --output tsv) -join ''
}

Write-Step 'Deploying registry, storage and Container Apps environment'
$outputs = Invoke-Deployment $existingImage
$registryName = $outputs.registryName.value
$loginServer = $outputs.registryLoginServer.value

# --- Image ---------------------------------------------------------------------------------------
$tag = Get-Date -Format 'yyyyMMdd-HHmmss'
$image = "$loginServer/${AppName}:$tag"
Write-Step "Building and pushing $image"
if ($haveDocker) {
  Invoke-Az acr login --name $registryName | Out-Null
  if ((Invoke-Native 'docker' @('build', '--platform', 'linux/amd64', '--tag', $image, $repoRoot)) -ne 0) { throw 'docker build failed' }
  if ((Invoke-Native 'docker' @('push', $image)) -ne 0) { throw 'docker push failed' }
}
else {
  Invoke-Az acr build --registry $registryName --image "${AppName}:$tag" --platform linux/amd64 $repoRoot | Out-Host
}

# --- App -----------------------------------------------------------------------------------------
Write-Step 'Deploying the container app'
$outputs = Invoke-Deployment $image
$appUrl = $outputs.appUrl.value

# --- Budget --------------------------------------------------------------------------------------
if ($BudgetEmail -ne '') {
  Write-Step "Creating a $BudgetAmount USD monthly budget on $ResourceGroup"
  $start = (Get-Date -Day 1).ToString('yyyy-MM-01T00:00:00Z')
  $budget = @{
    properties = @{
      category      = 'Cost'
      amount        = $BudgetAmount
      timeGrain     = 'Monthly'
      timePeriod    = @{ startDate = $start }
      notifications = @{
        actual80     = @{ enabled = $true; operator = 'GreaterThan'; threshold = 80; thresholdType = 'Actual'; contactEmails = @($BudgetEmail) }
        forecast100  = @{ enabled = $true; operator = 'GreaterThan'; threshold = 100; thresholdType = 'Forecasted'; contactEmails = @($BudgetEmail) }
      }
    }
  }
  $budgetFile = Join-Path ([System.IO.Path]::GetTempPath()) ("kb-canvas-budget-" + [Guid]::NewGuid().ToString('N') + '.json')
  try {
    [System.IO.File]::WriteAllText($budgetFile, ($budget | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
    $uri = "https://management.azure.com/subscriptions/$($account.id)/resourceGroups/$ResourceGroup/providers/Microsoft.Consumption/budgets/$AppName-monthly?api-version=2023-05-01"
    if ((Invoke-Native 'az' @('rest', '--method', 'put', '--uri', $uri, '--body', "@$budgetFile", '--output', 'none')) -ne 0) {
      Write-Host 'Could not create the budget (some subscription types do not support budgets via API). Create one in the portal: Cost Management > Budgets.' -ForegroundColor Yellow
    }
  }
  finally {
    Remove-Item $budgetFile -Force -ErrorAction SilentlyContinue
  }
}

# --- Summary -------------------------------------------------------------------------------------
Write-Host ''
Write-Host 'Deployment complete.' -ForegroundColor Green
Write-Host "  URL:          $appUrl"
Write-Host "  Editor code:  $($secrets['ACCESS_CODE'])"
Write-Host "  Viewer code:  $($secrets['VIEWER_ACCESS_CODE'])"
if ($MinReplicas -eq 0) {
  Write-Host '  Scale:        scales to zero when idle; the first visit after a pause takes ~10-20 s.'
  Write-Host "  Before a demo, keep it warm:  az containerapp update -n $AppName -g $ResourceGroup --min-replicas 1"
  Write-Host "  After the demo:               az containerapp update -n $AppName -g $ResourceGroup --min-replicas 0"
}
Write-Host "  Logs:         az containerapp logs show -n $AppName -g $ResourceGroup --follow"
Write-Host "  Remove all:   ./deploy/azure/destroy.ps1 -ResourceGroup $ResourceGroup"

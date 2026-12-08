<#
.SYNOPSIS
  Deletes every Azure resource of the demo (resource group, registry, storage incl. the database
  replicas, Container Apps). This cannot be undone.
#>
[CmdletBinding()]
param(
  [string]$ResourceGroup = 'kb-canvas-demo',
  [switch]$Force
)

# Native commands report failure through exit codes (stderr warnings are not errors).
$ErrorActionPreference = 'Continue'

$exists = & az group exists --name $ResourceGroup
if ($exists -ne 'true') {
  Write-Host "Resource group $ResourceGroup does not exist; nothing to delete."
  exit 0
}

Write-Host "Resources in ${ResourceGroup}:" -ForegroundColor Yellow
& az resource list --resource-group $ResourceGroup --query '[].{name:name, type:type}' --output table

if (-not $Force) {
  $answer = Read-Host "Type the resource group name to permanently delete it and all workspace data"
  if ($answer -ne $ResourceGroup) {
    Write-Host 'Cancelled.'
    exit 1
  }
}

& az group delete --name $ResourceGroup --yes --no-wait
if ($LASTEXITCODE -ne 0) { throw 'az group delete failed' }
Write-Host "Deletion of $ResourceGroup started; it finishes in the background within a few minutes."

# Keep Windows awake only while this test runs. The display may still turn off.
param(
  [ValidateSet('simulator', 'recovery', 'normal')] [string] $Mode = 'normal',
  [ValidateRange(10, 86400)] [int] $Seconds = 600,
  [ValidateRange(1, 50)] [int] $Clients = 50
)

$ErrorActionPreference = 'Stop'
if (-not ('KrikbuzzBenchmarkPower' -as [type])) {
  Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class KrikbuzzBenchmarkPower {
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern uint SetThreadExecutionState(uint flags);
    public static bool Start() { return SetThreadExecutionState(0x80000001U) != 0; }
    public static void Finish() { SetThreadExecutionState(0x80000000U); }
}
'@
}
if (-not [KrikbuzzBenchmarkPower]::Start()) { throw 'Windows could not register the temporary system availability request.' }
try {
  Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
  try {
    node scripts/benchmark-live.mjs $Mode $Seconds $Clients
    $result = $LASTEXITCODE
  } finally {
    Pop-Location
  }
} finally {
  [KrikbuzzBenchmarkPower]::Finish()
}
exit $result

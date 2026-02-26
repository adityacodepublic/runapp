param(
    [Parameter(Mandatory=$true)]
    [string]$Name,
    [string]$IconPath
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Create tray icon
$tray = New-Object System.Windows.Forms.NotifyIcon

# Load icon - use provided or default
if ($IconPath -and (Test-Path $IconPath)) {
    $tray.Icon = [System.Drawing.Icon]::new($IconPath)
} else {
    # Use default application icon
    $tray.Icon = [System.Drawing.SystemIcons]::Application
}

$tray.Visible = $true
$tray.Text = $Name

# Handle click - write to stdout and exit
$tray.Add_Click({
    Write-Host "CLICKED"
    [System.Windows.Forms.Application]::Exit()
})

# Run the message loop - will exit when clicked
[System.Windows.Forms.Application]::Run()

# Cleanup
$tray.Visible = $false
$tray.Dispose()

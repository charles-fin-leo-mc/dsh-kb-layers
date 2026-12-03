#
# Convert a legacy Word binary to .docx with the Word that is already installed.
#
# Run by the host as an -EncodedCommand (UTF-16LE base64), so no script file ever
# needs to live outside the package. Inputs arrive through the environment:
#
#   DSH_KB_DOC_IN    absolute path of the .doc to read
#   DSH_KB_DOC_OUT   absolute path of the .docx to write
#
# Exit codes are the contract with lib/extract.js:
#   0   converted, DSH_KB_DOC_OUT exists
#   42  the user has Word or WPS open -> caller must NOT touch COM, just fall back
#   43  Word is not installed  -> caller caches "no Word" for the process
#   1   conversion failed      -> caller falls back to reading the bytes
#
$ErrorActionPreference = 'Stop'
$source = $env:DSH_KB_DOC_IN
$target = $env:DSH_KB_DOC_OUT
if (-not (Test-Path -LiteralPath $source)) { exit 2 }

# Word hands out one COM instance per desktop: New-Object here would attach to
# the document the user is editing, and Quit() at the end would close it. If
# Word — or WPS, which also answers to `Word.Application` — is already running
# we do not touch it at all. Checking only WINWORD missed the WPS case and let
# this script connect to the user's open document and Quit() it on the way out.
if (Get-Process -Name WINWORD, wps -ErrorAction SilentlyContinue) { exit 42 }

$word = $null
$document = $null
try {
    try {
        $word = New-Object -ComObject Word.Application
    } catch {
        exit 43
    }
    $word.Visible = $false
    $word.DisplayAlerts = 0
    # 3 = msoAutomationSecurityForceDisable: a .doc carrying a macro must never
    # run just because it was uploaded.
    $word.AutomationSecurity = 3

    # Open read-only and do not ask about format conversion, so an odd file
    # cannot park a modal dialog in front of an unmanned process.
    $document = $word.Documents.Open($source, $false, $true)
    # 12 = wdFormatXMLDocument (.docx)
    $document.SaveAs([ref]$target, [ref]12)
    $document.Close([ref]0)
} catch {
    exit 1
} finally {
    if ($null -ne $document) { try { [void]$document.Close([ref]0) } catch { } }
    if ($null -ne $word) { try { $word.Quit() } catch { } }
}

if (Test-Path -LiteralPath $target) { exit 0 }
exit 1

#
# Convert or export a presentation with the PowerPoint that is already installed.
#
# Run by the host as an -EncodedCommand (UTF-16LE base64), so no script file ever
# needs to live outside the package. Inputs arrive through the environment:
#
#   DSH_KB_PPT_IN    absolute path of the source (.ppt or .pptx)
#   DSH_KB_PPT_OUT   absolute path to write
#   DSH_KB_PPT_MODE  convert -> .pptx (24), pdf -> .pdf (32)
#
# Exit codes are the contract with lib/extract.js:
#   0   done, DSH_KB_PPT_OUT exists
#   2   source file does not exist
#   42  the user has PowerPoint or WPS Presentation open
#         -> caller must NOT touch COM and must NOT kill anything; just fall
#            back. Propagated verbatim (not folded into 1) because "busy right
#            now" is transient: caching it as "no PowerPoint" would disable the
#            COM route for the rest of the process even after the user closes it.
#   43  PowerPoint is not installed
#         -> caller caches "no PowerPoint" for the process: New-Object would
#            otherwise pay the COM probe on every single .ppt upload.
#   1   conversion failed -> caller falls back (LibreOffice, then direct read)
#
$ErrorActionPreference = 'Stop'
$source = $env:DSH_KB_PPT_IN
$target = $env:DSH_KB_PPT_OUT
$mode = $env:DSH_KB_PPT_MODE
if (-not (Test-Path -LiteralPath $source)) { exit 2 }

# Why the process table and not the ROT: GetActiveObject('PowerPoint.Application')
# always answers on a machine that has the ProgID registered — WPS registers the
# same ProgID and keeps its own process resident — so "an object came back" says
# nothing about whether the *user* has a window open. The process table is the
# only honest signal. WPS Presentation is `wpp.exe` and registers the very same
# ProgID, so it must be matched too: checking POWERPNT alone lets this script
# attach to the deck the user is editing and Quit() it on the way out.
if (Get-Process -Name POWERPNT, wpp -ErrorAction SilentlyContinue) { exit 42 }

$app = $null
$pres = $null
try {
    try {
        # A missing server (ProgID registered by a leftover installer, or no
        # Office at all) throws here and nowhere else: that is the 43 signal.
        $app = New-Object -ComObject PowerPoint.Application
    } catch {
        exit 43
    }

    # PowerPoint cannot be made invisible while a window is open, so hide it
    # before opening anything. DisplayAlerts = 1 is ppAlertsNone; wrap it because
    # some builds reject the property while the app is invisible, and a warning
    # dialog parked in an unattended process would hang the upload for minutes.
    try { $app.Visible = $false } catch { }
    try { $app.DisplayAlerts = 1 } catch { }

    # ReadOnly, Untitled=$false, WithWindow=$false: the last one is what keeps a
    # slide-show window from appearing on the user's desktop. Arguments are
    # passed positionally because the by-ref overloads differ between builds.
    $pres = $app.Presentations.Open($source, $true, $false, $false)

    if ($mode -eq 'pdf') {
        # 32 = ppSaveAsPDF. ExportAsFixedFormat is deliberately not used: its
        # parameter signature changed between releases and late-bound calls
        # start failing silently on some builds.
        $pres.SaveAs($target, 32)
    } else {
        # 24 = ppSaveAsOpenXMLPresentation (.pptx)
        $pres.SaveAs($target, 24)
    }
} catch {
    exit 1
} finally {
    # Both release calls are best-effort: Close() on an already closed
    # presentation throws, and that must not rewrite the exit code.
    if ($null -ne $pres) { try { $pres.Close() } catch { } }
    if ($null -ne $app) { try { $app.Quit() } catch { } }
}

if (Test-Path -LiteralPath $target) { exit 0 }
exit 1

param(
  [Parameter(Mandatory=$true)][long]$Handle,
  [Parameter(Mandatory=$true)][string]$Out,
  [int]$StripHeight = 150,
  [switch]$ForceScreen
)
# Capture only the top strip of a window (title bar + chat header). Never the message body.
# ASCII only: PowerShell 5.1 parses BOM-less .ps1 as ANSI, non-ASCII literals get mangled.
# Exit codes: 3 no-window, 4 empty-rect, 5 printwindow/screen failed, 6 blank, 7 not-visible.
# -ForceScreen is a test-only switch: skip PrintWindow and copy from the screen directly.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ShotWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@

[ShotWin]::SetProcessDPIAware() | Out-Null
$hwnd = [IntPtr]$Handle
if ($hwnd -eq [IntPtr]::Zero -or -not [ShotWin]::IsWindow($hwnd)) { Write-Output 'ERR no-window'; exit 3 }

# A hidden or minimized window cannot render. This is a normal state (WeChat in the
# tray, a window that has just been launched) and must not be logged as a failure.
if (-not [ShotWin]::IsWindowVisible($hwnd) -or [ShotWin]::IsIconic($hwnd)) {
  Write-Output 'ERR not-visible'
  exit 7
}

$rect = New-Object ShotWin+RECT
[ShotWin]::GetWindowRect($hwnd, [ref]$rect) | Out-Null
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top
if ($w -le 0 -or $h -le 0) { Write-Output 'ERR empty-rect'; exit 4 }

$stripH = [Math]::Min($StripHeight, $h)
$isForeground = $false
try { $isForeground = ([ShotWin]::GetForegroundWindow().ToInt64() -eq $hwnd.ToInt64()) } catch {}

# Crop the top strip out of a full-window bitmap.
function New-Strip([System.Drawing.Bitmap]$full) {
  $strip = New-Object System.Drawing.Bitmap $w, $stripH
  $sg = [System.Drawing.Graphics]::FromImage($strip)
  $src = New-Object System.Drawing.Rectangle 0, 0, $w, $stripH
  $sg.DrawImage($full, $src, $src, [System.Drawing.GraphicsUnit]::Pixel)
  $sg.Dispose()
  return $strip
}

# Mean absolute luminance deviation. A covered/hidden Qt window renders one flat
# color; handing that to the vision model only burns a request, so reject it here.
function Get-StripDeviation([System.Drawing.Bitmap]$strip) {
  $stepX = [Math]::Max(1, [int]($w / 60))
  $stepY = [Math]::Max(1, [int]($stripH / 12))
  $sum = 0.0; $count = 0
  $values = New-Object System.Collections.Generic.List[double]
  for ($x = 0; $x -lt $w; $x += $stepX) {
    for ($y = 0; $y -lt $stripH; $y += $stepY) {
      $c = $strip.GetPixel($x, $y)
      $lum = 0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B
      $values.Add($lum); $sum += $lum; $count++
    }
  }
  $mean = $sum / [Math]::Max(1, $count)
  $dev = 0.0
  foreach ($v in $values) { $dev += [Math]::Abs($v - $mean) }
  $meanDev = $dev / [Math]::Max(1, $count)
  if ($meanDev -ge 3.0) { return $meanDev }
  # A short nickname on an otherwise white header can fall entirely between
  # the coarse grid points. Look for several strong horizontal text edges
  # in the interior chat header before treating it as a blank capture.
  $hits = 0
  for ($y = 2; $y -lt $stripH - 2; $y += 3) {
    $left = [int]($w * 0.2); $right = [int]($w * 0.9)
    $last = $strip.GetPixel($left,$y).GetBrightness()
    for ($x = $left + 3; $x -lt $right; $x += 3) {
      $v = $strip.GetPixel($x,$y).GetBrightness()
      if ([Math]::Abs($v - $last) -gt 0.2) { $hits++; if ($hits -ge 12) { return 3.0 } }
      $last = $v
    }
  }
  return $meanDev
}

# Copy the window rectangle straight off the screen. Only safe when the window is in
# front (the copy just happened there); otherwise we would sample whatever covers it.
function Grab-Screen {
  $shot = New-Object System.Drawing.Bitmap $w, $h
  $sg = [System.Drawing.Graphics]::FromImage($shot)
  try {
    $size = New-Object System.Drawing.Size $w, $h
    $sg.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $size)
  } catch {
    $sg.Dispose(); $shot.Dispose(); return $null
  }
  $sg.Dispose()
  return $shot
}

$source = 'printwindow'
$full = $null
if (-not $ForceScreen) {
  $full = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($full)
  $hdc = $g.GetHdc()
  $ok = [ShotWin]::PrintWindow($hwnd, $hdc, 2)
  $g.ReleaseHdc($hdc)
  $g.Dispose()
  if (-not $ok) { $full.Dispose(); $full = $null }
}

if ($null -eq $full) {
  # PrintWindow cannot render some Qt/DirectComposition windows. If this window is in
  # front, grab the same rectangle from the screen instead of giving up.
  if (-not $ForceScreen -and -not $isForeground) { Write-Output 'ERR printwindow'; exit 5 }
  $full = Grab-Screen
  if ($null -eq $full) { Write-Output 'ERR screen'; exit 5 }
  $source = 'screen'
}

$strip = New-Strip $full
$dev = Get-StripDeviation $strip
if ($dev -lt 3.0 -and $source -eq 'printwindow' -and $isForeground) {
  # PrintWindow "succeeded" but produced a flat color: retry from the screen.
  $strip.Dispose()
  $screen = Grab-Screen
  if ($screen) {
    $full.Dispose()
    $full = $screen
    $strip = New-Strip $full
    $dev = Get-StripDeviation $strip
    $source = 'screen'
  }
}
$full.Dispose()

if ($dev -lt 3.0) {
  $strip.Dispose()
  Write-Output ("ERR blank dev=" + [Math]::Round($dev, 2) + " " + $source)
  exit 6
}

$strip.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$strip.Dispose()

Write-Output ("OK " + $w + "x" + $stripH + " " + $source)

# Sicheres Einspielen der v1.0.0-UI-Dateien mit .bak-Backup (UTF-8 ohne BOM)
$target = "C:\Coding Projekte\the-mind-net"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

foreach ($rel in @("index.html", "style.css", "js\ui.js")) {
  $dst = Join-Path $target $rel
  if (Test-Path $dst) {
    Copy-Item $dst "$dst.bak" -Force
  }
  $src = Join-Path $PSScriptRoot $rel
  $content = [System.IO.File]::ReadAllText($src)
  [System.IO.File]::WriteAllText($dst, $content, $utf8NoBom)
  Write-Host "Aktualisiert: $rel" -ForegroundColor Green
}

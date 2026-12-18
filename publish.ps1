# Eventually — publish the site to GitHub Pages.
#
#   .\publish.ps1 "what changed"
#
# Replaces the old drag-and-drop upload, which silently dropped files twice.
# A push here either lands completely or fails and says why.
#
# Your work is SAVED FIRST, then the pull happens. It used to be the other way
# round, which meant `git pull --rebase` hit your uncommitted edits and refused
# with "cannot pull with rebase: You have unstaged changes" — i.e. it failed
# every time there was actually something to publish.
#
# The pull still has to happen before the push: the daily SEO Action commits the
# generated city pages straight to the repo, so its work has to come down before
# yours goes up, or you'd overwrite fresh pages with stale ones.

param([string]$Message = "Update site")

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

Write-Host ""
Write-Host "1/4  Checking what changed..." -ForegroundColor Cyan
git add -A

# Guard: never publish a database dump. This repo IS the public website, and a dump
# carries users' names, emails and phone numbers. .gitignore is the first line of
# defence; this catches whatever it misses (a renamed zip, an archive in a subfolder).
# Added after eventually-db-backup.zip went public this way on 2026-11-02.
$suspect = git diff --cached --name-only --diff-filter=A | Where-Object {
  $_ -match '\.(sql|dump|backup)(\.gz)?$' -or
  ($_ -match '\.(zip|gz|7z|tar|tgz)$' -and $_ -match '(backup|dump|db|data|schema)')
}
if ($suspect) {
  git reset -q -- $suspect
  Write-Host ""
  Write-Host "STOPPED - these look like database dumps and must never be published:" -ForegroundColor Red
  $suspect | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
  Write-Host "Move them out of the website folder, then run publish again." -ForegroundColor Red
  exit 1
}

$changes = git status --porcelain
if (-not $changes) {
  Write-Host "Nothing to publish - everything is already live." -ForegroundColor Yellow
  exit 0
}
git status --short

Write-Host ""
Write-Host "2/4  Saving..." -ForegroundColor Cyan
git commit -m $Message
if ($LASTEXITCODE -ne 0) { Write-Host "Commit failed." -ForegroundColor Red; exit 1 }

Write-Host ""
Write-Host "3/4  Fetching anything new from GitHub..." -ForegroundColor Cyan
git pull --rebase
if ($LASTEXITCODE -ne 0) {
  Write-Host ""
  Write-Host "Pull failed - your work is SAVED but not sent. Send the message above to Claude." -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "4/4  Publishing..." -ForegroundColor Cyan
git push
if ($LASTEXITCODE -ne 0) {
  Write-Host ""
  Write-Host "Push failed - your work is saved locally, nothing is lost." -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "Published. GitHub Pages takes 1-2 minutes to go live." -ForegroundColor Green
Write-Host "Check: https://eventually-app.com/version.json" -ForegroundColor Green
Write-Host ""

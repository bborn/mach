#!/bin/bash
# Runs inside a private staging directory. No mod code is executed.
set -euo pipefail
command -v gh >/dev/null || { echo "Install GitHub CLI (gh) and run gh auth login."; exit 1; }
export GH_HOST=github.com
user=$(gh api user --jq .login)
uid=$(gh api user --jq .id)
repo="$user/mach-$1"
cd package
files=(mach-mod.json RECIPE.md "$1.js")
if [[ -f preview.png ]]; then files+=(preview.png); fi
printf 'Create PUBLIC github.com/%s with these files?\n' "$repo"
printf '  %s\n' "${files[@]}"
printf 'Type publish to continue: '
read -r choice
if [[ "$choice" != publish ]]; then echo "Cancelled."; exit 0; fi
git init -q -b main
git add -- "${files[@]}"
git -c user.name="$user" -c user.email="$uid+$user@users.noreply.github.com" -c commit.gpgSign=false commit -qm "Share $1 for Mach"
gh repo create "$repo" --public --source=. --remote=origin --push
gh repo edit "$repo" --add-topic mach-mod
printf 'Published https://github.com/%s\nThe gallery checks GitHub hourly.\n' "$repo"

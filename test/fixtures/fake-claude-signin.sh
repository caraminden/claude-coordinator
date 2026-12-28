#!/bin/sh
# A stand-in for Claude Code's sign-in (test/machine-signin.test.ts): same prompts, a login that is only a word.
# $HOME/mode: silent (no link), hang (no answer to the code). The code "wipe" takes the old login away and then fails.
[ "$1 $2 $3" = "auth login --claudeai" ] || exit 9
d="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
mode=$(cat "$HOME/mode" 2>/dev/null)
echo $$ > "$HOME/pid"
[ "$mode" = silent ] && exec sleep 300
printf '\033[1mOpening browser to sign in\033[0m\n'
echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=abc"
printf 'Paste code here if prompted > '
read -r code
[ "$mode" = hang ] && exec sleep 300
case $code in
  good*)
    printf 'new login' > "$d/.credentials.json"
    printf '{"oauthAccount":{"organizationUuid":"org-new"}}' > "$d/.claude.json"
    echo 'Login successful.' ;;
  empty*) : > "$d/.credentials.json"; echo 'Login failed: could not save'; exit 1 ;;
  wipe*) rm -f "$d/.credentials.json"; echo 'Login failed: could not save'; exit 1 ;;
  *) echo "Login failed: Request failed with status code 400 for $code"; exit 1 ;;
esac

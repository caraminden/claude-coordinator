#!/usr/bin/env bash
# Stand-in for GitHub branch protection on main. A private repo on a personal account
# only gets enforced rulesets with GitHub Pro, so Claude Code sessions enforce the same
# rules here instead:
#   - nothing is pushed to main or master; main changes only through the route CLAUDE.md
#     names under "Project facts", "How a change ships" (a merged pull request, or a land step)
#   - no plain force pushes (--force, -f, +refspec); --force-with-lease on your own branch
#   - no --no-verify or core.hooksPath override on a push (they would skip .githooks/pre-push)
#   - GitHub MCP file writes (push_files, create_or_update_file, delete_file) never target main
# Merges are gated by the scheme's approval rules, which make the merge tools prompt for
# approval. .githooks/pre-push is the backstop for pushes this script cannot see.
#
#   tools/guard.sh --install       SessionStart: point core.hooksPath at .githooks
#   tools/guard.sh --hook bash     PreToolUse on Bash/PowerShell: checks each `git push`
#   tools/guard.sh --hook github   PreToolUse on GitHub MCP file writes: checks the branch
#   tools/guard.sh --hook files    PreToolUse on Write|Edit|MultiEdit|NotebookEdit: refuses a listed app's live folder
#   tools/guard.sh --self-test     runs all three hook modes on known commands; 0 when all pass
#
# Hook modes read Claude Code's JSON on stdin and exit 2 with the reason on stderr to block.
# Needs only bash, awk and git (no jq), so it runs the same in Git Bash on Windows.
#
# Opt-in live-app check: list the scheme's app names in LIVE_APPS below (or set GUARD_LIVE_APPS,
# space separated). A path is live when it is ~/apps/<name>, ~/apps/.<name> or under either (Citadel's
# deploy slots: ~/apps/<name> is a link to ~/apps/.<name>/a or /b), or when it leads there once links
# are followed and then .. is resolved. So is ~/apps itself, except as the working folder. Empty (the default), the
# check does nothing.
set -uo pipefail

LIVE_APPS=()
# shellcheck disable=SC2206
LIVE_APPS+=(${GUARD_LIVE_APPS:-})

root="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"

block() {
  printf '[guard] %s\n' "$1" >&2
  printf '[guard] main only changes through the route in CLAUDE.md, Project facts, "How a change ships" (see tools/guard.sh).\n' >&2
  exit 2
}

block_live() {
  printf '[guard] %s is a live app folder (LIVE_APPS in tools/guard.sh). Work in your own checkout and ship through the route in CLAUDE.md.\n' "$1" >&2
  exit 2
}

is_protected() {
  case "$1" in main|master) return 0 ;; esac
  return 1
}

# 0 when a glob pattern (absolute) can match a listed app's live folder: it matches the folder's name.
live_glob() {
  local n g
  for n in "${LIVE_APPS[@]}"; do
    [ -n "$n" ] || continue
    for g in "$HOME/apps/$n" "$HOME/apps/.$n"; do
      # shellcheck disable=SC2254
      case "$g" in $1|$1/*) return 0 ;; esac
    done
  done
  return 1
}

# 0 when a path (or a command word holding one, as --opt=path or VAR=path) is a listed app's live
# folder, see LIVE_APPS at the top. ~ and $HOME are expanded; links are followed, then .. resolved.
# ~/apps itself holds it, so it counts too, but not as the working folder (a second argument).
# shortcut: a word relative to a cd (cd ~ && rm -rf apps/x) isn't seen; ~ and / can't count, or `cd ~` would be refused.
# Always 1 while LIVE_APPS is empty.
is_live() {
  local slots p="${1//$'\035'/}" n real target
  [ "${#LIVE_APPS[@]}" -gt 0 ] || return 1
  case "$p" in -*=*|[A-Za-z_]*=*) p="${p#*=}" ;; esac
  case "$p" in [\<\>]*|[0-9\<\>\&]*[\<\>]*) p="${p#"${p%%[!0-9<>&]*}"}" ;; esac # >file, 2>>file: the file
  case "$p" in
    '~') p="$HOME" ;;
    '~/'*) p="$HOME/${p#'~/'}" ;;
    '$HOME'|'${HOME}') p="$HOME" ;;
    '$HOME/'*) p="$HOME/${p#'$HOME/'}" ;;
    '${HOME}/'*) p="$HOME/${p#'${HOME}/'}" ;;
  esac
  case "$p" in
    /*) ;;
    *) [ -n "${cwd:-}" ] && case "$cwd" in /*) p="$cwd/$p" ;; *) return 1 ;; esac || return 1 ;; # relative: from the command's cwd
  esac
  # A glob over the apps folder (~/apps/x*, ~/apps/*) can name a live folder: refuse one that matches it.
  case "$p" in *[\*\?\[]*) live_glob "$p" && return 0 ;; esac
  real="$(realpath -m -- "$p" 2>/dev/null || printf '%s' "$p")"
  [ -n "${2:-}" ] || case "$HOME/apps" in "$real"|"${p%/}") return 0 ;; esac
  for n in "${LIVE_APPS[@]}"; do
    [ -n "$n" ] || continue
    target="$(realpath -m -- "$HOME/apps/$n" 2>/dev/null)"
    slots="$(realpath -m -- "$HOME/apps/.$n" 2>/dev/null)"
    case "$real" in "$slots"|"$slots/"*) [ -n "$slots" ] && [ "$slots" != / ] && return 0 ;; esac
    case "$p" in "$HOME/apps/$n"|"$HOME/apps/$n/"*|"$HOME/apps/.$n"|"$HOME/apps/.$n/"*) return 0 ;; esac
    case "$real" in "$HOME/apps/$n"|"$HOME/apps/$n/"*|"$HOME/apps/.$n"|"$HOME/apps/.$n/"*) return 0 ;; esac
    # The live link may lead anywhere: where it leads counts too (never empty, or "/"* would match all).
    [ -n "$target" ] && [ "$target" != / ] || continue
    case "$real" in "$target"|"$target/"*) return 0 ;; esac
  done
  return 1
}

# 0 when a command line has a word that is a live path, nested -c strings included.
live_command() { # command line, ps flag, depth
  local word
  while IFS= read -r word; do
    case "$word" in $'\034') continue ;; $'\036'*) word="${word#?}"; word="${word//$'\037'/$'\n'}" ;; esac
    if is_live "$word"; then live_word="$word"; return 0; fi
    case "$word" in *[[:space:]]*) [ "${3:-0}" -lt 3 ] && live_command "$word" "$2" $((${3:-0} + 1)) && return 0 ;; esac
  done < <(tokenize "$1" "$2")
  return 1
}

# Value of the first "key": "string" pair in the hook JSON, with JSON escapes decoded.
# Escaped quotes inside other strings never match, so the first hit is the real key.
json_field() {
  printf '%s' "$input" | awk -v key="$1" '
    { s = s (NR > 1 ? "\n" : "") $0 }
    END {
      if (!match(s, "\"" key "\"[ \t\r\n]*:[ \t\r\n]*\"")) exit
      s = substr(s, RSTART + RLENGTH); n = length(s); out = ""
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (c == "\"") break
        if (c == "\\") {
          i++; c = substr(s, i, 1)
          if (c == "n") c = "\n"
          else if (c == "t") c = "\t"
          else if (c == "r") c = "\r"
          else if (c == "b" || c == "f") c = " "
          else if (c == "u") { c = "?"; i += 4 }
        }
        out = out c
      }
      printf "%s", out
    }'
}

# Splits a shell command into words, one per line, honouring quotes, escapes and comments,
# with a \034 line wherever a new command starts (; & | ( ) newline, and backticks in bash).
# A word holding $, a backtick, ( or a {a,b} brace list outside single quotes gets a \035 in
# it: the shell fills it in at run time, so the guard cannot know what it names.
# A bash heredoc's body is cut out of the line, so an apostrophe in a commit message can't
# open a quote that hides the commands after it. What in it runs comes out after its line as a
# \036 word (newlines as \037) between \034 lines, for check_command to check on its own: the
# whole body when its line runs a shell (bash <<EOF, cat <<EOF | sh), else only the $(...) and
# backtick substitutions of an unquoted <<EOF. The rest is data (gh pr create --body-file -).
# A $(...) inside double quotes is stepped over to its matching paren, heredoc bodies and quoted
# strings in it included, so a quote in a "$(cat <<'EOF' ... EOF)" message can't flip the quoting;
# what it runs comes out as a \036 word once its command ends, like a heredoc's.
# shortcut: a body written to a file and run later (cat > x.sh <<EOF, then bash x.sh) is data
# here, like any script file; .githooks/pre-push still refuses the push it makes.
# ps=1 switches to PowerShell rules: backtick escapes, backslash is literal, <# #> comments.
# ps=2 is cmd.exe: ^ escapes, and no single quotes, comments or backtick substitution.
tokenize() {
  printf '%s' "$1" | awk -v ps="$2" '
    function flush(   b) {
      if (!intok) return
      gsub(/\n/, " ", tok)
      # A shell, eval or a run-time command word anywhere on the line makes its heredocs code
      # (shortcut: the whole line, not just the heredoc'\''s own pipeline).
      b = tolower(tok); sub(/[<>].*$/, "", b); sub(/.*[\/\\]/, "", b); sub(/\.exe$/, "", b)
      cmdpos = (nw == 0 || prevw ~ /^(env|sudo|exec|command|builtin|nohup|time|nice|citadel-heavy|citadel-job|--minutes|--here|--heavy|setsid|xargs|busybox|do|then|else|if|while|until|!|\{)$/ || prevw ~ /^[a-z_][a-z0-9_]*=/)
      # wrapped: still among the options of a wrapper. Any other word that is not an option, its value or an
      # assignment is the wrapped command, and a -- after that is its own argument (env grep -- bash).
      # shortcut: only these flags are known to take no value; after another (sudo -n grep -- bash) the command
      # reads as its value, which only blocks too much. Add a flag here when one bites.
      if (cmdpos && b ~ /^(env|sudo|exec|command|builtin|nohup|time|nice|citadel-heavy|citadel-job|setsid|xargs|busybox)$/) wrapped = 1
      else if (tok !~ /^-/ && (prevtok !~ /^-/ || prevtok ~ /^(-i|-0|--here|--heavy|--windows|--long)$/) && tok !~ /^[A-Za-z_][A-Za-z0-9_]*=/ && tok !~ /[<>]/) wrapped = 0
      if (cmdpos &&
          (b ~ /^(sh|bash|zsh|dash|ash|ksh|mksh|rbash|csh|tcsh|fish|pwsh|powershell|cmd|source|\.|eval)$/ || (tok ~ /\035\$/ && b !~ /^[a-z_][a-z0-9_]*=/))) shellline = 1
      # After a wrapper, -- ends its options (env -i -- bash): the next word is the command.
      nw++; prevtok = tok; tail = ""
      if (b == "--" && wrapped) { prevw = "env"; wrapped = 0 }
      else if (prevw != "--minutes" || b !~ /^[0-9.]+$/) prevw = b
      print tok; tok = ""; intok = 0
    }
    function emit(t) { gsub(/\n/, "\037", t); print "\036" t; print "\034" }
    # The $(...) and `...` substitutions of an unquoted heredoc body: they run even when it is data.
    function substitutions(b,   k, m, c2, e2, depth, start) {
      m = length(b)
      for (k = 1; k <= m; k++) {
        c2 = substr(b, k, 1)
        if (c2 == "\\") { k++; continue }
        if (c2 == "`") { e2 = index(substr(b, k + 1), "`"); if (!e2) e2 = m - k + 1; emit(substr(b, k + 1, e2 - 1)); k += e2; continue }
        if (c2 == "$" && substr(b, k + 1, 1) == "(") {
          start = k + 2; depth = 1
          for (k = start; k <= m; k++) {
            c2 = substr(b, k, 1)
            if (c2 == "\047" || c2 == "\"") { e2 = index(substr(b, k + 1), c2); k = e2 ? k + e2 : m; continue }
            if (c2 == "(") depth++; else if (c2 == ")" && !--depth) break
          }
          emit(substr(b, start, k - start))
        }
      }
    }
    # Where the $( whose "$" is at k closes: the index of its ")", stepping over escapes, quoted
    # strings and heredoc bodies (their lines read once the line that opens them ends); 0 when it
    # never closes, and the caller falls back to reading it character by character.
    function subst_end(k,   depth, c2, e2, j2, d2, st, dq2, ch2, hn, h2, ln, cmp, hdl, hst) {
      depth = 0; hn = 0
      for (k = k + 1; k <= n; k++) {
        c2 = substr(s, k, 1)
        if (c2 == "\\") { k++; continue }
        if (c2 == "\047") { e2 = index(substr(s, k + 1), "\047"); if (!e2) return 0; k += e2; continue }
        if (c2 == "\"") { # to its closing quote, stepping over the $(...) in it the same way
          for (k++; k <= n && substr(s, k, 1) != "\""; k++) {
            if (substr(s, k, 1) == "\\") k++
            else if (substr(s, k, 2) == "$(" && !(k = subst_end(k))) return 0
          }
          if (k > n) return 0
          continue
        }
        if (c2 == "<" && substr(s, k + 1, 1) == "<" && substr(s, k + 2, 1) != "<") {
          j2 = k + 2; st = 0; d2 = ""; dq2 = ""
          if (substr(s, j2, 1) == "-") { st = 1; j2++ }
          while (substr(s, j2, 1) == " " || substr(s, j2, 1) == "\t") j2++
          for (; j2 <= n; j2++) {
            ch2 = substr(s, j2, 1)
            if (dq2 != "") { if (ch2 == dq2) dq2 = ""; else d2 = d2 ch2; continue }
            if (ch2 == "\047" || ch2 == "\"") { dq2 = ch2; continue }
            if (ch2 == "$" && index("\047\"", substr(s, j2 + 1, 1))) continue
            if (ch2 == "\\") { j2++; d2 = d2 substr(s, j2, 1); continue }
            if (index(" \t\r\n;&|()<>", ch2)) break
            d2 = d2 ch2
          }
          if (d2 != "") { hn++; hdl[hn] = d2; hst[hn] = st }
          k = j2 - 1
          continue
        }
        if (c2 == "\n" && hn) {
          for (h2 = 1; h2 <= hn; h2++) {
            for (;;) {
              if (k >= n) return 0
              e2 = index(substr(s, k + 1), "\n")
              ln = e2 ? substr(s, k + 1, e2 - 1) : substr(s, k + 1)
              k = e2 ? k + e2 : n
              cmp = ln; sub(/\r$/, "", cmp); if (hst[h2]) sub(/^\t+/, "", cmp)
              if (cmp == hdl[h2]) break
            }
          }
          hn = 0
          continue
        }
        if (c2 == "(") depth++
        else if (c2 == ")" && --depth == 0) return k
      }
      return 0
    }
    # The quoted substitutions met in the command so far, checked once it ends.
    function emitpend(   p) { for (p = 1; p <= npend; p++) emit(pend[p]); npend = 0 }
    { s = s (NR > 1 ? "\n" : "") $0 }
    END {
      n = length(s); q = ""; tok = ""; intok = 0; nh = 0; npend = 0
      esc = (ps == "1") ? "`" : (ps == "2") ? "^" : "\\"
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (q == "\047") { if (c == "\047") q = ""; else tok = tok c; continue }
        if (q == "\"") {
          if (c == esc && i < n) { i++; tok = tok substr(s, i, 1); continue }
          if (c == "$" && ps == "0" && substr(s, i + 1, 1) == "(" && substr(s, i + 2, 1) != "(" && (j = subst_end(i))) {
            npend++; pend[npend] = substr(s, i + 2, j - i - 2)
            tok = tok "\035" substr(s, i, j - i + 1); i = j
            continue
          }
          if (c == "$" || (c == "`" && ps == "0")) tok = tok "\035"
          if (c == "\"") q = ""; else tok = tok c
          continue
        }
        if (c == esc && i < n) { i++; c = substr(s, i, 1); if (c != "\n") { tok = tok c; intok = 1 }; continue }
        if ((c == "\047" && ps != "2") || c == "\"") { q = c; intok = 1; continue }
        if (c == " " || c == "\t" || c == "\r") { flush(); continue }
        # A # that starts a word opens a comment up to the end of the line; main#x is a word.
        if (c == "#" && !intok && ps != "2") { while (i < n && substr(s, i + 1, 1) != "\n") i++; continue }
        if (ps == "1" && c == "<" && !intok && substr(s, i + 1, 1) == "#") {
          j = index(substr(s, i + 2), "#>"); i = j ? i + j + 2 : n; continue
        }
        # <<WORD, <<-WORD or <<'WORD' (not <<<): note the delimiter; the body starts on the next line.
        if (ps == "0" && c == "<" && substr(s, i + 1, 1) == "<" && substr(s, i + 2, 1) != "<" && (i == 1 || substr(s, i - 1, 1) != "<")) {
          j = i + 2; strip = 0; d = ""; dq = ""; quoted = 0
          if (substr(s, j, 1) == "-") { strip = 1; j++ }
          while (substr(s, j, 1) == " " || substr(s, j, 1) == "\t") j++
          for (; j <= n; j++) {
            ch = substr(s, j, 1)
            if (dq != "") { if (ch == dq) dq = ""; else d = d ch; continue }
            if (ch == "\047" || ch == "\"") { dq = ch; quoted = 1; continue }
            if (ch == "$" && index("\047\"", substr(s, j + 1, 1))) continue # <<$'EOF' ends at EOF
            if (ch == "\\") { j++; d = d substr(s, j, 1); quoted = 1; continue }
            if (index(" \t\r\n;&|()<>", ch)) break
            d = d ch
          }
          if (d != "") { nh++; hd[nh] = d; hs[nh] = strip; hq[nh] = quoted }
        }
        if (c == "(" || (c == "`" && ps == "0")) { tok = tok "\035"; intok = 1 }
        if (c == "\n" || c == ";" || c == "&" || c == "|" || c == "(" || c == ")" || (c == "`" && ps == "0")) {
          flush(); print "\034"; nw = 0; prevw = ""; prevtok = ""; wrapped = 0; emitpend()
          if (c != "\n") tail = c
          else {
            # A line ending in | or && goes on after the bodies: its next command may run them.
            if (tail == "|" || tail == "&") shellline = 1
            for (h = 1; h <= nh; h++) {
              body = ""; ended = 0
              while (i < n) {
                e = index(substr(s, i + 1), "\n")
                line = e ? substr(s, i + 1, e - 1) : substr(s, i + 1)
                i = e ? i + e : n
                cmp = line; sub(/\r$/, "", cmp); if (hs[h]) sub(/^\t+/, "", cmp)
                if (cmp == hd[h]) { ended = 1; break }
                body = body line "\n"
              }
              # No end line: likely no heredoc at all ($((1 << 2))), so check the rest as commands.
              if (shellline || !ended) emit(body); else if (!hq[h]) substitutions(body)
            }
            nh = 0; shellline = 0; tail = ""
          }
          continue
        }
        if (c == "$") tok = tok "\035"
        if (c == "{" && ps == "0" && match(substr(s, i), /^\{[^ \t\r\n;&|()<>]*\}/) && substr(s, i + 1, RLENGTH - 2) ~ /,|\.\./) tok = tok "\035"
        tok = tok c; intok = 1
      }
      flush()
      if (npend) { print "\034"; emitpend() }
    }'
}

resolve_dir() { # base dir, -C argument
  case "$2" in
    /*|[A-Za-z]:*|\\*) printf '%s' "$2" ;;
    *) if [ -n "$1" ]; then printf '%s/%s' "$1" "$2"; else printf '%s' "$2"; fi ;;
  esac
}

# Checks one command's words; blocks if any `git ... push` in it breaks a rule.
check_segment() {
  local -a w=("$@")
  local n=${#w[@]} g i a dir branch repo src dst r c o
  for ((g = 0; g < n; g++)); do
    case "${w[g]}" in git|git.exe|*/git|*/git.exe|*\\git|*\\git.exe) ;; *) continue ;; esac
    dir="$cwd"
    local -a cfg=()
    i=$((g + 1))
    while [ "$i" -lt "$n" ]; do
      case "${w[i]}" in
        -C) dir="$(resolve_dir "$dir" "${w[i+1]:-}")"; i=$((i + 2)) ;;
        -c|--config-env) cfg+=("${w[i+1]:-}"); i=$((i + 2)) ;;
        --config-env=*) cfg+=("${w[i]#--config-env=}"); i=$((i + 1)) ;;
        --git-dir|--work-tree|--namespace|--exec-path) i=$((i + 2)) ;;
        -*) i=$((i + 1)) ;;
        *) break ;;
      esac
    done
    for c in ${cfg[@]+"${cfg[@]}"}; do
      case "$(printf '%s' "$c" | tr '[:upper:]' '[:lower:]')" in
        alias.*) block "git -c alias.* can hide a push from this guard; run the git command itself." ;;
        core.hookspath*) [ "${w[i]:-}" = push ] && block "git -c core.hooksPath=... on a push would skip .githooks/pre-push; push without it." ;;
        push.*|remote.*|url.*|branch.*|include.*|includeif.*) [ "${w[i]:-}" = push ] && block "git -c ${c%%=*} on a push changes what it sends or where, unseen by this guard; push without it and name the remote and branch." ;;
      esac
    done
    [ "${w[i]:-}" = push ] || continue

    local -a pos=()
    local force=0 noverify=0 all=0 tags=0 endopts=0
    repo=""
    for ((i = i + 1; i < n; i++)); do
      a="${w[i]}"
      if [ "$endopts" = 1 ]; then pos+=("$a"); continue; fi
      case "$a" in
        --) endopts=1 ;;
        --force) force=1 ;;
        --no-verify) noverify=1 ;;
        --all|--mirror|--branches) all=1 ;;
        --tags) tags=1 ;;
        --repo=*) repo="${a#--repo=}" ;;
        --repo) repo="${w[i+1]:-}"; i=$((i + 1)) ;;
        -o|--push-option|--receive-pack|--exec) i=$((i + 1)) ;;
        --*)
          # git takes any unique start of a long option (--al is --all), which the cases above would miss.
          for o in --force --no-verify --all --mirror --branches --repo; do
            case "$o" in "${a%%=*}"?*) block "git push ${a%%=*} is a shortened option git may read as $o. Write git push options out in full." ;; esac
          done
          ;;
        [0-9\<\>\*]*\>*|[0-9\<\>\*]*\<*|\>*|\<*)
          # A redirection (> log, 2>/dev/null): not a refspec; skip its target too.
          [[ "$a" =~ ^[0-9*]*[\<\>]+$ ]] && i=$((i + 1))
          ;;
        -?*)
          if [[ "$a" =~ ^-[A-Za-z0-9]+$ ]]; then
            case "$a" in *f*) force=1 ;; esac
            case "$a" in *o) i=$((i + 1)) ;; esac
          fi
          ;;
        *) pos+=("$a") ;;
      esac
    done

    [ "$noverify" = 1 ] && block "git push --no-verify would skip .githooks/pre-push; push without it."
    [ "$all" = 1 ] && block "git push --all/--mirror/--branches would push main too; push your branch by name."
    [ "$force" = 1 ] && block "plain force pushes are blocked. On your own branch use --force-with-lease; never rewrite main or someone else's branch."

    local -a refspecs=()
    if [ -n "$repo" ]; then
      refspecs=(${pos[@]+"${pos[@]}"})
    elif [ "${#pos[@]}" -gt 1 ]; then
      refspecs=("${pos[@]:1}")
    fi

    case "$dir" in
      *$'\035'*) branch=$'\035' ;; # git -C "$X": which repo, and so which branch, is unknown
      *) branch="$(git -C "${dir:-.}" symbolic-ref --short -q HEAD 2>/dev/null)" ;;
    esac
    # With no refspec git pushes the current branch, except that --tags alone pushes tags.
    if [ "${#refspecs[@]}" -eq 0 ] && [ "$tags" = 0 ]; then
      [ "$branch" = $'\035' ] && block "git -C names its repo with \$VAR or \$(...), so the guard cannot see which branch this push sends. Write the path or the branch out."
      is_protected "$branch" && block "this push has no branch named and the current branch is $branch. Work on a feature branch and push that."
    fi
    for r in ${pos[@]+"${pos[@]}"}; do
      case "$r" in *$'\035'*) block "this push names its remote or branch with \$VAR, \$(...) or backticks, which only resolve when it runs. Write the names out (git push origin HEAD pushes the current branch)." ;; esac
    done
    for r in ${refspecs[@]+"${refspecs[@]}"}; do
      case "$r" in +*) block "a +refspec ($r) is a force push. On your own branch use --force-with-lease." ;; esac
      [ "$r" = ":" ] && block "git push <remote> : pushes every matching branch, main included; push your branch by name."
      if [[ "$r" == *:* ]]; then src="${r%%:*}"; dst="${r#*:}"; else src="$r"; dst="$r"; fi
      [ -n "$dst" ] || dst="$src"
      case "$dst" in HEAD|@) dst="$branch" ;; esac
      [ "$dst" = $'\035' ] && block "git -C names its repo with \$VAR or \$(...), so the guard cannot see which branch HEAD is. Write the path or the branch out."
      dst="${dst#refs/heads/}"
      dst="${dst#heads/}" # git completes heads/main to refs/heads/main
      is_protected "$dst" && block "pushing to $dst is blocked. Push your own branch."
      case "$dst" in *'*'*) block "wildcard refspec ($r) could push main; push your branch by name." ;; esac
    done
  done
  return 0
}

# Runs check_segment on every command in a command line, and recurses into the command
# string of a shell wrapper (bash -c "...", pwsh -Command "...", eval "...").
check_command() { # command line, ps flag
  local word
  local -a seg=()
  while IFS= read -r word; do
    case "$word" in $'\036'*) word="${word#?}"; check_command "${word//$'\037'/$'\n'}" 0; continue ;; esac
    if [ "$word" != $'\034' ]; then seg+=("$word"); continue; fi
    check_words "$2" ${seg[@]+"${seg[@]}"}
    seg=()
  done < <(tokenize "$1" "$2")
  check_words "$2" ${seg[@]+"${seg[@]}"}
}

check_words() { # ps flag, words...
  local wps="$1" k j nested nps
  shift
  [ "$#" -gt 0 ] || return 0
  local -a w=("$@")
  check_segment "${w[@]}"
  for ((k = 0; k < ${#w[@]}; k++)); do
    nested=""
    case "${w[k]}" in
      eval|Invoke-Expression|iex) nested="${w[*]:k+1}"; nps="$wps" ;;
      sh|bash|zsh|dash|*/sh|*/bash|*/zsh|*/dash|bash.exe|*\\bash.exe|*/bash.exe)
        # -c may follow other options (--norc -c, -e -c, -ec): check each later word.
        for ((j = k + 1; j < ${#w[@]}; j++)); do
          [[ "${w[j]}" =~ ^-[A-Za-z]*c[A-Za-z]*$ ]] || continue
          for ((j = j + 1; j < ${#w[@]}; j++)); do
            case "${w[j]}" in *push*) check_command "${w[j]}" 0 ;; esac
          done
        done ;;
      # pwsh -Command joins all its remaining words into one command, wherever it comes.
      pwsh|powershell|pwsh.exe|powershell.exe|*\\pwsh.exe|*\\powershell.exe|*/pwsh) nested="${w[*]:k+1}"; nps=1 ;;
      cmd|cmd.exe|*\\cmd.exe|*/cmd.exe) nested="${w[*]:k+1}"; nps=2 ;;
    esac
    case "$nested" in *push*) check_command "$nested" "$nps" ;; esac
  done
  return 0
}

# Runs the hook modes on known commands: tools/guard.sh --self-test exits 0 when all pass.
# Add a line here for every gap you close or false block you fix.
self_test() {
  local b pass=0 fail=0 g="$0" # tmp stays global for the EXIT trap
  # The cases start from no live apps whatever the caller or this file opted in to: GUARD_LIVE_APPS
  # is cleared, and the "inert" cases run $inert, a copy of this file with its LIVE_APPS emptied.
  unset GUARD_LIVE_APPS
  # Run from a git hook, git exports GIT_DIR and friends, which would point the scratch repos
  # below (and their HEAD and config) at the repo being pushed.
  unset $(git rev-parse --local-env-vars)
  tmp="$(mktemp -d)" || exit 1
  trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/inert" && sed 's/^LIVE_APPS=(.*)$/LIVE_APPS=()/' "$0" >"$tmp/inert/guard.sh" || exit 1
  local inert="$tmp/inert/guard.sh"
  for b in main topic; do
    git init -q "$tmp/on-$b" && git -C "$tmp/on-$b" symbolic-ref HEAD "refs/heads/$b" || exit 1
  done
  run() { # expected exit, hook, JSON
    local got
    printf '%s' "$3" | bash "$g" --hook "$2" 2>/dev/null
    got=$?
    if [ "$got" = "$1" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL: wanted %s, got %s: %s\n' "$1" "$got" "$3"; fi
  }
  t() { # expected exit, tool (Bash|PowerShell), branch of the cwd (main|topic), command
    local c="$4"
    c="${c//\\/\\\\}"; c="${c//\"/\\\"}"; c="${c//$'\n'/\\n}"; c="${c//$'\t'/\\t}"
    run "$1" bash "{\"tool_name\":\"$2\",\"tool_input\":{\"command\":\"$c\"},\"cwd\":\"$tmp/on-$3\"}"
  }
  # Allowed.
  t 0 Bash topic 'git push origin topic'
  t 0 Bash topic 'git push -u origin topic'
  t 0 Bash topic 'git push'
  t 0 Bash topic 'git push origin HEAD'
  t 0 Bash topic 'git push origin HEAD:refs/heads/topic'
  t 0 Bash topic 'git push --force-with-lease origin topic'
  t 0 Bash main 'git push --tags origin'
  t 0 Bash topic 'git push origin topic 2>&1 | tail -5'
  t 0 Bash topic 'git push origin topic > "$LOG"'
  t 0 Bash topic 'git -C "$PWD" push origin topic'
  t 0 Bash topic 'echo "git push origin main"'
  t 0 Bash topic 'git commit -m "push to main later" && git push origin topic'
  t 0 Bash topic $'git commit -m "$(cat <<\'EOF\'\nDon\'t push to main\nEOF\n)" && git push -u origin topic'
  # A "$(...)" steps over its heredoc: a double quote in the message can't flip the quoting (#468 S01-6).
  t 0 Bash topic $'git commit -m "$(cat <<\'EOF\'\nGuard: say "run git push origin main yourself" in the hint\nEOF\n)" && git push origin topic'
  t 0 Bash topic $'git commit -m "$(cat <<\'EOF\'\nFix the 5" display width (and a paren\nEOF\n)" && git push origin topic'
  t 2 Bash topic $'git commit -m "$(cat <<\'EOF\'\nFix the 5" display width\nEOF\n)" && git push origin main'
  t 2 Bash topic $'git commit -m "$(cat <<\'EOF\'\nFix the 5" display width\nEOF\n)" && git push --force origin topic'
  t 2 Bash topic 'echo "$(git push origin main)"'
  t 2 Bash topic 'echo "$(echo ")"; git push origin main)"'
  t 2 Bash topic $'git commit -m "$(cat <<EOF\nsee `git push origin main`\nEOF\n)"'
  t 0 Bash topic 'git push origin topic # then main'
  t 0 Bash topic 'git push origin topic;# main'
  t 0 Bash topic 'git push origin main#x'
  t 0 Bash topic 'git push origin "topic#main"'
  t 0 Bash topic 'B=main; git push origin topic'
  t 0 Bash topic '(git push origin topic) && echo {a,b} $((1 + 2))'
  # git takes any unique start of a long option, so a shortened one is refused: it must be written in full.
  t 2 Bash topic 'git push --al origin'
  t 2 Bash topic 'git push --mirr origin'
  t 2 Bash topic 'git push --branc origin'
  t 2 Bash topic 'git push --no-verif origin topic'
  t 2 Bash topic 'git push --forc origin topic'
  t 2 Bash topic 'git push --al --no-verif origin'
  t 2 Bash topic 'git push --rep=origin main'
  t 0 Bash topic 'git push --force-with-lease=topic origin topic'
  t 0 Bash topic 'git push --force-with-l origin topic'
  t 0 Bash topic 'git push --force-if-includes --force-with-lease origin topic'
  t 0 Bash topic 'git push --set-upstream origin topic'
  t 0 Bash topic 'git push --atomic --dry-run origin topic'
  t 0 Bash topic 'git commit --al -m x && git push origin topic'
  # Settings that change what a push sends, and a destination git completes to refs/heads/main.
  t 2 Bash topic 'git -c remote.origin.push=refs/heads/topic:refs/heads/main push origin'
  t 2 Bash topic 'git -c push.default=matching push origin'
  t 2 Bash topic 'git -c url.git@github.com:x/y.insteadOf=origin push origin topic'
  t 2 Bash topic 'git -c branch.topic.merge=refs/heads/main push'
  t 2 Bash topic 'git --config-env=push.default=X push origin'
  t 2 Bash topic 'git -c include.path=/tmp/x push origin topic'
  t 2 Bash topic 'git -c includeIf.gitdir:/.path=/tmp/x push origin topic'
  t 0 Bash topic 'git -c include.path=/tmp/x status'
  t 0 Bash topic 'git -c push.default=current status'
  t 0 Bash topic 'git -c http.extraHeader=x push origin topic'
  t 2 Bash topic 'git push origin topic:heads/main'
  t 2 Bash topic 'git push origin heads/main'
  t 0 Bash topic 'git push origin topic:heads/topic'
  # Heredocs: the body is a command of its own, so an apostrophe in it hides nothing after it.
  t 2 Bash topic $'git commit -F - <<\'EOF\'\nthe kit\'s line\nEOF\ngit push origin main'
  t 0 Bash topic $'git commit -F - <<\'EOF\'\nthe kit\'s line\nEOF\ngit push origin topic'
  t 2 Bash topic $'git commit -F - <<"EOF"\nthe kit\'s line\nEOF\ngit push origin main'
  t 2 Bash topic $'git commit -F - <<-EOF\n\tit\'s\n\tEOF\ngit push origin main'
  t 0 Bash topic $'git push origin topic && git commit -F - <<\'EOF\'\nDon\'t push to main yet\nEOF'
  t 0 Bash topic $'cat <<EOF\nbranch $B isn\'t main\nEOF\ngit push origin topic'
  t 2 Bash topic $'bash <<EOF\ngit push origin $B\nEOF'
  t 2 Bash topic $'bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-heavy bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-heavy --here --heavy bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-heavy --here bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-job bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-job --minutes 30 bash <<EOF\ngit push origin main\nEOF'
  # A `--` between the wrapper and its shell, with the wrapper's own options before it or not.
  t 2 Bash topic $'citadel-job -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-job --minutes 30 -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-heavy -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'citadel-heavy --here -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'env -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'env FOO=1 -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'env -i -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'true && /usr/bin/env -u FOO -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'sudo -u x -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic "citadel-job -- bash -c 'git push origin main'"
  t 2 Bash topic "citadel-heavy -- bash -c 'git push origin main'"
  t 2 Bash topic "env -- bash -c 'git push origin main'"
  t 0 Bash topic $'citadel-job -- bash <<EOF\ngit push origin topic\nEOF'
  # A `--` after any other command is just its argument: the heredoc stays data.
  t 0 Bash topic $'git add -- . && git commit -F - <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'git log -- "$f"; cat <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'env grep -- bash <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'env -i grep -- bash <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'xargs -0 rm -- . && cat <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'citadel-heavy --here grep -- bash; cat <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'env -- grep -- bash <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'sudo git log -- sh <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'env -- citadel-job -- bash <<EOF\ngit push origin main\nEOF'
  t 2 Bash topic $'setsid bash <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'citadel-heavy bash <<EOF\ngit push origin topic\nEOF'
  t 2 Bash topic $'cat <<A; bash <<\'B\'\nit\'s\nA\ngit push origin main\nB'
  t 2 Bash topic $'cat <<A; git commit -F - <<B\nit\'s\nA\nso\'s this\nB\ngit push origin main'
  t 2 Bash topic $'git commit -F - <<$\'EOF\'\nit\'s\nEOF\ngit push origin main'
  t 2 Bash topic $'git commit -F - <<\\EOF\nit\'s\nEOF\ngit push origin main'
  t 2 Bash topic $'git commit -F - <<\'EOF\'\r\nit\'s\r\nEOF\r\ngit push origin main'
  t 0 Bash topic 'git push origin topic && echo $((1 << 2))'
  t 2 Bash topic $'echo $((1 << 2))\ngit push origin main'
  # A heredoc body is data unless its line runs a shell; an unquoted one's substitutions still run.
  t 0 Bash topic $'gh pr create --title T --body-file - <<\'EOF\'\nRun `git push origin main` to ship.\nEOF'
  t 0 Bash topic $'gh pr create --body-file - <<\'EOF\'\ngit push origin main\nEOF'
  t 0 Bash topic $'gh pr create --body-file - <<EOF\ngit push origin main\nEOF'
  t 0 Bash topic $'git commit -F - <<\'EOF\'\nsee `git push origin main`\nEOF'
  t 0 Bash topic $'git commit -F - <<EOF\nDon\'t git push origin main\nEOF'
  t 2 Bash topic $'gh pr create --body-file - <<EOF\nRun `git push origin main` to ship.\nEOF'
  t 2 Bash topic $'cat <<EOF\n$(git push origin main)\nEOF'
  t 2 Bash topic $'bash <<\'EOF\'\ngit push origin main\nEOF'
  t 2 Bash topic $'sh -s <<\'EOF\'\ngit push origin main\nEOF'
  t 2 Bash topic $'cat <<\'EOF\' | bash\ngit push origin main\nEOF'
  t 2 Bash topic $'gh pr create --body-file - <<\'EOF\'\nit\'s data\nEOF\ngit push origin main'
  t 0 Bash topic $'gh pr create --label source --body-file - <<\'EOF\'\ngit push origin main\nEOF'
  t 0 Bash topic $'echo sh; git add . && git commit -F - <<\'EOF\'\ngit push origin main\nEOF'
  t 0 Bash topic $'msg=$(cat <<\'EOF\'\ngit push origin main\nEOF\n)'
  t 2 Bash topic $'. /dev/stdin <<\'EOF\'\ngit push origin main\nEOF'
  t 2 Bash topic $'env FOO=1 tcsh <<\'EOF\'\ngit push origin main\nEOF'
  t 2 Bash topic $'"$SHELL" <<\'EOF\'\ngit push origin main\nEOF'
  t 2 Bash topic $'cat <<\'EOF\' | while read -r l; do eval "$l"; done\ngit push origin main\nEOF'
  t 2 Bash topic $'cat <<\'EOF\' |\ngit push origin main\nEOF\nsh'
  t 2 Bash topic $'cat <<EOF\n$(echo ")"; git push origin main)\nEOF'
  t 0 Bash topic 'bash -c "git push origin topic"'
  t 0 PowerShell topic 'git push origin topic'
  t 0 PowerShell topic 'git push origin topic <# main #>'
  t 0 PowerShell topic 'git push origin topic # main'
  # Pushes to main, force pushes and hook bypasses.
  t 2 Bash topic 'git push origin main'
  t 2 Bash topic 'git push origin master'
  t 2 Bash topic 'git push origin "main"'
  t 2 Bash topic 'git push origin HEAD:main'
  t 2 Bash topic 'git push origin topic:refs/heads/main'
  t 2 Bash topic 'git push origin :main'
  t 2 Bash main 'git push'
  t 2 Bash main 'git push origin'
  t 2 Bash main 'git push origin HEAD'
  t 2 Bash topic 'git -C ../on-main push origin HEAD'
  t 2 Bash topic 'git push origin +topic'
  t 2 Bash topic 'git push --force origin topic'
  t 2 Bash topic 'git push -f origin topic'
  t 2 Bash topic 'git push -uf origin topic'
  t 2 Bash topic 'git push --no-verify origin topic'
  t 2 Bash topic 'git -c core.hooksPath=/dev/null push origin topic'
  t 2 Bash topic 'git push --all origin'
  t 2 Bash topic 'git push origin :'
  t 2 Bash topic "git push origin 'refs/heads/*:refs/heads/*'"
  t 2 Bash topic 'echo ok && git push origin main'
  t 2 Bash topic '(git push origin main)'
  t 2 Bash topic $'git push origin topic # fine\ngit push origin main'
  # Shell wrappers.
  t 2 Bash topic 'eval "git push origin main"'
  t 2 Bash topic 'bash -c "git push origin main"'
  t 2 Bash topic "sh -c 'git push origin main'"
  t 2 Bash topic 'bash --norc -c "git push origin main"'
  t 2 Bash topic 'bash -e -c "git push origin main"'
  t 2 Bash topic 'bash -ec "git push origin main"'
  t 2 Bash topic 'env FOO=1 /bin/bash -o pipefail -lc "git push origin main"'
  t 2 Bash topic 'pwsh -Command "git push origin main"'
  t 2 Bash topic 'pwsh -NoProfile -NonInteractive -Command "git push origin main"'
  t 2 Bash topic 'powershell.exe -ExecutionPolicy Bypass -c "git push origin main"'
  t 2 Bash topic 'cmd //c git push origin main'
  t 2 Bash topic 'cmd /c "echo # & git push origin main"'
  t 2 Bash topic "cmd /c \"echo ' & git push origin main\""
  t 2 PowerShell topic 'git push origin main'
  t 2 PowerShell topic 'git push origin topic; git push origin main'
  t 2 PowerShell topic 'git push origin topic <# x #> main'
  # Names that only resolve at run time.
  t 2 Bash topic 'git push origin $(echo main)'
  t 2 Bash topic 'git push origin `echo main`'
  t 2 Bash topic 'git push origin $BRANCH'
  t 2 Bash topic 'git push origin "${BRANCH}"'
  t 2 Bash topic 'git push origin "$(git branch --show-current)"'
  t 2 Bash topic 'git push origin HEAD:$B'
  t 2 Bash topic 'git push $REMOTE topic'
  t 2 Bash topic "bash -c 'git push origin \$B'"
  t 2 PowerShell topic 'git push origin $branch'
  t 2 PowerShell topic 'git push origin ($b)'
  t 2 PowerShell topic 'git push origin (git branch --show-current)'
  t 2 Bash topic 'git push origin {topic,main}'
  t 2 Bash topic 'git push origin topic:{main,x}'
  t 0 Bash topic 'git push origin "{topic,main}"'
  t 2 Bash topic 'git -C "$R" push origin HEAD'
  t 2 Bash topic 'git -C "$R" push'
  t 0 Bash topic 'git -C "$R" push origin topic'
  t 2 Bash topic 'git -c alias.p=push p origin main'
  # GitHub MCP file writes.
  run 0 github '{"tool_name":"mcp__github__push_files","tool_input":{"branch":"topic"}}'
  run 2 github '{"tool_name":"mcp__github__push_files","tool_input":{"branch":"main"}}'
  run 2 github '{"tool_name":"mcp__github__create_or_update_file","tool_input":{"branch":"refs/heads/master"}}'
  run 2 github '{"tool_name":"mcp__github__delete_file","tool_input":{"path":"x"}}'
  # Live-app check (opt-in): inert while LIVE_APPS is empty, on a made-up home so the host's layout doesn't decide.
  # Citadel's deploy slots: ~/apps/x is a link to ~/apps/.x/a, with .x/b the other slot.
  mkdir -p "$tmp/h/apps/.x/a" "$tmp/h/apps/.x/b" "$tmp/h/apps/other" "$tmp/h/srv/live" "$tmp/h2/apps" &&
    ln -s .x/a "$tmp/h/apps/x" && ln -s ../srv/live "$tmp/h2/apps/x" || exit 1
  fw() { printf '{"tool_name":"Write","tool_input":{"file_path":"%s"}}' "$1"; } # JSON for a file write
  g="$inert"
  HOME="$tmp/h" run 0 files "$(fw "$tmp/h/apps/x/file")"
  HOME="$tmp/h" t 0 Bash topic 'ls ~/apps/x/../x'
  g="$0"
  export GUARD_LIVE_APPS="x"
  HOME="$tmp/h" run 2 files "$(fw "$tmp/h/apps/x")"
  HOME="$tmp/h" run 2 files "$(fw "$tmp/h/apps/.x")"
  HOME="$tmp/h" run 2 files "$(fw "$tmp/h/apps/.x/b/file")"
  HOME="$tmp/h" run 2 files "$(fw "$tmp/h/apps/x/../x/file")"
  HOME="$tmp/h" run 2 files "$(fw "$tmp/h/apps/other/../x/file")"
  HOME="$tmp/h" run 2 files '{"tool_name":"Edit","tool_input":{"file_path":"~/apps/.x/a/f"}}'
  HOME="$tmp/h2" run 2 files "$(fw "$tmp/h2/srv/live/src/f")" # the link leads elsewhere: where it leads counts
  HOME="$tmp/h" run 0 files "$(fw "$tmp/h/apps/other/file")"
  HOME="$tmp/h" run 0 files "$(fw "$tmp/h/apps/.xy/file")"
  HOME="$tmp/h" run 0 files "$(fw "$tmp/h/apps/x-old/file")"
  HOME="$tmp/h2" run 0 files "$(fw "$tmp/h2/srv/livex/f")"
  HOME="$tmp/h" t 2 Bash topic 'cp f ~/apps/.x/b/f'
  HOME="$tmp/h" t 2 Bash topic 'ls ~/apps/x/../x'
  HOME="$tmp/h" t 2 Bash topic "bash -c 'cat ~/apps/x/f'"
  HOME="$tmp/h" t 0 Bash topic 'ls ~/apps/other ~/apps/.xy'
  HOME="$tmp/h" run 2 bash "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"ls\"},\"cwd\":\"$tmp/h/apps/.x/b\"}"
  HOME="$tmp/h" t 2 Bash topic 'echo x >~/apps/x/f'
  HOME="$tmp/h" t 2 Bash topic 'cmd 2>>~/apps/.x/b/log'
  HOME="$tmp/h" t 2 Bash topic 'tool --out=~/apps/x/f'
  HOME="$tmp/h" t 2 Bash topic 'ls $HOME/apps/x'
  HOME="$tmp/h" t 2 Bash topic 'rm -rf ~/apps/x*'
  # The apps folder itself holds the live one: a cd into it, a delete of it, a variable set to it.
  HOME="$tmp/h" t 2 Bash topic 'cd ~/apps && rm -rf x/data'
  HOME="$tmp/h" t 2 Bash topic 'rm -rf ~/apps'
  HOME="$tmp/h" t 2 Bash topic 'find $HOME/apps/ -delete'
  HOME="$tmp/h" t 2 Bash topic 'd=~/apps; rm -rf $d/x'
  HOME="$tmp/h" run 2 bash "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"find . -delete\"},\"cwd\":\"$tmp/h/apps\"}"
  HOME="$tmp/h" t 0 Bash topic 'cd ~ && ls'
  HOME="$tmp/h" t 0 Bash topic 'ls ~/apps/other*'
  HOME="$tmp/h" run 2 bash "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"rm -rf x/f\"},\"cwd\":\"$tmp/h/apps\"}"
  HOME="$tmp/h" run 0 bash "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"rm -rf other/f\"},\"cwd\":\"$tmp/h/apps\"}"
  HOME="$tmp/h" run 2 files '{"tool_name":"NotebookEdit","tool_input":{"notebook_path":"~/apps/x/n.ipynb"}}'
  # A home that is itself a link: the physical path of the other slot counts too.
  mkdir -p "$tmp/real-home" && ln -s real-home "$tmp/link-home" && mkdir -p "$tmp/real-home/apps/.x/a" "$tmp/real-home/apps/.x/b" && ln -s .x/a "$tmp/real-home/apps/x" || exit 1
  HOME="$tmp/link-home" run 2 files "$(fw "$tmp/real-home/apps/.x/b/f")"
  unset GUARD_LIVE_APPS
  # The self-test itself, as a git hook runs it: it must pass and leave that hook's repo alone.
  if [ -z "${GUARD_SELF_TEST_NESTED:-}" ]; then
    git init -q "$tmp/real" && git -C "$tmp/real" symbolic-ref HEAD refs/heads/mine
    local out
    if out="$(GUARD_SELF_TEST_NESTED=1 GIT_DIR="$tmp/real/.git" GIT_WORK_TREE="$tmp/real" bash "$0" --self-test)" &&
      [ "$(git -C "$tmp/real" symbolic-ref HEAD)" = refs/heads/mine ] &&
      [ "$(git -C "$tmp/real" config --get core.bare)" = false ]; then
      pass=$((pass + 1))
    else
      fail=$((fail + 1)); printf '%s\nFAIL: --self-test under GIT_DIR failed or changed that repo'\''s HEAD or core.bare\n' "$out"
    fi
  fi
  echo "[guard] self-test: $pass passed, $fail failed"
  [ "$fail" = 0 ]
}

mode=""
case "${1:-}" in
  --install) mode=install ;;
  --self-test) self_test; exit ;;
  --hook) mode="${2:-}" ;;
esac

case "$mode" in
  install)
    cd "$root" 2>/dev/null || exit 0
    git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0
    current="$(git config --get core.hooksPath)"
    # Git reads a relative hooksPath from the top of the work tree, so compare where both lead.
    if [ -z "$current" ]; then
      git config core.hooksPath .githooks
    elif [ "$(cd "$current" 2>/dev/null && pwd -P)" != "$(cd .githooks && pwd -P)" ]; then
      echo "[guard] core.hooksPath is '$current', so .githooks/pre-push (the push-to-main backstop) is not active in this clone."
    fi
    exit 0
    ;;
  bash)
    input="$(cat)"
    [ "${#LIVE_APPS[@]}" -gt 0 ] || case "$input" in *push*) ;; *) exit 0 ;; esac
    cmd="$(json_field command)"
    cwd="$(json_field cwd)"
    ps=0
    [ "$(json_field tool_name)" = PowerShell ] && ps=1
    if [ "${#LIVE_APPS[@]}" -gt 0 ]; then
      # A shell can't be told reads from writes, so a command naming the live folder is refused.
      if is_live "$cwd" cwd; then
        block_live "$cwd (the working folder)"
      elif live_command "$cmd" "$ps"; then
        block_live "The command's ${live_word:-path}"
      fi
    fi
    case "$input" in *push*) ;; *) exit 0 ;; esac
    check_command "$cmd" "$ps"
    exit 0
    ;;
  files)
    input="$(cat)"
    for k in file_path notebook_path path; do
      p="$(json_field "$k")"
      [ -n "$p" ] && is_live "$p" && block_live "$p"
    done
    exit 0
    ;;
  github)
    input="$(cat)"
    tool="$(json_field tool_name)"
    case "$tool" in
      *__push_files|*__create_or_update_file|*__delete_file)
        b="$(json_field branch)"
        b="${b#refs/heads/}"
        [ -n "$b" ] || block "$tool names no branch, and GitHub would write to main. Name a feature branch."
        is_protected "$b" && block "$tool to $b is blocked. Write to your own branch."
        ;;
    esac
    exit 0
    ;;
  *)
    echo "usage: tools/guard.sh --install | --hook bash|github|files | --self-test" >&2
    exit 1
    ;;
esac

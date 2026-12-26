#!/bin/sh
# Runs one self-review check so it can sit in the background beside the reviewer Grunt.
# usage: side-check.sh <name> <command> [args...]   (stdin passes through to the command)
# Writes $TMPDIR/side-checks/<name>.{out,err,exit,start,end} (epoch seconds), then prints one
# line to stdout, `side-check <name>: exit N; output in <dir>/<name>.out, .err`. A check that didn't
# finish says so there (`exit N, did not finish;`) and at the end of its .out. Don't redirect it:
# read <dir>/<name>.out after the reviewer returns (self-review 2).
name=$1; shift
dir=${TMPDIR:-/tmp}/side-checks
mkdir -p "$dir"
rm -f "$dir/$name".*
date +%s > "$dir/$name.start"
"$@" > "$dir/$name.out" 2> "$dir/$name.err"
rc=$?
date +%s > "$dir/$name.end"
# A skipped or crashed check can leave .out empty, which would read as "no findings": say so in both
# places. base-check's exit 1 with its Result line is a finished run with findings.
note=
if [ $rc -ne 0 ] && ! { [ "$name" = base-check ] && [ $rc -eq 1 ] && grep -q '^Result:' "$dir/$name.out"; }; then
  note=', did not finish'
  [ -n "$(tail -c 1 "$dir/$name.out")" ] && echo >> "$dir/$name.out"
  echo "side-check $name: did not finish (exit $rc). Anything above is partial; finding nothing here is not a clean result." >> "$dir/$name.out"
fi
# Last to be written: a reader waits for .exit, then reads .out.
echo $rc > "$dir/$name.exit"
# review-gate.ts reads "side-check <name>: exit N" at the start of this line.
echo "side-check $name: exit $rc$note; output in $dir/$name.out, .err"

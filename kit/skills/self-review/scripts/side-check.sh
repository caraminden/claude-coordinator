#!/bin/sh
# Runs one self-review check so it can sit in the background beside the reviewer Grunt.
# usage: side-check.sh <name> <command> [args...]   (stdin passes through to the command)
# Writes $TMPDIR/side-checks/<name>.{out,err,exit,start,end} (epoch seconds), then prints one
# line to stdout, `side-check <name>: exit N; output in <dir>/<name>.out, .err`. Don't redirect it:
# read <dir>/<name>.out after the reviewer returns (self-review 2).
name=$1; shift
dir=${TMPDIR:-/tmp}/side-checks
mkdir -p "$dir"
rm -f "$dir/$name".*
date +%s > "$dir/$name.start"
"$@" > "$dir/$name.out" 2> "$dir/$name.err"
rc=$?
echo $rc > "$dir/$name.exit"
date +%s > "$dir/$name.end"
echo "side-check $name: exit $rc; output in $dir/$name.out, .err"

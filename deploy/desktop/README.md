# Off-box backups on Cara's Windows desktop (#252)

Each night at 04:00 perigee's `deploy/backup.sh` backs up Citadel, then `deploy/offbox.sh` refreshes
`~/.local/share/claude-coordinator/offbox/` with:

- the coordinator dailies (7) and weeklies (4), with people's linked GitHub tokens (and any future
  secret kinds) removed from the `credentials` table and the file VACUUMed. Rows for linked Claude accounts
  stay: they only hold a container name and an email address. Everything else travels as it is: every
  scheme's chats and minions, people's Citadel password hashes (scrypt), invite and machine token hashes,
  push subscriptions, and contraption keys sealed under `SESSION_SECRET`, which never leaves perigee.
  After a restore from this copy, everyone links GitHub again.
- the newest session-state copy (`state-<day>.db`, about 1.7 GB: minion transcripts, memory, task lists).
- every contraption's own nightly backups (#828), all its people's data as it is, under
  `apps/<app>/<day>/`: the newest 7 days of each registered app's `~/.local/share/<app>/backups/<day>/`
  folders (hard links on perigee, so no extra disk). Only apps whose nightly job writes dated folders there
  count (today that's Mandate, at 03:30); only files directly in the day's folder count. The run's output names the apps it skipped, any
  whose folders gave nothing to copy and any whose newest folder isn't from today. These are copied as the app wrote them: whatever secrets an app keeps in its
  backups travel too.
- every scheme's shared-folder history (#3191) under `apps/shared-history/<day>/<scheme>.bundle`: tonight's only, each one the
  whole history (every night since 2026-12-31) in one git bundle, restored once as a check, written by `tools/shared-history.ts` just before the set is
  made. It travels like an app's backups, so the desktop needed no new script. Nothing is stripped from it: a secret someone
  saved in a shared folder travels too, until it is taken out (below).
- every Android app's release key (#837) under `keys/`: each `~/.config/citadel-android/<app>-release.jks`
  and the `<app>-release.pass` beside it, as hard links, for as long as each exists there. Nothing else in that
  folder goes. These are real signing secrets: a lost key means every phone has to uninstall its app to take the
  next update, so they travel as they are, and `%USERPROFILE%\CitadelBackups\keys` is as private as the keys
  themselves.
- `SHA256SUMS`, the list the desktop checks every download against.

The desktop pulls that folder over SSH with a key that can do nothing but list and fetch it
(`deploy/offbox-serve.sh` is its forced command). perigee holds no key to the desktop. The desktop keeps
14 dailies, 8 weeklies and 2 session-state copies in `%USERPROFILE%\CitadelBackups`, plus 14 days of
each app's backups in `apps\<app>\<day>\` (an app gone from perigee keeps what the desktop has), the shared-folder histories
among them (a deleted scheme's go as their days age out), every
release key in `keys\` (never pruned, and never replaced: a key whose copy on perigee no longer matches is
kept and the run fails), and logs each run to `pull.log` there.

## Setup (once, about 10 minutes)

Run these in **Windows PowerShell** on the desktop.

1. Make a key just for this. Press Enter at both passphrase prompts: the nightly job runs unattended.

   ```powershell
   ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\citadel_backup" -C citadel-backup
   Get-Content "$env:USERPROFILE\.ssh\citadel_backup.pub"
   ```

2. SSH into perigee the way you normally do and add one line to `~/.ssh/authorized_keys`, with the
   `ssh-ed25519 AAAA… citadel-backup` text from step 1 where it says `PASTE`:

   ```sh
   echo 'command="/home/cara/claude-coordinator/deploy/offbox-serve.sh",restrict PASTE' >> ~/.ssh/authorized_keys
   ```

   `restrict` turns off shells, port forwarding and the rest; `command=` means the key only ever runs
   the serve script, whatever it asks for.

3. Back on the desktop, check the key works and is locked down:

   ```powershell
   ssh -i "$env:USERPROFILE\.ssh\citadel_backup" cara@perigee.tail59477f.ts.net list
   ssh -i "$env:USERPROFILE\.ssh\citadel_backup" cara@perigee.tail59477f.ts.net whoami
   ```

   The first prints lines of `<checksum>  <name>.db`. Until perigee's first nightly run with this change
   it says "No such file"; to make the set now, run `systemctl --user start claude-coordinator-backup.service`
   on perigee (a few minutes) and try again. The second must say `Usage: list | get <name>`, not `cara`.

4. Fetch the script with your normal login:

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\CitadelBackups" | Out-Null
   scp cara@perigee.tail59477f.ts.net:claude-coordinator/deploy/desktop/citadel-pull.ps1 "$env:USERPROFILE\CitadelBackups\"
   ```

5. Run it once by hand. The first run downloads everything (about 2-3 GB); later runs fetch only the new
   daily, a weekly once a week, and the new session-state copy.

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\CitadelBackups\citadel-pull.ps1"
   ```

6. Schedule it daily at 05:00, an hour after perigee's backup. That assumes the desktop is on Pacific
   time like perigee. If it isn't, pick the local time for 05:00 Pacific.

   ```powershell
   $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$env:USERPROFILE\CitadelBackups\citadel-pull.ps1`""
   $t = New-ScheduledTaskTrigger -Daily -At 5:00am
   $s = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 3)
   Register-ScheduledTask -TaskName 'Citadel backup pull' -Action $a -Trigger $t -Settings $s
   ```

   This runs while you're signed in, and a locked screen counts. If you sign out at night, add
   `-User $env:USERNAME -Password (Read-Host 'Windows password')` to the last line so it runs anyway.
   `-StartWhenAvailable` catches up on a missed run when the PC is next on.

## Checking on it

```powershell
Get-Content "$env:USERPROFILE\CitadelBackups\pull.log" -Tail 10
```

Each run ends with `Done: N new, 0 failed, newest daily coordinator-<day>.db`. A run exits 1, which Task
Scheduler shows as Last Run Result `0x1`, when perigee is unreachable, a download fails its checksum
(it retries the next night), or the newest daily is over 2 days old. A failed run never prunes.

## Restoring

A release key goes back to `~/.config/citadel-android/` on perigee with mode 600, both files of the pair.
Run this in **Windows PowerShell** on the desktop, with the app's name for `twireader`:

```powershell
scp "$env:USERPROFILE\CitadelBackups\keys\twireader-release.jks" "$env:USERPROFILE\CitadelBackups\keys\twireader-release.pass" cara@perigee.tail59477f.ts.net:.config/citadel-android/
ssh cara@perigee.tail59477f.ts.net chmod 600 .config/citadel-android/twireader-release.jks .config/citadel-android/twireader-release.pass
```

The shared folders' histories: copy one day's folder to perigee, then make each scheme's history again from it. Take the
newest day in `apps\shared-history` from **before the loss**: a backup that ran after it copied a new, nearly empty history.
Do it, or at least copy that day's folder somewhere else, within 14 nightly pulls of the loss, as newer days push it out. In
**Windows PowerShell** on the desktop, with that day in place of `2026-12-31` in both places:

```powershell
scp -r "$env:USERPROFILE\CitadelBackups\apps\shared-history\2026-12-31" cara@perigee.tail59477f.ts.net:shared-history-2026-12-31
```

Then on perigee, once per scheme (the file's name is the scheme's number):

```sh
node ~/claude-coordinator/tools/shared-history.ts restore 2 ~/shared-history-2026-12-31/2.bundle
```

It refuses when the scheme already has a history, such as one a nightly run started since: move that
`projects/<scheme>/shared-history.git` away first. After it, `get` reads any file of any night (the main README,
"Shared folder history"). The shared folder itself isn't filled: get back the files you want.

## Taking a secret out

`node tools/shared-history.ts remove <scheme> <path>` on perigee takes a file out of the history there, and the next 04:00
backup makes a set without it. The copies already on the desktop still have it. After that backup has run, delete that
scheme's in **Windows PowerShell** on the desktop, with its number for `2`; the next pull brings the clean one:

```powershell
Remove-Item "$env:USERPROFILE\CitadelBackups\apps\shared-history\*\2.bundle"
```

Left alone, the last copy with it goes after 14 more nightly pulls. A key or password that got this far should be replaced too.

## The restore guide

For everything else, see the restore guide in the scheme's shared folder, `reports/offbox-backup-restore.md`.

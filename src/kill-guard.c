// Loaded into everything a host turn runs (LD_PRELOAD, src/kill-guard.ts): a signal to a process the turn has no
// business stopping is refused with EPERM. On 2026-12-29 a review script's `kill -TERM -- -$(ps -o pgid= $p)` ran with
// $p empty, so ps listed the whole account and TERM reached its systemd manager: Citadel and every app went down for
// 14 minutes (#3088; #299 was the same mistake). The tripwire reads a command's text; this sees the pids it came to.
// It stops accidents, not intent: a static program or a raw system call goes past it (podman's own kills do, on purpose).
//
// CITADEL_KILL_GUARD=<this turn's unit>[:<folder>...], the unit being citadel-turn-<tag>-<minion>-<started ms>.
// A process may be signalled when it shares the caller's cgroup, runs in any turn of this minion, or works in one of the
// folders; else only when it started after the turn did and isn't the manager, another minion's turn or a heavy command it
// started, a service (Citadel, an app, a ship, a container) or a login session. Anything that can't be read is allowed: the guard must never break an honest kill.
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

// The tests' two seams: where a process's cgroup is read, and what stands in for the system call.
#ifndef CGROUP_OF
#define CGROUP_OF "/proc/%d/cgroup"
#endif
#ifndef SEND
#define SEND(pid, sig) syscall(SYS_kill, (pid), (sig))
#endif

static int slurp(const char *path, char *buf, size_t size) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  ssize_t n = read(fd, buf, size - 1);
  close(fd);
  if (n <= 0) return 0;
  buf[n] = 0;
  return 1;
}

static int starts(const char *s, const char *with) { return !strncmp(s, with, strlen(with)); }

static int ends(const char *s, const char *with) {
  size_t a = strlen(s), b = strlen(with);
  return a >= b && !strcmp(s + a - b, with);
}

/** The process's cgroup path (the v2 line), or 0 when it's gone or unreadable. */
static int cgroup_of(pid_t pid, char *out, size_t size) {
  char path[PATH_MAX], text[4096];
  snprintf(path, sizeof path, CGROUP_OF, (int)pid);
  if (!slurp(path, text, sizeof text)) return 0;
  char *line = starts(text, "0::") ? text : strstr(text, "\n0::");
  if (!line) return 0;
  line = strstr(line, "0::") + 3;
  line[strcspn(line, "\n")] = 0;
  snprintf(out, size, "%s", line);
  return 1;
}

/** The unit in a cgroup path: its last .service or .scope part (a container's processes sit in folders below theirs). */
static void unit_of(const char *cgroup, char *out, size_t size) {
  char path[4096];
  snprintf(path, sizeof path, "%s", cgroup);
  out[0] = 0;
  for (char *save, *part = strtok_r(path, "/", &save); part; part = strtok_r(NULL, "/", &save))
    if (ends(part, ".service") || ends(part, ".scope")) snprintf(out, size, "%s", part);
}

/** A number from the process's /proc stat line, by its field in proc(5); 0 when unknown. */
static long long stat_field(pid_t pid, int wanted) {
  char path[64], text[4096];
  snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
  if (!slurp(path, text, sizeof text)) return 0;
  char *p = strrchr(text, ')'); // field 2, the name in parentheses, may hold spaces
  for (int field = 2; p && field < wanted; field++) p = strchr(p + 1, ' ');
  return p ? strtoll(p + 1, NULL, 10) : 0;
}

/** When the process started, in ms since 1970; 0 when unknown. */
static long long started_ms(pid_t pid) {
  long long ticks = stat_field(pid, 22);
  if (!ticks) return 0;
  struct timespec real, boot;
  clock_gettime(CLOCK_REALTIME, &real);
  clock_gettime(CLOCK_BOOTTIME, &boot);
  long long booted = (real.tv_sec - boot.tv_sec) * 1000LL + (real.tv_nsec - boot.tv_nsec) / 1000000;
  return booted + ticks * 1000 / sysconf(_SC_CLK_TCK);
}

static int works_in(pid_t pid, const char *folders) {
  char path[64], cwd[PATH_MAX];
  snprintf(path, sizeof path, "/proc/%d/cwd", (int)pid);
  ssize_t n = readlink(path, cwd, sizeof cwd - 1);
  if (n <= 0) return 0;
  cwd[n] = 0;
  for (const char *f = folders; *f;) {
    size_t len = strcspn(f, ":");
    if (len > 1 && !strncmp(cwd, f, len) && (cwd[len] == '/' || !cwd[len])) return 1;
    f += len + (f[len] == ':');
  }
  return 0;
}

/** Whether this turn may signal the process; when not, `unit` says what it belongs to. */
static int may(pid_t pid, const char *guard, char *unit, size_t size) {
  char theirs[4096], own[4096], turn[256], above[4096], from[256];
  if (!cgroup_of(pid, theirs, sizeof theirs)) return 1;
  if (cgroup_of(getpid(), own, sizeof own) && !strcmp(own, theirs)) return 1;
  unit_of(theirs, unit, size);

  // citadel-turn-<tag>-<minion>-<started>: `turn` is cut to this minion's turns, then to this server's.
  size_t len = strcspn(guard, ":");
  snprintf(turn, sizeof turn, "%.*s", (int)len, guard);
  char *cut = strrchr(turn, '-');
  if (!cut) return 1;
  long long since = strtoll(cut + 1, NULL, 10);
  cut[1] = 0;
  if (starts(unit, turn)) return 1;
  if (works_in(pid, guard + len + (guard[len] == ':'))) return 1;

  if (!strstr(theirs, "/user@") || !strcmp(unit, "init.scope") || starts(unit, "podman-pause")) return 0;
  // A service is never a turn's own, but for the ones a test's Citadel starts under a tag of its own.
  char *minion = strndupa(turn, sizeof turn);
  *cut = 0;
  if ((cut = strrchr(turn, '-'))) cut[1] = 0;
  if (starts(unit, turn)) return 0;
  if (ends(unit, ".service") && !starts(unit, "citadel-turn-") && !starts(unit, "citadel-supervisor-")) return 0;
  // A heavy command has a scope of its own: whose it is shows in the turn it was started from, while that still runs.
  for (long long up = stat_field(pid, 4); up > 1; up = stat_field(up, 4)) {
    if (!cgroup_of(up, above, sizeof above)) break;
    unit_of(above, from, sizeof from);
    if (starts(from, minion)) return 1;
    if (starts(from, turn)) return 0;
  }
  long long at = started_ms(pid);
  return !at || at >= since;
}

static int refuse(int pid, const char *unit) {
  static int told;
  if (!told++) {
    char line[512];
    int n = snprintf(line, sizeof line, "citadel kill guard: not signalled: %d (%s) isn't this turn's. Was a pid empty or stale? A pid you keep from $! is safe.\n", pid, unit);
    if (n > 0 && write(2, line, n < (int)sizeof line ? n : (int)sizeof line - 1) < 0) { /* nowhere to say it */ }
  }
  errno = EPERM;
  return -1;
}

int kill(pid_t pid, int sig) {
  const char *guard = getenv("CITADEL_KILL_GUARD");
  // Signal 0 only asks whether a process is there. Itself and its own group are always its own.
  if (!guard || !*guard || !sig || !pid || pid == getpid() || pid == -getpgrp()) return SEND(pid, sig);
  if (pid == -1) return refuse(pid, "every process on the account");
  char unit[256] = "";
  if (pid > 0) return may(pid, guard, unit, sizeof unit) ? SEND(pid, sig) : refuse(pid, unit);
  DIR *proc = opendir("/proc");
  for (struct dirent *e; proc && (e = readdir(proc));) {
    pid_t member = isdigit((unsigned char)e->d_name[0]) ? atoi(e->d_name) : 0;
    if (!member || getpgid(member) != -pid || may(member, guard, unit, sizeof unit)) continue;
    closedir(proc);
    return refuse(pid, unit);
  }
  if (proc) closedir(proc);
  return SEND(pid, sig);
}

// glibc's own killpg goes to its own kill, past the one above.
int killpg(pid_t group, int sig) {
  if (group < 0) {
    errno = EINVAL;
    return -1;
  }
  return kill(-group, sig);
}

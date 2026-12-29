// Loaded into everything a host turn runs (LD_PRELOAD, src/kill-guard.ts): a signal to a process the turn has no
// business stopping is refused with EPERM. On 2026-12-29 a review script's `kill -TERM -- -$(ps -o pgid= $p)` ran with
// $p empty, so ps listed the whole account and TERM reached its systemd manager: Citadel and every app went down for
// 14 minutes (#3088; #299 was the same mistake). The tripwire reads a command's text; this sees the pids it came to.
// It stops accidents, not intent: a static or Go program goes past it (podman's own kills do, and need to).
// kill() may be called from a signal handler or between fork and exec, so nothing here allocates, and its buffers are small.
//
// CITADEL_KILL_GUARD=<this turn's unit>[:<folder>...], the unit being citadel-turn-<tag>-<minion>-<started ms>.
// A process may be signalled when it shares the caller's cgroup, runs in any turn of this minion or in a command one of them
// started, works in one of the folders, or belongs to a test's Citadel started after the turn. Not the manager, a service
// (Citadel, an app, a ship, a container), a login session, or what another minion started. One whose cgroup can't be read is allowed.
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#ifdef __x86_64__
/** The system call itself: libc's syscall() is one of the ways in below. */
static long raw(long n, long a, long b, long c, long d, long e, long f) {
  register long r10 __asm__("r10") = d, r8 __asm__("r8") = e, r9 __asm__("r9") = f;
  long out;
  __asm__ volatile("syscall" : "=a"(out) : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9) : "rcx", "r11", "memory");
  if (out < 0 && out > -4096) {
    errno = (int)-out;
    return -1;
  }
  return out;
}
#else
#define raw syscall
#endif

// The tests' seams: where a process's cgroup is read, and what stands in for each system call.
#ifndef CGROUP_OF
#define CGROUP_OF "/proc/%d/cgroup"
#endif
#ifndef SEND
#define SEND(pid, sig) raw(SYS_kill, (pid), (sig), 0, 0, 0, 0)
#define SEND_FD(fd, sig, info, flags) raw(SYS_pidfd_send_signal, (fd), (sig), (long)(info), (flags), 0, 0)
#define SEND_INFO(pid, sig, info) raw(SYS_rt_sigqueueinfo, (pid), (sig), (long)(info), 0, 0, 0)
#endif

#define PATHS 768 // a cgroup path here is under 350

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
  char path[PATHS / 4];
  snprintf(path, sizeof path, CGROUP_OF, (int)pid);
  if (!slurp(path, out, size)) return 0;
  char *line = starts(out, "0::") ? out : strstr(out, "\n0::");
  if (!line) return 0;
  line = strstr(line, "0::") + 3;
  line[strcspn(line, "\n")] = 0;
  memmove(out, line, strlen(line) + 1);
  return 1;
}

/** The unit in a cgroup path: its last .service or .scope part (a container's processes sit in folders below theirs). */
static void unit_of(const char *cgroup, char *out, size_t size) {
  out[0] = 0;
  for (const char *part = cgroup; *part;) {
    size_t len = strcspn(part, "/");
    if ((len > 8 && !strncmp(part + len - 8, ".service", 8)) || (len > 6 && !strncmp(part + len - 6, ".scope", 6))) snprintf(out, size, "%.*s", (int)len, part);
    part += len + (part[len] == '/');
  }
}

/** A number from the process's /proc stat line, by its field in proc(5); 0 when unknown. */
static long long stat_field(pid_t pid, int wanted) {
  char path[32], text[512];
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
  char path[32], cwd[PATHS];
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
  char theirs[PATHS], other[PATHS], from[128], minion[128], server[128], supervisor[128];
  if (!cgroup_of(pid, theirs, sizeof theirs)) return 1;
  if (cgroup_of(getpid(), other, sizeof other) && !strcmp(other, theirs)) return 1;
  unit_of(theirs, unit, size);

  // citadel-turn-<tag>-<minion>-<started>, cut to what this minion's turns start with, then this server's, then its supervisor.
  size_t len = strcspn(guard, ":");
  snprintf(minion, sizeof minion, "%.*s", (int)len, guard);
  char *cut = strrchr(minion, '-');
  if (!cut) return 1;
  long long since = strtoll(cut + 1, NULL, 10);
  cut[1] = 0;
  if (starts(unit, minion)) return 1;
  if (works_in(pid, guard + len + (guard[len] == ':'))) return 1;

  if (!strstr(theirs, "/user@") || !strcmp(unit, "init.scope") || starts(unit, "podman-pause")) return 0;
  *cut = 0;
  char *tagged = strrchr(minion, '-');
  snprintf(server, sizeof server, "%.*s", tagged ? (int)(tagged + 1 - minion) : 0, minion);
  *cut = '-';
  if (!starts(server, "citadel-turn-")) return 1;
  snprintf(supervisor, sizeof supervisor, "citadel-supervisor-%.90s", server + strlen("citadel-turn-"));
  if (starts(unit, server) || starts(unit, supervisor)) return 0;
  // Another tag's is a test's Citadel; the one this turn started came after it.
  long long at;
  if (starts(unit, "citadel-turn-") || starts(unit, "citadel-supervisor-")) return !(at = started_ms(pid)) || at >= since;
  if (ends(unit, ".service")) return 0;
  // A heavy command has a scope of its own: whose it is shows in the turn it was started from. One left
  // behind by a command that ended shows nobody: it's this minion's only by its folder, above.
  for (long long up = stat_field(pid, 4); up > 1; up = stat_field(up, 4)) {
    if (!cgroup_of(up, other, sizeof other)) break;
    unit_of(other, from, sizeof from);
    if (starts(from, minion)) return 1;
    if (starts(from, server)) return 0;
  }
  return 0;
}

/** Whether a group holds a process this turn may not signal. */
static int others_in(pid_t group, const char *guard, char *unit, size_t size) {
  int proc = open("/proc", O_RDONLY | O_DIRECTORY | O_CLOEXEC), found = 0;
  if (proc < 0) return 0;
  _Alignas(struct dirent64) char buf[1024];
  for (long n; !found && (n = raw(SYS_getdents64, proc, (long)buf, sizeof buf, 0, 0, 0)) > 0;)
    for (long at = 0; !found && at < n;) {
      struct dirent64 *e = (struct dirent64 *)(buf + at);
      at += e->d_reclen;
      pid_t member = isdigit((unsigned char)e->d_name[0]) ? atoi(e->d_name) : 0;
      found = member && getpgid(member) == group && !may(member, guard, unit, size);
    }
  close(proc);
  return found;
}

/** Whether the signal may go, as kill() reads its pid; when not, says so once and sets EPERM. */
static int allowed(pid_t pid, int sig) {
  const char *guard = getenv("CITADEL_KILL_GUARD");
  // Signal 0 only asks whether a process is there. Itself and its own group are always its own. No group is INT_MIN's.
  if (!guard || !*guard || !sig || !pid || pid == INT_MIN || pid == getpid() || (pid != -1 && pid == -getpgrp())) return 1;
  int before = errno;
  char unit[128] = "every process on the account", self[16] = "";
  if (pid != -1) {
    // In a pid namespace that still shows the box's /proc, the numbers there are other processes'.
    if (readlink("/proc/self", self, sizeof self - 1) > 0 && atoi(self) != getpid()) return errno = before, 1;
    if (pid > 0 ? may(pid, guard, unit, sizeof unit) : !others_in(-pid, guard, unit, sizeof unit)) return errno = before, 1;
  }
  static int told;
  if (!__atomic_exchange_n(&told, 1, __ATOMIC_RELAXED)) {
    char line[320];
    int n = snprintf(line, sizeof line, "citadel kill guard: not signalled: %d (%s) isn't this turn's. Was a pid empty or stale? A pid you keep from $! is safe.\n", (int)pid, unit);
    if (n > 0 && write(2, line, n < (int)sizeof line ? n : (int)sizeof line - 1) < 0) { /* nowhere to say it */ }
  }
  errno = EPERM;
  return 0;
}

int kill(pid_t pid, int sig) { return allowed(pid, sig) ? SEND(pid, sig) : -1; }

// glibc's own killpg goes to its own kill, past the one above.
int killpg(pid_t group, int sig) {
  if (group < 0) {
    errno = EINVAL;
    return -1;
  }
  return kill(-group, sig);
}

// pkill, and kill with a timeout, hold a process by a file descriptor; /proc says which it is.
int pidfd_send_signal(int fd, int sig, siginfo_t *info, unsigned int flags) {
  char path[48], text[512];
  snprintf(path, sizeof path, "/proc/self/fdinfo/%d", fd);
  char *line = slurp(path, text, sizeof text) ? strstr(text, "\nPid:") : NULL;
  int pid = line ? atoi(line + 5) : 0;
  if (pid > 0 && !allowed(flags & 4 /* PIDFD_SIGNAL_PROCESS_GROUP */ ? -pid : pid, sig)) return -1;
  return SEND_FD(fd, sig, info, flags);
}

int sigqueue(pid_t pid, int sig, const union sigval value) {
  if (!allowed(pid, sig)) return -1;
  siginfo_t info;
  memset(&info, 0, sizeof info);
  info.si_signo = sig;
  info.si_code = SI_QUEUE;
  info.si_pid = getpid();
  info.si_uid = getuid();
  info.si_value = value;
  return SEND_INFO(pid, sig, &info);
}

#ifdef __x86_64__
// killall and Python's signal.pidfd_send_signal come through here. Every other call goes on as it came.
long syscall(long n, ...) {
  va_list list;
  va_start(list, n);
  long a = va_arg(list, long), b = va_arg(list, long), c = va_arg(list, long), d = va_arg(list, long), e = va_arg(list, long), f = va_arg(list, long);
  va_end(list);
  if (n == SYS_kill) return kill((pid_t)a, (int)b);
  if (n == SYS_pidfd_send_signal) return pidfd_send_signal((int)a, (int)b, (siginfo_t *)c, (unsigned int)d);
  return raw(n, a, b, c, d, e, f);
}
#endif

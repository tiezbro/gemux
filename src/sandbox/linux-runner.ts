// Run with system python3 -I -S -B. No workspace imports, subprocess shell,
// compiled helpers, writable global policy or namespace privileges are needed.
// This program receives only data arguments and execs the approved program in
// the same PID after both inherited restrictions have succeeded.
export const linuxRunner = String.raw`
import ctypes as c, errno, json, os, stat, sys

def check(result):
    if result < 0:
        raise OSError("isolation")
    return result

def restrict_files(files, scratch, program, node, runtime, binaries):
    # Linux UAPI on x86-64 and arm64. ABI 3 adds truncation control.
    kernel = c.CDLL(None)
    call = kernel.syscall
    call.restype = c.c_long
    if call(444, 0, 0, 1) < 3:
        raise OSError("landlock")
    execute, write, read, listing = 1, 2, 4, 8
    handled = c.c_uint64((1 << 15) - 1)
    rules = check(call(444, c.byref(handled), c.sizeof(handled), 0))

    class Beneath(c.Structure):
        # Explicitly preserve the 12-byte packed layout. Python 3.14 otherwise
        # writes a deprecation warning into the verified program's output.
        _layout_ = "ms"
        _pack_ = 1
        _fields_ = [("access", c.c_uint64), ("fd", c.c_int32)]

    def permit(path, rights, project=False):
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if project:
                if stat.S_ISDIR(info.st_mode):
                    rights = listing
                elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise OSError("invalid file")
            if stat.S_ISLNK(info.st_mode):
                raise OSError("link")
            check(call(445, rules, 1, c.byref(Beneath(rights, fd)), 0))
        finally:
            os.close(fd)

    tools = set(binaries) if runtime else set()
    for path in files:
        permit(path, read | (execute if path == program or path in tools else 0), True)
    for path in set([program, node]):
        if path not in files:
            permit(path, read | execute)
    if runtime:
        for path in runtime:
            permit(path, read | listing)
        for path in ["/usr/bin/env", "/bin/sh"]:
            permit(os.path.realpath(path), read | execute)
    # Expose shared libraries and installed language runtimes. In particular,
    # do not grant /usr, the user's home, every package cache, or /proc.
    arch = sys.implementation._multiarch
    runtimes = ["/usr/lib/" + arch, "/lib/" + arch, "/usr/lib64", "/lib64"]
    if os.path.basename(program).startswith("python"):
        runtimes.extend(["/usr/lib/python%d.%d" % sys.version_info[:2], "/usr/lib/python3/dist-packages"])
    if node.startswith("/usr/bin/"):
        runtimes.append("/usr/share/nodejs")
    for path in set(os.path.realpath(path) for path in runtimes if os.path.isdir(path)):
        permit(path, read | listing | execute)
    for path in ["/etc/ld.so.cache", "/dev/random", "/dev/urandom"]:
        if os.path.exists(path):
            permit(os.path.realpath(path), read)
    permit("/dev/null", read | write)
    # Private temp is non-executable and cannot hold devices, sockets or FIFOs.
    permit(scratch, read | write | listing | sum(1 << i for i in (4, 5, 7, 8, 12, 13, 14)))
    check(kernel.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    check(call(446, rules, 0))
    os.close(rules)

def restrict_calls():
    # Landlock does not control network, signals or all metadata mutations.
    # A default-deny filter also forbids changing session/process group and
    # accessing other processes. clone3's flags are opaque, so let libc use
    # the filterable clone interface instead.
    lib = c.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(lib.seccomp_init(0x50000 | errno.EPERM))
    if not ctx.value:
        raise OSError("seccomp")

    class Compare(c.Structure):
        _fields_ = [("arg", c.c_uint), ("op", c.c_int), ("a", c.c_uint64), ("b", c.c_uint64)]

    def rule(name, action=0x7fff0000, match=None):
        number = lib.seccomp_syscall_resolve_name(name.encode())
        if number >= 0:
            check(lib.seccomp_rule_add_array(ctx, action, number, int(match is not None),
                                            c.byref(match) if match is not None else None))

    for name in """
        read write open openat openat2 close close_range fcntl dup dup2 dup3 lseek
        pread64 pwrite64 readv writev preadv pwritev preadv2 pwritev2 ioctl
        stat fstat lstat newfstatat statx statfs fstatfs access faccessat faccessat2
        getcwd chdir fchdir readlink readlinkat getdents getdents64
        mkdir mkdirat unlink unlinkat rmdir rename renameat renameat2 symlink symlinkat
        truncate ftruncate fsync fdatasync flock fadvise64 readahead sendfile copy_file_range
        sync_file_range umask mmap mprotect munmap mremap brk madvise mincore msync
        rt_sigaction rt_sigprocmask rt_sigreturn rt_sigsuspend rt_sigpending rt_sigtimedwait
        sigaltstack signalfd signalfd4 pause restart_syscall alarm getitimer setitimer
        clock_gettime clock_getres clock_nanosleep nanosleep gettimeofday time times
        getpid getppid gettid getpgid getsid getpgrp getuid geteuid getgid getegid getgroups
        getrlimit getrusage getrandom uname sysinfo sched_yield sched_getaffinity sched_getparam
        sched_getscheduler arch_prctl prctl set_tid_address set_robust_list rseq futex futex_waitv
        poll ppoll select pselect6 epoll_create epoll_create1 epoll_ctl epoll_wait
        epoll_pwait epoll_pwait2 eventfd eventfd2 timerfd_create timerfd_gettime timerfd_settime
        pipe pipe2 socketpair getsockname getpeername setsockopt getsockopt shutdown
        recvfrom sendto recvmsg sendmsg recvmmsg sendmmsg
        fork vfork wait4 waitid execve exit exit_group
    """.split():
        rule(name)
    for name in ("clone3", "io_uring_setup"):
        rule(name, 0x50000 | errno.ENOSYS)
    # SCMP_CMP_MASKED_EQ: no namespace/parent/ptrace changes.
    rule("clone", match=Compare(0, 7, 0x7e82a000, 0))
    rule("prlimit64", match=Compare(0, 4, 0, 0))  # only the current process
    check(lib.seccomp_load(ctx))
    lib.seccomp_release(ctx)

try:
    with open(sys.argv[1], "rb") as policy:
        files, scratch, node, runtime, binaries = json.load(policy)
    restrict_files(files, scratch, sys.argv[2], node, runtime, binaries)
    restrict_calls()
    os.execv(sys.argv[2], sys.argv[2:])
except BaseException:
    os.write(2, b"RUNNER_LANDLOCK_UNAVAILABLE")
    os._exit(125)
`

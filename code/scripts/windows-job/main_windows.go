// Fig's Windows helper starts each child in a private kill-on-close Job. It has
// no external Go dependencies and uses the Win32 APIs available in Windows 11.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

const (
	jobExtendedLimitInfo = 9
	killOnJobClose       = 0x2000
	attributeHandleList  = 0x20002
	attributeJobList     = 0x2000d
	extendedStartupInfo  = 0x80000
	createNoWindow       = 0x08000000
)

var (
	kernel32         = syscall.NewLazyDLL("kernel32.dll")
	createJob        = kernel32.NewProc("CreateJobObjectW")
	setJobInfo       = kernel32.NewProc("SetInformationJobObject")
	initAttributes   = kernel32.NewProc("InitializeProcThreadAttributeList")
	updateAttribute  = kernel32.NewProc("UpdateProcThreadAttribute")
	deleteAttributes = kernel32.NewProc("DeleteProcThreadAttributeList")
	npmSetting       = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

type basicLimits struct {
	processTime, jobTime      int64
	flags                     uint32
	minimumWorkingSet         uintptr
	maximumWorkingSet         uintptr
	activeLimit               uint32
	affinity                  uintptr
	priorityClass, scheduling uint32
}

type extendedLimits struct {
	basic                                          basicLimits
	io                                             [6]uint64
	processMemory, jobMemory, peakProcess, peakJob uintptr
}

type startupEx struct {
	info       syscall.StartupInfo
	attributes unsafe.Pointer
}

func keepParent() error {
	pid := os.Getppid()
	if pid <= 0 {
		return fmt.Errorf("missing owning process")
	}
	parent, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return fmt.Errorf("open owning process: %w", err)
	}
	go func() {
		status, err := syscall.WaitForSingleObject(parent, syscall.INFINITE)
		if err != nil || status == syscall.WAIT_OBJECT_0 {
			os.Exit(1)
		}
	}()
	return nil
}

func ownedCommand(file string, args []string) (uint32, error) {
	if !filepath.IsAbs(file) {
		return 0, fmt.Errorf("child executable must have an absolute path")
	}
	if err := keepParent(); err != nil {
		return 0, err
	}
	jobValue, _, err := createJob.Call(0, 0)
	if jobValue == 0 {
		return 0, fmt.Errorf("create Job: %w", err)
	}
	job := syscall.Handle(jobValue)
	defer syscall.CloseHandle(job)
	limits := extendedLimits{basic: basicLimits{flags: killOnJobClose}}
	if ok, _, err := setJobInfo.Call(jobValue, jobExtendedLimitInfo, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits)); ok == 0 {
		return 0, fmt.Errorf("set Job limits: %w", err)
	}
	self, err := syscall.GetCurrentProcess()
	if err != nil {
		return 0, err
	}
	var stdio [3]syscall.Handle
	for i, stream := range []*os.File{os.Stdin, os.Stdout, os.Stderr} {
		if stream == nil || stream.Fd() == uintptr(syscall.InvalidHandle) || stream.Fd() == 0 {
			stream, err = os.OpenFile("NUL", os.O_RDWR, 0)
			if err != nil {
				return 0, err
			}
			defer stream.Close()
		}
		if err := syscall.DuplicateHandle(self, syscall.Handle(stream.Fd()), self, &stdio[i], 0, true, syscall.DUPLICATE_SAME_ACCESS); err != nil {
			return 0, fmt.Errorf("duplicate standard handle: %w", err)
		}
		defer syscall.CloseHandle(stdio[i])
	}
	var size uintptr
	initAttributes.Call(0, 2, 0, uintptr(unsafe.Pointer(&size)))
	if size == 0 {
		return 0, fmt.Errorf("cannot allocate a process attribute list")
	}
	attributes := make([]byte, size)
	list := unsafe.Pointer(&attributes[0])
	if ok, _, err := initAttributes.Call(uintptr(list), 2, 0, uintptr(unsafe.Pointer(&size))); ok == 0 {
		return 0, fmt.Errorf("initialize process attributes: %w", err)
	}
	defer deleteAttributes.Call(uintptr(list))
	if ok, _, err := updateAttribute.Call(uintptr(list), 0, attributeHandleList, uintptr(unsafe.Pointer(&stdio[0])), unsafe.Sizeof(stdio), 0, 0); ok == 0 {
		return 0, fmt.Errorf("limit inherited handles: %w", err)
	}
	if ok, _, err := updateAttribute.Call(uintptr(list), 0, attributeJobList, uintptr(unsafe.Pointer(&job)), unsafe.Sizeof(job), 0, 0); ok == 0 {
		return 0, fmt.Errorf("attach child to Job at creation: %w", err)
	}
	startup := startupEx{attributes: list}
	startup.info.Cb = uint32(unsafe.Sizeof(startup))
	startup.info.Flags = syscall.STARTF_USESTDHANDLES
	startup.info.StdInput, startup.info.StdOutput, startup.info.StdErr = stdio[0], stdio[1], stdio[2]
	application, err := syscall.UTF16PtrFromString(file)
	if err != nil {
		return 0, err
	}
	quoted := []string{syscall.EscapeArg(file)}
	for _, arg := range args {
		quoted = append(quoted, syscall.EscapeArg(arg))
	}
	command, err := syscall.UTF16PtrFromString(strings.Join(quoted, " "))
	if err != nil {
		return 0, err
	}
	var child syscall.ProcessInformation
	err = syscall.CreateProcess(application, command, nil, nil, true, extendedStartupInfo|createNoWindow, nil, nil, &startup.info, &child)
	runtime.KeepAlive(attributes)
	runtime.KeepAlive(stdio)
	runtime.KeepAlive(job)
	if err != nil {
		return 0, fmt.Errorf("start child in Job: %w", err)
	}
	syscall.CloseHandle(child.Thread)
	defer syscall.CloseHandle(child.Process)
	if status, err := syscall.WaitForSingleObject(child.Process, syscall.INFINITE); err != nil || status != syscall.WAIT_OBJECT_0 {
		return 0, fmt.Errorf("wait for child: status %d, %v", status, err)
	}
	var exitCode uint32
	err = syscall.GetExitCodeProcess(child.Process, &exitCode)
	return exitCode, err
}

func pnpmArgs(args []string) []string {
	if len(args) == 0 || (args[0] != "view" && args[0] != "info" && args[0] != "show") {
		return args
	}
	result := []string{args[0]}
	for _, arg := range args[1:] {
		name, setting := strings.CutPrefix(arg, "--config.")
		key, value, assigned := strings.Cut(name, "=")
		if setting && assigned && npmSetting.MatchString(key) {
			os.Setenv("npm_config_"+strings.NewReplacer("-", "_", ".", "_").Replace(key), value)
		} else {
			result = append(result, arg)
		}
	}
	return result
}

func main() {
	args := os.Args[1:]
	if strings.EqualFold(filepath.Base(os.Args[0]), "pnpm.exe") {
		cli := os.Getenv("FIG_PNPM_CLI")
		packageSpec := os.Getenv("FIG_PNPM_PACKAGE")
		if !filepath.IsAbs(cli) || !strings.HasPrefix(packageSpec, "pnpm@") {
			fmt.Fprintln(os.Stderr, "Fig pnpm has no locked CLI")
			os.Exit(1)
		}
		args = append([]string{os.Getenv("FIG_PNPM_NODE"), cli, "--yes", packageSpec}, pnpmArgs(args)...)
	}
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "Fig Job requires a child executable")
		os.Exit(1)
	}
	code, err := ownedCommand(args[0], args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "Fig Job:", err)
		os.Exit(1)
	}
	os.Exit(int(code))
}
